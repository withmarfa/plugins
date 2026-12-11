import type { Item } from "@withmarfa/connector";
import { sameBody, type Step } from "./diff.js";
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
  // Each note's body as Notes held it when its row last said the same: what
  // an edit made in Marfa is read against.
  readonly agreed: Map<string, string>;
  readonly unfinished: Map<string, Unfinished>;
  // When each row's change has been still long enough to carry, in ms.
  readonly quiet: Map<string, number>;
}

export function newMemory(): Memory {
  return {
    revision: undefined,
    agreed: new Map(),
    unfinished: new Map(),
    quiet: new Map(),
  };
}

/** Records, for each row that says what Notes holds, that body as agreed. */
export function agree(
  memory: Memory,
  notes: readonly Note[],
  rows: readonly Item[],
): void {
  const byId = new Map(notes.map((one) => [one.id, one]));
  for (const id of memory.agreed.keys())
    if (!byId.has(id)) memory.agreed.delete(id);
  for (const row of rows) {
    const id = row.properties["note_id"];
    const note = typeof id === "string" ? byId.get(id) : undefined;
    if (note === undefined || note.body === null) continue;
    const body = row.properties["body"];
    if (!sameBody(note.body, typeof body === "string" ? body : "")) continue;
    memory.agreed.set(note.id, note.body);
    memory.unfinished.delete(note.id);
  }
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
