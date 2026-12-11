import type { Step } from "./diff.js";

// A body change that stopped part way: the steps planned for `wanted`, how
// many reached Notes, and the body Notes held after them.
export interface Unfinished {
  readonly wanted: string;
  readonly steps: readonly Step[];
  readonly landed: number;
  readonly body: string;
  // Whether the next step was sent with no answer read, so it may have landed too.
  readonly unsure: boolean;
}

// What the connector keeps between runs in its process. `main` builds the
// definition again at every run start, so this lives outside it.
export interface Memory {
  revision: string | undefined;
  readonly unfinished: Map<string, Unfinished>;
  // When each row's change has been still long enough to carry, in ms.
  readonly quiet: Map<string, number>;
}

export function newMemory(): Memory {
  return {
    revision: undefined,
    unfinished: new Map(),
    quiet: new Map(),
  };
}

/** Forgets the row's wait once its change is carried, declined or refused. */
export function settled(memory: Memory, itemId: string): void {
  memory.quiet.delete(itemId);
}

/** Whether a row's change waits to be still long enough is now due, dropping each that is. */
export function quietDue(memory: Memory, now: number): boolean {
  let due = false;
  for (const [id, at] of memory.quiet) {
    if (at > now) continue;
    memory.quiet.delete(id);
    due = true;
  }
  return due;
}
