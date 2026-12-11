import {
  AccountsChanged,
  BridgeConflict,
  BridgeNotFound,
  BridgeOutcomeUnknown,
  BridgeRefused,
  BridgeRejected,
  BridgeUnavailable,
  BridgeUnreachable,
  NotTheBridge,
} from "@withmarfa/apple-bridge";
import {
  Declined,
  LinkTaken,
  Refused,
  Unreachable,
  type Change,
  type Entry,
  type Item,
  type JsonValue,
  type OutboundIntent,
  type PreflightContext,
  type RunContext,
  type WatchContext,
} from "@withmarfa/connector";
import { answerOf, bodyHash, uuidFor } from "./answers.js";
import {
  characters,
  createdText,
  sameBody,
  sameWords,
  stepsFrom,
  textProblem,
  type Step,
} from "./diff.js";
import type { Folder, Library, Note } from "./library.js";
import { offer, settled, type Memory } from "./memory.js";
import {
  editabilityOf,
  inCollection,
  noteEntry,
  titleOf,
  untitledNote,
} from "./rows.js";
import { sessionFor, type Session } from "./session.js";
import type { Settings } from "./settings.js";

export type WriteContext = WatchContext<Settings>;

export interface Writing {
  readonly source: string;
  readonly memory: Memory;
  readonly now: () => number;
}

/**
 * How long a row stays still before its new text goes to Notes. Marfa saves
 * as the person types, and Notes takes text only at a note's start and end,
 * so a half-typed line would be written there, or declined, before the person
 * finished it.
 */
export const quietMs = 2 * 60_000;

// How long the bridge answers each of these, with nothing written: a write
// through the shortcut to a note under 5 seconds old, and any write in the
// 30 seconds after Notes opens. The run after waits it out.
const waitFor: Readonly<Record<string, number>> = {
  note_settling: 6_000,
  notes_starting: 31_000,
};

// Tags Marfa keeps for itself, never sent to Notes.
const ownTags = new Set(["favorite", "conflicted-copy"]);
const tagPattern = /^(?=.*\p{L})[\p{L}\p{N}_-]{1,64}$/u;
// What a title can't hold when Notes renders the note's text as Markdown.
const markdownTitle = /[\\`|*_[\]<>#~&]/u;
const longestTitle = 200;

// The bridge's refusals of a value a create sends, which a different value
// may pass.
const valueCodes = new Set([
  "invalid_request",
  "invalid_title",
  "invalid_text",
  "invalid_item",
  "invalid_tag",
  "title_not_unique",
  "title_too_common",
  "folder_name_not_unique",
]);

function textOf(item: Item, key: string): string | undefined {
  const value = item.properties[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function named(item: Item): string {
  return `"${textOf(item, "title") ?? item.id}"`;
}

function linkOf(item: Item): string | undefined {
  return textOf(item, "note_id");
}

// Whether the row is under the connector's source, so the values it derived there are its own; an owner's item holds none.
function own(item: Item, writing: Writing): boolean {
  return item.source === writing.source;
}

function decline(item: Item, reason: string, keepCopy = true): Declined {
  return new Declined(
    `Marfa doesn't change ${named(item)} in Notes: ${reason}`,
    {
      keepCopy,
    },
  );
}

function answerFor(error: unknown, item: Item, creating: boolean): unknown {
  if (
    error instanceof BridgeRefused ||
    error instanceof AccountsChanged ||
    error instanceof NotTheBridge ||
    error instanceof BridgeUnreachable ||
    error instanceof Declined ||
    error instanceof Refused ||
    error instanceof Unreachable
  )
    return error;
  if (error instanceof LinkTaken) return new Refused(error.message);
  if (error instanceof BridgeConflict)
    return new Unreachable(
      `${named(item)} changed in Notes since it was read, so the next run reads it again`,
    );
  if (error instanceof BridgeOutcomeUnknown)
    return new Unreachable(
      `The Apple bridge didn't say whether it changed ${named(item)}, so the next run reads Notes and sends what is missing`,
    );
  if (error instanceof BridgeNotFound)
    return new Unreachable(
      `Notes no longer holds ${named(item)}, so the next read archives it`,
    );
  if (error instanceof BridgeUnavailable)
    return new Unreachable(error.message, {
      scope: `apple-bridge-${error.reason}`,
    });
  if (error instanceof BridgeRejected) {
    if (creating)
      return valueCodes.has(error.code)
        ? new Refused(`Notes can't make ${named(item)}: ${error.message}`)
        : new Declined(`Notes doesn't make ${named(item)}: ${error.message}`);
    return error.code === "invalid_request"
      ? new Refused(error.message)
      : decline(item, error.message);
  }
  return error;
}

