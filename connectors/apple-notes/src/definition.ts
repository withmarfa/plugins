import {
  checkAccountsSetting,
  checkBridgeEnv,
  connectBridge,
} from "@withmarfa/apple-bridge";
import {
  defineConnector,
  type Connector,
  type HeldRows,
  type Item,
  type RunContext,
} from "@withmarfa/connector";
import { readRevision, type Note } from "./library.js";
import {
  keepRecord,
  lockedOf,
  lockedWaiting,
  recordOf,
  type Locked,
} from "./locked.js";
import { newMemory, quietDue, type Memory } from "./memory.js";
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
  untitledNote,
  viewOf,
} from "./rows.js";
import { sessionFor } from "./session.js";
import { name, settings, type Settings } from "./settings.js";
import {
  carry,
  described,
  named,
  preflight,
  remake,
  resumed,
  unclaimed,
  type Writing,
} from "./write.js";

const source = "apple-notes";

async function archiveGone(
  { rows, waiting }: HeldRows,
  context: RunContext<Settings>,
  type: string,
  link: string,
  present: (row: Pick<Item, "properties">) => boolean,
): Promise<void> {
  const gone: string[] = [];
  for (const row of [...rows, ...waiting]) {
    const id = row.properties[link];
    if (typeof id === "string" && !present(row)) gone.push(id);
  }
  if (gone.length > 0) await context.archive(type, gone);
}

// An edit undone in Marfa is never sent again, so nothing else would end its wait.
async function forgetUndone(
  { inspect, log }: Pick<RunContext<Settings>, "inspect" | "log">,
  { unfinished }: Memory,
  notes: readonly Note[],
): Promise<void> {
  if (unfinished.size === 0) return;
  const { items } = await inspect(noteType.id, {
    links: [...unfinished.keys()],
  });
  for (const item of items) {
    const id = String(item.properties["note_id"]);
    const edit = unfinished.get(id);
    if (edit?.agreed !== (item.properties["body"] ?? "")) continue;
    unfinished.delete(id);
    const body = notes.find((one) => one.id === id)?.body;
    const at = typeof body === "string" ? resumed(edit, body) : undefined;
    // Notes can't tell of the last one sent where the note changed since.
    const isUnknown = at === undefined && edit.unsure;
    const landed = at?.landed ?? edit.landed + (isUnknown ? 1 : 0);
    if (landed > 0)
      log.condition(
        `undone-in-part:${item.id}`,
        `the edit of ${named(item)} was undone in Marfa, but ${described(edit.steps.slice(0, landed))} ${isUnknown ? "may already have" : "had already"} reached Notes, so the note keeps that. To take it out, delete it in Notes.`,
      );
  }
}

function uniqueRows(rows: readonly Item[]): Item[] {
  return [...new Map(rows.map((row) => [row.id, row])).values()];
}

function copyCondition(copy: Item): string {
  const title = copy.properties["title"];
  const named =
    typeof title === "string" && title !== "" ? title : untitledNote;
  return `"${named}" is a copy of a note that Notes didn't take a change to. Copy what you need into the note in Notes, then put the copy in the bin.`;
}

