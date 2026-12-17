export type Json = Readonly<Record<string, unknown>>;

export function isJson(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function text(from: Json | undefined, key: string): string | undefined {
  const value = from?.[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function object(from: Json | undefined, key: string): Json | undefined {
  const value = from?.[key];
  return isJson(value) ? value : undefined;
}

export function items(from: Json | undefined, key: string): Json[] {
  const value = from?.[key];
  return Array.isArray(value) ? value.filter(isJson) : [];
}

// The same text for the same value, whatever the order of its members. A member
// with nothing in it is the same as none.
export function canonical(value: unknown): string {
  return JSON.stringify(plain(value) ?? null);
}

function plain(value: unknown): unknown {
  if (Array.isArray(value)) {
    const all = value.map(plain).filter((one) => one !== undefined);
    return all.length === 0 ? undefined : all;
  }
  if (isJson(value)) {
    const all = Object.entries(value)
      .map(([key, one]) => [key, plain(one)] as const)
      .filter(([, one]) => one !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return all.length === 0 ? undefined : Object.fromEntries(all);
  }
  return value === null || value === "" ? undefined : value;
}
