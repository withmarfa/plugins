import type { Item, JsonValue } from "@withmarfa/connector";
import {
  dueFor,
  entryOf,
  recurrenceTextOf,
  type TodoistItem,
} from "./todoist.js";

/** A task and the subtasks a delete of it takes, as `keepBeforeTrash` keeps them for a restore. */
export interface BeforeTrash {
  /** What the row doesn't say of the task. */
  readonly task: Partial<TodoistItem>;
  /** Names the parent's row, whose link moves when the parent is made again. */
  readonly parentRow?: string;
  /** Each after the task it is under. */
  readonly below: readonly Subtask[];
}

export type Subtask = TodoistItem & { readonly row?: true };

export class Said {
  private readonly fields: ReadonlySet<string>;
  readonly labels: boolean;

  constructor(written: readonly string[], changed: Iterable<string> = []) {
    this.fields = new Set([...written, ...changed]);
    this.labels = written.some((name) => /^@tags(:|$)/.test(name));
  }

  has(field: string): boolean {
    return this.fields.has(field);
  }
}

const rowField = {
  content: "title",
  description: "description",
  priority: "priority",
  project_id: "project_id",
  section_id: "section_id",
  parent_id: "parent_id",
  child_order: "child_order",
} as const;

const onlyTodoist = [
  "due",
  "deadline",
  "duration",
  "checked",
  "completed_at",
] as const;

function holds(field: string, value: unknown): boolean {
  return !(
    value === undefined ||
    value === null ||
    value === "" ||
    value === false ||
    (field === "priority" && value === 1) ||
    (Array.isArray(value) && value.length === 0)
  );
}

function taking(
  task: TodoistItem,
  fields: readonly (keyof TodoistItem)[],
): Partial<TodoistItem> {
  return Object.fromEntries(
    fields.flatMap((field) =>
      holds(field, task[field]) ? [[field, task[field]]] : [],
    ),
  );
}

export function unsaid(task: TodoistItem, said: Said): Partial<TodoistItem> {
  return taking(task, [
    ...(Object.keys(rowField) as (keyof typeof rowField)[]).filter(
      (field) => !said.has(rowField[field]),
    ),
    ...onlyTodoist,
    ...(said.labels ? [] : (["labels"] as const)),
  ]);
}

export function subtaskOf(task: TodoistItem, hasRow: boolean): Subtask {
  return {
    ...taking(task, [
      "description",
      "priority",
      "labels",
      "child_order",
      ...onlyTodoist,
    ]),
    id: task.id,
    content: task.content,
    ...(task.parent_id != null && { parent_id: task.parent_id }),
    ...(hasRow && { row: true }),
  };
}

/** What of the tasks only Todoist holds under the owner's mapping, in words; what no row can hold is left out. */
export function leftOut(
  task: TodoistItem,
  below: readonly TodoistItem[],
  said: Said,
): string[] {
  const all = [task, ...below];
  const lacks = (
    field: string,
    held: (one: TodoistItem) => unknown,
    of = all,
  ): boolean => !said.has(field) && of.some((one) => holds(field, held(one)));
  return [
    lacks("title", (one) => one.content) && "name",
    lacks("description", (one) => one.description) && "description",
    lacks("priority", (one) => one.priority) && "priority",
    lacks("due_at", (one) => one.due?.date) && "due date",
    lacks("recurrence_text", (one) => recurrenceTextOf(one.due)) &&
      "recurrence",
    lacks("status", (one) => one.checked) && "completion",
    !said.labels && all.some((one) => holds("", one.labels)) && "labels",
    lacks("project_id", (one) => one.project_id, [task]) && "project",
    lacks("section_id", (one) => one.section_id, [task]) && "section",
    lacks("parent_id", (one) => one.parent_id, [task]) && "parent task",
  ].filter((word): word is string => word !== false);
}

export function beforeTrashOf(value: JsonValue | undefined): BeforeTrash {
  const kept = value as Partial<BeforeTrash> | null | undefined;
  return {
    task: typeof kept?.task === "object" ? kept.task : {},
    ...(typeof kept?.parentRow === "string" && { parentRow: kept.parentRow }),
    below: Array.isArray(kept?.below) ? kept.below : [],
  };
}

/** The row with what it doesn't say as Todoist held it. */
export function withHeld(
  item: Item,
  task: Partial<TodoistItem>,
  said: Said,
  timeZone: string,
): Item {
  const { due_at, ...rest } = entryOf("", timeZone, {
    id: "",
    content: "",
    ...task,
  }).properties;
  const cleared =
    said.has("due_at") &&
    dueFor(item.properties["due_at"], undefined, timeZone) === null;
  const theirs = {
    ...rest,
    due_at,
    // A date the person cleared doesn't come back with a recurrence the row never held.
    ...(cleared && { recurrence_text: undefined }),
  };
  return {
    ...item,
    properties: {
      ...item.properties,
      ...Object.fromEntries(
        Object.entries(theirs).filter(
          ([field, value]) => value !== undefined && !said.has(field),
        ),
      ),
    },
  };
}