export function connectorWith(memory: Memory, now: () => number = Date.now) {
  const writing: Writing = { source, memory, now };
  return (): Connector<Settings> => {
    checkAccountsSetting(settings, name);
    return defineConnector({
      name,
      title: "Apple Notes",
      mark: "simple-icons:apple",
      maker: "WithMarfa",
      description:
        "Notes, folders and attachments from Apple Notes on a Mac, with notes kept in step both ways through the Apple bridge.",
      source,
      sourceName: "Apple Notes",
      sourceMark: "simple-icons:apple",
      readme: "connectors/apple-notes/README.md",
      types: [
        {
          name: "note",
          direction: "both",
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
          readOnly: [
            "folder_id",
            "folder",
            "account_id",
            "account_name",
            "apple_notes_created_at",
            "apple_notes_updated_at",
            "locked",
            "shared",
          ],
          derived: [
            "folder_id",
            "folder",
            "account_id",
            "account_name",
            "shared",
          ],
          revive: "delivered",
          agreedBase: true,
          conflictedCopy: { create: false, condition: copyCondition },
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
      onePlace: [inCollection],
      settings,
      carries: (env) => (env.apple_notes_read_only ? [] : [noteType.id]),
      checkEnv(env) {
        checkBridgeEnv(env);
      },
      async run(context) {
        const session = sessionFor(context);
        // Read again, so what a create or a restore earlier in the run made
        // is in the library the archives are worked out from.
        const library = await session.reread();
        const view = viewOf(library);
        const { hints } = context;
        const left = await unclaimed(context, library);
        await forgetUndone(context, memory, view.notes);
        // A note an edit from Marfa stopped part way in is read once the edit
        // finishes or is declined: read now, Notes' half-written text would
        // be the later change and replace the person's edit.
        const wanted = (type: string, id: string): boolean =>
          (type !== noteType.id ||
            (!left.notes.has(id) &&
              !left.made.has(id) &&
              !memory.unfinished.has(id))) &&
          (hints === undefined || hints.get(type)?.has(id) === true);
        const heldRows = new Map<string, Promise<HeldRows>>();
        const held = (type: string): Promise<HeldRows> => {
          const found = heldRows.get(type);
          if (found !== undefined) return found;
          const read = context.held(type);
          heldRows.set(type, read);
          return read;
        };
        const notes = view.notes.filter((one) => wanted(noteType.id, one.id));
        const unreadableBodies = bodyUnreadable(notes);
        // Read before the notes are written, so a note new to Marfa is told from one it held.
        const everyNote =
          hints === undefined
            ? await context.held(noteType.id, { state: "any" })
            : { rows: [], waiting: [] };
        const locked: Locked =
          hints === undefined
            ? await lockedOf(
                context,
                source,
                view,
                uniqueRows([
                  ...everyNote.rows,
                  ...(await held(noteType.id)).rows,
                ]),
                (await context.held(fileType.id, { state: "any" })).rows,
                left.made,
                recordOf(context.state),
              )
            : {
                purge: [],
                // A note Notes unlocked waits for the full read to move the row that stood for it.
                waiting: new Set([
                  ...(await lockedWaiting(context, source, notes)),
                  ...Object.keys(recordOf(context.state)?.pairs ?? {}),
                ]),
                standing: new Set<string>(),
                moved: new Map<string, string>(),
                record: undefined,
              };
        // Some of these are not handed over, such as those a run for named rows is not asked for.
        context.stillThere(folderType.id, view.folderById.keys());
        context.stillThere(noteType.id, [...view.noteIds, ...locked.standing]);
        context.stillThere(
          fileType.id,
          view.attachments.map((one) => one.id),
        );
        await context.upsert(
          folderType.id,
          view.folders
            .filter((one) => wanted(folderType.id, one.id))
            .map((one) => folderEntry(one, view)),
        );
        await context.upsert(
          noteType.id,
          notes
            .filter((one) => !locked.waiting.has(one.id))
            .map((one) => ({
              ...noteEntry(one, view),
              movedFrom: locked.moved.get(one.id),
            })),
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
          const notesHere = new Set([...present(view.notes), ...left.made]);
          const files = present(view.attachments);
          const lockedNotes = new Set(
            view.notes.filter((one) => one.locked).map((one) => one.id),
          );
          await archiveGone(
            await held(folderType.id),
            context,
            folderType.id,
            "folder_id",
            (row) => folders.has(String(row.properties["folder_id"])),
          );
          if (locked.purge.length > 0)
            await context.purge(noteType.id, locked.purge);
          await archiveGone(
            await held(noteType.id),
            context,
            noteType.id,
            "note_id",
            (row) => {
              const id = String(row.properties["note_id"]);
              return notesHere.has(id) || locked.standing.has(id);
            },
          );
          // The files of a purged note go with it. A locked note's files are not
          // listed: those Marfa holds stay, and none that waits may arrive.
          const { rows, waiting } = await held(fileType.id);
          const landed = new Set(
            rows.map((row) => String(row.properties["attachment_id"])),
          );
          await archiveGone(
            { rows, waiting },
            context,
            fileType.id,
            "attachment_id",
            (row) => {
              const id = String(row.properties["attachment_id"]);
              const note = String(row.properties["note_id"]);
              return (
                files.has(id) ||
                attachmentsUnreadable.has(note) ||
                (landed.has(id) &&
                  (lockedNotes.has(note) || locked.standing.has(note)))
              );
            },
          );
          memory.revision = library.revision;
          if (locked.record !== undefined)
            keepRecord(context.state, locked.record);
        }
      },
      async changed({ env, signal }) {
        if (quietDue(memory, now())) return true;
        const bridge = connectBridge({
          plugin: name,
          key: env.apple_bridge_key,
          signal,
        });
        return (await readRevision(bridge)) !== memory.revision;
      },
      onChange: (change, context) => carry(change, context, writing),
      remake: (change, context) => remake(change, context, writing),
      preflight,
    });
  };
}

export const connector = connectorWith(newMemory());
