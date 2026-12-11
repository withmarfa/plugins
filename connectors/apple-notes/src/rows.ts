import type { Bridge } from "@withmarfa/apple-bridge";
import type { Entry, TypeDefinition } from "@withmarfa/connector";
import type { Attachment, Folder, Library, Note } from "./library.js";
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
export interface View {
  readonly folders: readonly Folder[];
  readonly notes: readonly Note[];
  readonly attachments: readonly Attachment[];
}

export function viewOf(library: Library): View {
  const active = new Set(
    library.accounts.filter((one) => one.active).map((one) => one.id),
  );
  const folders = library.folders.filter(
    (one) => one.account !== null && active.has(one.account),
  );
  const held = new Set(folders.map((one) => one.id));
  const notes = library.notes.filter((one) => held.has(one.folder));
  const present = new Set(notes.map((one) => one.id));
  return {
    folders,
    notes,
    attachments: library.attachments.filter((one) => present.has(one.note)),
  };
}

export const hasUnreadable = (note: Note, part: string): boolean =>
  note.unreadable.includes(part);

export const bodyUnreadable = (notes: readonly Note[]): Note[] =>
  notes.filter((one) => !one.locked && hasUnreadable(one, "body"));

// `kept` is the body Marfa holds for the note. A body the bridge could not
// read is that one, since an entry without a body clears it.
export function noteEntry(
  note: Note,
  library: Library,
  view: View,
  kept: string | undefined,
): Entry {
  const folder = library.folders.find((one) => one.id === note.folder);
  const account = library.accounts.find((one) => one.id === note.account);
  const present = new Set(view.notes.map((one) => one.id));
  const body = note.locked
    ? null
    : hasUnreadable(note, "body")
      ? (kept ?? null)
      : note.body;
  return {
    source_id: noteKey(note.id),
    properties: {
      note_id: note.id,
      title: note.title === "" ? untitledNote : note.title,
      body: body === "" ? null : body,
      folder_id: note.folder,
      folder: folder?.name ?? null,
      account_id: note.account,
      account_name: account?.name ?? null,
      started_at: note.created,
      edited_at: note.modified,
      locked: note.locked,
      shared: note.shared,
    },
    ...(note.created !== null && { occurred_at: note.created }),
    ...(note.modified !== null && { changed_at: note.modified }),
    tags: note.tags,
    favorite: note.pinned,
    connections: {
      [inCollection]: [{ type: folderType.id, id: note.folder }],
      [references]: note.links
        .filter((id) => id !== note.id && present.has(id))
        .map((id) => ({ type: noteType.id, id })),
    },
  };
}

export function folderEntry(
  folder: Folder,
  library: Library,
  view: View,
): Entry {
  const account = library.accounts.find((one) => one.id === folder.account);
  const parent = view.folders.find((one) => one.id === folder.parent);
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
