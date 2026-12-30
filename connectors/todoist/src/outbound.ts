import {
  Declined,
  LinkTaken,
  Refused,
  Unreachable,
  overHold,
  type Change,
  type Deleting,
  type DeletingFrom,
  type Entry,
  type JsonValue,
  type OutboundIntent,
  type PreflightContext,
  type SettingsDeclaration,
  type Item,
  type WatchContext,
} from "@withmarfa/connector";
import { UnsendableDate } from "@withmarfa/connector/zones";
import {
  asksPerRun,
  completed,
  describeError,
  dueFor,
  dueOf,
  entryOf,
  firstSync,
  getProject,
  getTask,
  langOf,
  isGone,
  namedZoneOf,
  occurrences,
  priorityFor,
  recurrenceTextOf,
  sourceId,
  sync as syncTodoist,
  send,
  defaultBase,
  timezoneOf,
  zoneNamed,
  Unanswered,
  user,
  uuidFor,
  floatingTime,
  type Command,
  type CommandAnswer,
  type CommandError,
  type ProjectAnswer,
  type SyncAnswer,
  type TaskAnswer,
  type TodoistItem,
} from "./todoist.js";
import {
  beforeTrash,
  beforeTrashOf,
  leftOut,
  redated,
  withHeld,
  type BeforeTrash,
} from "./before-trash.js";
import todoistTask from "./todoist.task.json" with { type: "json" };

export const outboundSettings = [
  {
    name: "todoist_api_token",
    label: "Todoist API token",
    kind: "text",
    secret: true,
    required: true,
  },
  {
    name: "todoist_api_url",
    label: "Todoist API address",
    kind: "text",
    default: defaultBase,
  },
  {
    name: "todoist_read_only",
    label: "Read only",
    kind: "boolean",
    default: false,
  },
  {
    name: "todoist_confirm_deletes",
    label: "Confirm a large batch of deletes",
    kind: "text",
  },
] as const satisfies SettingsDeclaration;

export type OutboundSettings = typeof outboundSettings;

export function readOnly(env: {
  todoist_read_only?: boolean | undefined;
}): boolean {
  return env.todoist_read_only === true;
}

export const linkField = todoistTask.link_field;

export interface TaskArgs {
  content: string;
  description: string;
  priority: number;
  due: Due | null;
  // Absent where the row holds none; null in a diff where the row ended it. Todoist takes it as the due's text, never as a field of its own.
  recurrence_text?: string | null;
}

interface Due {
  date: string;
  string?: string;
  lang?: string;
  timezone?: string;
}

// A recurrence sent alone is dated by Todoist.
type SentDue = Omit<Due, "date"> & { date?: string };

export function argsOf(
  item: Item,
  timeZone: string,
  written: readonly string[],
): TaskArgs {
  const p = item.properties;
  const due = dueFor(p, timeZone, written);
  const zone = zoneNamed(p["timezone"]);
  return {
    content: typeof p["title"] === "string" ? p["title"] : "",
    // An empty description clears Todoist's.
    description: typeof p["description"] === "string" ? p["description"] : "",
    priority: priorityFor(p["priority"]),
    due:
      due !== null && due.date.includes("T") && zone !== undefined
        ? { ...due, timezone: zone }
        : due,
    ...(typeof p["recurrence_text"] === "string" &&
      p["recurrence_text"] !== "" && { recurrence_text: p["recurrence_text"] }),
  };
}

const fieldsOf = {
  content: ["title"],
  description: ["description"],
  priority: ["priority"],
  due: ["due_at", "precision", "timezone"],
  recurrence_text: ["recurrence_text"],
} as const satisfies Record<keyof TaskArgs, readonly string[]>;

export function onlyChanged(
  diff: Partial<TaskArgs>,
  changed: ReadonlySet<string>,
): Partial<TaskArgs> {
  const out = { ...diff };
  for (const [arg, fields] of Object.entries(fieldsOf)) {
    if (!fields.some((field) => changed.has(field)))
      Reflect.deleteProperty(out, arg);
  }
  return out;
}

// Todoist takes a due whole, so the parts the row did not change are the task's own.
function withHeldDue(
  item: Item,
  changed: ReadonlySet<string>,
  due: TodoistItem["due"],
  timeZone: string,
  written: readonly string[],
): Item {
  const p = item.properties;
  const held = dueOf(due, timeZone);
  const said = changed.has("due_at") && !written.includes("precision");
  const theirs = {
    due_at:
      held?.precision === "day" && !changed.has("precision")
        ? due?.date
        : held?.due_at,
    // Without a mapped precision, the date alone says a time or a whole day.
    precision: said ? undefined : (held?.precision ?? p["precision"]),
    recurrence_text: recurrenceTextOf(due),
  };
  return {
    ...item,
    properties: {
      ...p,
      ...Object.fromEntries(
        Object.entries(theirs).filter(([field]) => !changed.has(field)),
      ),
    },
  };
}

export function differing(
  wanted: TaskArgs,
  task: TodoistItem,
  timeZone: string,
): Partial<TaskArgs> {
  const out: Partial<TaskArgs> = {};
  if (wanted.content !== task.content) out.content = wanted.content;
  if (wanted.description !== (task.description ?? "")) {
    out.description = wanted.description;
  }
  if (wanted.priority !== (task.priority ?? 1)) out.priority = wanted.priority;
  const have = dueOf(task.due, timeZone);
  const want = dueOf(wanted.due, timeZone);
  if (JSON.stringify(have) !== JSON.stringify(want)) out.due = wanted.due;
  if (wanted.recurrence_text !== recurrenceTextOf(task.due)) {
    out.recurrence_text = wanted.recurrence_text ?? null;
  }
  return out;
}

// Todoist answers a time with fractions of a second, which a date sent never carries.
function heldDue(due: TodoistItem["due"]): Due | null {
  if (typeof due?.date !== "string") return null;
  return {
    date: due.date.replace(/\.\d+(?=Z?$)/, ""),
    ...(typeof due.timezone === "string" && { timezone: due.timezone }),
  };
}

// Todoist reads a recurrence's text on the date sent with it as its next occurrence, and a date alone as a task due once (observed October 2026).
function recurring(
  due: SentDue | null,
  recurrence_text: string | null,
  lang: string | undefined,
): SentDue | null | undefined {
  const when: SentDue = {
    ...(due?.date !== undefined && { date: due.date }),
    ...(due?.timezone !== undefined && { timezone: due.timezone }),
  };
  if (recurrence_text === null) return due === null ? undefined : when;
  return {
    string: recurrence_text,
    ...(lang !== undefined && { lang }),
    ...when,
  };
}

function sendable(
  { recurrence_text, ...args }: Partial<TaskArgs>,
  lang: string | undefined,
  held: Due | null,
): Omit<Partial<TaskArgs>, "due" | "recurrence_text"> & {
  due?: SentDue | null;
} {
  if (recurrence_text === undefined) return args;
  const due = recurring(
    args.due === undefined ? held : args.due,
    recurrence_text,
    lang,
  );
  return { ...args, ...(due !== undefined && { due }) };
}

