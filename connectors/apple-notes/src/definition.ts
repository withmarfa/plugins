import {
  checkAccountsSetting,
  checkBridgeEnv,
  connectBridge,
} from "@withmarfa/apple-bridge";
import {
  defineConnector,
  type Connector,
  type Item,
  type RunContext,
} from "@withmarfa/connector";
import { readRevision } from "./library.js";
import { lockedAway, withoutText } from "./locked.js";
import { newMemory, type Memory } from "./memory.js";
import {
  attachedTo,
  bodyUnreadable,
  childOf,
  fileEntry,
  fileType,
  folderEntry,
  folderType,
  hasUnreadable,
  inCollection,
  noteEntry,
  noteType,
  references,
  viewOf,
} from "./rows.js";
import { Session } from "./session.js";
import { name, settings, type Settings } from "./settings.js";

const source = "apple-notes";

async function archiveGone(
  held: readonly Item[],
  context: RunContext<Settings>,
  type: string,
  link: string,
  present: (row: Item) => boolean,
): Promise<void> {
  const gone: string[] = [];
  for (const row of held) {
    const id = row.properties[link];
    if (typeof id === "string" && !present(row)) gone.push(id);
  }
  if (gone.length > 0) await context.archive(type, gone);
}

export function connectorWith(memory: Memory) {
  return (): Connector<Settings> => {
    checkAccountsSetting(settings, name);
    return defineConnector({
      name,
      title: "Apple Notes",
      mark: "simple-icons:apple",
      maker: "WithMarfa",
      description:
        "Notes, folders and attachments from Apple Notes on a Mac, read into Marfa through the Apple bridge.",
      source,
      sourceName: "Apple Notes",
      sourceMark: "simple-icons:apple",
      readme: "connectors/apple-notes/README.md",
      types: [
        {
          name: "note",
          direction: "in",
          type: noteType,
          fields: [
            "note_id",
            "title",
            "body",
            "folder_id",
            "folder",
            "account_id",
            "account_name",
            "apple_notes_created_at",
            "apple_notes_updated_at",
            "locked",
            "shared",
          ],
          tags: true,
          favorite: true,
          holdArchives: true,
        },
        {
          name: "folder",
          direction: "in",
          type: folderType,
          fields: [
            "folder_id",
            "title",
            "shared",
            "account_id",
            "account_name",
          ],
          holdArchives: true,
        },
        {
          name: "file",
          direction: "in",
          type: fileType,
          fields: [
            "attachment_id",
            "title",
            "note_id",
            "blob_ref",
            "mime_type",
          ],
          holdArchives: true,
        },
      ],
      connections: [
        {
          id: inCollection,
          label: "In collection",
          cardinality: "many-to-many",
          from_type_constraints: [noteType.id],
          to_type_constraints: [folderType.id],
        },
        {
          id: childOf,
          label: "Child of",
          cardinality: "many-to-one",
          cascade_on_delete: "cascade",
          from_type_constraints: [folderType.id],
          to_type_constraints: [folderType.id],
        },
        {
          id: references,
          label: "References",
          cardinality: "many-to-many",
          from_type_constraints: [noteType.id],
          to_type_constraints: [noteType.id],
        },
        {
          id: attachedTo,
          label: "Attached to",
          cardinality: "many-to-many",
          cascade_on_delete: "with-hosts",
          from_type_constraints: [fileType.id],
          to_type_constraints: [noteType.id],
        },
      ],
      settings,
      checkEnv(env) {
        checkBridgeEnv(env);
      },
      async run(context) {
        const session = new Session(context);
        const library = await session.read();
        const view = viewOf(library);
        const { hints } = context;
        const wanted = (type: string, id: string): boolean =>
          hints === undefined || hints.get(type)?.has(id) === true;
        const heldRows = new Map<string, Promise<Item[]>>();
        const held = (type: string): Promise<Item[]> => {
          const found = heldRows.get(type);
          if (found !== undefined) return found;
          const read = context.held(type);
          heldRows.set(type, read);
          return read;
        };
        const notes = view.notes.filter((one) => wanted(noteType.id, one.id));
        const unreadableBodies = bodyUnreadable(notes);
        const kept = new Map<string, string>();
        if (unreadableBodies.length > 0) {
          // An archived note that returns has no active row, and its body is
          // the one to keep.
          for (const row of await context.held(noteType.id, {
            state: "any",
          })) {
            const id = row.properties["note_id"];
            const body = row.properties["body"];
            if (typeof id === "string" && typeof body === "string")
              kept.set(id, body);
          }
        }
        // Read before the notes are written, so a note new to Marfa is told from one it held.
        const locked =
          hints === undefined
            ? await lockedAway(context, view, await held(noteType.id))
            : [];
        await context.upsert(
          folderType.id,
          view.folders
            .filter((one) => wanted(folderType.id, one.id))
            .map((one) => folderEntry(one, view)),
        );
        await context.upsert(
          noteType.id,
          notes.map((one) => noteEntry(one, view, kept.get(one.id))),
        );
        await context.upsert(
          fileType.id,
          view.attachments
            .filter((one) => wanted(fileType.id, one.id))
            .map((one) => fileEntry(one, session.bridge)),
        );
        if (unreadableBodies.length > 0)
          context.log.condition(
            "body-unreadable",
            `${String(unreadableBodies.length)} ${unreadableBodies.length === 1 ? "note has a body" : "notes have bodies"} that the Apple bridge could not read, so Marfa keeps the text it last held for ${unreadableBodies.length === 1 ? "it" : "them"}`,
          );
        const attachmentsUnreadable = new Set(
          view.notes
            .filter((one) => !one.locked && hasUnreadable(one, "attachments"))
            .map((one) => one.id),
        );
        if (attachmentsUnreadable.size > 0)
          context.log.condition(
            "attachments-unreadable",
            `${String(attachmentsUnreadable.size)} ${attachmentsUnreadable.size === 1 ? "note has an attachment" : "notes have attachments"} that the Apple bridge could not read, so Marfa keeps the files it already holds for ${attachmentsUnreadable.size === 1 ? "it" : "them"}`,
          );
        if (hints === undefined) {
          const present = (ids: readonly { id: string }[]) =>
            new Set(ids.map((one) => one.id));
          const folders = present(view.folders);
          const notesHere = present(view.notes);
          const files = present(view.attachments);
          await archiveGone(
            await held(folderType.id),
            context,
            folderType.id,
            "folder_id",
            (row) => folders.has(String(row.properties["folder_id"])),
          );
          await context.upsert(noteType.id, locked.map(withoutText));
          await archiveGone(
            await held(noteType.id),
            context,
            noteType.id,
            "note_id",
            (row) => notesHere.has(String(row.properties["note_id"])),
          );
          await archiveGone(
            await held(fileType.id),
            context,
            fileType.id,
            "attachment_id",
            (row) =>
              files.has(String(row.properties["attachment_id"])) ||
              attachmentsUnreadable.has(String(row.properties["note_id"])),
          );
          memory.revision = library.revision;
        }
      },
      async changed({ env, signal }) {
        const bridge = connectBridge({
          plugin: name,
          key: env.apple_bridge_key,
          port: env.apple_bridge_port,
          signal,
        });
        return (await readRevision(bridge)) !== memory.revision;
      },
    });
  };
}

export const connector = connectorWith(newMemory());