type Work<T> = (session: Session) => Promise<T>;

async function guarded<T>(
  change: Change,
  context: WriteContext,
  writing: Writing,
  creating: boolean,
  work: Work<T>,
): Promise<T> {
  const { item } = change;
  const session = sessionFor(context, writing.memory);
  try {
    const done = await work(session);
    settled(writing.memory, item.id);
    return done;
  } catch (error) {
    const wait =
      error instanceof BridgeUnavailable ? waitFor[error.reason] : undefined;
    if (wait !== undefined)
      writing.memory.quiet.set(item.id, writing.now() + wait);
    const answer = answerFor(error, item, creating);
    if (answer instanceof Declined || answer instanceof Refused)
      settled(writing.memory, item.id);
    throw answer;
  }
}

// Holds a create or a change of the text until the row has been still for
// `quietMs`, and asks for a run once it has.
function waitQuiet(item: Item, writing: Writing): void {
  const changedAt = Date.parse(item.updated_at);
  if (!Number.isFinite(changedAt)) return;
  const ready = changedAt + quietMs;
  if (writing.now() >= ready) return;
  writing.memory.quiet.set(item.id, ready);
  throw new Unreachable(
    `Marfa writes a note's text to Notes once it has been left alone for ${String(quietMs / 60_000)} minutes`,
    { scope: "apple-notes-quiet" },
  );
}

export function carry(
  change: Change,
  context: WriteContext,
  writing: Writing,
): Promise<Entry | undefined> {
  const creating =
    linkOf(change.item) === undefined &&
    change.kind !== "trashed" &&
    change.kind !== "purged";
  return guarded(change, context, writing, creating, (session) =>
    carried(change, context, session, writing),
  );
}

export function remake(
  change: Change,
  context: WriteContext,
  writing: Writing,
): Promise<boolean> {
  return guarded(change, context, writing, false, (session) =>
    remade(change, context, session, writing),
  );
}

async function carried(
  change: Change,
  context: WriteContext,
  session: Session,
  writing: Writing,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  const deleting = kind === "trashed" || kind === "purged";
  const held = context.outbound.get(item.id);
  if (held !== undefined) {
    if (held.acknowledged) return undefined;
    return deleting
      ? overtaken(held, context, session)
      : (await settle(held, context, session)).entry;
  }
  const link = linkOf(item);
  if (link === undefined) {
    // Every create is journaled first, so a trash with nothing held has nothing to delete.
    if (deleting) return undefined;
    return (await createNote(change, context, session, writing)).entry;
  }
  return deleting
    ? deleteNote(change, link, session, writing)
    : changeNote(change, link, context, session, writing);
}

interface Making {
  readonly op: "create";
  readonly body: Record<string, JsonValue>;
  readonly tags: readonly string[];
  readonly pinned: boolean;
  // What the bridge says Notes holds for it, while it isn't finished.
  readonly id?: string;
}

interface Undoing {
  readonly op: "delete";
  readonly id: string;
}

type Kept = Making | Undoing;

function keptOf(value: JsonValue): Kept | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const { op, body, tags, pinned, id } = value as Readonly<
    Record<string, JsonValue>
  >;
  if (
    op === "create" &&
    typeof body === "object" &&
    body !== null &&
    !Array.isArray(body) &&
    typeof (body as Readonly<Record<string, JsonValue>>)["request"] === "string"
  )
    return {
      op,
      body: body as Record<string, JsonValue>,
      tags: Array.isArray(tags)
        ? tags.filter((one) => typeof one === "string")
        : [],
      pinned: pinned === true,
      ...(typeof id === "string" && { id }),
    };
  if (op === "delete" && typeof id === "string") return { op, id };
  return undefined;
}

function unknownWrite(item: Item): Refused {
  return new Refused(
    `The write kept for ${named(item)} is not one this connector makes`,
  );
}

