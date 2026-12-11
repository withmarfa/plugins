import type { Bridge } from "@withmarfa/apple-bridge";
import type { Entry, TypeDefinition } from "@withmarfa/connector";
import type { Account, Attachment, Folder, Library, Note } from "./library.js";
import fileDefinition from "./apple.notes.file.json" with { type: "json" };
import folderDefinition from "./apple.notes.folder.json" with { type: "json" };
import noteDefinition from "./apple.notes.note.json" with { type: "json" };

export const noteType = noteDefinition as TypeDefinition;
export const folderType = folderDefinition as TypeDefinition;
export const fileType = fileDefinition as TypeDefinition;
export const inCollection = "in-collection";
export const childOf = "child-of";
export const references = "references";
export const attachedTo = "attached-to";

export const untitledNote = "Untitled note";

export const noteKey = (id: string): string => `note:${id}`;
export const folderKey = (id: string): string => `folder:${id}`;
export const fileKey = (id: string): string => `file:${id}`;

// What of the library a run reads: the folders of active accounts, and what they hold.
// The lookups an entry needs are built here once, so an entry costs the same
// in a library of ten thousand notes as in one of ten.
export interface View {
  readonly folders: readonly Folder[];
  readonly notes: readonly Note[];
  readonly attachments: readonly Attachment[];
  readonly accounts: ReadonlyMap<string, Account>;
  readonly folderById: ReadonlyMap<string, Folder>;
  readonly noteIds: ReadonlySet<string>;
}

export function viewOf(library: Library): View {
  const accounts = new Map(library.accounts.map((one) => [one.id, one]));
  const folders = library.folders.filter(
    (one) => one.account !== null && accounts.get(one.account)?.active === true,
  );
  const folderById = new Map(folders.map((one) => [one.id, one]));
  const notes = library.notes.filter((one) => folderById.has(one.folder));
  const noteIds = new Set(notes.map((one) => one.id));
  return {
    folders,
    notes,
    attachments: library.attachments.filter((one) => noteIds.has(one.note)),
    accounts,
    folderById,
    noteIds,
  };
}

export const hasUnreadable = (note: Note, part: string): boolean =>
  note.unreadable.includes(part);

export const bodyUnreadable = (notes: readonly Note[]): Note[] =>
  notes.filter((one) => !one.locked && hasUnreadable(one, "body"));

export const titleOf = (title: string): string =>
  title === "" ? untitledNote : title;

export interface Editability {
  readonly editable: boolean;
  readonly reason: string | null;
}

/** Whether Marfa may change the note in Notes, and if not, why. */
export function editabilityOf(
  note: Note,
  folder: Folder | undefined,
  account: Account | undefined,
): Editability {
  const no = (reason: string): Editability => ({ editable: false, reason });
  if (note.locked) return no("The note is locked in Notes.");
  if (note.shared) return no("The note is shared in Notes.");
  if (folder === undefined) return no("Notes no longer lists its folder.");
  if (folder.shared) return no("Its folder is shared in Notes.");
  if (account?.kind !== "icloud")
    return no("Marfa changes only notes in the iCloud account.");
  return { editable: true, reason: null };
}

// `kept` is the body Marfa holds for the note. A body the bridge could not
// read is that one, since an entry without a body clears it.
export function noteEntry(
  note: Note,
  view: View,
  kept: string | undefined,
): Entry {
  const body = note.locked
    ? null
    : hasUnreadable(note, "body")
      ? (kept ?? null)
      : note.body;
  const folder = view.folderById.get(note.folder);
  const account =
    note.account === null ? undefined : view.accounts.get(note.account);
  const { editable, reason } = editabilityOf(note, folder, account);
  return {
    source_id: noteKey(note.id),
    properties: {
      note_id: note.id,
      title: titleOf(note.title),
      body: body === "" ? null : body,
      folder_id: note.folder,
      folder: folder?.name ?? null,
      account_id: note.account,
      account_name: account?.name ?? null,
      apple_notes_created_at: note.created,
      apple_notes_updated_at: note.modified,
      locked: note.locked,
      shared: note.shared,
      editable,
      uneditable_reason: reason,
    },
    ...(note.created !== null && { occurred_at: note.created }),
    ...(note.modified !== null && { changed_at: note.modified }),
    tags: note.tags,
    favorite: note.pinned,
    connections: {
      [inCollection]: [{ type: folderType.id, id: note.folder }],
      [references]: note.links
        .filter((id) => id !== note.id && view.noteIds.has(id))
        .map((id) => ({ type: noteType.id, id })),
    },
  };
}

export function folderEntry(folder: Folder, view: View): Entry {
  const account =
    folder.account === null ? undefined : view.accounts.get(folder.account);
  const parent =
    folder.parent === null ? undefined : view.folderById.get(folder.parent);
  return {
    source_id: folderKey(folder.id),
    properties: {
      folder_id: folder.id,
      title: folder.name,
      shared: folder.shared,
      account_id: folder.account,
      account_name: account?.name ?? null,
    },
    connections: {
      [childOf]:
        parent === undefined ? [] : [{ type: folderType.id, id: parent.id }],
    },
  };
}

export function fileEntry(attachment: Attachment, bridge: Bridge): Entry {
  return {
    source_id: fileKey(attachment.id),
    properties: {
      attachment_id: attachment.id,
      title: attachment.name,
      note_id: attachment.note,
    },
    connections: {
      [attachedTo]: [{ type: noteType.id, id: attachment.note }],
    },
    file: {
      key: attachment.sha256,
      load: (signal) =>
        Promise.resolve({
          bytes: bridge.readFile(
            `/v1/notes/files/${attachment.id}`,
            { size: attachment.size, sha256: attachment.sha256 },
            { signal },
          ),
          mime_type: attachment.mimeType,
        }),
    },
  };
}
