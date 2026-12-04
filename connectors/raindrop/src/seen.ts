import { deflateSync, inflateSync } from "node:zlib";

/**
 * The most a packed set may take in the connector's state. The state holds
 * 512 KiB in all, and the rest of what it keeps is small.
 */
export const maxPackedLength = 384 * 1024;

/**
 * A set of Raindrop's numeric ids, kept compactly: sorted, each written as
 * its distance from the one before in base-128 varints, deflated, then
 * base64. A library of 100,000 bookmarks takes a few hundred kilobytes at
 * most. `undefined` where the set is too large to keep.
 */
export function pack(ids: ReadonlySet<number>): string | undefined {
  const sorted = [...ids].filter((id) => Number.isSafeInteger(id) && id >= 0);
  sorted.sort((a, b) => a - b);
  const bytes: number[] = [];
  let previous = 0;
  for (const id of sorted) {
    let gap = id - previous;
    previous = id;
    while (gap >= 0x80) {
      bytes.push((gap % 0x80) | 0x80);
      gap = Math.floor(gap / 0x80);
    }
    bytes.push(gap);
  }
  const packed = deflateSync(Uint8Array.from(bytes)).toString("base64");
  return packed.length > maxPackedLength ? undefined : packed;
}

/** The set `pack` made, or an empty one from anything else. */
export function unpack(value: unknown): Set<number> {
  const ids = new Set<number>();
  if (typeof value !== "string" || value.length > maxPackedLength) return ids;
  let bytes: Buffer;
  try {
    bytes = inflateSync(Buffer.from(value, "base64"), {
      maxOutputLength: 16 * 1024 * 1024,
    });
  } catch {
    return ids;
  }
  let previous = 0;
  let gap = 0;
  let scale = 1;
  for (const byte of bytes) {
    gap += (byte & 0x7f) * scale;
    if (byte & 0x80) {
      scale *= 0x80;
      continue;
    }
    previous += gap;
    ids.add(previous);
    gap = 0;
    scale = 1;
  }
  return ids;
}