export type Move = { section_id: string } | { project_id: string };

function placeOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

// `item_move` takes the section when the row changed it, else a project, whose root the task goes to. A project the row does not change is the task's own, so a stale one never moves it back.
export function destination(
  item: Item,
  task: TodoistItem,
  changed: ReadonlySet<string>,
): Move | undefined {
  const section = placeOf(item.properties["section_id"]);
  const project = placeOf(item.properties["project_id"]);
  const sectionChanged = changed.has("section_id");
  const projectChanged = changed.has("project_id");
  if (sectionChanged && section !== undefined) {
    return section === task.section_id ? undefined : { section_id: section };
  }
  if (!sectionChanged && !projectChanged) return undefined;
  const root =
    projectChanged && project !== undefined ? project : task.project_id;
  if (root === undefined || root === null) return undefined;
  const inSection = sectionChanged && task.section_id != null;
  return root === task.project_id && !inSection
    ? undefined
    : { project_id: root };
}

const zones = new WeakMap<object, Promise<string>>();
const users = new WeakMap<object, Promise<SyncAnswer["user"]>>();

function userFor(
  context: WatchContext<OutboundSettings>,
  todoist: Door,
): Promise<SyncAnswer["user"]> {
  let asked = users.get(context);
  if (asked === undefined) {
    asked = todoist.user();
    users.set(context, asked);
  }
  return asked;
}

type Lang = () => Promise<string | undefined>;

function langFor(context: WatchContext<OutboundSettings>, todoist: Door): Lang {
  return async () => {
    const held = context.state.get("lang");
    if (typeof held === "string") return held;
    return langOf(await userFor(context, todoist));
  };
}

function timeZoneFor(
  context: WatchContext<OutboundSettings>,
  todoist: Door,
): Promise<string> {
  const held = context.state.get("timezone");
  if (typeof held === "string") return Promise.resolve(held);
  let asked = zones.get(context);
  if (asked === undefined) {
    asked = (async (): Promise<string> => {
      const account = await userFor(context, todoist);
      const zone = timezoneOf(account);
      if (zone !== undefined) return zone;
      const unknown = namedZoneOf(account);
      if (unknown === undefined) {
        context.log.condition(
          "timezone-none",
          "Todoist named no timezone for the account, so its due dates are read in UTC",
        );
      } else {
        context.log.condition(
          `timezone-unknown:${unknown}`,
          `Todoist named the timezone ${unknown} for the account, which this platform does not know, so its due dates are read in UTC`,
        );
      }
      return "UTC";
    })();
    zones.set(context, asked);
  }
  return asked;
}

function linkOf(item: Item): string | undefined {
  const value = item.properties[linkField];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function isNotFound(answer: CommandError | undefined): boolean {
  return answer?.error_code === 22 || answer?.error_tag === "ITEM_NOT_FOUND";
}

function isProjectGone(answer: CommandError | undefined): boolean {
  return answer?.error_code === 21 || answer?.error_tag === "PROJECT_NOT_FOUND";
}

function isSectionGone(answer: CommandError | undefined): boolean {
  return answer?.error_code === 58 || answer?.error_tag === "SECTION_NOT_FOUND";
}

function isProjectArchived(answer: CommandError | undefined): boolean {
  return answer?.error_code === 588 || answer?.error_tag === "PROJECT_ARCHIVED";
}

const scope = "Todoist";

// Sent again: a rate limit held past every resend, a server error, or no
// answer for the command, which Todoist runs once whatever is resent.
function passing(answer: CommandError | undefined): boolean {
  const code = answer?.http_code;
  return answer === undefined || code === 429 || (code ?? 0) >= 500;
}

function notTaken(answer: CommandError | undefined, what: string): Error {
  const reason =
    answer === undefined ? "no answer for the command" : describeError(answer);
  return passing(answer)
    ? new Unreachable(`Todoist is not taking changes for now: ${reason}`, {
        scope,
      })
    : new Refused(`Todoist refused ${what}: ${reason}`);
}

function notMoved(
  answer: CommandError | undefined,
  taskId: string,
  move: Move,
): Error {
  const [gone, place] =
    "section_id" in move
      ? [isSectionGone(answer), `section ${move.section_id}`]
      : [isProjectGone(answer), `project ${move.project_id}`];
  return gone
    ? new Refused(`Todoist has no ${place} to move task ${taskId} into`)
    : notTaken(answer, `moving task ${taskId}`);
}

async function delivering<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Unanswered) {
      throw new Unreachable(
        `Todoist is not taking changes for now: ${error.message}`,
        { scope },
      );
    }
    if (error instanceof LinkTaken) throw new Refused(error.message);
    if (error instanceof UnsendableDate)
      throw new Refused(`Todoist can't take the due date: ${error.message}`);
    throw error;
  }
}

function isCompleted(item: Item): boolean {
  return item.properties["status"] === "completed";
}

// Todoist skips a uuid that it ran, even once somebody undid what it did (Sync API, Command UUID, read 2026-12-29), so it is of what is sent and the task as it was decided on. The reference doesn't promise that every change moves `updated_at`, so it is of the row's version too: a task completed, reopened and completed again can look as it did at first.
function commandId(
  { id, version }: Item,
  type: string,
  args: Readonly<Record<string, unknown>>,
  task: TodoistItem,
): string {
  return uuidFor(
    id,
    String(version),
    type,
    JSON.stringify(args),
    JSON.stringify([
      task.updated_at,
      task.content,
      task.description,
      task.priority,
      task.due,
      task.checked,
      task.project_id,
      task.section_id,
    ]),
  );
}

export function carry(
  change: Change,
  context: WatchContext<OutboundSettings>,
  base: string,
): Promise<undefined> {
  return delivering(async () => {
    if (context.outbound.get(change.item.id)?.acknowledged === true) return;
    await carried(change, context, base);
    await settled(change.item.id, context);
    return undefined;
  });
}

export function remake(
  change: Change,
  context: WatchContext<OutboundSettings>,
  base: string,
): Promise<boolean> {
  return delivering(async () => {
    if (context.outbound.get(change.item.id)?.acknowledged === true) {
      return true;
    }
    const made = await remade(change, context, base);
    await settled(change.item.id, context);
    return made;
  });
}

