import type { State } from "@withmarfa/connector";

const repositories = "unsettled";

// Where only the issue or discussion that a comment is on is known, and the read asks GitHub for its repository.
export const threads = "unsettled-threads";

// A repository where a create GitHub may have made waits to be found by its mark is not read this run, so what it made is never read in as a row of its own.
export function unsettle(state: State, node: string, key = repositories): void {
  const held = state.get(key);
  const nodes = Array.isArray(held)
    ? held.filter((one): one is string => typeof one === "string")
    : [];
  state.set(key, [...new Set([...nodes, node])]);
}

export function takeUnsettled(state: State, key = repositories): Set<string> {
  const held = state.get(key);
  state.set(key, undefined);
  return new Set(
    Array.isArray(held)
      ? held.filter((one): one is string => typeof one === "string")
      : [],
  );
}
