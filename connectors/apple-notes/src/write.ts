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
  wroteNothing,
} from "@withmarfa/apple-bridge";
import {
  Declined,
  isBackAfterTrash,
  isBackSince,
  isDeleteIntent,
  isUnansweredDelete,
  journaledDelete,
  LinkTaken,
  overHold,
  Refused,
  sendDelete,
  settleDelete,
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
import { answerOf, uuidFor } from "./answers.js";
import {
  addedProblem,
  afterStep,
  aside,
  characters,
  createdText,
  sameBody,
  stepsFrom,
  type Step,
} from "./diff.js";
import type { Folder, Library, Note } from "./library.js";
import { recordOf } from "./locked.js";
import { ownWrite, settled, type Memory, type Unfinished } from "./memory.js";
import {
  inCollection,
  noteEntry,
  noteKey,
  readOnlyReasonOf,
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
// How long a journaled write waits after any other answer that wrote nothing.
const unavailableMs = 60_000;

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

export function named(item: Item): string {
  return `"${textOf(item, "title") ?? item.id}"`;
}

function linkOf(item: Item): string | undefined {
  return textOf(item, "note_id");
}

// Whether the row is under the connector's source, so the values it derived there are its own; an owner's item holds none.
function own(item: Item, writing: Writing): boolean {
  return item.source === writing.source;
}

// A sentence of the bridge's or a row's, as a clause after a colon.
function clause(sentence: string): string {
  const bare = sentence.trim().replace(/\.$/u, "");
  return /^(?:Notes|Marfa|Apple|iCloud)\b/u.test(bare)
    ? bare
    : `${bare.charAt(0).toLowerCase()}${bare.slice(1)}`;
}

// The reason reads as a clause with no closing period, since the kit joins
// what it adds after it with "; ".
function decline(item: Item, reason: string, keepCopy = true): Declined {
  return new Declined(
    `Marfa doesn't change ${named(item)} in Notes: ${reason}`,
    {
      keepCopy,
    },
  );
}

function vanished(item: Item): Unreachable {
  return new Unreachable(
    `Notes no longer holds ${named(item)}, so the next read archives it`,
  );
}

// What changed on a row that no read will archive waits, raising nothing, in
// case Notes holds the note again.
function noLongerHeld({ item, kind }: Change): Declined | Unreachable {
  return item.state === "active" && kind !== "restored"
    ? vanished(item)
    : new Declined(
        `Notes no longer holds ${named(item)}, so what changed stays in Marfa`,
        { leave: true },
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
  if (error instanceof BridgeNotFound) return vanished(item);
  if (error instanceof BridgeUnavailable)
    return new Unreachable(error.message, {
      scope: `apple-bridge-${error.reason}`,
    });
  if (error instanceof BridgeRejected) {
    if (creating)
      return valueCodes.has(error.code)
        ? new Refused(`Notes can't make ${named(item)}: ${error.message}`)
        : new Declined(
            `Notes doesn't make ${named(item)}: ${clause(error.message)}`,
          );
    return error.code === "invalid_request"
      ? new Refused(error.message)
      : decline(item, clause(error.message));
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
  const session = sessionFor(context);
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
    // A declined body is put back, so its note is read again and the row
    // shows what Notes holds. A refused change stays pending, and a note read
    // part way through its edit would bring Notes' half-written text over it.
    const link = linkOf(item);
    if (
      answer instanceof Declined &&
      change.changed.has("body") &&
      link !== undefined
    )
      writing.memory.unfinished.delete(link);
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
  if (held?.acknowledged === true) return undefined;
  if (held !== undefined && !isDeleteIntent(held))
    return deleting
      ? overtaken(held, change, context, session, writing)
      : (await settle(held, context, session, writing)).entry;
  const link = linkOf(item);
  if (link === undefined) {
    // Every create is journaled first, so a trash with nothing held has nothing to delete.
    if (deleting) return undefined;
    return (await createNote(change, context, session, writing)).entry;
  }
  if (await standsForLocked(item, link, session, context)) {
    if (deleting) return settleDelete(change, context);
    if (
      change.changed.size === 0 &&
      change.tags === undefined &&
      change.favorite === undefined
    )
      return undefined;
    throw new Declined(
      `Notes has ${named(item)} locked, so what changed stays in Marfa until Notes unlocks it`,
      { leave: true },
    );
  }
  return deleting
    ? deleteNote(change, link, context, session, writing)
    : changeNote(change, link, context, session, writing);
}

// A row of a note Notes locked, other than the locked note's own row, is
// left to the person as it is: Notes takes nothing of it. Notes may lock a
// note under a new identifier, so a note gone from Notes stands for a locked
// note in its place, as the read last paired them, until the read moves the
// row onto that note once Notes unlocks it.
async function standsForLocked(
  item: Item,
  link: string,
  session: Session,
  context: WriteContext,
): Promise<boolean> {
  if (item.properties["locked"] === true) return false;
  await session.library();
  const note = session.note(link);
  if (note !== undefined) return note.locked;
  const record = recordOf(context.state);
  if (record === undefined)
    throw new Unreachable(
      `Notes does not hold ${named(item)} and the read of the library has not yet said whether a locked note stands for it`,
    );
  return Object.entries(record.pairs).some(
    ([lockedId, id]) => id === link && session.note(lockedId) !== undefined,
  );
}

interface Making {
  readonly op: "create";
  readonly body: Record<string, JsonValue>;
  readonly tags: readonly string[];
  readonly pinned: boolean;
  // What the bridge says Notes holds for it, while it isn't finished.
  readonly id?: string;
  // Whether an answer to it was lost, so a later refusal doesn't prove that
  // nothing was made.
  readonly lost?: true;
}

// 0.0.62 kept one with no version, also of a note that only looked like the create's.
interface Undoing {
  readonly op: "delete";
  readonly id: string;
}

type Kept = Making | Undoing;

function keptOf(value: JsonValue): Kept | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const { op, body, tags, pinned, id, lost } = value as Readonly<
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
      ...(lost === true && { lost }),
    };
  if (op === "delete" && typeof id === "string") return { op, id };
  return undefined;
}

// A create the bridge answered as not written, with no earlier answer lost:
// Notes holds nothing it made.
function neverSent(held: OutboundIntent, kept: Making): boolean {
  return (
    held.requestNotApplied === true &&
    kept.lost !== true &&
    kept.id === undefined
  );
}

// The bridge wrote nothing, so the kit may send the same request again once
// the bridge's wait is over.
function notApplied(error: BridgeUnavailable, writing: Writing): Unreachable {
  return new Unreachable(error.message, {
    scope: `apple-bridge-${error.reason}`,
    retryAt: new Date(
      writing.now() + (waitFor[error.reason] ?? unavailableMs),
    ).toISOString(),
    requestNotApplied: true,
  });
}

function unknownWrite(item: Item): Refused {
  return new Refused(
    `The write kept for ${named(item)} is not one this connector makes`,
  );
}

// The notes that the create may have made, by their title and folder.
function alike({ body }: Making, { folders, notes }: Library): string[] {
  const nameOf = (folder: unknown): string | undefined =>
    folders.find(({ id }) => id === folder)?.name;
  const name = nameOf(body["folder"]);
  return notes
    .filter(
      ({ folder, title }) => title === body["title"] && nameOf(folder) === name,
    )
    .map(({ id }) => id);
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
  for (const held of context.pendingOutbound()) {
    if (held.acknowledged) continue;
    const kept = keptOf(held.request);
    if (kept === undefined) continue;
    if (kept.op === "delete") {
      notes.add(kept.id);
      continue;
    }
    if (neverSent(held, kept)) continue;
    if (kept.id !== undefined) {
      made.add(kept.id);
      continue;
    }
    for (const id of alike(kept, library)) notes.add(id);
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
  item: Item,
  body?: string,
): Promise<Entry> {
  await session.library();
  const entry = noteEntry(note, session.view());
  if (body === undefined) return entry;
  // The person's text, so the next read, which brings Notes' own rendering
  // of it, is a change and reaches the row.
  return {
    ...entry,
    keep: undefined,
    properties: { ...entry.properties, body },
  };
}

function sendableTags(tags: readonly string[] | undefined): string[] {
  return (tags ?? []).filter((tag) => !ownTags.has(tag));
}

function badTag(tags: readonly string[]): string | undefined {
  return tags.find((tag) => !tagPattern.test(tag));
}

function writableFolder(folder: Folder, session: Session): string | undefined {
  if (folder.shared) return "the folder is shared in Notes";
  if (session.account(folder.account)?.kind !== "icloud")
    return "Marfa writes only to folders in the iCloud account";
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
      `Notes needs a title to make a note, so ${named(item)} isn't made until it has one in Marfa`,
    );
  if (characters(title) > longestTitle || /[\r\n]/u.test(title))
    throw new Refused(
      `Notes takes a title of one line of at most ${String(longestTitle)} characters, so ${named(item)} isn't made`,
    );
  const tags = sendableTags(change.tags?.added);
  const bad = badTag(tags);
  if (bad !== undefined)
    throw new Refused(
      `Notes can't hold the tag "${bad}" on ${named(item)}: a tag in Notes is 1 to 64 letters, digits, - and _, with at least one letter`,
    );
  const body = item.properties["body"];
  const text = typeof body === "string" ? createdText(body, tags) : "";
  if (text === undefined)
    throw new Refused(
      `Notes would keep a line of tags only as plain text, not as tags, so ${named(item)} isn't made until they are tags in Marfa`,
    );
  const problem = text === "" ? undefined : addedProblem(text);
  if (problem !== undefined)
    throw new Refused(
      `Notes can't make ${named(item)} as it is written in Marfa: ${problem}`,
    );
  let format = "markdown";
  if (markdownTitle.test(title)) {
    if (text !== "")
      throw new Refused(
        `Notes makes the title of a note with text a heading, which can't hold \\ \` | * _ [ ] < > # ~ or &, so ${named(item)} isn't made`,
      );
    format = "text";
  }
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
  return settle(held, context, session, writing);
}

interface Settled {
  readonly entry: Entry | undefined;
  // Whether Notes holds what the create made: `false` when it was made and deleted since.
  readonly held: boolean;
}

async function settle(
  held: OutboundIntent,
  context: WriteContext,
  session: Session,
  writing: Writing,
): Promise<Settled> {
  const { item } = held.change;
  const kept = keptOf(held.request);
  if (kept?.op !== "create") throw unknownWrite(item);
  if (held.requestNotApplied === true)
    await context.outbound.prepareRetry(item.id, held.token);
  let sent: unknown;
  try {
    sent = await session.bridge.send("/v1/notes/notes", kept.body);
  } catch (error) {
    if (error instanceof BridgeUnavailable) throw notApplied(error, writing);
    // The same `request` finds what the bridge named, and finishes it.
    if (error instanceof BridgeOutcomeUnknown) {
      const id = error.id ?? kept.id;
      if (kept.lost !== true || kept.id !== id)
        await context.outbound.advance(item.id, held.token, {
          request: { ...kept, lost: true, ...(id !== undefined && { id }) },
          baseline: null,
        });
      if (error.id !== undefined) await context.setLink(item, error.id, "id");
    }
    throw error;
  }
  const answer = answerOf(sent);
  if (answer.id === undefined)
    throw new Unreachable(
      `The Apple bridge made ${named(item)} without naming it, so the next run asks again`,
    );
  session.took(answer.note);
  await context.setLink(item, answer.id, "id");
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
  const { memory } = writing;
  for (const tag of kept.tags)
    note = await reported(note, "tags", { add: tag }, item, session, memory);
  if (kept.pinned && !note.pinned)
    note = await reported(note, "pin", { pinned: true }, item, session, memory);
  const body = item.properties["body"];
  const entry = await entryFor(
    note,
    session,
    item,
    typeof body === "string" && kept.tags.length === 0 ? body : undefined,
  );
  await context.outbound.acknowledge(item.id, held.token, entry);
  return { entry, held: true };
}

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
  const folder = session.folder(note.folder);
  if (folder === undefined)
    throw decline(item, "Notes no longer lists its folder");
  const reason = readOnlyReasonOf(note, folder, session.account(note.account));
  if (reason !== undefined) throw decline(item, clause(reason));
  if (own(item, writing) && typeof item.read_only_reason === "string")
    throw decline(item, clause(item.read_only_reason));
}

interface BodyPlan {
  readonly wanted: string;
  readonly agreed: string | undefined;
  readonly steps: readonly Step[];
  // The first step not yet in Notes.
  readonly start: number;
  // The lines of tags of the connector's own the note holds.
  readonly own: readonly string[];
}

// The body Marfa and Notes last agreed on, which an edit made in Marfa is read
// against: text in neither Notes nor it is the person's. Undefined where
// Marfa's history no longer holds it, which is no base, never an empty one.
function baseOf(change: Change): string | undefined {
  const agreed = change.agreed?.["body"];
  if (agreed === null) return "";
  return typeof agreed === "string" ? agreed : undefined;
}

export function described(steps: readonly Step[]): string {
  const parts: string[] = [];
  if (steps.some((one) => one.kind === "prepend"))
    parts.push("the text added at the start");
  const items = steps.filter((one) => one.kind === "checklist").length;
  if (items === 1) parts.push("the new checklist item");
  if (items > 1) parts.push(`the ${String(items)} new checklist items`);
  if (steps.some((one) => one.kind === "append"))
    parts.push("the text added at the end");
  const last = parts.pop() ?? "";
  return parts.length === 0 ? last : `${parts.join(", ")} and ${last}`;
}

function landedOf(unfinished: Unfinished): string {
  return unfinished.landed === 0
    ? ""
    : `, though ${described(unfinished.steps.slice(0, unfinished.landed))} already reached Notes`;
}

// Where an edit that stopped part way left the note: the body after the steps
// known to have landed, or undefined when Notes holds something else.
export function resumed(
  unfinished: Unfinished,
  held: string,
): { landed: number; body: string } | undefined {
  const { steps, landed, body } = unfinished;
  const next = steps[landed];
  if (unfinished.unsure && next !== undefined) {
    const after = afterStep(body, next);
    if (sameBody(after, held)) return { landed: landed + 1, body: after };
  }
  return sameBody(body, held) ? { landed, body } : undefined;
}

function planBody(
  item: Item,
  note: Note,
  held: string,
  agreed: string | undefined,
  writing: Writing,
): BodyPlan {
  const { memory } = writing;
  let base = agreed;
  const value = item.properties["body"];
  const wanted = typeof value === "string" ? value : "";
  const record = memory.own.get(note.id);
  // A tag line Notes wrote for a tag the connector added is no change made in
  // Notes, and is no text for the edit to hold.
  const own =
    record !== undefined && sameBody(record.body, held) ? record.lines : [];
  const unfinished = memory.unfinished.get(note.id);
  if (unfinished !== undefined) {
    const at = resumed(unfinished, held);
    if (at === undefined)
      throw decline(
        item,
        `the note changed in Notes while Marfa was writing to it${landedOf(unfinished)}`,
      );
    const now = { ...unfinished, ...at, unsure: false };
    memory.unfinished.set(note.id, now);
    if (now.wanted === wanted && now.landed < now.steps.length)
      return { wanted, agreed, steps: now.steps, start: now.landed, own };
    // What already landed is Marfa's own, so a later edit is read from there.
    base = now.body;
  }
  if (sameBody(aside(held, wanted, own), wanted))
    return { wanted, agreed, steps: [], start: 0, own };
  waitQuiet(item, writing);
  if (base === undefined)
    throw decline(
      item,
      "Marfa no longer holds the text the note had before the edit, so it can't tell what the edit added",
    );
  const seen = aside(held, base, own);
  if (!sameBody(base, seen))
    throw decline(
      item,
      "the note changed in Notes while it was being edited in Marfa",
    );
  const reading = stepsFrom(seen, wanted);
  if ("declined" in reading) throw decline(item, reading.declined);
  return { wanted, agreed, steps: reading.steps, start: 0, own };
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
  if (found === undefined) throw noLongerHeld(change);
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
        "Notes takes no change to a note's title, its first line, so change it in Notes",
      );
    }
  }
  const edited = change.changed.has("body");
  const plan =
    edited && found.body !== null
      ? planBody(item, found, found.body, baseOf(change), writing)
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
      // A declined move puts back the fields changed with it too.
      const keepCopy = change.changed.size > 0;
      folder = session.folder(target);
      if (folder === undefined)
        throw decline(
          item,
          "Notes no longer has the folder it was moved to",
          keepCopy,
        );
      const unwritable = writableFolder(folder, session);
      if (unwritable !== undefined) throw decline(item, unwritable, keepCopy);
      if (folder.account !== found.account)
        throw decline(
          item,
          "Notes moves a note only between folders of its own account",
          keepCopy,
        );
    }
  }

  const { memory } = writing;
  let note = found;
  if (plan !== undefined)
    note = await writeBody(plan, note, item, session, memory);
  try {
    for (const tag of add)
      note = await retried(note, "tags", { add: tag }, item, session, memory);
    for (const tag of remove)
      note = await retried(
        note,
        "tags",
        { remove: tag },
        item,
        session,
        memory,
      );
  } catch (error) {
    // Declined tags are put back, which needs no copy of the whole note.
    if (error instanceof BridgeRejected && error.code !== "invalid_request")
      throw decline(item, clause(error.message), change.changed.size > 0);
    throw error;
  }
  if (pin !== undefined)
    note = await retried(note, "pin", { pinned: pin }, item, session, memory);
  if (folder !== undefined)
    note = await retried(
      note,
      "move",
      { folder: folder.id },
      item,
      session,
      memory,
    );
  if (edited && plan === undefined) {
    const waits = `Notes' text of ${named(item)} can't be read on this Mac, so the text changed in Marfa stays there and is sent once Notes can read it`;
    context.log.condition(`edit-waits:${item.id}`, waits);
    throw new Declined(waits, { leave: true });
  }
  return entryFor(note, session, item, plan?.wanted);
}