// What the run's read leaves for the outbound journal: what an unanswered
// create may have made, which would read in as a twin, and what a kept delete
// is about to take. `made` is what an unfinished create linked: reading it in
// takes off the row what is yet to be written, and unlisted is not gone.
export async function unclaimed(
  context: Pick<RunContext<Settings>, "pendingOutbound" | "known">,
  library: Library,
): Promise<{ notes: Set<string>; made: Set<string> }> {
  const notes = new Set<string>();
  const made = new Set<string>();
  const folders = new Map(library.folders.map((one) => [one.id, one]));
  for (const held of context.pendingOutbound()) {
    if (held.acknowledged || held.requestNotApplied === true) continue;
    const kept = keptOf(held.request);
    if (kept === undefined) continue;
    if (kept.op === "delete") {
      notes.add(kept.id);
      continue;
    }
    if (kept.id !== undefined) {
      made.add(kept.id);
      continue;
    }
    const { body } = kept;
    const folderName =
      typeof body["folder"] === "string"
        ? folders.get(body["folder"])?.name
        : undefined;
    for (const note of library.notes)
      if (
        note.title === body["title"] &&
        folders.get(note.folder)?.name === folderName
      )
        notes.add(note.id);
  }
  // One already linked to a row is that row's, whatever its title.
  if (notes.size > 0)
    for (const id of await context.known("apple.notes.note", [...notes]))
      notes.delete(id);
  return { notes, made };
}

async function entryFor(
  note: Note,
  session: Session,
  body?: string,
): Promise<Entry> {
  await session.library();
  const entry = noteEntry(note, session.view(), undefined);
  if (body === undefined) return entry;
  // The person's text, so the next read, which brings Notes' own rendering
  // of it, is a change and reaches the row.
  return { ...entry, properties: { ...entry.properties, body } };
}

function sendableTags(tags: readonly string[] | undefined): string[] {
  return (tags ?? []).filter((tag) => !ownTags.has(tag));
}

function badTag(tags: readonly string[]): string | undefined {
  return tags.find((tag) => !tagPattern.test(tag));
}

function writableFolder(folder: Folder, session: Session): string | undefined {
  if (folder.shared) return "the folder is shared in Notes.";
  if (session.account(folder.account)?.kind !== "icloud")
    return "Marfa writes only to folders in the iCloud account.";
  return undefined;
}

// The folder Notes makes a new note in: iCloud's default folder, or its
// top-level folder named Notes.
function defaultFolder(session: Session): Folder | undefined {
  const inCloud = session
    .allFolders()
    .filter(
      (one) =>
        session.account(one.account)?.kind === "icloud" &&
        session.account(one.account)?.active === true,
    );
  return (
    inCloud.find((one) => one.id.startsWith("DefaultFolder")) ??
    inCloud.find((one) => one.parent === null && one.name === "Notes")
  );
}

function folderLinks(items: readonly Item[] | undefined): string[] {
  const links: string[] = [];
  for (const one of items ?? []) {
    const link = one.properties["folder_id"];
    if (typeof link === "string" && link !== "") links.push(link);
  }
  return links;
}

// The folder a note ends in after the change's moves: one, since Notes holds a note in one folder.
function movedTo(
  change: Change,
  current: string | undefined,
  context: WriteContext,
): string | undefined {
  const moves = change.connections?.[inCollection];
  const added = folderLinks(moves?.added);
  const removed = new Set(folderLinks(moves?.removed));
  const kept = current !== undefined && !removed.has(current) ? [current] : [];
  const all = [...new Set([...added, ...kept])];
  if (all.length > 1)
    context.log.condition(
      `apple-notes-one-folder:${change.item.id}`,
      `A note is in one folder in Notes, so ${named(change.item)} stays in one of its folders and the others are taken back`,
    );
  return all[0] ?? current;
}

