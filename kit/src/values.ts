import { createHash, randomBytes } from "node:crypto";

export function cleaned(
  properties: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(properties).filter(
      ([, value]) => value !== undefined && value !== null,
    ),
  );
}

// A copy that shares its strings, which can be most of an entry.
export function copied<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copied) as T;
  if (
    typeof value !== "object" ||
    value === null ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, held]) => [key, copied(held as unknown)]),
  ) as T;
}

export function fingerprint(value: unknown): string {
  return createHash("sha1").update(canonical(value)).digest("hex");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value)
      .filter(([, held]) => held !== undefined && held !== null)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, held]) => `${JSON.stringify(key)}:${canonical(held)}`);
    return `{${entries.join(",")}}`;
  }
  return value === undefined || value === null ? "null" : JSON.stringify(value);
}

export function instant(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? value : new Date(parsed).toISOString();
}

const instantForm =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

export const isInstant = (value: unknown): value is string =>
  typeof value === "string" && instantForm.test(value);

// `Date.parse` drops what is finer than a millisecond.
const fractionOf = (value: string): string =>
  /\.(\d*?)0*(?:Z|[+-])/.exec(value)?.[1] ?? "";

// The same instant, written in another form.
export const isOtherForm = (a: unknown, b: unknown): boolean =>
  a !== b &&
  isInstant(a) &&
  isInstant(b) &&
  Date.parse(a) === Date.parse(b) &&
  fractionOf(a) === fractionOf(b);

// A UUIDv7, the id Marfa asks a client to choose for an item it makes.
export function uuidV7(at: number = Date.now()): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(at, 0, 6);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
