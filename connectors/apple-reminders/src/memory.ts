import type { State } from "@withmarfa/connector";
import { dueOf, type Due, type Reminder } from "./library.js";

const occurrencesKey = "occurrences";

/**
 * What the connector keeps between runs in its process. `main` builds the
 * definition again at every run start, so this lives outside it.
 */
export interface Memory {
  /** The revision the last scheduled run's library carried. */
  revision: string | undefined;
  /** Each repeating reminder's due date as the run before this one left it on its row. */
  occurrences: Map<string, Due> | undefined;
  /** What this run left, taken up by the next run. */
  staged: Map<string, Due> | undefined;
}

export function newMemory(): Memory {
  return { revision: undefined, occurrences: undefined, staged: undefined };
}

function fromState(value: unknown): Map<string, Due> {
  const kept = new Map<string, Due>();
  if (typeof value !== "object" || value === null) return kept;
  for (const [id, due] of Object.entries(value)) {
    try {
      const read = dueOf(due, "a kept occurrence");
      if (read !== null) kept.set(id, read);
    } catch {
      // A value this connector no longer reads is dropped, so the
      // completion it would name waits for the next run.
    }
  }
  return kept;
}

/**
 * At a run's first need: what the run before left becomes what this run's
 * completions name. The state seeds it only after a start, because the kit
 * does not keep the state while a row write is held.
 */
export function takeUp(memory: Memory, state: Pick<State, "get">): void {
  if (memory.staged !== undefined) {
    memory.occurrences = memory.staged;
    memory.staged = undefined;
  }
  memory.occurrences ??= fromState(state.get(occurrencesKey));
}

/**
 * Keeps the due date of each repeating reminder whose entry the run handed to
 * the kit, for the next run. A whole read drops every reminder it did not hand.
 */
export function stage(
  memory: Memory,
  state: Pick<State, "set">,
  handed: readonly Reminder[],
  whole: boolean,
): void {
  const next = whole
    ? new Map<string, Due>()
    : new Map(memory.occurrences ?? []);
  for (const reminder of handed) {
    if (reminder.repeat !== null && reminder.due !== null)
      next.set(reminder.id, reminder.due);
    else next.delete(reminder.id);
  }
  memory.staged = next;
  state.set(occurrencesKey, Object.fromEntries(next));
}

export function keptOccurrence(memory: Memory, id: string): Due | undefined {
  return memory.occurrences?.get(id);
}