function reasonOf(answer: Declined | Refused, item: Item): string {
  const prefix = `Marfa doesn't change ${named(item)} in Notes: `;
  return answer.message.startsWith(prefix)
    ? answer.message.slice(prefix.length)
    : clause(answer.message);
}

// Sends each step from `plan.start`, keeping how many landed so a retry sends
// only the rest, and checks after each that Notes holds the text sent.
async function writeBody(
  plan: BodyPlan,
  found: Note,
  item: Item,
  session: Session,
  memory: Memory,
): Promise<Note> {
  const { wanted, agreed, steps } = plan;
  let note = found;
  for (let at = plan.start; at < steps.length; at += 1) {
    const step = steps[at];
    if (step === undefined) break;
    const before = note.body ?? "";
    // Kept before the send, so whatever ends the run after it, the next run
    // reads whether this step landed.
    memory.unfinished.set(note.id, {
      wanted,
      agreed,
      steps,
      landed: at,
      body: before,
      unsure: true,
    });
    const [route, fields]: [string, Record<string, JsonValue>] =
      step.kind === "checklist"
        ? ["checklist", { item: step.item }]
        : [step.kind, { text: step.text, format: "markdown" }];
    try {
      note = await retried(note, route, fields, item, session, memory, true);
    } catch (error) {
      const answer = answerFor(error, item, false);
      if (
        at === 0 ||
        !(answer instanceof Declined || answer instanceof Refused)
      )
        throw error;
      throw decline(
        item,
        `${reasonOf(answer, item)}, though ${described(steps.slice(0, at))} already reached Notes`,
      );
    }
    if (note.body === null || !sameBody(afterStep(before, step), note.body))
      throw decline(
        item,
        `${described(steps.slice(0, at + 1))} reached Notes, but Notes stored it differently from how it was written in Marfa`,
      );
  }
  memory.unfinished.delete(note.id);
  if (
    note.body === null ||
    !sameBody(aside(note.body, wanted, plan.own), wanted)
  )
    throw decline(
      item,
      `${described(steps)} reached Notes, but Notes stored it differently from how it was written in Marfa`,
    );
  return note;
}