export async function preflight(
  inventory: {
    readonly purges: readonly Change[];
    readonly trashes: readonly Change[];
  },
  context: PreflightContext<OutboundSettings>,
  base: string,
): Promise<void> {
  if (readOnly(context.env)) return;
  const going = new Map<string, boolean>();
  const unanswered: Deleting[] = [];
  for (const { item, kind } of [...inventory.purges, ...inventory.trashes]) {
    const trashed = kind === "trashed";
    const held = context.outbound.get(item.id);
    if (held !== undefined) {
      if (createUnanswered(held)) unanswered.push({ id: item.id, trashed });
      continue;
    }
    const link = linkOf(item);
    if (link !== undefined)
      going.set(link, going.get(link) === true || trashed);
  }
  if (going.size === 0 && unanswered.length === 0) return;
  const todoist = new Door(base, context.env.todoist_api_token, context.signal);
  const account = await delivering(() => reading(going, todoist));
  const links = new Set<string>();
  const walk = [...going].flatMap(([id, trashed]) => (trashed ? [id] : []));
  for (const id of walk) {
    for (const child of account.children.get(id) ?? []) {
      if (links.has(child)) continue;
      links.add(child);
      walk.push(child);
    }
  }
  const rows =
    links.size === 0
      ? []
      : (await context.inspect(todoistTask.id, { links: [...links] })).items;
  const survey: Survey = {
    ...account,
    rows: new Map(rows.map((row) => [linkOf(row) ?? "", row])),
    uncounted: new Set(),
  };
  const purged = new Set(inventory.purges.map(({ item }) => linkOf(item)));
  const counted = new Map(going);
  for (const [id, trashed] of going) {
    if (!trashed || purged.has(id)) continue;
    if (await vouched(id, survey, context, todoist)) continue;
    counted.delete(id);
    survey.uncounted.add(id);
  }
  context.holdDeletes({
    vendor: "Todoist",
    things: "tasks",
    from: deleting(counted, unanswered, account),
  });
  surveys.set(context, survey);
}

// Every field a mapping can leave out, for what is not known of a task gone with nothing kept.
const everyField: TodoistItem = {
  id: "",
  content: "-",
  description: "-",
  priority: 4,
  due: { date: "-", string: "-", is_recurring: true },
  checked: true,
  labels: ["-"],
  project_id: "-",
  section_id: "-",
  parent_id: "-",
};

// What Todoist held at `sync_token`, for the deletes the run sends.
interface Survey {
  sync_token: string;
  // Without a task the run has sent a change to since.
  readonly tasks: Map<string, TodoistItem>;
  readonly children: Map<string, string[]>;
  readonly gone: Set<string>;
  // Projects whose completed tasks Todoist refused to list.
  readonly unlisted: ReadonlySet<string>;
  readonly rows: ReadonlyMap<string, Item>;
  // Tasks that would stay in Todoist, left out of what the owner confirms.
  readonly uncounted: Set<string>;
}

interface Account extends Omit<Survey, "rows" | "uncounted"> {
  readonly open: ReadonlyMap<string, TodoistItem>;
  readonly named: ReadonlyMap<string, string>;
}

const surveys = new WeakMap<object, Survey>();

async function reading(
  going: ReadonlyMap<string, boolean>,
  todoist: Door,
): Promise<Account> {
  const { items, projects, sync_token } = await todoist.everything();
  const open = new Map(
    items
      .filter((task) => task.is_deleted !== true)
      .map((task) => [task.id, task]),
  );
  const named = new Map(
    (projects ?? [])
      .filter((project) => !isGone(project))
      .map((project) => [project.id, project.name ?? project.id]),
  );
  const known = new Map(open);
  const gone = new Set<string>();
  // A task the full sync leaves out may be completed, or already deleted.
  const closed = [...going.keys()].filter((id) => !open.has(id));
  for (const id of closed.slice(0, asksPerRun)) {
    const found = await todoist.task(id);
    if (found === "deleted" || found === "unknown") gone.add(id);
    else if (found !== "forbidden") known.set(id, found);
  }
  const affected = new Set<string>();
  for (const id of going.keys()) {
    const project = known.get(id)?.project_id;
    if (typeof project === "string") affected.add(project);
  }
  // A full sync lists only active tasks (developer.todoist.com/api/v1, read 2026-12-19), and item_delete takes completed subtasks too.
  const unlisted = new Set<string>();
  for (const project of affected) {
    const done = await todoist.completed(project);
    if (done === "forbidden") {
      unlisted.add(project);
      continue;
    }
    for (const task of done)
      if (task.is_deleted !== true && !known.has(task.id))
        known.set(task.id, task);
  }
  const children = new Map<string, string[]>();
  for (const task of known.values()) {
    if (typeof task.parent_id !== "string") continue;
    const siblings = children.get(task.parent_id);
    if (siblings === undefined) children.set(task.parent_id, [task.id]);
    else siblings.push(task.id);
  }
  return { tasks: known, children, gone, unlisted, open, named, sync_token };
}

// What changed in Todoist since, to the task about to go or to one below it, would go with it.
async function reread(
  taskId: string,
  survey: Survey,
  todoist: Door,
): Promise<void> {
  const { items, sync_token, full_sync } = await todoist.since(
    survey.sync_token,
  );
  survey.sync_token = sync_token;
  for (const task of items) {
    if (task.is_deleted === true) {
      survey.tasks.delete(task.id);
      survey.gone.add(task.id);
      continue;
    }
    survey.tasks.set(task.id, task);
    if (typeof task.parent_id !== "string") continue;
    const siblings = survey.children.get(task.parent_id) ?? [];
    if (!siblings.includes(task.id)) siblings.push(task.id);
    survey.children.set(task.parent_id, siblings);
  }
  if (full_sync !== true) return;
  // Todoist may answer a delta in full, with active tasks only (developer.todoist.com/api/v1, read 2026-12-19).
  const active = new Set(items.map(({ id }) => id));
  const going = [taskId];
  for (const id of going) {
    going.push(
      ...(survey.children.get(id) ?? []).filter((one) => !going.includes(one)),
    );
    if (active.has(id) || survey.tasks.get(id)?.checked === true) continue;
    const found = await todoist.task(id);
    if (typeof found !== "string") survey.tasks.set(id, found);
    else survey.tasks.delete(id);
  }
}

function deleting(
  going: ReadonlyMap<string, boolean>,
  unanswered: readonly Deleting[],
  { tasks, children, gone, open, named }: Account,
): DeletingFrom[] {
  const sizes = new Map<string, number>();
  for (const task of open.values())
    if (typeof task.project_id === "string")
      sizes.set(task.project_id, (sizes.get(task.project_id) ?? 0) + 1);
  // Todoist's item_delete deletes the task's subtasks too (developer.todoist.com/api/v1, read 2026-12-19).
  // A subtask deleted in the batch counts its own.
  const takes = (id: string): string[] => {
    const below = new Set<string>();
    const walk = [id];
    for (const parent of walk)
      for (const child of children.get(parent) ?? [])
        if (!going.has(child) && !below.has(child)) {
          below.add(child);
          walk.push(child);
        }
    return [...below];
  };
  const byProject = new Map<string, Deleting[]>();
  const inAccount = [...unanswered];
  let accountSize = open.size + unanswered.length;
  for (const [id, trashed] of going) {
    if (gone.has(id)) continue;
    const one = { id, takes: takes(id), trashed };
    const closed = [id, ...one.takes].filter((each) => !open.has(each)).length;
    accountSize += closed;
    const project = tasks.get(id)?.project_id;
    if (typeof project !== "string" || !named.has(project)) {
      inAccount.push(one);
      continue;
    }
    sizes.set(project, (sizes.get(project) ?? 0) + closed);
    const inProject = byProject.get(project);
    if (inProject === undefined) byProject.set(project, [one]);
    else inProject.push(one);
  }
  const all = [...[...byProject.values()].flat(), ...inAccount];
  const count = all.reduce((sum, one) => sum + 1 + (one.takes?.length ?? 0), 0);
  if (overHold(count, accountSize))
    return [{ where: "in the account", size: accountSize, deletes: all }];
  return [
    ...[...byProject].map(([project, deletes]) => ({
      where: `in ${named.get(project) ?? project}`,
      size: sizes.get(project) ?? 0,
      deletes,
    })),
    ...(inAccount.length > 0
      ? [{ where: "in the account", size: accountSize, deletes: inAccount }]
      : []),
  ];
}

