import type { Item, RunContext, State } from "@withmarfa/connector";
import type { Note } from "./library.js";
import { noteType, titleOf, type View } from "./rows.js";
import type { Settings } from "./settings.js";

// A locked note leaves no unlocked text in Marfa: the connector's own row that
// held its text and files is purged, and the locked note comes in as a new row
// with its title only. Locking keeps the note's identifier, or gives it a new
// one: the unlocked note then vanishes from the library and a locked one with
// the same title appears in the same folder. Each full read pairs them and
// keeps the pair in the connector's state, whatever the run's writes did, so
// the row a person kept goes on standing for the locked note, and takes the
// note's identifier once Notes unlocks it.

export interface Locked {
  /** The notes whose rows Marfa purges. */
  readonly purge: readonly string[];
  /** The locked notes kept out of Marfa while another row stands for them. */
  readonly waiting: ReadonlySet<string>;
  /** The notes whose rows stand for a locked note, or move onto one Notes unlocked, kept with their files. */
  readonly standing: ReadonlySet<string>;
  /** Each note Notes unlocked, and the vanished note whose row now takes its identifier. */
  readonly moved: ReadonlyMap<string, string>;
  /** What the next full read starts from. */
  readonly record: LockedRecord | undefined;
}

/** What a full read kept of locked notes. */
export interface LockedRecord {
  /** The locked notes in the library, left out where too many to keep. */
  readonly seen?: readonly string[];
  /** Each locked note, and the vanished note whose row stands for it, kept once unlocked until the row takes its identifier. */
  readonly pairs: Readonly<Record<string, string>>;
  /** The vanished notes whose row was in the bin when Notes unlocked the note it stood for. */
  readonly binned?: readonly string[];
}

const recordKey = "locked";
// Past this, a library with very many locked notes keeps no list of them,
// and a note locked anew is archived as any vanished note is.
const seenBytes = 64 * 1024;

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((one) => typeof one === "string");

/** The record the last full read kept, or none before the first. */
export function recordOf(state: Pick<State, "get">): LockedRecord | undefined {
  const value = state.get(recordKey);
  if (typeof value !== "object" || value === null) return undefined;
  const { seen, pairs, binned } = value as Record<string, unknown>;
  if (
    (seen !== undefined && !strings(seen)) ||
    (binned !== undefined && !strings(binned)) ||
    typeof pairs !== "object" ||
    pairs === null ||
    !Object.values(pairs).every((one) => typeof one === "string")
  )
    return undefined;
  return {
    ...(seen !== undefined && { seen }),
    pairs: pairs as Record<string, string>,
    ...(binned !== undefined && { binned }),
  };
}

/** Keeps the record for the next full read, though a write of the run is refused. */
export function keepRecord(
  state: Pick<State, "setFromRead">,
  record: LockedRecord,
): void {
  state.setFromRead(recordKey, record);
}

const text = (row: Item, field: string): string | undefined => {
  const value = row.properties[field];
  return typeof value === "string" ? value : undefined;
};

const placeOf = (title: string, folder: string): string =>
  JSON.stringify([title, folder]);

// Where a row's note sat in Notes, which a note locked anew keeps.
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
 * What a full read does about locked notes, from the library, every row
 * Marfa holds of notes and files, and the record the last full read kept.
 *
 * A row this connector wrote, out of the bin, holding text or files of a note
 * now locked is purged. Every other row of a locked note stands for it as it
 * is, and the locked note's own row comes in only while no row stands for it.
 *
 * A vanished note's row stands only for a locked note new since the last
 * full read, so one that only shares its title is never taken for it.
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
  before: LockedRecord | undefined,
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

  const pairs: Record<string, string> = {};
  const moved = new Map<string, string>();
  // Kept while a row of the vanished note is held, so restoring it brings back no old note.
  const binned = new Set(
    (before?.binned ?? []).filter(
      (id) => rows.has(id) && !view.noteIds.has(id),
    ),
  );
  const stands = (lockedId: string, row: Item, id: string): void => {
    pairs[lockedId] = id;
    if (purgeable(row)) purge.add(id);
    standing.add(id);
    waiting.add(lockedId);
  };
  // A pair holds while the note stays locked and its row stands, whatever
  // either is called since, and moves the row onto the note once it unlocks.
  const inLibrary = new Map(view.notes.map((one) => [one.id, one]));
  for (const [lockedId, id] of Object.entries(before?.pairs ?? {})) {
    const note = inLibrary.get(lockedId);
    const row = rows.get(id)?.find(holds);
    if (
      note === undefined ||
      row === undefined ||
      rows.has(lockedId) ||
      view.noteIds.has(id)
    )
      continue;
    if (note.locked) stands(lockedId, row, id);
    else if (row.state === "trashed") binned.add(id);
    else {
      // Kept until the move lands, so a refused move is tried again.
      pairs[lockedId] = id;
      standing.add(id);
      moved.set(lockedId, id);
    }
  }

  const paired = new Set(Object.values(pairs));
  const vanished = notes.filter((row) => {
    const id = noteIdOf(row);
    return (
      id !== undefined &&
      !view.noteIds.has(id) &&
      !made.has(id) &&
      !paired.has(id) &&
      row.state !== "archived" &&
      holds(row)
    );
  });
  const seen = new Set(before?.seen);
  const appeared =
    before?.seen === undefined
      ? []
      : locked.filter((one) => !rows.has(one.id) && !seen.has(one.id));
  for (const { row, note } of pairsOf(vanished, appeared)) {
    const id = noteIdOf(row);
    if (id !== undefined) stands(note.id, row, id);
  }

  const ids = locked.map((one) => one.id);
  const kept = {
    pairs,
    ...(binned.size > 0 && { binned: [...binned] }),
  };
  return {
    purge: [...purge],
    waiting,
    standing,
    moved,
    record:
      JSON.stringify(ids).length > seenBytes ? kept : { seen: ids, ...kept },
  };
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
