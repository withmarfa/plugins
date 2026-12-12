import type { Item, RunContext, State } from "@withmarfa/connector";
import type { Note } from "./library.js";
import { noteType, titleOf, type View } from "./rows.js";
import type { Settings } from "./settings.js";

// A locked note leaves no unlocked text in Marfa: the connector's own row that
// held its text and files is purged, and the locked note comes in as a new row
// with its title only. Locking keeps the note's identifier, or gives it a new
// one: the unlocked note then vanishes from the library and a locked one with
// the same title appears in the same folder. Every run works this out afresh
// from what Notes and Marfa hold.

export interface Locked {
  /** The notes whose rows Marfa purges. */
  readonly purge: readonly string[];
  /** The locked notes kept out of Marfa while another row stands for them. */
  readonly waiting: ReadonlySet<string>;
  /** The notes whose rows stand for a locked note, kept with their files. */
  readonly standing: ReadonlySet<string>;
  /** The notes that vanished as Notes locked them under a new identifier. */
  readonly paired: ReadonlySet<string>;
}

const pairedKey = "locked_anew";

/** The notes the last scheduled run found Notes locked under a new identifier. */
export function pairedOf(state: State): ReadonlySet<string> {
  const kept = state.get(pairedKey);
  return new Set(
    Array.isArray(kept)
      ? kept.filter((one): one is string => typeof one === "string")
      : [],
  );
}

/** Keeps the notes a scheduled run paired, for the writes of the next run. */
export function keepPaired(state: State, paired: ReadonlySet<string>): void {
  const kept = pairedOf(state);
  if (kept.size === paired.size && [...paired].every((id) => kept.has(id)))
    return;
  state.set(pairedKey, [...paired].sort());
}

const text = (row: Item, field: string): string | undefined => {
  const value = row.properties[field];
  return typeof value === "string" ? value : undefined;
};

const placeOf = (title: string, folder: string): string =>
  JSON.stringify([title, folder]);

/** Where a row's note sat in Notes, which a note locked anew keeps. */
function placeOfRow(row: Item): string | undefined {
  const title = text(row, "title");
  const folder = text(row, "folder_id");
  return title === undefined || folder === undefined
    ? undefined
    : placeOf(title, folder);
}

const placeOfNote = (note: Note): string =>
  placeOf(titleOf(note.title), note.folder);

const noteIdOf = (row: Item): string | undefined => text(row, "note_id");

function byNote(rows: readonly Item[]): Map<string, Item[]> {
  const found = new Map<string, Item[]>();
  for (const row of rows) {
    const id = noteIdOf(row);
    if (id !== undefined) found.set(id, [...(found.get(id) ?? []), row]);
  }
  return found;
}

/**
 * The rows of notes that vanished, each paired with the new locked note that
 * stands for it. A pair needs the title and folder to match and to match no
 * other: two new locked notes for one vanished row, or two vanished rows for
 * one new locked note, leave the vanished rows to be archived as usual.
 */
function pairsOf(
  vanished: readonly Item[],
  appeared: readonly Note[],
): { row: Item; note: Note }[] {
  const lockedAt = new Map<string, Note[]>();
  for (const note of appeared) {
    const place = placeOfNote(note);
    lockedAt.set(place, [...(lockedAt.get(place) ?? []), note]);
  }
  const vanishedAt = new Map<string, number>();
  for (const row of vanished) {
    const place = placeOfRow(row);
    if (place !== undefined)
      vanishedAt.set(place, (vanishedAt.get(place) ?? 0) + 1);
  }
  const pairs: { row: Item; note: Note }[] = [];
  for (const row of vanished) {
    const place = placeOfRow(row);
    if (place === undefined || vanishedAt.get(place) !== 1) continue;
    const notes = lockedAt.get(place);
    if (notes?.length === 1 && notes[0] !== undefined)
      pairs.push({ row, note: notes[0] });
  }
  return pairs;
}

/**
 * What a run does about locked notes, from the library and every row Marfa
 * holds of notes and files.
 *
 * A row this connector wrote, out of the bin, that holds text or files of a
 * note now locked is purged; the kit leaves one whose state a person or
 * another app last moved. Every other row of a locked note, such as one in
 * the bin, one a person restored or one another source wrote, stands for it
 * as it is. The locked note's own row comes in only while no row stands for
 * it.
 *
 * `notes` are the note rows in every state, `files` the file rows, and `made`
 * the notes an unfinished create from Marfa may have made.
 */
export async function lockedOf(
  context: Pick<RunContext<Settings>, "inspect">,
  source: string,
  view: View,
  notes: readonly Item[],
  files: readonly Item[],
  made: ReadonlySet<string>,
): Promise<Locked> {
  const withFiles = new Set(
    files
      .filter((row) => row.state !== "trashed")
      .map((row) => text(row, "note_id")),
  );
  const holds = (row: Item): boolean => {
    const body = row.properties["body"];
    return (
      (typeof body === "string" && body !== "") || withFiles.has(noteIdOf(row))
    );
  };
  const purgeable = (row: Item): boolean =>
    row.source === source && row.state !== "trashed" && holds(row);
  const rows = byNote(notes);
  const locked = view.notes.filter((one) => one.locked);
  const unlisted = locked.filter((one) => !rows.has(one.id));
  if (unlisted.length > 0) {
    // The rows of another source out of the active tier are not listed.
    const found = await context.inspect(noteType.id, {
      links: unlisted.map((one) => one.id),
    });
    for (const [id, more] of byNote(found.items)) rows.set(id, more);
  }

  const purge = new Set<string>();
  const waiting = new Set<string>();
  const standing = new Set<string>();
  for (const note of locked) {
    const under = rows.get(note.id) ?? [];
    if (under.some(purgeable)) purge.add(note.id);
    if (
      under.some(
        (row) => row.source !== source || row.state === "trashed" || holds(row),
      )
    ) {
      waiting.add(note.id);
      standing.add(note.id);
    }
  }

  const vanished = notes.filter((row) => {
    const id = noteIdOf(row);
    return (
      id !== undefined &&
      !view.noteIds.has(id) &&
      !made.has(id) &&
      row.state !== "archived" &&
      holds(row)
    );
  });
  const appeared = locked.filter((one) => !rows.has(one.id));
  const paired = new Set<string>();
  for (const { row, note } of pairsOf(vanished, appeared)) {
    const id = noteIdOf(row);
    if (id === undefined) continue;
    if (purgeable(row)) purge.add(id);
    standing.add(id);
    paired.add(id);
    waiting.add(note.id);
  }
  return { purge: [...purge], waiting, standing, paired };
}

/**
 * The locked notes of a run for what deliveries named that stay out of
 * Marfa: every one but those whose only row is this connector's own row of
 * the locked note. The scheduled run decides the rest.
 */
export async function lockedWaiting(
  context: Pick<RunContext<Settings>, "inspect">,
  source: string,
  notes: readonly Note[],
): Promise<ReadonlySet<string>> {
  const locked = notes.filter((one) => one.locked);
  if (locked.length === 0) return new Set();
  const rows = byNote(
    (
      await context.inspect(noteType.id, {
        links: locked.map((one) => one.id),
      })
    ).items,
  );
  return new Set(
    locked
      .filter((note) => {
        const under = rows.get(note.id) ?? [];
        return (
          under.length === 0 ||
          under.some(
            (row) =>
              row.source !== source ||
              row.state === "trashed" ||
              row.properties["locked"] !== true,
          )
        );
      })
      .map((one) => one.id),
  );
}