// A create kept in the journal is settled once everything the row asked of the task has landed, so a run that stops half way sends the same create again.
async function settled(
  id: string,
  context: WatchContext<OutboundSettings>,
): Promise<void> {
  const held = context.outbound.get(id);
  if (held !== undefined && !held.acknowledged) {
    await context.outbound.acknowledge(id, held.token);
  }
}

async function carried(
  change: Change,
  context: WatchContext<OutboundSettings>,
  base: string,
): Promise<undefined> {
  const { item, kind } = change;
  const { env, signal } = context;
  const todoist = new Door(base, env.todoist_api_token, signal);
  const timeZone = await timeZoneFor(context, todoist);
  const written = context.written(todoistTask.id);
  const lang = langFor(context, todoist);
  // A create kept in the journal is sent again as it was kept, whatever the row holds now.
  let taskId =
    context.outbound.get(item.id) === undefined ? linkOf(item) : undefined;
  const deleting = kind === "trashed" || kind === "purged";
  if (!deleting && taskId !== undefined)
    surveys.get(context)?.tasks.delete(taskId);

  // A create carries its tags in its own command, as its labels.
  if (change.tags !== undefined && kind !== "created") {
    if (taskId !== undefined)
      await tagged(item, kind, change.tags, taskId, todoist);
    return;
  }

  if (kind === "archived" && change.changed.size === 0) return;

  // A task made in this run has its project, section and recurrence
  // from the create, or the Inbox where its project was gone, which a move
  // would undo. One a run made, linked and left unfinished comes with every
  // field changed, so only what differs from the task is sent, and a project
  // or section Todoist no longer has is where the create already fell back.
  let changed = change.changed;
  // Read before a create clears `changed`. A close on an update needs the
  // same permission as any other field. A task just made is a new one, so
  // its completion is part of that create, not a status riding on a later edit.
  const statusChanged = change.changed.has("status");
  let made = false;
  if (taskId === undefined) {
    // A trash over a create that may have been sent deletes what it made.
    if (deleting && context.outbound.get(item.id) === undefined) return;
    taskId = await add(
      change,
      () => adding(change, timeZone, written, lang),
      todoist,
      context,
      { link: !deleting },
    );
    changed = new Set();
    made = true;
  }
  const unfinished = change.made !== undefined;

  if (deleting) {
    if (kind === "trashed" && !made) {
      const survey = surveys.get(context);
      if (survey !== undefined) await reread(taskId, survey, todoist);
      await keepHeld(item, taskId, timeZone, context, todoist);
    }
    // A trash deletes: closing a recurring task would move it to its next
    // occurrence. The id is per row and task so a purge resends the same
    // delete, while a task made again after a restore gets its own.
    const answer = await todoist.one(
      "item_delete",
      uuidFor(item.id, taskId, "item_delete"),
      { id: taskId },
    );
    if (answer !== "ok" && !isNotFound(answer)) {
      throw notTaken(answer, `deleting task ${taskId}`);
    }
    return;
  }

  let task = await held(taskId, kind, todoist);
  if (task === undefined) return;
  // An earlier try whose answer was lost left the task due once, and only what was agreed says how it repeated.
  const lost = keepsUnread(item.properties["recurrence_text"], task.due)
    ? change.agreed?.["recurrence_text"]
    : undefined;
  const isPutBack = typeof lost === "string";
  if (isPutBack) {
    await putBack(item, task, lost, task.due?.lang ?? (await lang()), todoist);
    task = await held(taskId, kind, todoist);
    if (task === undefined) return;
    changed = new Set(
      [...changed].filter((field) => field !== "recurrence_text"),
    );
  }
  const entered = (one: TodoistItem): Entry =>
    entryOf(String(context.state.get("account")), timeZone, one);
  context.holdIfMoved(
    change,
    entered(task),
    // Todoist takes no completion time.
    [...change.changed].filter((field) => field !== "completed_at"),
  );
  const updated = await sync(
    item,
    changed,
    taskId,
    task,
    timeZone,
    written,
    lang,
    todoist,
  );
  const finishes =
    statusChanged && isCompleted(item) !== (task.checked === true);
  const rules = made || changed.has("recurrence_text");
  const isNext =
    updated &&
    (finishes || rules || destination(item, task, changed) !== undefined);
  // The next command is decided on the task as the update left it: a close takes a repeating task on from whatever date it is at.
  let now = isNext ? await held(taskId, kind, todoist) : task;
  if (now === undefined) return;
  const isUnread = isPutBack || (rules && isUnreadRule(item, now));
  const before = recurrenceTextOf(task.due);
  if (!isPutBack && isUnread && before !== undefined) {
    await putBack(item, now, before, task.due?.lang, todoist);
    now = await held(taskId, kind, todoist);
    if (now === undefined) return;
  }
  if (isNext)
    context.holdIfMoved(change, entered(now), [
      "status",
      "project_id",
      "section_id",
    ]);
  const isNew = made || unfinished;
  // A close would end what was to repeat.
  const stays =
    finishes && isCompleted(item) && isUnread && before === undefined;
  if (finishes && !stays && !(isNew && isPast(item, entered(now), context)))
    await finish(item, now, isNew, todoist);
  await move(item, now, changed, unfinished, todoist);
  if (isUnread) throw unreadable(now, stays, before !== undefined);
}

// Nothing was agreed of a new task, so only its row says which date the person completed.
function isPast(
  item: Item,
  { properties: there }: Entry,
  context: WatchContext<OutboundSettings>,
): boolean {
  const { id, properties } = item;
  const now = occurrences.of(there);
  if (
    !isCompleted(item) ||
    now === undefined ||
    typeof properties["due_at"] !== "string" ||
    occurrences.isShown(properties, there)
  )
    return false;
  const then = occurrences.of({ ...there, ...properties });
  context.remark(
    `${id} was completed in Marfa${then === undefined ? "" : ` for ${then}`}, but Todoist has it at ${now}, so no completion is sent now`,
  );
  return true;
}