async function retried(
  note: Note,
  route: string,
  fields: Readonly<Record<string, JsonValue>>,
  item: Item,
  session: Session,
  memory: Memory,
  body = false,
): Promise<Note> {
  try {
    return await reported(note, route, fields, item, session, memory, body);
  } catch (error) {
    if (!(error instanceof BridgeConflict)) throw error;
  }
  await session.reread();
  const fresh = session.note(note.id);
  if (fresh === undefined) throw vanished(item);
  if (body && fresh.body !== note.body)
    throw decline(
      item,
      "the note changed in Notes while Marfa was writing to it",
    );
  return reported(fresh, route, fields, item, session, memory, body);
}

// The note after a write, read again when its body is wanted and the bridge's
// answer didn't carry it.
async function reported(
  note: Note,
  route: string,
  fields: Readonly<Record<string, JsonValue>>,
  item: Item,
  session: Session,
  memory: Memory,
  body = false,
): Promise<Note> {
  let after = await sendTo(note, route, fields, item, session);
  if (after === note && body) {
    await session.reread();
    after = session.note(note.id) ?? after;
  }
  const tag =
    route === "tags" && typeof fields["add"] === "string"
      ? fields["add"]
      : undefined;
  ownWrite(memory, note, after === note ? undefined : after, tag);
  return after;
}

