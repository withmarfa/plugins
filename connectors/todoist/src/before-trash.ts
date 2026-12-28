import type { Entry, Item, JsonValue } from "@withmarfa/connector";
import { entryOf, recurrenceTextOf, type TodoistItem } from "./todoist.js";

export interface BeforeTrash {
  readonly task: Partial<TodoistItem>;
  // The row's own due date as it went to the bin, and Todoist's then, which tell an edit made there.
  readonly dated: Readonly<Record<string, JsonValue>>;
  readonly theirs?: Readonly<Record<string, JsonValue>>;
}

const dueFields = [
  "due_at",
  "precision",
  "timezone",
  "recurrence_text",
] as const;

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

function saysLabels(written: readonly string[]): boolean {
  return written.some((name) => /^@tags(:|$)/.test(name));
}

export function beforeTrash(
  task: TodoistItem,
  { properties }: Item,
  written: readonly string[],
  now: Entry,
): BeforeTrash {
  const names = [
    ...(Object.keys(rowField) as (keyof typeof rowField)[]).filter(
      (name) => !written.includes(rowField[name]),
    ),
    ...onlyTodoist,
    ...(saysLabels(written) ? [] : (["labels"] as const)),
  ];
  return {
    task: Object.fromEntries(
      names.flatMap((name) => (name in task ? [[name, task[name]]] : [])),
    ),
    dated: dueOf(properties),
    theirs: dueOf(now.properties),
  };
}

const dueOf = (
  properties: Readonly<Record<string, unknown>>,
): Record<string, JsonValue> =>
  Object.fromEntries(
    dueFields.flatMap((field) => {
      const value = properties[field] as JsonValue | undefined;
      return value === undefined ? [] : [[field, value]];
    }),
  );

export function beforeTrashOf(
  value: JsonValue | undefined,
): BeforeTrash | undefined {
  const kept = value as Partial<BeforeTrash> | null | undefined;
  return typeof kept?.task === "object" && typeof kept.dated === "object"
    ? (kept as BeforeTrash)
    : undefined;
}

export function leftOut(
  task: TodoistItem,
  written: Iterable<string>,
): string[] {
  const said = new Set(written);
  const lacks = (field: string, value: unknown): boolean =>
    !said.has(field) && value != null && value !== "" && value !== false;
  const { due, deadline, duration, labels } = task;
  return [
    lacks("title", task.content) && "name",
    lacks("description", task.description) && "description",
    lacks("priority", (task.priority ?? 1) > 1) && "priority",
    (lacks("due_at", due?.date) ||
      lacks("precision", due?.date?.includes("T")) ||
      lacks("timezone", due?.timezone)) &&
      "due date",
    lacks("recurrence_text", recurrenceTextOf(due)) && "recurrence",
    lacks("status", task.checked) && "completion",
    lacks("deadline", deadline?.date) && "deadline",
    lacks("duration", duration?.amount) && "duration",
    !saysLabels([...said]) && (labels?.length ?? 0) > 0 && "labels",
    lacks("project_id", task.project_id) && "project",
    lacks("section_id", task.section_id) && "section",
    lacks("parent_id", task.parent_id) && "parent task",
  ].filter((word) => word !== false);
}

export function withHeld(
  item: Item,
  { task }: BeforeTrash,
  changed: ReadonlySet<string>,
): Item {
  const theirs = entryOf("", "UTC", { id: "", content: "", ...task });
  return {
    ...item,
    properties: {
      ...item.properties,
      ...Object.fromEntries(
        Object.entries(rowField)
          .filter(
            ([name, field]) =>
              task[name as keyof typeof rowField] != null &&
              item.properties[field] == null &&
              !changed.has(field),
          )
          .map(([, field]) => [field, theirs.properties[field]]),
      ),
    },
  };
}

// The parts of the due date that a person changed since the task went to the bin.
export function redated(
  { properties }: Item,
  { dated, theirs = dated }: BeforeTrash,
  changed: ReadonlySet<string>,
  written: readonly string[],
): ReadonlySet<string> {
  return new Set(
    dueFields.filter(
      (field) =>
        changed.has(field) ||
        (written.includes(field) &&
          ![dated, theirs].some(
            (held) => (properties[field] ?? null) === (held[field] ?? null),
          )),
    ),
  );
}