async function keepHeld(
  item: Item,
  taskId: string,
  timeZone: string,
  context: WatchContext<OutboundSettings>,
  todoist: Door,
): Promise<void> {
  const survey = surveys.get(context);
  if (survey?.gone.has(taskId) === true) return;
  const task = survey?.tasks.get(taskId) ?? (await todoist.task(taskId));
  // Gone since a trash whose answer was lost, which kept what it held.
  if (typeof task === "string") return;
  const entry = (one: TodoistItem): Entry =>
    entryOf(String(context.state.get("account")), timeZone, one);
  if (survey !== undefined) {
    await vouchBelow(task, taskId, survey, context, todoist, {
      binned: (row, { id }) => keepHeld(row, id, timeZone, context, todoist),
      active: async (row, one) => {
        const changed = await context.changedSince(row, entry(one));
        if (changed.length === 0) return;
        throw new Unreachable(
          `${staying(taskId)} until Marfa has what changed in Todoist on its subtask ${one.id}: ${changed.join(", ")}`,
        );
      },
    });
    if (survey.uncounted.has(taskId)) {
      throw new Unreachable(
        `${staying(taskId)} until the next run, because its subtasks changed during this one`,
      );
    }
  }
  const written = context.written(todoistTask.id);
  const now = entry(task);
  const kept = jsonOf(beforeTrash(task, item, written, now));
  if (await context.keepBeforeTrash(item, kept, now)) return;
  const lost = leftOut(task, written);
  if (lost.length > 0) {
    throw new Refused(
      `Marfa leaves out the ${listed.format(lost)} of task ${taskId}, which is too long to keep for a restore, so it stays in Todoist though it is in the bin in Marfa`,
    );
  }
}

const staying = (taskId: string): string =>
  `task ${taskId} stays in Todoist though it is in the bin in Marfa`;

async function vouched(
  taskId: string,
  survey: Survey,
  context: WatchContext<OutboundSettings>,
  todoist: Door,
): Promise<boolean> {
  const vouch = async (id: string): Promise<void> => {
    const task = survey.tasks.get(id);
    if (task === undefined) return;
    await vouchBelow(task, id, survey, context, todoist, {
      binned: (_row, child) => vouch(child.id),
    });
  };
  try {
    await vouch(taskId);
    return true;
  } catch (error) {
    if (error instanceof Refused || error instanceof Unreachable) return false;
    throw error;
  }
}

// Todoist deletes a task's subtasks with it, so each must have a row that can make it again.
async function vouchBelow(
  parent: TodoistItem,
  taskId: string,
  survey: Survey,
  context: WatchContext<OutboundSettings>,
  todoist: Door,
  each: Readonly<
    Record<"binned", (row: Item, task: TodoistItem) => Promise<void>> &
      Partial<Record<"active", (row: Item, task: TodoistItem) => Promise<void>>>
  >,
): Promise<void> {
  const stays = staying(taskId);
  for (const id of survey.children.get(parent.id) ?? []) {
    const one = survey.tasks.get(id) ?? (await todoist.task(id));
    if (typeof one === "string" || one.parent_id !== parent.id) continue;
    if (survey.unlisted.has(parent.project_id ?? "")) {
      throw new Refused(
        `${stays}: Todoist refused to list its completed subtasks, so Marfa couldn't bring them back; to delete it, delete it in Todoist`,
      );
    }
    const row = survey.rows.get(id);
    if (row?.state === "trashed") {
      await each.binned(row, one);
      continue;
    }
    const lost = leftOut(one, context.written(todoistTask.id));
    if (lost.length > 0) {
      throw new Refused(
        `${stays}: its subtasks hold details that Marfa leaves out, such as the ${listed.format(lost)} of task ${id}, so Marfa couldn't bring them back; to delete it, delete it in Todoist`,
      );
    }
    if (row === undefined) {
      throw new Unreachable(
        `${stays}: Marfa has no item for its subtask ${id}, so it couldn't bring it back; to delete it anyway, delete task ${taskId} in Todoist`,
      );
    }
    if (one.checked === true && !isCompleted(row)) {
      throw new Unreachable(
        `${stays}: its subtask ${id} is completed in Todoist and not in Marfa, so Marfa couldn't bring it back as it is; to delete it anyway, complete the subtask in Marfa or delete task ${taskId} in Todoist`,
      );
    }
    await each.active?.(row, one);
    await vouchBelow(one, taskId, survey, context, todoist, each);
  }
}

const jsonOf = (value: unknown): JsonValue =>
  JSON.parse(JSON.stringify(value)) as JsonValue;

const listed = new Intl.ListFormat("en");

async function tagged(
  item: Item,
  kind: Change["kind"],
  tags: NonNullable<Change["tags"]>,
  taskId: string,
  todoist: Door,
): Promise<void> {
  const task = await held(taskId, kind, todoist);
  if (task === undefined) return;
  const have = task.labels ?? [];
  const removed = new Set(tags.removed);
  const labels = [
    ...have.filter((label) => !removed.has(label)),
    ...tags.added.filter(
      (label) => !have.includes(label) && !removed.has(label),
    ),
  ];
  if (
    labels.length === have.length &&
    labels.every((label) => have.includes(label))
  )
    return;
  // The task's own moment is in the id, since a tag write moves no version of
  // the row: a label added, removed and added again is three commands.
  const answer = await todoist.one(
    "item_update",
    uuidFor(
      item.id,
      "item_update:labels",
      task.updated_at ?? "",
      have.join("\n"),
      labels.join("\n"),
    ),
    { id: taskId, labels },
  );
  if (answer !== "ok")
    throw notTaken(answer, `changing the labels of task ${taskId}`);
}

