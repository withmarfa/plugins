import {
  agreedOn,
  agreedState,
  changedInMarfa,
  createKey,
  isRepeating,
  lastEdited,
  laterThan,
  marksOf,
  nextOccurrence,
  noteWaiting,
  stateKey,
  wasSent,
  type Agreement,
} from "./agreement.js";
import type { Item } from "./define.js";
import { agreedIn, type OutboundRecord } from "./outbound.js";
import type { PurgeProof } from "./purge-proof.js";
import { changing, deleting, making, settles } from "./replay.js";
import {
  carriable,
  chosenTrash,
  forRow,
  isBinnedAgain,
  linkOf,
  ownersItem,
  trashedByMarfa,
  unchosenTrash,
  watchedFields,
  type Spec,
} from "./rows.js";
import { fromBefore } from "./settling.js";
import { literalOf, pairedOn, statusAsSeen, statusUnsent } from "./status.js";
import { purgeOf, type CarriedKind, type Purge } from "./store.js";
import type { Seen } from "./watch.js";

// Events that move a row between states and change none of its fields.
const quiet = new Set([
  "item.trashed",
  "item.restored",
  "item.state_changed",
  "item.purged",
]);

// A link a person changed on a row purged before a run saw it would steer the
// purge. The window's first frame vouches for the link it shows where it
// changed no field; a later frame showing another link, or a first that may
// have set it, vouches for none. Outside the window a differing link was kept.
function vouched(kind: Spec, seen: Seen): string | undefined {
  const [first, ...rest] = seen.frames;
  if (first?.event === undefined || !quiet.has(first.event)) return undefined;
  const link = linkOf(kind, first.item.properties);
  return rest.every((frame) => linkOf(kind, frame.item.properties) === link)
    ? link
    : undefined;
}

// The link that a row without its agreement was agreed under, as far as the
// state and the log's window show.
export function provenLink(
  kind: Spec,
  seen: Seen,
  { id, properties }: Item,
  proof: PurgeProof,
  overflowed: boolean,
): string | undefined {
  const own = linkOf(kind, properties);
  if (own !== undefined && proof.agreedSince(kind.type, id, own)) return own;
  return overflowed || proof.isUnagreed(id) ? undefined : vouched(kind, seen);
}

// A purge with where the log holds it, for a state with no room for the row.
export function placedInLog(
  kind: Spec,
  purge: Purge,
  { frames, position }: Seen,
): Purge {
  if (position === undefined) return purge;
  const last = frames.at(-1)?.item;
  const own = last && linkOf(kind, last.properties);
  const link = linkOf(kind, purge.properties);
  return {
    ...purge,
    logged: {
      position,
      ...((link === undefined || link !== own) && { link: link ?? null }),
    },
  };
}

export interface PurgeRead {
  // The row is an owner's item, whose vendor copy is known by this link.
  readonly ownersLink?: string;
  readonly letsGo?: true;
  // Nothing shows that the connector agreed the row under the link it holds.
  readonly doubted?: true;
  readonly found?:
    | { readonly is: "overtaking" | "from before" | "unvouched" }
    | {
        readonly is: "with another";
        readonly link: string;
        readonly position: number;
      }
    | { readonly is: "purge"; readonly purge: Purge; readonly link: string };
}

