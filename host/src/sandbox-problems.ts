/** The problem an owner sees when the operating-system sandbox did not start. */
export const sandboxKey = "host.sandbox";

/** The sentence `marfa connectors get` and `marfa-connector-host status` show. */
export const sandboxWarning =
  "This connector is running without the operating-system sandbox, because it could not be started on this machine. It still has the host's usual limits.";

/** The most problems Marfa keeps, and the most their JSON may weigh. */
export const maxProblems = 200;
export const maxProblemsBytes = 512 * 1024;

/** The measure `Store.save` uses for a problems map. */
export function problemsBytes(problems: Record<string, string>): number {
  return Buffer.byteLength(JSON.stringify(problems));
}

/** Both of Marfa's caps: the count and the serialized size. */
export function fitsProblems(problems: Record<string, string>): boolean {
  return (
    Object.keys(problems).length <= maxProblems &&
    problemsBytes(problems) <= maxProblemsBytes
  );
}

/**
 * The problems map to store. With `warning`, `host.sandbox` is that sentence
 * and other keys leave from the end until both caps hold. Without it, the
 * key is removed and every other key stays. A map that already holds the
 * warning and already fits is returned as it was given.
 */
export function problemsForWire(
  sent: Record<string, string>,
  warning: string | undefined,
): Record<string, string> {
  if (warning === undefined) {
    if (!Object.hasOwn(sent, sandboxKey)) return sent;
    const cleared: Record<string, string> = {};
    for (const [key, value] of Object.entries(sent)) {
      if (key !== sandboxKey) cleared[key] = value;
    }
    return cleared;
  }
  if (sent[sandboxKey] === warning && fitsProblems(sent)) return sent;
  let wire: Record<string, string> = {};
  let placed = false;
  for (const [key, value] of Object.entries(sent)) {
    if (key === sandboxKey) {
      wire[sandboxKey] = warning;
      placed = true;
    } else wire[key] = value;
  }
  if (!placed) wire[sandboxKey] = warning;
  while (!fitsProblems(wire)) {
    const keys = Object.keys(wire);
    let victim: string | undefined;
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const key = keys[index];
      if (key !== undefined && key !== sandboxKey) {
        victim = key;
        break;
      }
    }
    if (victim === undefined) break;
    const next: Record<string, string> = {};
    for (const [key, value] of Object.entries(wire)) {
      if (key !== victim) next[key] = value;
    }
    wire = next;
  }
  return wire;
}

/** A JSON object whose every value is a string, or nothing. */
export function stringMap(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const map: Record<string, string> = {};
  for (const [key, held] of Object.entries(value)) {
    if (typeof held !== "string") return undefined;
    map[key] = held;
  }
  return map;
}