async function deleteNote(
  change: Change,
  link: string,
  context: WriteContext,
  session: Session,
  writing: Writing,
): Promise<Entry | undefined> {
  const { item, kind, delivered } = change;
  await session.library();
  const current = session.note(link);
  if (current === undefined) {
    // The library lists no note in Recently Deleted, so only what was sent before
    // says that Marfa put this one there.
    const isDeleted =
      kind === "trashed" &&
      (delivered === true || isUnansweredDelete(context.outbound.get(item.id)));
    return settleDelete(
      change,
      context,
      isDeleted ? deletedEntry(link) : undefined,
    );
  }
  // The kit doesn't say whether the trash reached Notes, so a live note may be
  // one brought back on the phone, which a purge must not delete.
  if (kind === "purged") throw stillInNotes(item);
  if (!isBack(change, current, context)) {
    checkEditable(item, current, session, writing);
    await context.keepBeforeTrash(
      item,
      undefined,
      noteEntry(current, session.view()),
    );
    await sendOff(change, current, context, session, writing);
  }
  return settleDelete(
    change,
    context,
    deletedEntry(link, current.modified ?? undefined),
  );
}

// Only the link: a note brought back as it was still has to read as changed.
const deletedEntry = (link: string, changedAt?: string): Entry => ({
  source_id: noteKey(link),
  properties: { note_id: link },
  ...(changedAt !== undefined && { changed_at: changedAt }),
});