// What the log's last frame of a purged row asks of the vendor.
export function readPurge(
  spec: Spec,
  seen: Seen,
  last: Item,
  known: {
    readonly pending: OutboundRecord | undefined;
    // One of the owner's items names its link too.
    readonly shared: boolean;
    // Kept for a row that held a link other than the agreed one.
    readonly relinked: { readonly link?: string } | undefined;
    readonly overflowed: boolean;
    readonly proof: PurgeProof;
    readonly begun: CarriedKind | undefined;
    // Whether the run asks which rows were purged with another.
    readonly notesTaken: boolean;
    readonly keepsProperties: boolean;
  },
): PurgeRead {
  const kind = forRow(spec, last);
  const { pending, shared, relinked, proof } = known;
  const own = linkOf(kind, last.properties);
  if (own !== undefined && shared && !making(pending) && !deleting(pending))
    return changing(pending) ? { letsGo: true } : {};
  const read: PurgeRead = {
    // Kept the newest, so the vendor's copy is known as the owner's
    // whatever was given up before.
    ...(own !== undefined &&
      !shared &&
      ownersItem(spec, last) && { ownersLink: own }),
  };
  // Nobody asked for it, so what waits to be sent goes with the row.
  if ((kind.twoWay || making(pending)) && trashedByMarfa(last))
    return { ...read, letsGo: true };
  if (pending !== undefined && settles(pending, last))
    return { ...read, found: { is: "overtaking" } };
  const link =
    relinked !== undefined
      ? relinked.link
      : (provenLink(kind, seen, last, proof, known.overflowed) ??
        (changing(pending) ? agreedIn(pending)?.link : undefined));
  const rest: PurgeRead = {
    ...read,
    ...((changing(pending) ||
      (unchosenTrash(last) &&
        pending?.change.kind === "trashed" &&
        !pending.acknowledged &&
        !making(pending))) && { letsGo: true }),
    ...(link !== own && { doubted: true }),
  };
  if (
    last.state === "trashed" &&
    fromBefore(last.trashed_at ?? last.updated_at, known.begun)
  )
    return { ...rest, found: { is: "from before" } };
  if (!kind.twoWay || kind.link === undefined) return rest;
  if (unchosenTrash(last))
    return known.notesTaken &&
      own !== undefined &&
      link === own &&
      seen.position !== undefined
      ? {
          ...rest,
          found: { is: "with another", link: own, position: seen.position },
        }
      : rest;
  // Without a link, only a natural key says that it came from the vendor.
  if (link === undefined)
    return own !== undefined ||
      (last.source === kind.source && last.source_id !== undefined)
      ? { ...rest, found: { is: "unvouched" } }
      : rest;
  const purge = purgeOf(last, kind.link, link, known.keepsProperties);
  return {
    ...rest,
    found: { is: "purge", purge: placedInLog(kind, purge, seen), link },
  };
}

// A row nothing is agreed for: what to agree of one to create at the vendor, or
// that it waits for the vendor to send it.
export function readUnagreed(
  spec: Spec,
  { frames }: Seen,
  last: Item,
  known: {
    readonly inMarfa: boolean;
    readonly setAside: () => boolean;
    readonly begun: CarriedKind | undefined;
  },
): Agreement | "unagreed" | "from before" | undefined {
  const kind = forRow(spec, last);
  if (!kind.twoWay) return undefined;
  if (kind.link === undefined || linkOf(kind, last.properties) !== undefined)
    return known.setAside() ? undefined : "unagreed";
  if (last.state !== "active" || !known.inMarfa) return undefined;
  if (fromBefore(last.updated_at, known.begun)) return "from before";
  return {
    vendor: {},
    marfa: {},
    state: "active",
    waiting: {
      [createKey]: frames[0]?.item.updated_at ?? last.updated_at,
    },
  };
}

export interface EditsRead {
  // The agreement before the edits, with the link a stopped run wrote.
  readonly agreed: Agreement;
  readonly next: Agreement;
  readonly own: number;
  // What was agreed of a row whose remake a stopped run left, and when the row
  // took its link.
  readonly remade?: {
    readonly connections: Record<string, string[]>;
    readonly at: string;
  };
}

