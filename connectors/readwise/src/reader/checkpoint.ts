import { deflateSync, inflateSync } from "node:zlib";

const maxStoredBytes = 512 * 1024;
const maxDecodedBytes = 8 * 1024 * 1024;
const maxCompressedBytes = (maxStoredBytes / 4) * 3;
export interface PackedIdentities {
  encoding: "deflate-base64";
  data: string;
}
export function packIdentities(
  value: unknown,
  label: string,
): PackedIdentities {
  const raw = JSON.stringify(value);
  if (Buffer.byteLength(raw) > maxDecodedBytes)
    throw new Error(`Reader ${label} exceed their bounded capacity`);
  const compressed = deflateSync(raw);
  if (compressed.length > maxCompressedBytes)
    throw new Error(`Reader compressed ${label} exceed their bounded capacity`);
  return { encoding: "deflate-base64", data: compressed.toString("base64") };
}
/** Packs the first of these entries that fit in `limit` bytes, and says how many. */
export function packWithin(
  entries: readonly (readonly [string, unknown])[],
  limit: number,
): { packed: PackedIdentities; kept: number } {
  for (let kept = entries.length; ;) {
    const raw = JSON.stringify(Object.fromEntries(entries.slice(0, kept)));
    const data = deflateSync(raw).toString("base64");
    if (
      kept === 0 ||
      (data.length <= limit && raw.length <= maxDecodedBytes / 4)
    )
      return { packed: { encoding: "deflate-base64", data }, kept };
    kept = Math.floor(
      kept *
        Math.min(0.9, limit / data.length, maxDecodedBytes / 4 / raw.length),
    );
  }
}
/** IDs saved as they are, or packed where they are many. */
export function savedIds(ids: unknown): string[] {
  const values = Array.isArray(ids)
    ? ids
    : unpackIdentities(ids, "listing identities");
  if (
    !Array.isArray(values) ||
    values.some((value) => typeof value !== "string")
  )
    throw new Error("Reader saved listing identities are invalid");
  return values as string[];
}
export function unpackIdentities(value: unknown, label: string): unknown {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== "data,encoding" ||
    !("encoding" in value) ||
    value.encoding !== "deflate-base64" ||
    !("data" in value) ||
    typeof value.data !== "string" ||
    value.data.length > maxStoredBytes ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      value.data,
    )
  )
    throw new Error(`Reader compressed ${label} are invalid`);
  const compressed = Buffer.from(value.data, "base64");
  if (compressed.length > maxCompressedBytes)
    throw new Error(`Reader compressed ${label} exceed their bounded capacity`);
  try {
    return JSON.parse(
      inflateSync(compressed, { maxOutputLength: maxDecodedBytes }).toString(
        "utf8",
      ),
    ) as unknown;
  } catch {
    throw new Error(`Reader compressed ${label} are invalid or oversized`);
  }
}