async function remade(
  change: Change,
  context: WatchContext<OutboundSettings>,
  base: string,
): Promise<boolean> {
  const { item } = change;
  const sent = context.outbound.get(item.id) !== undefined;
  const taskId = linkOf(item);
  if (taskId === undefined) return false;
  const todoist = new Door(base, context.env.todoist_api_token, context.signal);
  const found = sent ? "deleted" : await todoist.task(taskId);
  if (found === "forbidden" || found === "unknown") {
    // Todoist answers a task of a deleted project as one it never had.
    if (found === "unknown") {
      await declineShelved(
        item.properties["project_id"],
        taskId,
        todoist,
        context,
        change,
      );
    }
    throw new Refused(unreached(taskId, found));
  }
  if (found !== "deleted") {
    await declineShelved(found.project_id, taskId, todoist, context, change);
    return false;
  }
  const timeZone = await timeZoneFor(context, todoist);
  const written = context.written(todoistTask.id);
  const kept = beforeTrashOf(change.beforeTrash);
  const edited = kept
    ? redated(item, kept, change.changed, written)
    : new Set<string>();
  const row = kept ? remakeRow(change, kept, edited, timeZone, written) : item;
  let made: string;
  try {
    made = await add(
      change,
      () =>
        addingAgain(
          { ...change, item: row },
          kept,
          edited,
          taskId,
          timeZone,
          todoist,
          context,
        ),
      todoist,
      context,
    );
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    throw new Refused(
      `${error.message}; task ${taskId} itself is gone from Todoist`,
    );
  }
  const task = await held(made, change.kind, todoist);
  if (task === undefined) return true;
  const wasDone = kept?.task.checked === true;
  const done =
    change.changed.has("status") &&
    (change.statusAsAgreed !== true || kept === undefined)
      ? isCompleted(item)
      : wasDone;
  const isUnread = isUnreadRule(row, task);
  const entry = entryOf(String(context.state.get("account")), timeZone, task);
  const finishes = done && task.checked !== true;
  // A close would end what was to repeat.
  const stays = finishes && !wasDone && isUnread;
  if (finishes && !stays && (wasDone || !isPast(row, entry, context))) {
    // A close would move a repeating task that was completed to its next occurrence.
    const [type, args] = wasDone
      ? [
          "item_complete",
          {
            id: made,
            completed_at: change.changed.has("completed_at")
              ? item.properties["completed_at"]
              : kept.task.completed_at,
            // Leaves the account's completion statistics alone (Sync API, Complete item, read 2026-12-22).
            from_undo: true,
          },
        ]
      : ["item_close", { id: made }];
    const answer = await todoist.one(type, uuidFor(item.id, made, type), args);
    if (answer !== "ok") {
      const error = notTaken(answer, "completing it");
      if (error instanceof Unreachable) throw error;
      context.log.condition(
        `restored-open:${item.id}`,
        `${item.id} was completed, and is open now that it was made again as task ${made}: ${error.message}`,
      );
    }
  }
  if (kept === undefined) {
    const unknown = leftOut(everyField, [
      ...context.written(todoistTask.id),
      ...change.changed,
    ]);
    if (unknown.length > 0) {
      context.log.condition(
        `restored-without:${item.id}`,
        `the ${listed.format(unknown)} of task ${taskId}, which the mapping leaves out, aren't known, so ${item.id} was made again in Todoist without them`,
      );
    }
  }
  placedElsewhere(row, change.changed, task, context);
  if (isUnread) throw unreadable(task, stays);
  return true;
}

// The row as the task is made again from it, with what Todoist held for all that nobody changed in Marfa.
function remakeRow(
  { item, changed }: Change,
  kept: BeforeTrash,
  edited: ReadonlySet<string>,
  timeZone: string,
  written: readonly string[],
): Item {
  const row = withHeldDue(
    withHeld(item, kept, changed),
    edited,
    kept.task.due,
    timeZone,
    written,
  );
  // A date the person cleared doesn't come back with a recurrence the row never held.
  if (edited.has("due_at") && typeof item.properties["due_at"] !== "string")
    row.properties["recurrence_text"] = item.properties["recurrence_text"];
  return row;
}

function leavesParent(changed: ReadonlySet<string>): boolean {
  return changed.has("project_id") || changed.has("section_id");
}

function placedElsewhere(
  { id, properties }: Item,
  changed: ReadonlySet<string>,
  task: TodoistItem,
  context: WatchContext<OutboundSettings>,
): void {
  if (typeof task.parent_id === "string") return;
  const project = placeOf(properties["project_id"]);
  const section = placeOf(properties["section_id"]);
  const [gone, instead] =
    placeOf(properties["parent_id"]) !== undefined && !leavesParent(changed)
      ? [`the task ${id} was a subtask of`, "as a task of its own"]
      : project !== undefined && project !== task.project_id
        ? [`project ${project}`, "in the Inbox"]
        : section !== undefined && section !== task.section_id
          ? [`section ${section}`, "at its project's root"]
          : [];
  if (gone !== undefined) {
    context.log.condition(
      `restored-elsewhere:${id}`,
      `Todoist no longer has ${gone}, so ${id} was made again ${instead ?? ""}`,
    );
  }
}

// The run archives the rows of a project once, when it goes, so a row
// restored in Marfa stays restored, with its reason named. A restore that
// came with an edit is refused rather than declined, since a decline puts
// the edit back, and Todoist takes the edit of a task in an archived project.
async function declineShelved(
  projectId: unknown,
  taskId: string,
  todoist: Door,
  context: WatchContext<OutboundSettings>,
  change: Change,
): Promise<void> {
  if (typeof projectId !== "string") return;
  const inUse = context.state.get("projects");
  if (Array.isArray(inUse) && inUse.includes(projectId)) return;
  const project = await todoist.project(projectId);
  if (project === "unknown") {
    throw shelved(
      change,
      `Todoist no longer has project ${projectId}, deleted or left by the account, so task ${taskId} cannot be brought back`,
    );
  }
  if (project === "forbidden" || !isGone(project)) return;
  throw shelved(
    change,
    `Todoist's project ${project.name ?? projectId} is archived, so task ${taskId} stays there; unarchive the project in Todoist to bring back its tasks`,
  );
}

function shelved(change: Change, message: string): Error {
  return change.changed.size === 0
    ? new Declined(message)
    : new Refused(message);
}

async function archivedProject(
  projectId: string,
  todoist: Door,
  signal: AbortSignal,
): Promise<Refused> {
  let name = projectId;
  try {
    const project = await todoist.project(projectId);
    if (typeof project === "object" && project.name !== undefined) {
      name = project.name;
    }
  } catch (error) {
    if (signal.aborted) throw error;
  }
  return new Refused(
    `Todoist's project ${name} is archived, so a task cannot be created in it; unarchive the project in Todoist, or move the row to another project`,
  );
}

async function held(
  taskId: string,
  kind: Change["kind"],
  todoist: Door,
): Promise<TodoistItem | undefined> {
  const task = await todoist.task(taskId);
  if (task === "forbidden" || task === "unknown") {
    throw new Refused(unreached(taskId, task));
  }
  if (task === "deleted") {
    // An archive owes a deleted task nothing; the sync that brings the deletion archives the row of any other change.
    if (kind === "archived") return undefined;
    throw new Refused(`Todoist deleted task ${taskId}`);
  }
  return task;
}

async function sync(
  item: Item,
  changed: ReadonlySet<string>,
  taskId: string,
  task: TodoistItem,
  timeZone: string,
  written: readonly string[],
  lang: Lang,
  todoist: Door,
): Promise<boolean> {
  const wanted = argsOf(
    withHeldDue(item, changed, task.due, timeZone, written),
    timeZone,
    written,
  );
  const changes = onlyChanged(differing(wanted, task, timeZone), changed);
  // A due date the row leaves out, and nobody cleared, stands when its precision or timezone changes.
  const dated =
    changed.has("due_at") || typeof item.properties["due_at"] === "string";
  if (!dated) delete changes.due;
  const zone =
    dated && changed.has("timezone") ? wanted.due?.timezone : undefined;
  if (
    zone !== undefined &&
    changes.due === undefined &&
    zone !== task.due?.timezone
  ) {
    changes.due = wanted.due;
  }
  if (changes.due !== undefined && changes.due !== null) {
    changes.due = moved(changes.due.date, task.due, timeZone, zone);
  }
  // A recurring task always has a date, so one whose date alone a person
  // cleared is put back. With other edits, those are carried and the date
  // comes back with the next read.
  if (changes.due === null && wanted.recurrence_text !== undefined) {
    if (Object.keys(changes).length === 1) {
      throw new Declined(
        `A repeating task needs a date, so clearing the date of ${item.id} is not sent; clear its recurrence first`,
      );
    }
    delete changes.due;
  }
  const diff = sendable(
    changes,
    typeof changes.recurrence_text === "string" ? await lang() : undefined,
    heldDue(task.due),
  );
  if (Object.keys(diff).length === 0) return false;
  const args = { id: taskId, ...diff };
  const uuid = commandId(item, "item_update", args, task);
  const answer = await todoist.one("item_update", uuid, args);
  if (answer !== "ok") throw notTaken(answer, `updating task ${taskId}`);
  return true;
}