export function readEdits(
  spec: Spec,
  seen: Seen,
  last: Item,
  held: Agreement,
  {
    vouch,
    settled,
  }: {
    readonly vouch: (kind: Spec, item: Item, held: Agreement) => Agreement;
    readonly settled: boolean;
  },
): EditsRead {
  const kind = forRow(spec, last);
  let agreed = held;
  let remade: EditsRead["remade"];
  let { frames } = seen;
  // The link a stopped run wrote is looked for in every frame, since a
  // person may have typed over it. An edit from before it went with the
  // vendor's write, so what waits is counted from it.
  for (const [at, { item }] of seen.frames.entries()) {
    const linked = vouch(kind, item, held);
    if (linked === held) continue;
    // A create's is agreed only where the row still holds it, in `carry`.
    const replaced = held.link !== undefined;
    const next = replaced ? linked : held;
    if (
      replaced &&
      held.attempted !== undefined &&
      held.connections !== undefined
    )
      remade = { connections: held.connections, at: item.updated_at };
    agreed = {
      ...next,
      waiting: Object.fromEntries(
        Object.entries(next.waiting ?? {}).filter(([key]) =>
          key.startsWith("@"),
        ),
      ),
    };
    frames = seen.frames.slice(at);
    break;
  }
  const { next, own } = observe(
    spec,
    // Only how the row stands now can differ from what it was settled to.
    { frames: settled ? frames.slice(-1) : frames, purged: false },
    agreed,
  );
  // A remake's first try holds only while its restore does.
  if (next.link !== undefined && last.state !== "active")
    Reflect.deleteProperty(next, "attempted");
  return { agreed, next, own, ...(remade !== undefined && { remade }) };
}

// An item that repeats is open again once the vendor took a completion of it. A
// row that a person reopened, gave another date and completed again, before a
// read showed that, holds the word that was sent, though for that other date.
function completedAgain(
  kind: Spec,
  { frames }: Seen,
  agreement: Agreement,
): Agreement {
  const { fieldMap, fields } = kind;
  const { completedBy, dates } = kind.occurrences ?? {};
  const field = fieldMap?.statusField() ?? kind.statusField;
  const latest = frames.at(-1)?.item;
  if (
    completedBy === undefined ||
    dates === undefined ||
    field === undefined ||
    latest === undefined ||
    !isRepeating(agreement.occurrence)
  )
    return agreement;
  const isDone = ({ properties }: Item): boolean =>
    completedBy(properties).length > 0;
  const opened = frames.findLastIndex(({ item }) => !isDone(item));
  const open = frames[opened]?.item;
  // A date set after the completion isn't the one that it was for.
  const again = frames[opened + 1]?.item;
  const isChanged = (name: string, { properties }: Item): boolean =>
    fields.includes(name) &&
    changedInMarfa(agreement, [name], properties).length > 0;
  if (open === undefined || again === undefined || !isChanged(dates[0], again))
    return agreement;
  const next: Agreement = { ...agreement, occurrence: nextOccurrence };
  if (isChanged(field, latest))
    return wasSent(agreement, field, latest.properties) ? next : agreement;
  const { paired } = agreement;
  return {
    ...agreedOn(next, marksOf([field], open.properties)),
    ...(paired !== undefined && {
      paired: pairedOn(fieldMap, paired, literalOf(open.properties, field)),
    }),
  };
}

