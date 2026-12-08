import type {
  Delivery,
  SettingsDeclaration,
  SettingValues,
  Hint,
  Inbound,
} from "./define.js";
import type { InboundDeliveryRow, Marfa } from "./marfa.js";
import { Stopped } from "./rows.js";
import type { Clock } from "./runtime.js";

export const deliveriesPerRun = 500;

export const verifyLimitMs = 10_000;

export interface Collected {
  readonly fresh: readonly string[];
  readonly hints: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  readonly rejected: number;
  readonly duplicate: number;
  readonly unreadable: number;
  readonly unfetched: number;
  readonly unverified: number;
}

async function bounded<E extends SettingsDeclaration>(
  inbound: Inbound<E>,
  delivery: Delivery,
  env: SettingValues<E>,
  signal: AbortSignal,
  clock: Clock,
): Promise<boolean | "late"> {
  const late = new AbortController();
  const done = new AbortController();
  const verifying = Promise.resolve().then(() =>
    inbound.verify(delivery, env, AbortSignal.any([signal, late.signal])),
  );
  // Settled after the race is lost, so it must not surface as unhandled.
  verifying.catch(() => undefined);
  const deadline = clock
    .sleep(verifyLimitMs, AbortSignal.any([signal, done.signal]))
    .then(() => "late" as const);
  try {
    const outcome = await Promise.race([verifying, deadline]);
    if (outcome === "late") late.abort();
    return outcome;
  } finally {
    done.abort();
  }
}

function delivery(row: InboundDeliveryRow, body: Uint8Array): Delivery {
  const headers = row.headers.flatMap(([name, value]) =>
    name === undefined || value === undefined ? [] : [[name, value] as const],
  );
  return {
    id: row.id,
    endpointId: row.endpoint_id,
    receivedAt: row.received_at,
    headers,
    header: (name) => {
      const wanted = name.toLowerCase();
      return headers.find(
        ([candidate]) => candidate.toLowerCase() === wanted,
      )?.[1];
    },
    query: row.query,
    body,
  };
}

export async function collect<E extends SettingsDeclaration>(
  marfa: Marfa,
  connectorId: string,
  inbound: Inbound<E>,
  env: SettingValues<E>,
  signal: AbortSignal,
  clock: Clock,
): Promise<Collected> {
  const rows = await marfa.pendingDeliveries(
    connectorId,
    deliveriesPerRun,
    signal,
  );
  const fresh: string[] = [];
  const rejected: string[] = [];
  const duplicate: string[] = [];
  const verified = new Set<string>();
  const hints = new Map<string, Set<string>>();
  let everything = false;
  let unreadable = 0;
  let unfetched = 0;
  let unverified = 0;
  // Read through a call, since the signal can abort while a fetch waits.
  const stopped = (): boolean => signal.aborted;
  for (const row of rows) {
    if (stopped()) throw new Stopped();
    let body: Uint8Array;
    try {
      body = await marfa.deliveryBody(connectorId, row.id, signal);
    } catch (error) {
      if (stopped()) throw error;
      unfetched += 1;
      continue;
    }
    const arrived = delivery(row, body);
    let genuine: boolean | "late";
    try {
      genuine = await bounded(inbound, arrived, env, signal, clock);
    } catch {
      // Not logged: a verify error can quote the delivery body.
      genuine = false;
    }
    if (stopped()) throw new Stopped();
    if (genuine === "late") {
      unverified += 1;
      continue;
    }
    if (!genuine) {
      rejected.push(row.id);
      continue;
    }
    verified.add(row.id);
    const original = row.duplicate_of;
    // Only an already-landed original counts, so a forged delivery sent
    // first can't hide behind a later, genuine one.
    if (
      original !== null &&
      (original.outcome === "processed" || verified.has(original.id))
    ) {
      duplicate.push(row.id);
      continue;
    }
    fresh.push(row.id);
    let named: readonly Hint[] | "everything";
    try {
      named = inbound.hints(arrived);
    } catch {
      unreadable += 1;
      named = "everything";
    }
    if (named === "everything") everything = true;
    else {
      for (const { type, id } of named) {
        const ids = hints.get(type) ?? new Set<string>();
        ids.add(id);
        hints.set(type, ids);
      }
    }
  }
  await marfa.handled(connectorId, rejected, "rejected");
  await marfa.handled(connectorId, duplicate, "duplicate");
  return {
    fresh,
    hints: everything ? undefined : hints,
    rejected: rejected.length,
    duplicate: duplicate.length,
    unreadable,
    unfetched,
    unverified,
  };
}

// Whether a verified delivery asks for a run: it names something an enabled
// kind reads, or it says everything changed while any kind is on. A hint of a
// type the connector does not declare still starts a run, which says so.
function needsRun<E extends SettingsDeclaration>(
  inbound: Inbound<E>,
  arrived: Delivery,
  enabled: ReadonlySet<string>,
  declared: ReadonlySet<string>,
): boolean {
  let named: readonly Hint[] | "everything";
  try {
    named = inbound.hints(arrived);
  } catch {
    return enabled.size > 0;
  }
  if (named === "everything") return enabled.size > 0;
  return named.some(({ type }) => enabled.has(type) || !declared.has(type));
}

/**
 * Whether a delivery waits that a run must take. A verified delivery that
 * names nothing an enabled kind reads is marked processed here, so it neither
 * starts a run nor waits; the rest, and any delivery that could not be
 * fetched or verified, are left for the run, which counts and reports them.
 */
export async function runWaiting<E extends SettingsDeclaration>(
  marfa: Marfa,
  connectorId: string,
  inbound: Inbound<E>,
  env: SettingValues<E>,
  enabled: ReadonlySet<string> | undefined,
  declared: ReadonlySet<string>,
  signal: AbortSignal,
  clock: Clock,
): Promise<boolean> {
  const first = await marfa.pendingDeliveries(connectorId, 1, signal);
  if (first.length === 0) return false;
  if (enabled === undefined) return true;
  const rows = await marfa.pendingDeliveries(
    connectorId,
    deliveriesPerRun,
    signal,
  );
  const stopped = (): boolean => signal.aborted;
  const idle: string[] = [];
  let needed = false;
  for (const row of rows) {
    if (stopped()) throw new Stopped();
    let body: Uint8Array;
    try {
      body = await marfa.deliveryBody(connectorId, row.id, signal);
    } catch (error) {
      if (stopped()) throw error;
      needed = true;
      continue;
    }
    const arrived = delivery(row, body);
    let genuine: boolean | "late";
    try {
      genuine = await bounded(inbound, arrived, env, signal, clock);
    } catch {
      genuine = false;
    }
    if (stopped()) throw new Stopped();
    if (genuine !== true || needsRun(inbound, arrived, enabled, declared)) {
      needed = true;
      continue;
    }
    idle.push(row.id);
  }
  await marfa.handled(connectorId, idle, "processed");
  return needed;
}
