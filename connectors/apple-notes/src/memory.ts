import { bodyHash } from "./answers.js";
import type { Note } from "./library.js";

// What the connector keeps between runs in its process. `main` builds the
// definition again at every run start, so this lives outside it.
export interface Memory {
  revision: string | undefined;
  // Runs that have read Notes since the process started.
  epoch: number;
  // Each note's body as last read or written, hashed.
  readonly bodies: Map<string, string>;
  // The run in which each note's body was last seen to change in Notes. A
  // note first seen is taken as unchanged: a process that just started can't
  // tell, and counting it changed would decline every change waiting then.
  readonly moved: Map<string, number>;
  // The runs in which each row's change was first and last offered.
  readonly offered: Map<string, { first: number; last: number }>;
  // Notes a body write may have changed with no answer saying so.
  readonly unsure: Set<string>;
  // When each row's change has been still long enough to carry, in ms.
  readonly quiet: Map<string, number>;
}

export function newMemory(): Memory {
  return {
    revision: undefined,
    epoch: 0,
    bodies: new Map(),
    moved: new Map(),
    offered: new Map(),
    unsure: new Set(),
    quiet: new Map(),
  };
}

/** Counts a run's read of Notes and notes each body that changed there. */
export function observe(memory: Memory, notes: readonly Note[]): void {
  memory.epoch += 1;
  for (const note of notes) {
    const now = bodyHash(note.body);
    const before = memory.bodies.get(note.id);
    if (before === now) continue;
    memory.bodies.set(note.id, now);
    if (before === undefined) continue;
    // What a write with no answer left is not a change made in Notes; the
    // change it carried decides, when offered again, whether it landed.
    if (memory.unsure.has(note.id)) continue;
    memory.moved.set(note.id, memory.epoch);
  }
  // A change not offered in the run before is a new one when it comes again.
  for (const [id, seen] of memory.offered)
    if (seen.last < memory.epoch - 1) memory.offered.delete(id);
}

/** Records the body a write left, which is not a change made in Notes. */
export function wrote(memory: Memory, note: Note): void {
  memory.bodies.set(note.id, bodyHash(note.body));
}

/** The run in which the row's change was first offered, counting this one. */
export function offer(memory: Memory, itemId: string): number {
  const seen = memory.offered.get(itemId);
  if (seen !== undefined) {
    seen.last = memory.epoch;
    return seen.first;
  }
  memory.offered.set(itemId, { first: memory.epoch, last: memory.epoch });
  return memory.epoch;
}

/** Forgets the row's change once it is carried, declined or refused. */
export function settled(memory: Memory, itemId: string): void {
  memory.offered.delete(itemId);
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