export function observe(
  kind: Spec,
  seen: Seen,
  agreed: Agreement,
): { next: Agreement; own: number } {
  const latest = seen.frames.at(-1)?.item;
  const agreement = completedAgain(
    kind,
    seen,
    latest === undefined
      ? agreed
      : statusAsSeen(kind.fieldMap, agreed, latest.properties),
  );
  const waiting: Record<string, string> = { ...agreement.waiting };
  Reflect.deleteProperty(waiting, stateKey);
  let edited = agreement.edited;
  let stateSince = agreement.waiting?.[stateKey];
  let stateSeen = agreement.edited?.[stateKey];
  // An earlier kit saved a second trash that it had yet to send as `active`.
  let state =
    agreement.state === "active" &&
    agreement.delivered !== undefined &&
    agreement.doubted !== true &&
    stateSince !== undefined
      ? "trashed"
      : agreement.state;
  let stateBy = agreement.stateBy;
  let stateAt = agreement.stateAt;
  // Back with the row that took it, and moved again.
  let movedSince = false;
  // Moved back since the vendor refused the move, though it may have moved again.
  let reverted = false;
  let own = 0;
  for (const { item } of seen.frames) {
    const policy = forRow(kind, item);
    if (policy.owned === false) continue;
    const fieldsToWatch = watchedFields(policy);
    if (
      item.state === state &&
      changedInMarfa(agreement, fieldsToWatch, item.properties).length === 0
    ) {
      own += 1;
    }
    const noted = noteWaiting(
      { ...agreement, waiting, ...(edited !== undefined && { edited }) },
      fieldsToWatch,
      item.properties,
      item.updated_at,
    );
    for (const key of Object.keys(waiting)) {
      if (!key.startsWith("@")) Reflect.deleteProperty(waiting, key);
    }
    Object.assign(waiting, noted.waiting);
    edited = noted.edited;
    if (
      item.state === "trashed" &&
      unchosenTrash(item) &&
      state !== "trashed"
    ) {
      state = "trashed";
      stateBy = "cascade";
      stateAt = item.updated_at;
      stateSince = undefined;
      continue;
    }
    reverted ||=
      agreement.stateBy !== "cascade" &&
      item.state === agreement.state &&
      agreement.waiting?.[stateKey] !== undefined;
    const after = laterThan(item.updated_at, stateAt);
    if (stateBy === "cascade" && after) {
      if (state === "trashed" && item.state === "active" && policy.twoWay) {
        // Back with the row that took it: offered to remake before the
        // vendor is read, since the vendor's own cascade may have deleted it.
        state = "active";
        stateAt = item.updated_at;
      } else if (state === "trashed" && item.state !== "trashed") {
        state = agreedState(item.state);
        stateBy = undefined;
      } else if (state === "trashed" && chosenTrash(item)) {
        // Restored since, unseen, and then binned.
        state = "active";
        stateBy = undefined;
        movedSince = true;
      } else if (state !== "trashed" && item.state !== state) {
        stateBy = undefined;
        movedSince = true;
      }
    }
    if (stateBy === "vendor" && item.state !== state && after) {
      stateBy = undefined;
    }
    stateSince =
      policy.twoWay && item.state !== state
        ? lastEdited(stateSince, stateSeen, item.state, item.updated_at)
        : undefined;
    stateSeen = item.state;
  }
  const last = seen.frames.at(-1)?.item;
  // The vendor heard of no move since, and its own cascade may have deleted it.
  if (movedSince && last?.state === "active") {
    stateBy = "cascade";
    stateAt = last.updated_at;
  }
  if (stateBy === "cascade" && state === "active")
    stateSince ??= stateAt ?? agreement.stateAt;
  // Whichever way the row moved since, the vendor may stand at the other.
  const since = agreement.waiting?.[stateKey];
  if (
    agreement.doubted === true &&
    last !== undefined &&
    !unchosenTrash(last) &&
    last.state === state &&
    stateBy === undefined &&
    since !== undefined &&
    !laterThan(since, last.updated_at) &&
    forRow(kind, last).twoWay
  ) {
    state = state === "trashed" ? "active" : "trashed";
    stateSince = last.updated_at;
  }
  if (
    last !== undefined &&
    stateSince === undefined &&
    isBinnedAgain({ ...agreement, state, stateBy }, last)
  )
    stateSince = last.updated_at;
  if (stateSince !== undefined) {
    waiting[stateKey] = stateSince;
    if (stateSeen !== undefined) edited = { ...edited, [stateKey]: stateSeen };
  }
  const next: Agreement = { ...agreement, state };
  Reflect.deleteProperty(next, "waiting");
  Reflect.deleteProperty(next, "stateBy");
  Reflect.deleteProperty(next, "stateAt");
  if (stateSince === undefined && stateBy !== "cascade")
    Reflect.deleteProperty(next, "doubted");
  else if (movedSince && stateBy === undefined) next.doubted = true;
  if (reverted || movedSince) Reflect.deleteProperty(next, "refused");
  if (stateBy !== undefined) next.stateBy = stateBy;
  if (stateBy !== undefined && stateAt !== undefined) next.stateAt = stateAt;
  if (Object.keys(waiting).length > 0) next.waiting = waiting;
  if (edited !== undefined) next.edited = edited;
  if (!carriable(next.waiting)) {
    Reflect.deleteProperty(next, "refused");
    Reflect.deleteProperty(next, "declined");
    Reflect.deleteProperty(next, "made");
    if (next.tags?.due !== true) Reflect.deleteProperty(next, "copying");
  }
  return {
    next:
      latest === undefined
        ? next
        : statusUnsent(kind.fieldMap, agreement, next, latest.properties),
    own,
  };
}
