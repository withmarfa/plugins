import {
  CONTRACT_HEADER,
  ContractMismatchError,
  createClient,
  type components,
} from "@withmarfa/client";
import type { Mode } from "./sandbox.js";

export type Self = components["schemas"]["ConnectorHostSelf"];
export type Assigned = Self["connectors"][number];
export type Code = components["schemas"]["PluginConnectorCode"];

// Marfa names its contract on every answer, a refusal included. Without the
// name, the status is some other server's and says nothing about a key.
type Refusal =
  | { ok: false; from: "marfa"; status: number; code?: string; reason: string }
  | { ok: false; from: "another server"; reason: string }
  | { ok: false; from: "nothing"; reason: string };

function said(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // `fetch` says only "fetch failed", and why in its cause.
  const { cause } = error;
  return cause instanceof Error && cause.message !== ""
    ? `${error.message}: ${cause.message}`
    : error.message;
}

function notMarfa(origin: string, status: number): Refusal {
  return {
    ok: false,
    from: "another server",
    reason: `${origin} answered ${String(status)}, but not as Marfa: the answer has no ${CONTRACT_HEADER} header. A proxy or another server may be answering at this address, asking for a sign-in of its own or removing the header. Let this host reach Marfa there directly`,
  };
}

async function call<T>(
  origin: string,
  send: () => Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<{ ok: true; data: T } | Refusal> {
  try {
    const { data, error, response } = await send();
    if (data !== undefined) return { ok: true, data };
    const { status } = response;
    if (!response.headers.has(CONTRACT_HEADER)) return notMarfa(origin, status);
    const held = (error as { error?: { code?: unknown } } | undefined)?.error
      ?.code;
    const code = typeof held === "string" ? held : undefined;
    return {
      ok: false,
      from: "marfa",
      status,
      ...(code !== undefined && { code }),
      reason: code === undefined ? String(status) : `${String(status)} ${code}`,
    };
  } catch (error) {
    if (error instanceof ContractMismatchError && error.served === null)
      return notMarfa(origin, error.status);
    return { ok: false, from: "nothing", reason: said(error) };
  }
}

function refusedKey(answer: Refusal): boolean {
  return (
    answer.from === "marfa" &&
    answer.status === 401 &&
    answer.code === "unauthorized"
  );
}

const uncredentialed =
  (send: typeof fetch): typeof fetch =>
  (input, init) => {
    const request = new Request(input, init);
    request.headers.delete("authorization");
    return send(request);
  };

export class RedeemRefused extends Error {
  override name = "RedeemRefused";
}

export interface Redeemed {
  host: { id: string; name: string };
  key: string;
}

export async function redeem(
  origin: string,
  code: string,
  send: typeof fetch = fetch,
): Promise<Redeemed> {
  const client = createClient({
    baseUrl: origin,
    credential: "none",
    fetch: uncredentialed(send),
  });
  const answer = await call(origin, () =>
    client.POST("/connector-hosts/redeem", {
      body: { code },
      signal: AbortSignal.timeout(30_000),
    }),
  );
  if (answer.ok)
    return {
      host: { id: answer.data.host.id, name: answer.data.host.name },
      key: answer.data.key,
    };
  if (answer.from === "another server")
    throw new RedeemRefused(
      `${answer.reason}, then install again with the same link.`,
    );
  if (answer.from === "nothing")
    throw new RedeemRefused(
      `Could not reach Marfa at ${origin}: ${answer.reason}. Check the address and the network, then install again.`,
    );
  switch (answer.status) {
    case 404:
      throw new RedeemRefused(
        "Marfa did not take the link: it was used already, it is more than 15 minutes old, or a newer link replaced it. Make a new link with `marfa hosts link <host>` and install again.",
      );
    case 429:
      throw new RedeemRefused(
        "Marfa refused the link after too many tries from this address. Wait 15 minutes, then install again with a new link.",
      );
    case 400:
      throw new RedeemRefused(
        "Marfa did not take the link's code. Copy the whole link Marfa gave you and install again.",
      );
    default:
      throw new RedeemRefused(
        `Marfa at ${origin} answered ${answer.reason} to the link. Install again with a new link.`,
      );
  }
}

export type SelfAnswer =
  | { kind: "ok"; self: Self }
  | { kind: "unlinked" }
  | { kind: "failed"; reason: string };

export type Minted =
  | { kind: "ok"; key: string; keyId: string }
  | { kind: "unassigned" }
  | { kind: "unlinked" }
  | { kind: "failed"; reason: string };

export interface StartFailure {
  plugin: string;
  key: string;
  readOnlyTypes: string[];
  at: Date;
  error: string;
}

export interface HostApi {
  self(): Promise<SelfAnswer>;
  mint(plugin: string): Promise<Minted>;
  connectorKeyId(credential: string, signal: AbortSignal): Promise<string>;
  reportSandbox(
    plugin: string,
    keyId: string,
    mode: Mode,
    sequence: number,
    signal?: AbortSignal,
  ): Promise<"accepted" | "conflict">;
  reportStartFailure(failure: StartFailure): Promise<void>;
  privateHosts(
    registration: string,
    credential: string,
    setting: string,
    signal: AbortSignal,
  ): Promise<string | undefined>;
}

export function hostApi(
  origin: string,
  hostKey: string,
  send: typeof fetch = fetch,
): HostApi {
  const host = createClient({
    baseUrl: origin,
    credential: hostKey,
    fetch: send,
  });
  const timeout = (signal?: AbortSignal): AbortSignal => {
    const deadline = AbortSignal.timeout(30_000);
    return signal ? AbortSignal.any([signal, deadline]) : deadline;
  };
  return {
    async self() {
      const answer = await call(origin, () =>
        host.GET("/connector-hosts/self", { signal: timeout() }),
      );
      if (answer.ok) return { kind: "ok", self: answer.data };
      if (refusedKey(answer)) return { kind: "unlinked" };
      return { kind: "failed", reason: answer.reason };
    },
    async mint(plugin) {
      const answer = await call(origin, () =>
        host.POST("/connector-hosts/self/connectors/{plugin}/key", {
          params: { path: { plugin } },
          signal: timeout(),
        }),
      );
      if (answer.ok)
        return { kind: "ok", key: answer.data.key, keyId: answer.data.key_id };
      if (refusedKey(answer)) return { kind: "unlinked" };
      if (answer.from === "marfa" && answer.status === 404)
        return { kind: "unassigned" };
      return { kind: "failed", reason: answer.reason };
    },
    async connectorKeyId(credential, signal) {
      const connector = createClient({
        baseUrl: origin,
        credential,
        fetch: send,
      });
      const answer = await call(origin, () =>
        connector.GET("/keys/current", { signal: timeout(signal) }),
      );
      if (!answer.ok) throw new Error(answer.reason);
      return answer.data.id;
    },
    async reportSandbox(plugin, keyId, mode, sequence, signal) {
      const answer = await call(origin, () =>
        host.PUT("/connector-hosts/self/connectors/{plugin}/sandbox", {
          params: { path: { plugin } },
          body: { key_id: keyId, mode, start_sequence: sequence },
          signal: timeout(signal),
        }),
      );
      if (!answer.ok) {
        if (
          answer.from === "marfa" &&
          answer.status === 409 &&
          answer.code === "conflict"
        )
          return "conflict";
        throw new Error(answer.reason);
      }
      if (
        answer.data.mode !== mode ||
        (mode === "on"
          ? answer.data.warning !== null
          : typeof answer.data.warning !== "string")
      ) {
        throw new Error("Marfa did not acknowledge the reported sandbox mode");
      }
      return "accepted";
    },
    async reportStartFailure(failed) {
      const connector = createClient({
        baseUrl: origin,
        credential: failed.key,
        fetch: send,
      });
      const registered = await call(origin, () =>
        connector.POST("/connectors", {
          body: {
            name: failed.plugin,
            ...(failed.readOnlyTypes.length > 0 && {
              read_only_types: failed.readOnlyTypes,
            }),
          },
          signal: timeout(),
        }),
      );
      if (!registered.ok)
        throw new Error(`registering was refused: ${registered.reason}`);
      const at = failed.at.toISOString();
      const reported = await call(origin, () =>
        connector.POST("/connectors/{id}/runs", {
          params: { path: { id: registered.data.id } },
          body: {
            outcome: "failed",
            started_at: at,
            finished_at: at,
            error: failed.error,
          },
          signal: timeout(),
        }),
      );
      if (!reported.ok)
        throw new Error(`the run was refused: ${reported.reason}`);
    },
    async privateHosts(registration, credential, setting, signal) {
      const connector = createClient({
        baseUrl: origin,
        credential,
        fetch: send,
      });
      const answer = await call(origin, () =>
        connector.GET("/connectors/{id}/settings", {
          params: { path: { id: registration } },
          signal,
        }),
      );
      if (!answer.ok) throw new Error(answer.reason);
      const held = answer.data.settings.find((one) => one.name === setting);
      return held?.set === true &&
        typeof held.value === "string" &&
        held.value.trim() !== ""
        ? held.value
        : undefined;
    },
  };
}