async function createNote(
  change: Change,
  context: WriteContext,
  session: Session,
  writing: Writing,
): Promise<Settled> {
  const { item } = change;
  waitQuiet(item, writing);
  await session.library();
  const title = (textOf(item, "title") ?? "").trim();
  if (title === "" || title === untitledNote)
    throw new Refused(
      `Notes needs a title to make a note, so ${named(item)} isn't made. Give it a title in Marfa.`,
    );
  if (characters(title) > longestTitle || /[\r\n]/u.test(title))
    throw new Refused(
      `Notes takes a title of one line of at most ${String(longestTitle)} characters, so ${named(item)} isn't made`,
    );
  const body = item.properties["body"];
  const text = typeof body === "string" ? createdText(body) : "";
  const problem = text === "" ? undefined : textProblem(text);
  if (problem !== undefined)
    throw new Refused(`Notes can't make ${named(item)}: ${problem}`);
  let format = "markdown";
  if (markdownTitle.test(title)) {
    if (text !== "")
      throw new Refused(
        `Notes makes the title of a note with text a heading, which can't hold \\ \` | * _ [ ] < > # ~ or &, so ${named(item)} isn't made`,
      );
    format = "text";
  }
  const tags = sendableTags(change.tags?.added);
  const bad = badTag(tags);
  if (bad !== undefined)
    throw new Refused(
      `Notes can't hold the tag "${bad}" on ${named(item)}: a tag in Notes is 1 to 64 letters, digits, - and _, with at least one letter`,
    );
  const wanted = movedTo(change, undefined, context);
  const folder =
    wanted === undefined ? defaultFolder(session) : session.folder(wanted);
  if (folder === undefined)
    throw new Refused(
      wanted === undefined
        ? `Notes has no default folder in the iCloud account, so ${named(item)} isn't made`
        : `Notes no longer has the folder ${named(item)} is in, so it isn't made`,
    );
  const unwritable = writableFolder(folder, session);
  if (unwritable !== undefined)
    throw new Refused(`Notes can't make ${named(item)} there: ${unwritable}`);
  const request = uuidFor(
    item.id,
    "create",
    ...(change.attempted === undefined ? [] : [change.attempted]),
    ...(change.refused === undefined ? [] : [change.refused]),
  );
  const making: Making = {
    op: "create",
    body: {
      request,
      folder: folder.id,
      title,
      format,
      ...(text !== "" && { text }),
    },
    tags,
    pinned: change.favorite === true,
  };
  const held = await context.outbound.save(change, {
    request: { ...making },
    baseline: null,
  });
  return settle(held, context, session);
}

interface Settled {
  readonly entry: Entry | undefined;
  // Whether Notes holds what the create made: `false` when it was made and deleted since.
  readonly held: boolean;
}

// Sends a kept create, which the bridge makes once for its `request`, links
// the row, adds its tags and pin, and answers what Notes holds.
async function settle(
  held: OutboundIntent,
  context: WriteContext,
  session: Session,
): Promise<Settled> {
  const { item } = held.change;
  const kept = keptOf(held.request);
  if (kept?.op !== "create") throw unknownWrite(item);
  let sent: unknown;
  try {
    sent = await session.bridge.send("/v1/notes/notes", kept.body);
  } catch (error) {
    // The same `request` finds what the bridge named, and finishes it.
    if (error instanceof BridgeOutcomeUnknown && error.id !== undefined) {
      if (kept.id !== error.id)
        await context.outbound.advance(item.id, held.token, {
          request: { ...kept, id: error.id },
          baseline: null,
        });
      await context.setLink(item, error.id);
    }
    throw error;
  }
  const answer = answerOf(sent);
  if (answer.id === undefined)
    throw new Unreachable(
      `The Apple bridge made ${named(item)} without naming it, so the next run asks again`,
    );
  session.took(answer.note);
  await context.setLink(item, answer.id);
  if (answer.made === "deleted") {
    await context.outbound.acknowledge(item.id, held.token);
    return { entry: undefined, held: false };
  }
  let note = answer.note ?? session.note(answer.id);
  if (note === undefined)
    throw new Unreachable(
      `Notes doesn't show ${named(item)} yet, so the next run asks again`,
    );
  // Each is a no-op once Notes holds it, so a retry finishes what is missing.
  for (const tag of kept.tags)
    note = await sendTo(note, "tags", { add: tag }, item, session);
  if (kept.pinned && !note.pinned)
    note = await sendTo(note, "pin", { pinned: true }, item, session);
  const body = item.properties["body"];
  const entry = await entryFor(
    note,
    session,
    typeof body === "string" ? body : undefined,
  );
  await context.outbound.acknowledge(item.id, held.token, entry);
  return { entry, held: true };
}

