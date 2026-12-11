import type { Item, RunContext } from "@withmarfa/connector";
import type { Note } from "./library.js";
import { noteType, titleOf, type View } from "./rows.js";
import type { Settings } from "./settings.js";

// Locking a note in Notes may give it a new identifier. The unlocked note then
// vanishes from the library and a locked one with the same title appears in
// the same folder. The owner decided that a locked note leaves no unlocked text
// in Marfa, so the row that vanished is purged.

/** The state key holding the notes whose rows are being purged. */
export const lockedKey = "locked_away";

const placeOf = (title: string, folder: string): string =>
  JSON.stringify([title, folder]);

const text = (row: Item, field: string): string | undefined => {
  const value = row.properties[field];
  return typeof value === "string" ? value : undefined;
};

interface Pair {
  readonly row: Item;
  readonly note: Note;
}

/**
 * The held rows of notes that vanished, each paired with the new locked note
 * that stands for it. A pair needs the title and folder to match and to match
 * no other: two new locked notes for one vanished row, or two vanished rows for
 * one new locked note, leave the vanished rows to be archived as usual.
 *
 * `vanished` are active rows whose note the library no longer serves, and
 * `appeared` the locked notes Marfa has held no row for.
 */
function lockedFrom(
  vanished: readonly Item[],
  appeared: readonly Note[],
): Pair[] {
  const lockedAt = new Map<string, Note[]>();
  for (const note of appeared) {
    const place = placeOf(titleOf(note.title), note.folder);
    lockedAt.set(place, [...(lockedAt.get(place) ?? []), note]);
  }
  const vanishedAt = new Map<string, number>();
  const places = new Map<Item, string>();
  for (const row of vanished) {
    const title = text(row, "title");
    const folder = text(row, "folder_id");
    if (title === undefined || folder === undefined) continue;
    const place = placeOf(title, folder);
    places.set(row, place);
    vanishedAt.set(place, (vanishedAt.get(place) ?? 0) + 1);
  }
  const pairs: Pair[] = [];
  for (const row of vanished) {
    const place = places.get(row);
    const body = row.properties["body"];
    const notes = place === undefined ? undefined : lockedAt.get(place);
    if (
      place !== undefined &&
      vanishedAt.get(place) === 1 &&
      body !== undefined &&
      body !== null &&
      notes?.length === 1 &&
      notes[0] !== undefined
    )
      pairs.push({ row, note: notes[0] });
  }
  return pairs;
}

const idsIn = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((one): one is string => typeof one === "string")
    : [];

const noteIdOf = (row: Item): string => String(row.properties["note_id"]);

export interface LockedAway {
  /** The notes whose rows Marfa still holds, to be purged. */
  readonly withdrawn: readonly string[];
  /** New locked notes kept out of Marfa until the state names their pair. */
  readonly waiting: ReadonlySet<string>;
}

/**
 * The notes Notes locked under a new identifier, whose rows Marfa purges.
 *
 * A pair is found only while the locked note has no row, so the locked note
 * waits until a run has saved the pair in the state. Every run after names the
 * row again until Marfa no longer holds it, since the kit keeps no purge it
 * held back, refused or had no room for.
 */
export async function lockedAway(
  context: Pick<RunContext<Settings>, "known" | "state">,
  view: View,
  heldNotes: readonly Item[],
): Promise<LockedAway> {
  const saved = new Set(idsIn(context.state.get(lockedKey)));
  const named = new Set([...saved].filter((id) => !view.noteIds.has(id)));
  const pairs = await pairsOf(context, view, heldNotes);
  for (const { row } of pairs) named.add(noteIdOf(row));
  const known =
    named.size === 0
      ? new Set<string>()
      : await context.known(noteType.id, [...named]);
  const withdrawn = [...named].filter((id) => known.has(id));
  context.state.set(lockedKey, withdrawn.length > 0 ? withdrawn : undefined);
  const waiting = new Set(
    pairs
      .filter(
        ({ row }) => known.has(noteIdOf(row)) && !saved.has(noteIdOf(row)),
      )
      .map(({ note }) => note.id),
  );
  return { withdrawn, waiting };
}

async function pairsOf(
  context: Pick<RunContext<Settings>, "known">,
  view: View,
  heldNotes: readonly Item[],
): Promise<Pair[]> {
  const heldIds = new Set<string>();
  const vanished: Item[] = [];
  for (const row of heldNotes) {
    const id = row.properties["note_id"];
    if (typeof id !== "string") continue;
    heldIds.add(id);
    if (!view.noteIds.has(id)) vanished.push(row);
  }
  if (vanished.length === 0) return [];
  const fresh = view.notes.filter((one) => one.locked && !heldIds.has(one.id));
  if (fresh.length === 0) return [];
  const known = await context.known(
    noteType.id,
    fresh.map((one) => one.id),
  );
  return lockedFrom(
    vanished,
    fresh.filter((one) => !known.has(one.id)),
  );
}
