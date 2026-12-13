import { sameBody, stillHeld, tagLinesAdded, type Step } from "./diff.js";
import type { Note } from "./library.js";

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
  // The lines of tags Notes wrote into each note's text for tags the
  // connector added, while Notes holds the body the connector last saw.
  readonly own: Map<string, Own>;
  // The notes whose rows stand for a locked note, as the last full read of
  // the library worked it out, and none before the first.
  standing: ReadonlySet<string> | undefined;
}

export interface Own {
  readonly body: string;
  readonly lines: readonly string[];
}

export function newMemory(): Memory {
  return {
    revision: undefined,
    unfinished: new Map(),
    quiet: new Map(),
    own: new Map(),
    standing: undefined,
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

/** Keeps the tag lines of the connector's own the note holds after a write to it, `tag` where the write added one. */
export function ownWrite(
  memory: Memory,
  before: Note,
  after: Note | undefined,
  tag?: string,
): void {
  const was = memory.own.get(before.id);
  const added =
    tag === undefined || before.body === null || after?.body == null
      ? []
      : tagLinesAdded(before.body, after.body, tag);
  if (added === undefined || before.body === null || after?.body == null) {
    memory.own.delete(before.id);
    return;
  }
  const kept =
    was !== undefined && sameBody(was.body, before.body) ? was.lines : [];
  const lines = stillHeld(after.body, [...kept, ...added]);
  if (lines.length === 0) memory.own.delete(before.id);
  else memory.own.set(before.id, { body: after.body, lines });
}