// Whether somebody brought it back in Notes since Marfa deleted it.
const isBack = (
  change: Change,
  { etag, modified }: Note,
  { outbound }: Pick<WriteContext, "outbound">,
): boolean =>
  isBackSince(outbound.get(change.item.id), etag) ||
  isBackAfterTrash(change, modified ?? undefined);

async function sendOff(
  change: Change,
  { id, etag }: Note,
  context: WriteContext,
  session: Session,
  { memory }: Writing,
): Promise<void> {
  const { item } = change;
  if (isBackSince(context.outbound.get(item.id), etag))
    throw stillInNotes(item);
  const send = async (): Promise<void> => {
    try {
      await session.bridge.send(`/v1/notes/notes/${id}/delete`, {
        request: uuidFor(item.id, "delete", id, etag),
        etag,
      });
    } catch (error) {
      // Notes holds no trace of it, so nothing is left to delete.
      if (!(error instanceof BridgeNotFound)) throw error;
    }
  };
  await sendDelete(
    change,
    context,
    { id, version: etag },
    { send, isRefused: wroteNothing },
  );
  session.drop(id);
  memory.unfinished.delete(id);
  memory.own.delete(id);
}

function stillInNotes(item: Item): Declined {
  return decline(
    item,
    "it is still in Notes, so it stays there until it is deleted in Notes",
    false,
  );
}