// One write to a note through the shortcut or a script, with the `etag` the
// note was last read or answered with.
async function sendTo(
  note: Note,
  route: string,
  fields: Readonly<Record<string, JsonValue>>,
  item: Item,
  session: Session,
): Promise<Note> {
  const body = {
    request: uuidFor(item.id, route, note.etag, JSON.stringify(fields)),
    etag: note.etag,
    ...fields,
  };
  const answer = answerOf(
    await session.bridge.send(`/v1/notes/notes/${note.id}/${route}`, body),
  );
  session.took(answer.note);
  return answer.note ?? note;
}

function checkEditable(
  item: Item,
  note: Note,
  session: Session,
  writing: Writing,
): void {
  const { editable, reason } = editabilityOf(
    note,
    session.folder(note.folder),
    session.account(note.account),
  );
  if (!editable) throw decline(item, reason ?? "Notes keeps it read only.");
  if (own(item, writing) && item.properties["editable"] === false)
    throw decline(
      item,
      textOf(item, "uneditable_reason") ?? "Notes keeps it read only.",
    );
}

interface BodyPlan {
  readonly wanted: string;
  readonly steps: readonly Step[];
  // The body the steps were read against, hashed.
  readonly from: string;
}

function planBody(item: Item, note: Note, writing: Writing): BodyPlan {
  const { memory } = writing;
  const value = item.properties["body"];
  const wanted = typeof value === "string" ? value : "";
  if (note.body === null)
    throw decline(item, "Notes' text of it can't be read on this Mac.");
  const from = bodyHash(note.body);
  const first = offer(memory, item.id);
  // Notes renders what a write adds in its own way, so after a write with no
  // answer the words, not the text, say whether it landed.
  const unsure = memory.unsure.delete(note.id);
  if (sameBody(note.body, wanted) || (unsure && sameWords(note.body, wanted)))
    return { wanted, steps: [], from };
  if ((memory.moved.get(note.id) ?? 0) >= first)
    throw decline(
      item,
      "the note changed in Notes while it was being edited in Marfa.",
    );
  waitQuiet(item, writing);
  const reading = stepsFrom(note.body, wanted);
  if ("declined" in reading)
    throw decline(
      item,
      `Notes takes new text only at the start or end of a note, or as a new checklist item after its last one, and ${reading.declined}.`,
    );
  return { wanted, steps: reading.steps, from };
}

async function changeNote(
  change: Change,
  link: string,
  context: WriteContext,
  session: Session,
  writing: Writing,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  await session.library();
  const found = session.note(link);
  if (found === undefined)
    throw new Unreachable(
      `Notes no longer holds ${named(item)}, so the next read archives it`,
    );
  if (
    kind === "archived" &&
    change.changed.size === 0 &&
    change.tags === undefined &&
    change.favorite === undefined &&
    change.connections === undefined
  )
    return undefined;
  checkEditable(item, found, session, writing);
  if (change.changed.has("title")) {
    const title = textOf(item, "title") ?? "";
    if (title.trim() !== titleOf(found.title)) {
      // One copy once the person stops typing, not one for each pause.
      waitQuiet(item, writing);
      throw decline(
        item,
        "Notes takes no change to a note's title, its first line. Change it in Notes.",
      );
    }
  }
  const plan = change.changed.has("body")
    ? planBody(item, found, writing)
    : undefined;

  let add: string[] = [];
  let remove: string[] = [];
  if (change.tags !== undefined) {
    const held = new Set(found.tags.map((tag) => tag.toLowerCase()));
    add = sendableTags(change.tags.added).filter(
      (tag) => !held.has(tag.toLowerCase()),
    );
    remove = sendableTags(change.tags.removed).filter((tag) =>
      held.has(tag.toLowerCase()),
    );
    const bad = badTag(add);
    if (bad !== undefined)
      throw new Refused(
        `Notes can't hold the tag "${bad}" on ${named(item)}: a tag in Notes is 1 to 64 letters, digits, - and _, with at least one letter`,
      );
  }
  const pin =
    change.favorite !== undefined && change.favorite !== found.pinned
      ? change.favorite
      : undefined;
  let folder: Folder | undefined;
  if (change.connections?.[inCollection] !== undefined) {
    const target = movedTo(change, found.folder, context);
    if (target !== undefined && target !== found.folder) {
      folder = session.folder(target);
      if (folder === undefined)
        throw decline(
          item,
          "Notes no longer has the folder it was moved to.",
          false,
        );
      const unwritable = writableFolder(folder, session);
      if (unwritable !== undefined) throw decline(item, unwritable, false);
      if (folder.account !== found.account)
        throw decline(
          item,
          "Notes moves a note only between folders of its own account.",
          false,
        );
    }
  }

  const { memory } = writing;
  let note = found;
  const steps = plan?.steps ?? [];
  if (steps.length > 0) memory.unsure.add(link);
  for (const step of steps) {
    const [route, fields]: [string, Record<string, JsonValue>] =
      step.kind === "checklist"
        ? ["checklist", { item: step.item }]
        : [step.kind, { text: step.text, format: "markdown" }];
    note = await retried(note, route, fields, item, session, plan);
  }
  memory.unsure.delete(link);
  for (const tag of add)
    note = await retried(note, "tags", { add: tag }, item, session);
  for (const tag of remove)
    note = await retried(note, "tags", { remove: tag }, item, session);
  if (pin !== undefined)
    note = await retried(note, "pin", { pinned: pin }, item, session);
  if (folder !== undefined)
    note = await retried(note, "move", { folder: folder.id }, item, session);
  return entryFor(note, session, plan?.wanted);
}

