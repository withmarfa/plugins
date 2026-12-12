import type { Item, RunContext } from "@withmarfa/connector";
import type { Note } from "./library.js";
import { noteType, titleOf, type View } from "./rows.js";
import type { Settings } from "./settings.js";

// A locked note leaves no unlocked text in Marfa: the row that held its text
// and files is purged, and the locked note comes in as a new row with its
// title only. Locking keeps the note's identifier, or gives it a new one: the
// unlocked note then vanishes from the library and a locked one with the same
// title appears in the same folder.

/** The state key holding the notes whose rows are being purged. */
export const lockedKey = "locked_away";
/** The state key holding the notes whose rows a person restored from that purge. */
export const keptKey = "locked_kept";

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
  holds: (row: Item) => boolean,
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
    const notes = place === undefined ? undefined : lockedAt.get(place);
    if (
      place !== undefined &&
      vanishedAt.get(place) === 1 &&
      holds(row) &&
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

/** The notes whose rows are being purged, and those a person restored. */
export function lockedNotes(state: { get(key: string): unknown }): {
  readonly away: ReadonlySet<string>;
  readonly kept: ReadonlySet<string>;
} {
  return {
    away: new Set(idsIn(state.get(lockedKey))),
    kept: new Set(idsIn(state.get(keptKey))),
  };
}

export interface LockedAway {
  /** The notes whose rows Marfa still holds, to be purged. */
  readonly withdrawn: readonly string[];
  /** The notes whose rows a person restored from the purge, left alone. */
  readonly kept: ReadonlySet<string>;
  /** Locked notes kept out of Marfa while the row for them is purged or kept. */
  readonly waiting: ReadonlySet<string>;
}

/**
 * The notes Notes locked whose rows still hold text or files, which Marfa
 * purges, and the notes whose rows a person restored from that purge.
 *
 * A locked note under a new identifier is paired only while it has no row, so
 * it waits until a run has saved the pair in the state. A locked note that
 * kept its identifier waits until its row is purged, then comes in as a new
 * row.
 *
 * Every run names a row again until Marfa no longer holds it, since the kit
 * keeps no purge it held back, refused or had no room for.
 */
export async function lockedAway(
  context: Pick<RunContext<Settings>, "known" | "restored" | "state">,
  view: View,
  heldNotes: readonly Item[],
  heldFiles: readonly Item[],
): Promise<LockedAway> {
  const { away: saved, kept: keptBefore } = lockedNotes(context.state);
  const locked = new Set(
    view.notes.filter((one) => one.locked).map((one) => one.id),
  );
  // Notes holds the note unlocked again, so its row stays as it is.
  const open = (id: string): boolean => view.noteIds.has(id) && !locked.has(id);
  const withFiles = new Set(heldFiles.map(noteIdOf));
  const holds = (row: Item): boolean => {
    const body = row.properties["body"];
    return (
      (typeof body === "string" && body !== "") || withFiles.has(noteIdOf(row))
    );
  };
  const pairs = await pairsOf(context, view, heldNotes, holds);
  const named = new Set(
    [
      ...saved,
      ...heldNotes
        .filter((row) => locked.has(noteIdOf(row)) && holds(row))
        .map(noteIdOf),
      ...pairs.map(({ row }) => noteIdOf(row)),
    ].filter((id) => !open(id)),
  );
  const keeping = [...keptBefore].filter((id) => !open(id));
  const asked = [...new Set([...named, ...keeping])];
  const known =
    asked.length === 0
      ? new Set<string>()
      : await context.known(noteType.id, asked);
  const back = [...named].filter((id) => saved.has(id) && known.has(id));
  const restored =
    back.length === 0
      ? new Set<string>()
      : await context.restored(noteType.id, back);
  const kept = new Set([...keeping, ...restored].filter((id) => known.has(id)));
  const withdrawn = [...named].filter((id) => known.has(id) && !kept.has(id));
  context.state.set(lockedKey, withdrawn.length > 0 ? withdrawn : undefined);
  context.state.set(keptKey, kept.size > 0 ? [...kept] : undefined);
  const waiting = new Set([
    ...pairs
      .filter(
        ({ row }) => known.has(noteIdOf(row)) && !saved.has(noteIdOf(row)),
      )
      .map(({ note }) => note.id),
    ...[...withdrawn, ...kept].filter((id) => locked.has(id)),
  ]);
  return { withdrawn, kept, waiting };
}

async function pairsOf(
  context: Pick<RunContext<Settings>, "known">,
  view: View,
  heldNotes: readonly Item[],
  holds: (row: Item) => boolean,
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
    holds,
  );
}
