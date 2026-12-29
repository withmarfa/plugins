import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { Item } from "./define.js";
import type { Purge, RefusedPurge } from "./store.js";

// The most the state spends on purges kept as whole rows. The rest are kept as
// where Marfa's log holds them and read from there again.
export const purgeBytes = 128 * 1024;

// Left for where the log holds the others.
const spareBytes = 64 * 1024;

const stateCap = 512 * 1024;

const hourMs = 3_600_000;

// Where the log holds a purge, and the link the purge goes by where the log
// shows another, `null` where it goes by none.
export interface LoggedAt {
  readonly position: number;
  readonly link?: string | null;
}

export interface LoggedPurges {
  type: string;
  refused?: RefusedPurge;
  checked?: true;
  held?: true;
  at: string;
  // By position, as `LoggedAt` has it.
  links?: Record<string, string | null>;
}

// A purged row that went to the bin at `at` with its `host`.
export interface PurgedWith {
  readonly type: string;
  readonly item: Item;
  readonly position: number;
  readonly host: string;
  readonly at: string;
  readonly link: string;
}

// Positions that follow each other pack to almost nothing: each is kept as its
// distance from the last, seven bits a byte, and the whole is deflated.
export function packPositions(positions: readonly number[]): string {
  const bytes: number[] = [];
  let last = 0;
  for (const position of [...positions].sort((a, b) => a - b)) {
    let gap = position - last;
    last = position;
    while (gap > 127) {
      bytes.push((gap % 128) + 128);
      gap = Math.floor(gap / 128);
    }
    bytes.push(gap);
  }
  return deflateRawSync(Uint8Array.from(bytes)).toString("base64");
}

export function unpackPositions(packed: string): number[] {
  const positions: number[] = [];
  let last = 0;
  let gap = 0;
  let scale = 1;
  for (const byte of inflateRawSync(Buffer.from(packed, "base64"))) {
    gap += (byte % 128) * scale;
    scale *= 128;
    if (byte > 127) continue;
    last += gap;
    positions.push(last);
    gap = 0;
    scale = 1;
  }
  return positions;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Unreadable ones cannot be taken for no purges waiting.
export function readLoggedPurges(value: unknown): LoggedPurges[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("invalid logged purges");
  return value.map((one: unknown) => {
    if (
      !isRecord(one) ||
      typeof one["type"] !== "string" ||
      typeof one["at"] !== "string" ||
      (one["links"] !== undefined && !isRecord(one["links"])) ||
      (one["refused"] !== undefined &&
        (!isRecord(one["refused"]) ||
          typeof one["refused"]["at"] !== "string" ||
          typeof one["refused"]["count"] !== "number"))
    )
      throw new Error("invalid logged purges");
    return one as unknown as LoggedPurges;
  });
}

const sizes = new WeakMap<Purge, number>();

function sizeOf(purge: Purge): number {
  let size = sizes.get(purge);
  if (size === undefined) {
    size = Buffer.byteLength(JSON.stringify(purge)) + 1;
    sizes.set(purge, size);
  }
  return size;
}

// An identity is short, so a long value is text no purge is carried by.
function withoutLongText(purge: Purge, link: string | undefined): Purge {
  return {
    ...purge,
    properties: Object.fromEntries(
      Object.entries(purge.properties).filter(
        ([field, value]) =>
          field === link || JSON.stringify(value ?? null).length <= 1024,
      ),
    ),
  };
}

// What the rest of the state leaves for purges.
export function purgeRoom(rest: number): number {
  return stateCap - rest - spareBytes;
}

// How the purges are kept in `free` bytes: first those with no place in the
// log, whatever they take, then as many as fit, and where the log holds the
// others.
export function keptPurges(
  purged: Iterable<Purge>,
  options: {
    readonly free: number;
    readonly linkField: (type: string) => string | undefined;
  },
): { purges?: Purge[]; loggedPurges?: LoggedPurges[] } {
  const { free } = options;
  let taken = 0;
  let purges: Purge[] = [];
  const others: { purge: Purge; logged: LoggedAt }[] = [];
  for (const purge of purged) {
    if (purge.logged !== undefined) {
      others.push({ purge, logged: purge.logged });
      continue;
    }
    purges.push(purge);
    taken += sizeOf(purge);
  }
  if (taken > free)
    purges = purges.map((purge) =>
      withoutLongText(purge, options.linkField(purge.type)),
    );
  let room = Math.min(purgeBytes, free) - taken;
  const groups = new Map<
    string,
    { group: Omit<LoggedPurges, "at">; positions: number[] }
  >();
  for (const { purge, logged } of others) {
    if (room >= 0) room -= sizeOf(purge);
    if (room >= 0) {
      purges.push(purge);
      continue;
    }
    const { refused, checked, held: isHeld } = purge;
    // By the hour, rounded up, so many refusals share one group and none is
    // asked again early.
    const since =
      refused === undefined
        ? undefined
        : {
            at: new Date(
              Math.ceil(Date.parse(refused.at) / hourMs) * hourMs,
            ).toISOString(),
            count: refused.count ?? 1,
            ...(refused.journaled === true && { journaled: true as const }),
          };
    const { type } = purge;
    const { position, link } = logged;
    const key = JSON.stringify([type, since, checked, isHeld]);
    let held = groups.get(key);
    if (held === undefined) {
      held = {
        group: {
          type,
          ...(since && { refused: since }),
          ...(checked && { checked }),
          ...(isHeld && { held: isHeld }),
        },
        positions: [],
      };
      groups.set(key, held);
    }
    held.positions.push(position);
    if (link !== undefined) (held.group.links ??= {})[String(position)] = link;
  }
  return {
    ...(purges.length > 0 && { purges }),
    ...(groups.size > 0 && {
      loggedPurges: [...groups.values()].map(({ group, positions }) => ({
        ...group,
        at: packPositions(positions),
      })),
    }),
  };
}