// Goes before a move, so one that Todoist refuses never holds the completion back.
async function finish(
  item: Item,
  task: TodoistItem,
  isNew: boolean,
  todoist: Door,
): Promise<void> {
  const closes = isCompleted(item);
  const type = closes ? "item_close" : "item_uncomplete";
  const args = { id: task.id };
  const answer = await todoist.one(
    type,
    // A repeating task is open again after its close, so a create sent again can't tell whether that landed. One uuid for the task's life lets Todoist tell.
    closes && isNew && task.due?.is_recurring === true
      ? uuidFor(item.id, task.id, type)
      : commandId(item, type, args, task),
    args,
  );
  if (answer !== "ok") {
    throw notTaken(
      answer,
      `${closes ? "closing" : "reopening"} task ${task.id}`,
    );
  }
}

async function move(
  item: Item,
  task: TodoistItem,
  changed: ReadonlySet<string>,
  unfinished: boolean,
  todoist: Door,
): Promise<void> {
  const to = destination(item, task, changed);
  if (to === undefined) return;
  const args = { id: task.id, ...to };
  const uuid = commandId(item, "item_move", args, task);
  const answer = await todoist.one("item_move", uuid, args);
  if (answer === "ok") return;
  if (unfinished && (isProjectGone(answer) || isSectionGone(answer))) return;
  throw notMoved(answer, task.id, to);
}

// Todoist keeps text it cannot read as a recurrence, sent with a date, as that
// of a task due once rather than refusing it (seen live in October 2026).
function isUnreadRule(
  { properties: { recurrence_text: text } }: Item,
  task: TodoistItem,
): boolean {
  return (
    typeof text === "string" && text !== "" && task.due?.is_recurring !== true
  );
}

export function keepsUnread(words: unknown, due: TodoistItem["due"]): boolean {
  return (
    typeof words === "string" &&
    words !== "" &&
    due?.is_recurring !== true &&
    due?.string?.trim() === words.trim()
  );
}

// Goes before a close, which would end the series of a task that is due once.
async function putBack(
  item: Item,
  task: TodoistItem,
  rule: string,
  lang: string | null | undefined,
  todoist: Door,
): Promise<void> {
  const args = {
    id: task.id,
    due: recurring(heldDue(task.due), rule, lang ?? undefined),
  };
  const uuid = commandId(item, "item_update", args, task);
  const answer = await todoist.one("item_update", uuid, args);
  if (answer !== "ok") {
    throw notTaken(answer, `putting back the recurrence of task ${task.id}`);
  }
}

function unreadable(
  { id, checked }: TodoistItem,
  stays: boolean,
  repeats = false,
): Refused {
  const left = !repeats
    ? `is due once${stays ? " and isn't completed" : ""}`
    : checked === true
      ? "keeps its old repeat, but it's completed, so it repeats again only once it's reopened"
      : "keeps its old repeat";
  return new Refused(
    `Todoist could not read the words in recurrence_text, so task ${id} ${left}`,
  );
}

function unreached(taskId: string, answer: "forbidden" | "unknown"): string {
  return answer === "forbidden"
    ? `Todoist refuses access to task ${taskId}`
    : `Todoist does not answer task ${taskId} for this token`;
}

// Todoist keeps the date sent, but a date alone ends a recurrence and moves
// a time to the account's zone (seen live in October 2026): the recurrence
// goes with it, and the time stays fixed in the task's zone or floating. A
// floating time the clocks show twice is fixed in the account's zone instead,
// and a time is fixed in a zone the row changed.
function moved(
  date: string,
  have: TodoistItem["due"],
  timeZone: string,
  named: string | undefined,
): Due {
  const timed = date.includes("T");
  const held =
    named ?? (typeof have?.timezone === "string" ? have.timezone : undefined);
  const floating =
    timed && held === undefined && /T[^Z]*$/.test(have?.date ?? "")
      ? floatingTime(date, timeZone)
      : undefined;
  const zone =
    held ??
    (timed && floating === undefined && /T[^Z]*$/.test(have?.date ?? "")
      ? timeZone
      : undefined);
  return {
    ...(have?.is_recurring === true &&
      typeof have.string === "string" && {
        string: have.string,
        ...(typeof have.lang === "string" && { lang: have.lang }),
      }),
    date: floating ?? date,
    ...(timed && zone !== undefined && { timezone: zone }),
  };
}

interface Adding {
  op: "add";
  uuid: string;
  temp_id: string;
  args: Record<string, JsonValue>;
}

function addingOf(value: JsonValue): Adding | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const { op, uuid, temp_id, args } = value as Readonly<
    Record<string, JsonValue>
  >;
  return op === "add" &&
    typeof uuid === "string" &&
    typeof temp_id === "string" &&
    typeof args === "object" &&
    args !== null &&
    !Array.isArray(args)
    ? { op, uuid, temp_id, args: args as Record<string, JsonValue> }
    : undefined;
}

export function createUnanswered(intent: OutboundIntent): boolean {
  return !intent.acknowledged && addingOf(intent.request) !== undefined;
}

async function adding(
  change: Change,
  timeZone: string,
  written: readonly string[],
  lang: Lang,
  replacing?: string,
): Promise<Adding> {
  const { item, refused } = change;
  const labels = change.tags?.added;
  // `again` makes a restore a new create, not the first create's answer
  // again, and a create after a refused one a new command, since the refused
  // one made nothing.
  const again = [
    ...(replacing === undefined ? [] : [replacing]),
    ...(refused === undefined ? [] : [refused]),
  ];
  const p = item.properties;
  const wanted = argsOf(item, timeZone, written);
  const args = sendable(
    wanted,
    wanted.recurrence_text === undefined ? undefined : await lang(),
    null,
  );
  return {
    op: "add",
    uuid: uuidFor(item.id, "item_add", ...again),
    temp_id: uuidFor(item.id, "temp_id", ...again),
    args: JSON.parse(
      JSON.stringify({
        ...args,
        ...(typeof p["project_id"] === "string" && {
          project_id: p["project_id"],
        }),
        ...(typeof p["section_id"] === "string" && {
          section_id: p["section_id"],
        }),
        ...(labels !== undefined && labels.length > 0 && { labels }),
      }),
    ) as Record<string, JsonValue>,
  };
}