// A note that only looks like what the create made can be the person's own, so it
// stays, and the create isn't sent again to find out: only one that the bridge or
// the row itself names is deleted.
async function overtaken(
  held: OutboundIntent,
  change: Change,
  context: WriteContext,
  session: Session,
  writing: Writing,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  const kept = keptOf(held.request);
  if (kept === undefined) throw unknownWrite(item);
  if (kept.op === "create" && neverSent(held, kept))
    return settleDelete(change, context);
  const library = await session.library();
  const made =
    kept.op === "create" ? kept.id : journaledDelete(held) && kept.id;
  const there =
    made !== undefined
      ? [made]
      : kept.op === "create"
        ? alike(kept, library)
        : [kept.id];
  const { items, tombstones } =
    there.length === 0
      ? { items: [], tombstones: [] }
      : await context.inspect(item.type, { links: there });
  const holderOf = (id: string): string | undefined =>
    items.find((one) => linkOf(one) === id)?.id;
  const left = there.filter(
    (id) =>
      session.note(id) !== undefined &&
      [undefined, item.id].includes(holderOf(id)),
  );
  const own = left.find(
    (id) =>
      id === made ||
      holderOf(id) === item.id ||
      (kind === "purged" && tombstones.some(({ key }) => key === id)),
  );
  const note = own === undefined ? undefined : session.note(own);
  if (note !== undefined) {
    try {
      await sendOff(change, note, context, session, writing);
    } catch (error) {
      throw error instanceof BridgeUnavailable
        ? notApplied(error, writing)
        : error;
    }
  } else if (left.length > 0)
    context.log.condition(
      `apple-notes-left:${item.id}`,
      `${named(item)} went to the bin before the Apple bridge said whether it was made. Notes has a note of its title in that folder, which may be it or may be yours, so nothing is deleted there. If it comes into Marfa as an item you don't want, put that in the bin to delete it in Notes`,
    );
  return settleDelete(change, context);
}