// A write that meets a note changed since it was read is sent once more on
// the note as Notes now holds it, unless the text it adds to changed.
async function retried(
  note: Note,
  route: string,
  fields: Readonly<Record<string, JsonValue>>,
  item: Item,
  session: Session,
  plan?: BodyPlan,
): Promise<Note> {
  try {
    return await sendTo(note, route, fields, item, session);
  } catch (error) {
    if (!(error instanceof BridgeConflict)) throw error;
  }
  await session.reread();
  const fresh = session.note(note.id);
  if (fresh === undefined)
    throw new Unreachable(
      `Notes no longer holds ${named(item)}, so the next read archives it`,
    );
  if (plan !== undefined && bodyHash(fresh.body) !== bodyHash(note.body))
    throw decline(
      item,
      "the note changed in Notes while Marfa was writing to it.",
    );
  return sendTo(fresh, route, fields, item, session);
}

async function deleteNote(
  change: Change,
  link: string,
  session: Session,
  writing: Writing,
): Promise<undefined> {
  const { item } = change;
  await session.library();
  const current = session.note(link);
  if (current === undefined) return undefined;
  // The kit doesn't say whether the trash reached Notes, and a run that fails
  // keeps no state, so a live note may be one brought back on the phone,
  // which a purge must not delete.
  if (change.kind === "purged") throw stillInNotes(item);
  checkEditable(item, current, session, writing);
  try {
    await session.bridge.send(`/v1/notes/notes/${link}/delete`, {
      request: uuidFor(item.id, "delete", current.etag),
      etag: current.etag,
    });
  } catch (error) {
    // Notes holds no trace of it, so nothing is left to delete.
    if (!(error instanceof BridgeNotFound)) throw error;
  }
  session.drop(link);
  return undefined;
}

function stillInNotes(item: Item): Declined {
  return decline(
    item,
    "it is still in Notes, so it stays there. Delete it in Notes if you no longer want it.",
    false,
  );
}

async function overtaken(
  held: OutboundIntent,
  context: WriteContext,
  session: Session,
): Promise<undefined> {
  const { item } = held.change;
  const kept = keptOf(held.request);
  if (kept === undefined) throw unknownWrite(item);
  let undoing: Undoing | undefined;
  let token = held.token;
  if (kept.op === "delete") {
    // An earlier run may have sent this delete and lost its answer, so a live
    // note may be one brought back on the phone, as in `deleteNote`: a trash
    // replayed here is declined as a purge is.
    await session.library();
    if (session.note(kept.id) !== undefined) throw stillInNotes(item);
    undoing = kept;
  } else {
    const answer = answerOf(
      await session.bridge.send("/v1/notes/notes", kept.body),
    );
    session.took(answer.note);
    if (answer.id !== undefined && answer.made !== "deleted") {
      undoing = { op: "delete", id: answer.id };
      token = (
        await context.outbound.advance(item.id, token, {
          request: { ...undoing },
          baseline: null,
        })
      ).token;
    }
  }
  if (undoing !== undefined) {
    await session.library();
    const etag = session.note(undoing.id)?.etag;
    if (etag !== undefined) {
      try {
        await session.bridge.send(`/v1/notes/notes/${undoing.id}/delete`, {
          request: uuidFor(item.id, "undo", undoing.id),
          etag,
        });
      } catch (error) {
        if (!(error instanceof BridgeNotFound)) throw error;
      }
      session.drop(undoing.id);
    }
  }
  await context.outbound.acknowledge(item.id, token);
  return undefined;
}

