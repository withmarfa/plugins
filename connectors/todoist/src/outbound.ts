import {
  Declined,
  LinkTaken,
  Refused,
  Unreachable,
  overHold,
  type Change,
  type Deleting,
  type DeletingFrom,
  type JsonValue,
  type OutboundIntent,
  type PreflightContext,
  type SettingsDeclaration,
  type Item,
  type WatchContext,
} from "@withmarfa/connector";
import {
  asksPerRun,
  completed,
  describeError,
  dueFor,
  dueOf,
  firstSync,
  getProject,
  getTask,
  langOf,
  isGone,
  namedZoneOf,
  priorityFor,
  recurrenceTextOf,
  sourceId,
  sync as syncTodoist,
  send,
  defaultBase,
  timezoneOf,
  zoneNamed,
  zoneOfDue,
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
  beforeTrashOf,
  leftOut,
  Said,
  subtaskOf,
  unsaid,
  withHeld,
  type BeforeTrash,
  type Subtask,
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

export function argsOf(item: Item, timeZone: string): TaskArgs {
  const p = item.properties;
  const due = dueFor(p["due_at"], p["precision"], timeZone);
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
): Item {
  const p = item.properties;
  const held = dueOf(due, timeZone);
  const theirs = {
    due_at: held?.due_at,
    precision: held?.precision ?? p["precision"],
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
    throw error;
  }
}

function isCompleted(item: Item): boolean {
  return item.properties["status"] === "completed";
}

// The row's moment is in the id because a transition moves no version: a
// restore carried as an edit must not reuse the edit before it. A run replayed
// after a failure shows the same row, so it sends the same command.
function commandId(item: Item, type: string): string {
  return uuidFor(item.id, String(item.version), item.updated_at, type);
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
  const { from, ...survey } = await delivering(() =>
    deleting(
      going,
      unanswered,
      new Door(base, context.env.todoist_api_token, context.signal),
    ),
  );
  context.holdDeletes({ vendor: "Todoist", things: "tasks", from });
  const links = new Set<string>();
  const walk = [...going].flatMap(([id, trashed]) => (trashed ? [id] : []));
  for (const id of walk) {
    const parent = survey.tasks.get(id)?.parent_id;
    if (typeof parent === "string") links.add(parent);
    for (const child of survey.children.get(id) ?? []) {
      if (links.has(child)) continue;
      links.add(child);
      walk.push(child);
    }
  }
  const rows =
    links.size === 0
      ? []
      : (await context.inspect(todoistTask.id, { links: [...links] })).items;
  surveys.set(context, {
    ...survey,
    rows: new Map(rows.map((row) => [linkOf(row) ?? "", row])),
    kept: new Set(),
  });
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

// What Todoist held as the run began, for the deletes it sends.
interface Survey {
  // Without a task the run has sent a change to since.
  readonly tasks: Map<string, TodoistItem>;
  readonly children: Map<string, string[]>;
  readonly gone: ReadonlySet<string>;
  readonly rows: ReadonlyMap<string, Item>;
  readonly kept: Set<string>;
}

const surveys = new WeakMap<object, Survey>();

async function deleting(
  going: ReadonlyMap<string, boolean>,
  unanswered: readonly Deleting[],
  todoist: Door,
): Promise<
  { from: DeletingFrom[] } & Pick<Survey, "tasks" | "children" | "gone">
> {
  const { items, projects } = await todoist.everything();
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
  const unlisted = [...going.keys()].filter((id) => !open.has(id));
  for (const id of unlisted.slice(0, asksPerRun)) {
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
  for (const project of affected) {
    const done = await todoist.completed(project);
    if (done === "forbidden") continue;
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
    const project = known.get(id)?.project_id;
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
  const read = { tasks: known, children, gone };
  if (overHold(count, accountSize))
    return {
      ...read,
      from: [{ where: "in the account", size: accountSize, deletes: all }],
    };
  const from = [
    ...[...byProject].map(([project, deletes]) => ({
      where: `in ${named.get(project) ?? project}`,
      size: sizes.get(project) ?? 0,
      deletes,
    })),
    ...(inAccount.length > 0
      ? [{ where: "in the account", size: accountSize, deletes: inAccount }]
      : []),
  ];
  return { ...read, from };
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
      () => adding(change, timeZone, lang),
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
      await keepHeld(item, taskId, change.beforeTrash, context, todoist);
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

  const task = await held(taskId, kind, todoist);
  if (task === undefined) return;
  await sync(
    item,
    kind,
    changed,
    taskId,
    task,
    timeZone,
    lang,
    todoist,
    unfinished,
    statusChanged,
  );
  await readBack(
    item,
    made ? undefined : changed,
    taskId,
    task.due,
    timeZone,
    todoist,
  );
}

async function keepHeld(
  item: Item,
  taskId: string,
  before: JsonValue | undefined,
  context: WatchContext<OutboundSettings>,
  todoist: Door,
): Promise<void> {
  const survey = surveys.get(context);
  if (survey?.kept.has(item.id) === true) return;
  const reading = async (id: string): Promise<TodoistItem | undefined> => {
    if (survey?.gone.has(id) === true) return undefined;
    const found = survey?.tasks.get(id) ?? (await todoist.task(id));
    return typeof found === "string" ? undefined : found;
  };
  const task = await reading(taskId);
  // Gone since a trash whose answer was lost, which kept what it held.
  if (task === undefined) return;
  const below: Subtask[] = [];
  const walk = [taskId];
  for (const parent of walk) {
    for (const id of survey?.children.get(parent) ?? []) {
      const one = await reading(id);
      if (one === undefined || one.parent_id !== parent) continue;
      const row = survey?.rows.get(id);
      if (row?.state === "trashed") {
        await keepHeld(row, id, undefined, context, todoist);
        continue;
      }
      below.push(subtaskOf(one, row !== undefined));
      walk.push(id);
    }
  }
  const said = new Said(context.written(todoistTask.id));
  const parentRow = survey?.rows.get(task.parent_id ?? "")?.source_id;
  const kept = {
    task: unsaid(task, said),
    ...(parentRow != null && { parentRow }),
  };
  if (
    Object.keys(kept.task).length === 0 &&
    parentRow == null &&
    below.length === 0 &&
    before === undefined &&
    isCompleted(item) === (task.checked === true) &&
    leftOut(everyField, [], said).length === 0
  )
    return;
  const keep = (value: Partial<BeforeTrash>): Promise<boolean> =>
    context.keepBeforeTrash(item, value as unknown as JsonValue);
  if (!(await keep({ ...kept, below }))) {
    const lost = leftOut(task, below, said);
    if (lost.length > 0) {
      throw new Declined(
        `the mapping leaves out the ${listed.format(lost)} of task ${taskId}${below.length > 0 ? " and its subtasks" : ""}, which is too long to keep for a restore, so it stays in Todoist though it is in the bin in Marfa`,
      );
    }
    if (below.length > 0) {
      await keep(kept);
      context.log.condition(
        `subtasks-not-kept:${item.id}`,
        `Todoist deletes the ${String(below.length)} subtasks of task ${taskId} with it, too many to keep, so a restore of ${item.id} makes it without them; bring back each subtask's own row`,
      );
    }
  }
  survey?.kept.add(item.id);
}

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
  const kept = beforeTrashOf(change.beforeTrash);
  const said = new Said(context.written(todoistTask.id), change.changed);
  const row = withHeld(item, kept.task, said, timeZone);
  let made: string;
  try {
    made = await add(
      change,
      () =>
        addingAgain(
          { ...change, item: row },
          kept,
          said,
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
  const sending = addingOf(context.outbound.get(item.id)?.request ?? null);
  if (sending?.below !== undefined) {
    await addBelow(sending.uuid, sending.below, task, todoist, context);
  }
  const wasDone = kept.task.checked === true;
  const done =
    change.changed.has("status") &&
    (change.statusAsAgreed !== true || change.beforeTrash === undefined)
      ? isCompleted(item)
      : wasDone;
  if (done && task.checked !== true) {
    // A close would move a repeating task that was completed to its next occurrence.
    const [type, args] = wasDone
      ? [
          "item_complete",
          completing(
            made,
            change.changed.has("completed_at")
              ? item.properties["completed_at"]
              : kept.task.completed_at,
          ),
        ]
      : ["item_close", { id: made }];
    const answer = await todoist.one(type, uuidFor(item.id, made, type), args);
    if (answer !== "ok") throw notTaken(answer, `completing task ${made}`);
  }
  if (change.beforeTrash === undefined) {
    const unknown = leftOut(everyField, [], said);
    if (unknown.length > 0) {
      context.log.condition(
        `restored-without:${item.id}`,
        `the ${listed.format(unknown)} of task ${taskId}, which the mapping leaves out, aren't known, so ${item.id} was made again in Todoist without them`,
      );
    }
  }
  placedElsewhere(row, change.changed, task, context);
  await readBack(row, undefined, made, task.due, timeZone, todoist);
  return true;
}

function completing(id: string, at: unknown): Record<string, unknown> {
  return {
    id,
    ...(typeof at === "string" && { completed_at: at }),
    // Leaves the account's completion statistics alone (Sync API, Complete item, read 2026-12-22).
    from_undo: true,
  };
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
  kind: Change["kind"],
  changed: ReadonlySet<string>,
  taskId: string,
  task: TodoistItem,
  timeZone: string,
  lang: Lang,
  todoist: Door,
  unfinished = false,
  authoriseStatus = false,
): Promise<void> {
  const wanted = argsOf(
    withHeldDue(item, changed, task.due, timeZone),
    timeZone,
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
  if (Object.keys(diff).length > 0) {
    const answer = await todoist.one(
      "item_update",
      commandId(item, "item_update"),
      { id: taskId, ...diff },
    );
    if (answer !== "ok") throw notTaken(answer, `updating task ${taskId}`);
  }
  // The close or reopen goes first, so a move Todoist refuses never holds
  // the completion back.
  const completed = isCompleted(item);
  if (authoriseStatus && completed !== (task.checked === true)) {
    const type = completed ? "item_close" : "item_uncomplete";
    const answer = await todoist.one(type, commandId(item, type), {
      id: taskId,
    });
    if (answer !== "ok") {
      throw notTaken(
        answer,
        `${completed ? "closing" : "reopening"} task ${taskId}`,
      );
    }
  }
  const move = destination(item, task, changed);
  if (move === undefined) return;
  const answer = await todoist.one("item_move", commandId(item, "item_move"), {
    id: taskId,
    ...move,
  });
  if (answer === "ok") return;
  if (unfinished && (isProjectGone(answer) || isSectionGone(answer))) return;
  throw notMoved(answer, taskId, move);
}

// Todoist keeps text it cannot read as a recurrence, sent with a date, as a
// task due once rather than refusing it (seen live in October 2026), so a
// task made with the row's recurrence, or sent one the row changed, is read
// back once the other fields have landed. A task that repeated before is
// given its recurrence again, on the date it holds now.
async function readBack(
  item: Item,
  changed: ReadonlySet<string> | undefined,
  taskId: string,
  before: TodoistItem["due"],
  timeZone: string,
  todoist: Door,
): Promise<void> {
  const recurrence_text = argsOf(item, timeZone).recurrence_text;
  if (typeof recurrence_text !== "string") return;
  if (changed !== undefined && !changed.has("recurrence_text")) return;
  const task = await todoist.task(taskId);
  if (typeof task !== "object" || task.due?.is_recurring === true) return;
  const kept = recurrenceTextOf(before);
  if (kept === undefined) {
    throw new Refused(
      `Todoist could not read the recurrence "${recurrence_text}", so task ${taskId} is due once`,
    );
  }
  const answer = await todoist.one(
    "item_update",
    commandId(item, "item_update:recurrence"),
    {
      id: taskId,
      due: recurring(
        heldDue(task.due),
        kept,
        typeof before?.lang === "string" ? before.lang : undefined,
      ),
    },
  );
  if (answer !== "ok") {
    throw notTaken(answer, `putting back the recurrence of task ${taskId}`);
  }
  throw new Refused(
    `Todoist could not read the recurrence "${recurrence_text}", so task ${taskId} keeps repeating "${kept}"`,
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
  // The task's subtasks, made after it.
  below?: readonly Subtask[];
}

function addingOf(value: JsonValue): Adding | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const { op, uuid, temp_id, args, below } = value as Readonly<
    Record<string, JsonValue>
  >;
  return op === "add" &&
    typeof uuid === "string" &&
    typeof temp_id === "string" &&
    typeof args === "object" &&
    args !== null &&
    !Array.isArray(args)
    ? {
        op,
        uuid,
        temp_id,
        args: args as Record<string, JsonValue>,
        ...(Array.isArray(below) && { below: below as unknown as Subtask[] }),
      }
    : undefined;
}

export function createUnanswered(intent: OutboundIntent): boolean {
  return !intent.acknowledged && addingOf(intent.request) !== undefined;
}

async function adding(
  change: Change,
  timeZone: string,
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
  const wanted = argsOf(item, timeZone);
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
  kept: BeforeTrash,
  said: Said,
  replacing: string,
  timeZone: string,
  todoist: Door,
  context: WatchContext<OutboundSettings>,
): Promise<Adding> {
  const { item, changed } = change;
  const { task } = kept;
  const sameRecurrence =
    item.properties["recurrence_text"] === recurrenceTextOf(task.due);
  const heldLang = task.due?.lang;
  const sending = await adding(
    change,
    timeZone,
    sameRecurrence && typeof heldLang === "string"
      ? () => Promise.resolve(heldLang)
      : langFor(context, todoist),
    replacing,
  );
  const args = { ...sending.args };
  const due = args["due"] as SentDue | null | undefined;
  if (task.due != null && due?.date !== undefined) {
    const zone = zoneNamed(item.properties["timezone"]);
    const { date, timezone } = moved(
      due.date,
      task.due,
      timeZone,
      zone === zoneOfDue(task.due, timeZone) ? undefined : zone,
    );
    const { string: text, lang } = due;
    args["due"] = {
      date,
      ...(timezone !== undefined && { timezone }),
      ...(text !== undefined && { string: text }),
      ...(lang !== undefined && { lang }),
    };
  }
  const parentId = placeOf(item.properties["parent_id"]);
  const parent =
    parentId === undefined || leavesParent(changed)
      ? undefined
      : await standingParent(
          change,
          parentId,
          kept.parentRow,
          todoist,
          context,
        );
  if (parent !== undefined) {
    args["parent_id"] = parent.id;
    if (typeof parent.project_id === "string")
      args["project_id"] = parent.project_id;
    delete args["section_id"];
  }
  const order = item.properties["child_order"];
  const rows = await rowsOf(kept.below, context);
  const below = kept.below.filter(
    ({ id, row }) => row === undefined || rows.has(id),
  );
  return {
    ...sending,
    args: {
      ...args,
      ...(typeof order === "number" && { child_order: order }),
      ...onlyTodoistArgs(task),
      ...(change.tags === undefined &&
        !said.labels &&
        Array.isArray(task.labels) && { labels: task.labels }),
    },
    ...(below.length > 0 && { below }),
  };
}

// The rows of the subtasks still linked to the tasks that are gone, those in the bin left out.
async function rowsOf(
  below: readonly Subtask[],
  context: WatchContext<OutboundSettings>,
): Promise<Map<string, Item>> {
  if (below.length === 0) return new Map();
  const { items } = await context.inspect(todoistTask.id, {
    links: below.map(({ id }) => id),
  });
  return new Map(
    items
      .filter(({ state }) => state === "active" || state === "archived")
      .map((row) => [linkOf(row) ?? "", row]),
  );
}

function onlyTodoistArgs(
  task: Partial<TodoistItem>,
): Record<string, JsonValue> {
  const { deadline, duration } = task;
  return {
    ...(typeof deadline?.date === "string" && {
      deadline: { date: deadline.date },
    }),
    ...(duration?.amount !== undefined &&
      duration.unit !== undefined && {
        duration: { amount: duration.amount, unit: duration.unit },
      }),
  };
}

const parentWaitMs = 86_400_000;

async function standingParent(
  { attempted }: Change,
  id: string,
  row: string | undefined,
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
  const named =
    row ?? (typeof account === "string" ? sourceId(account, id) : undefined);
  if (named === undefined) return undefined;
  const again = (
    await context.inspect(todoistTask.id, { source_ids: [named] })
  ).items.map(linkOf)[0];
  if (again === undefined || again === id) return undefined;
  const found = await todoist.task(again);
  return typeof found === "object" ? found : undefined;
}

// Todoist takes up to 100 commands in a request (developer.todoist.com/api/v1, read 2026-12-22).
const commandsPerRequest = 100;

async function addBelow(
  uuid: string,
  below: readonly Subtask[],
  over: TodoistItem,
  todoist: Door,
  context: WatchContext<OutboundSettings>,
): Promise<void> {
  const being = new Set(below.map(({ id }) => id));
  const made = new Map<string, string>();
  const temp = (id: string): string => uuidFor(uuid, "temp_id", id);
  const now = (id: string): string => made.get(id) ?? temp(id);
  const commands: (() => Command)[] = [
    ...below.map((one) => (): Command => ({
      type: "item_add",
      uuid: uuidFor(uuid, "item_add", one.id),
      temp_id: temp(one.id),
      args: {
        content: one.content,
        ...(one.description !== undefined && { description: one.description }),
        ...(one.priority !== undefined && { priority: one.priority }),
        ...(one.labels != null && { labels: one.labels }),
        ...(one.child_order !== undefined && { child_order: one.child_order }),
        ...(one.due != null && {
          due: recurring(
            heldDue(one.due),
            recurrenceTextOf(one.due) ?? null,
            one.due.lang ?? undefined,
          ),
        }),
        ...onlyTodoistArgs(one),
        ...(over.project_id != null && { project_id: over.project_id }),
        parent_id:
          one.parent_id != null && being.has(one.parent_id)
            ? now(one.parent_id)
            : over.id,
      },
    })),
    // Deepest first, since a completion takes the task's subtasks with it.
    ...below
      .filter(({ checked }) => checked === true)
      .reverse()
      .map((one) => (): Command => ({
        type: "item_complete",
        uuid: uuidFor(uuid, "item_complete", one.id),
        args: completing(now(one.id), one.completed_at),
      })),
  ];
  for (let at = 0; at < commands.length; at += commandsPerRequest) {
    const sent = commands
      .slice(at, at + commandsPerRequest)
      .map((command) => command());
    const answer = await todoist.send(sent);
    for (const { uuid: id, type } of sent) {
      const status = answer.sync_status[id];
      if (status === "ok") continue;
      const error = notTaken(status, "it");
      if (error instanceof Unreachable) throw error;
      context.log.condition(
        `subtask-not-made:${over.id}:${id}`,
        `Todoist did not ${type === "item_add" ? "make" : "complete"} a subtask of task ${over.id} again: ${error.message}`,
      );
    }
    for (const { id } of below) {
      const to = answer.temp_id_mapping?.[temp(id)];
      if (to !== undefined) made.set(id, to);
    }
  }
  for (const [id, row] of await rowsOf(below, context)) {
    const to = made.get(id);
    if (to !== undefined) await context.setLink(row, to);
  }
}

// Made in the Inbox rather than not at all, under ids of its own, apart from the refused command's. Todoist makes a task whose section is gone at its project's root, so only a project gone is refused.
function inInbox(sent: Adding): Adding {
  const args = Object.fromEntries(
    Object.entries(sent.args).filter(
      ([name]) => name !== "project_id" && name !== "section_id",
    ),
  );
  return {
    ...sent,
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
    return syncTodoist(this.base, this.token, firstSync, this.signal);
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