// A restored row comes back as the same note: nothing is made while Notes
// holds it, and a note in Recently Deleted is restored by its id. A note
// Notes no longer holds is never made again from the row, which holds only
// its text, and one that stands for a locked note restores nothing in Notes.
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
    return (await settle(held, context, session, writing)).held;
  }
  const link = linkOf(item);
  if (link === undefined) return false;
  await session.library();
  if (session.note(link) !== undefined) return false;
  if (await standsForLocked(item, link, session, context)) return false;
  if (recordOf(context.state)?.binned?.includes(link) === true)
    throw decline(
      item,
      "Notes unlocked it under a new identifier while it was in the bin, and the unlocked note is its own row",
      false,
    );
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
      "Notes no longer holds it in Recently Deleted, so it stays in Marfa only",
      false,
    );
  }
  return false;
}

interface Deleting {
  readonly id: string;
  readonly trashed: boolean;
}

export async function preflight(
  inventory: {
    readonly purges: readonly Change[];
    readonly trashes: readonly Change[];
  },
  context: PreflightContext<Settings>,
): Promise<void> {
  if (
    context.env.apple_notes_read_only ||
    inventory.purges.length + inventory.trashes.length === 0
  )
    return;
  const session = sessionFor(context);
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
    if (held !== undefined && (held.acknowledged || !isDeleteIntent(held))) {
      if (!held.acknowledged && keptOf(held.request) !== undefined)
        inLibrary.push({ id: item.id, trashed });
      continue;
    }
    const link = linkOf(item);
    if (link === undefined) continue;
    const note = session.note(link);
    // A purge of a live note is declined, so it deletes nothing, and one that
    // is back stays.
    if (
      note === undefined ||
      kind === "purged" ||
      isBack(change, note, context)
    )
      continue;
    const inFolder = byFolder.get(note.folder) ?? [];
    inFolder.push({ id: `note:${link}`, trashed });
    byFolder.set(note.folder, inFolder);
  }
  const all = [...inLibrary, ...[...byFolder.values()].flat()];
  if (all.length === 0) return;
  const size = library.notes.length;
  const from = overHold(all.length, size)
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
