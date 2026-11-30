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
    return Object.fromEntries(
      Object.entries(sent).filter(([key]) => key !== sandboxKey),
    );
  }
  if (sent[sandboxKey] === warning && fitsProblems(sent)) return sent;
  const wire: Record<string, string> = { ...sent, [sandboxKey]: warning };
  const keys = Object.keys(wire).filter((key) => key !== sandboxKey);
  let bytes = problemsBytes(wire);
  while (keys.length >= maxProblems || bytes > maxProblemsBytes) {
    const key = keys.pop();
    if (key === undefined) break;
    // The warning always remains, so each removal also removes one comma.
    bytes -= Buffer.byteLength(JSON.stringify([key, wire[key]])) - 1;
    Reflect.deleteProperty(wire, key);
  }
  return wire;
}

/** A JSON object whose every value is a string, or nothing. */
export function stringMap(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return undefined;
  if (!Object.values(value).every((item: unknown) => typeof item === "string"))
    return undefined;
  return value as Record<string, string>;
}
