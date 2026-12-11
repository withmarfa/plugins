import type { Entry, Item, RunContext } from "@withmarfa/connector";
import type { Note } from "./library.js";
import { noteKey, noteType, references, titleOf, type View } from "./rows.js";
import type { Settings } from "./settings.js";

// Locking a note in Notes may give it a new identifier. The unlocked note then
// vanishes from the library and a locked one with the same title appears in
// the same folder. The owner decided that a locked note leaves no unlocked text
// in Marfa, so the row that vanished is taken for the note that was locked.

const placeOf = (title: string, folder: string): string =>
  JSON.stringify([title, folder]);

const text = (row: Item, field: string): string | undefined => {
  const value = row.properties[field];
  return typeof value === "string" ? value : undefined;
};

/**
 * The held rows of notes that vanished, each paired with the new locked note
 * that stands for it. A pair needs the title and folder to match and to match
 * no other: two new locked notes for one vanished row, or two vanished rows for
 * one new locked note, leave the vanished rows to be archived as usual.
 *
 * `vanished` are active rows whose note the library no longer serves, and
 * `appeared` the locked notes Marfa has held no row for.
 */
export function lockedFrom(
  vanished: readonly Item[],
  appeared: readonly Note[],
): Item[] {
  const lockedAt = new Map<string, number>();
  for (const note of appeared) {
    const place = placeOf(titleOf(note.title), note.folder);
    lockedAt.set(place, (lockedAt.get(place) ?? 0) + 1);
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
  return vanished.filter((row) => {
    const place = places.get(row);
    return (
      place !== undefined &&
      row.properties["body"] !== undefined &&
      row.properties["body"] !== null &&
      lockedAt.get(place) === 1 &&
      vanishedAt.get(place) === 1
    );
  });
}

/** The rows Marfa holds the text of that Notes locked under a new identifier. */
export async function lockedAway(
  context: Pick<RunContext<Settings>, "known">,
  view: View,
  heldNotes: readonly Item[],
): Promise<Item[]> {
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

/** The held row as it stands without its text: no body, tags or references. */
export function withoutText(row: Item): Entry {
  const properties: Record<string, unknown> = {
    ...row.properties,
    body: null,
    editable: false,
    uneditable_reason: "The note is locked in Notes.",
  };
  return {
    source_id: noteKey(String(properties["note_id"])),
    properties,
    tags: [],
    connections: { [references]: [] },
  };
}