// A restored row comes back as the same note: nothing is made while Notes
// holds it, and a note in Recently Deleted is restored by its id. A note
// Notes no longer holds is never made again from the row, which holds only
// its text.
async function remade(
  change: Change,
  context: WriteContext,
  session: Session,
  writing: Writing,
): Promise<boolean> {
  const { item } = change;
  const held = context.outbound.get(item.id);
  if (held !== undefined) {
    if (held.acknowledged) return true;
    return (await settle(held, context, session)).held;
  }
  const link = linkOf(item);
  if (link === undefined) return false;
  await session.library();
  if (session.note(link) !== undefined) return false;
  const into = movedTo(change, undefined, context);
  const was = own(item, writing) ? textOf(item, "folder_id") : undefined;
  const wanted = [into, was]
    .map((one) => (one === undefined ? undefined : session.folder(one)))
    .find((one) => one !== undefined);
  const folder = wanted ?? defaultFolder(session);
  if (folder === undefined)
    throw new Unreachable(
      `Notes has no default folder in the iCloud account, so ${named(item)} waits to be restored`,
    );
  const unwritable = writableFolder(folder, session);
  if (unwritable !== undefined) throw decline(item, unwritable, false);
  try {
    const answer = answerOf(
      await session.bridge.send(`/v1/notes/notes/${link}/restore`, {
        request: uuidFor(item.id, "restore", link, folder.id),
        folder: folder.id,
      }),
    );
    session.took(answer.note);
  } catch (error) {
    if (!(error instanceof BridgeNotFound)) throw error;
    throw decline(
      item,
      "Notes no longer holds it in Recently Deleted, so it stays in Marfa only.",
      false,
    );
  }
  return false;
}

interface Deleting {
  readonly id: string;
  readonly trashed: boolean;
}

// More than this many, and more than a quarter of a whole, is held.
const holdLimit = 20;

export async function preflight(
  inventory: {
    readonly purges: readonly Change[];
    readonly trashes: readonly Change[];
  },
  context: PreflightContext<Settings>,
  writing: Writing,
): Promise<void> {
  if (
    context.env.apple_notes_read_only ||
    inventory.purges.length + inventory.trashes.length === 0
  )
    return;
  const session = sessionFor(context, writing.memory);
  const library = await session.library();
  const seen = new Set<string>();
  const inLibrary: Deleting[] = [];
  const byFolder = new Map<string, Deleting[]>();
  for (const change of [...inventory.purges, ...inventory.trashes]) {
    const { item, kind } = change;
    if (seen.has(item.id) || item.trashed_by_cascade === true) continue;
    seen.add(item.id);
    const trashed = kind === "trashed";
    const held = context.outbound.get(item.id);
    if (held !== undefined) {
      if (!held.acknowledged && keptOf(held.request) !== undefined)
        inLibrary.push({ id: item.id, trashed });
      continue;
    }
    const link = linkOf(item);
    if (link === undefined) continue;
    const note = session.note(link);
    // A purge of a live note is declined, so it deletes nothing.
    if (note === undefined || kind === "purged") continue;
    const inFolder = byFolder.get(note.folder) ?? [];
    inFolder.push({ id: `note:${link}`, trashed });
    byFolder.set(note.folder, inFolder);
  }
  const all = [...inLibrary, ...[...byFolder.values()].flat()];
  if (all.length === 0) return;
  const size = library.notes.length;
  const from =
    all.length > holdLimit && all.length * 4 > size
      ? [{ where: "in Notes", size, deletes: all }]
      : [
          ...[...byFolder].map(([folder, deletes]) => ({
            where: `in ${session.folder(folder)?.name ?? "a folder"}`,
            size: session.inFolder(folder),
            deletes,
          })),
          ...(inLibrary.length > 0
            ? [{ where: "in Notes", size, deletes: inLibrary }]
            : []),
        ];
  context.holdDeletes({ vendor: "Apple Notes", things: "notes", from });
}
