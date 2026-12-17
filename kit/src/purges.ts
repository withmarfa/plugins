import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { Purge } from "./store.js";

// The most the state spends on purges kept as whole rows. The rest are kept as
// where Marfa's log holds them and read from there again.
export const purgeBytes = 128 * 1024;

// Left for where the log holds the others.
const spareBytes = 64 * 1024;

const stateCap = 512 * 1024;

const hourMs = 3_600_000;

// Where the log holds a purge, and the row's own link there.
export interface LoggedAt {
  readonly position: number;
  readonly own: string | undefined;
}

export interface LoggedPurges {
  type: string;
  refused?: { at: string; count: number };
  at: string;
  // By position, the link a purge goes by where the log shows another; `null`
  // where it goes by none.
  links?: Record<string, string | null>;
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

// How the purges are kept in what `rest` bytes of the state leave: those the
// log does not place first, whatever they take, then as many as fit, and where
// the log holds the others.
export function keptPurges(
  purged: ReadonlyMap<string, Purge>,
  logged: ReadonlyMap<string, LoggedAt>,
  options: {
    readonly rest: number;
    readonly journaled: (id: string) => boolean;
    readonly linkField: (type: string) => string | undefined;
  },
): { purges?: Purge[]; loggedPurges?: LoggedPurges[] } {
  const linkOf = (purge: Purge): string | undefined => {
    const field = options.linkField(purge.type);
    const link = field === undefined ? undefined : purge.properties[field];
    return typeof link === "string" ? link : undefined;
  };
  const free = stateCap - options.rest - spareBytes;
  let taken = 0;
  let purges: Purge[] = [];
  const others: Purge[] = [];
  for (const purge of purged.values()) {
    if (logged.has(purge.id) && !options.journaled(purge.id)) {
      others.push(purge);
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
  for (const purge of others) {
    const at = logged.get(purge.id);
    if (at === undefined) continue;
    if (room >= 0) room -= sizeOf(purge);
    if (room >= 0) {
      purges.push(purge);
      continue;
    }
    const { refused } = purge;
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
          };
    const key =
      since === undefined
        ? purge.type
        : `${purge.type} ${since.at} ${String(since.count)}`;
    let held = groups.get(key);
    if (held === undefined) {
      held = {
        group: { type: purge.type, ...(since && { refused: since }) },
        positions: [],
      };
      groups.set(key, held);
    }
    held.positions.push(at.position);
    const link = linkOf(purge);
    if (link !== at.own)
      (held.group.links ??= {})[String(at.position)] = link ?? null;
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