async function addingAgain(
  change: Change,
  kept: BeforeTrash | undefined,
  edited: ReadonlySet<string>,
  replacing: string,
  timeZone: string,
  todoist: Door,
  context: WatchContext<OutboundSettings>,
): Promise<Adding> {
  const { item, changed } = change;
  const { due, deadline, duration, labels } = kept?.task ?? {};
  const heldLang = due?.lang;
  const sending = await adding(
    change,
    timeZone,
    context.written(todoistTask.id),
    typeof heldLang === "string" && !edited.has("recurrence_text")
      ? () => Promise.resolve(heldLang)
      : langFor(context, todoist),
    replacing,
  );
  const args: Record<string, unknown> = { ...sending.args };
  const sent = args["due"] as SentDue | null | undefined;
  if (kept !== undefined && edited.size === 0) {
    args["due"] =
      due == null
        ? null
        : recurring(
            heldDue(due),
            recurrenceTextOf(due) ?? null,
            heldLang ?? undefined,
          );
  } else if (due != null && sent?.date !== undefined) {
    args["due"] = recurring(
      moved(
        sent.date,
        due,
        timeZone,
        edited.has("timezone")
          ? zoneNamed(item.properties["timezone"])
          : undefined,
      ),
      sent.string ?? null,
      sent.lang,
    );
  }
  const parentId = placeOf(item.properties["parent_id"]);
  const parent =
    parentId === undefined || leavesParent(changed)
      ? undefined
      : await standingParent(change, parentId, todoist, context);
  if (parent !== undefined) {
    args["parent_id"] = parent.id;
    if (typeof parent.project_id === "string")
      args["project_id"] = parent.project_id;
    delete args["section_id"];
  }
  const order = item.properties["child_order"];
  const tagged = (change.tags?.added.length ?? 0) > 0;
  return {
    ...sending,
    args: jsonOf({
      ...args,
      ...(typeof order === "number" && { child_order: order }),
      ...(deadline && { deadline }),
      ...(duration && { duration }),
      ...(!tagged && labels && { labels }),
    }) as Record<string, JsonValue>,
  };
}

const parentWaitMs = 86_400_000;

async function standingParent(
  { attempted }: Change,
  id: string,
  todoist: Door,
  context: WatchContext<OutboundSettings>,
): Promise<TodoistItem | undefined> {
  const same = await todoist.task(id);
  if (typeof same === "object") return same;
  const { items } = await context.inspect(todoistTask.id, { links: [id] });
  if (
    items.some(({ state }) => state === "active") &&
    (attempted === undefined ||
      Date.now() - Date.parse(attempted) < parentWaitMs)
  ) {
    throw new Unreachable(
      `task ${id}, which this one is a subtask of, is to be made again in Todoist first`,
    );
  }
  const account = context.state.get("account");
  if (typeof account !== "string") return undefined;
  // The row keeps its `source_id` when its task is made again under a new ID.
  const [parent] = (
    await context.inspect(todoistTask.id, {
      source_ids: [sourceId(account, id)],
    })
  ).items;
  const again = parent && linkOf(parent);
  if (again === undefined || again === id) return undefined;
  const found = await todoist.task(again);
  return typeof found === "object" ? found : undefined;
}

// Made in the Inbox rather than not at all, under ids of its own, apart from the refused command's. Todoist makes a task whose section is gone at its project's root, so only a project gone is refused.
function inInbox(sent: Adding): Adding {
  const args = Object.fromEntries(
    Object.entries(sent.args).filter(
      ([name]) => name !== "project_id" && name !== "section_id",
    ),
  );
  return {
    op: "add",
    uuid: uuidFor(sent.uuid, "inbox"),
    temp_id: uuidFor(sent.temp_id, "inbox"),
    args,
  };
}

// Todoist skips a command whose uuid a successful command already used, for at least 14 days, and still maps its temp_id (Sync API, Command UUID, read 2026-12-04), so the create kept in the journal is sent as it was kept until Todoist names the task it made.
async function add(
  change: Change,
  making: () => Promise<Adding>,
  todoist: Door,
  context: WatchContext<OutboundSettings>,
  { link = true }: { link?: boolean } = {},
): Promise<string> {
  const { item } = change;
  const held =
    context.outbound.get(item.id) ??
    (await context.outbound.save(change, {
      request: (await making()) as unknown as JsonValue,
      baseline: null,
    }));
  let sending = addingOf(held.request);
  if (sending === undefined) {
    throw new Refused(
      `The write kept for task ${item.id} is not one this connector makes`,
    );
  }
  let token = held.token;
  for (;;) {
    const answer = await todoist.send([
      {
        type: "item_add",
        uuid: sending.uuid,
        temp_id: sending.temp_id,
        args: sending.args,
      },
    ]);
    const status = answer.sync_status[sending.uuid];
    if (status === "ok") {
      const taskId = answer.temp_id_mapping?.[sending.temp_id];
      if (taskId === undefined) {
        throw new Refused(
          "Todoist took the create without naming the task it made; link the row to its task by hand",
        );
      }
      if (link) await context.setLink(item, taskId);
      return taskId;
    }
    const projectId = sending.args["project_id"];
    if (isProjectGone(status) && projectId !== undefined) {
      sending = inInbox(sending);
      token = (
        await context.outbound.advance(item.id, token, {
          request: sending as unknown as JsonValue,
          baseline: null,
        })
      ).token;
      continue;
    }
    if (isProjectArchived(status) && typeof projectId === "string") {
      throw await archivedProject(projectId, todoist, context.signal);
    }
    throw notTaken(status, "creating a task");
  }
}

class Door {
  constructor(
    private readonly base: string,
    private readonly token: string,
    private readonly signal: AbortSignal,
  ) {}

  send(commands: readonly Command[]): Promise<CommandAnswer> {
    return send(this.base, this.token, commands, this.signal);
  }

  async one(
    type: string,
    uuid: string,
    args: Record<string, unknown>,
  ): Promise<"ok" | CommandError | undefined> {
    const answer = await this.send([{ type, uuid, args }]);
    return answer.sync_status[uuid];
  }

  task(id: string): Promise<TaskAnswer> {
    return getTask(this.base, this.token, id, this.signal);
  }

  everything(): Promise<SyncAnswer> {
    return this.since(firstSync);
  }

  since(syncToken: string): Promise<SyncAnswer> {
    return syncTodoist(this.base, this.token, syncToken, this.signal);
  }

  completed(project: string): Promise<TodoistItem[] | "forbidden"> {
    return completed(this.base, this.token, new Date(), this.signal, project);
  }

  project(id: string): Promise<ProjectAnswer> {
    return getProject(this.base, this.token, id, this.signal);
  }

  user(): Promise<SyncAnswer["user"]> {
    return user(this.base, this.token, this.signal);
  }
}
