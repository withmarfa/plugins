import type { Entry } from "@withmarfa/connector";
import { dayOf, UnsendableDate } from "@withmarfa/connector/zones";
import type { Json, Task, TaskList } from "./api.js";
import { childOf, inCollection, listType, taskType } from "./config.js";
import { datedOf, finerDate, plain, type Dated } from "./dates.js";

type Properties = Readonly<Record<string, unknown>>;

const untitledTask = "Untitled task";
export const untitledList = "Untitled list";

// Counted in UTF-16 units, as a string's `length` counts (Tasks API, live check 2026-12-17).
export const longestTitle = 1_024;
const longestNotes = 8_192;

function taskSourceId(account: string, id: string): string {
  return `${account}:task:${id}`;
}

export function listEntry(
  account: string,
  list: TaskList,
  defaultList: string | undefined,
): Entry {
  return {
    source_id: `${account}:list:${list.id}`,
    changed_at: list.updated,
    properties: {
      list_id: list.id,
      title: list.title === "" ? untitledList : list.title,
      is_default: list.id === defaultList,
    },
  };
}

export function taskEntry(
  account: string,
  task: Task,
  list: string,
  dated: Dated = plain(task.due),
): Entry {
  return {
    source_id: taskSourceId(account, task.id),
    changed_at: task.updated,
    properties: {
      task_id: task.id,
      title: task.title === "" ? untitledTask : task.title,
      body: task.notes === "" ? null : task.notes,
      status: task.done ? "completed" : "not_started",
      completed_at: task.completed ?? null,
      ...dated,
      deadline: task.deadline ?? null,
      url: task.url ?? null,
      links: task.links.length === 0 ? null : task.links,
      assigned_from: task.assigned?.from ?? null,
      assigned_url: task.assigned?.url ?? null,
      list_id: list,
    },
  };
}

export function connectionsOf(
  list: string,
  parent: string | undefined,
): NonNullable<Entry["connections"]> {
  return {
    [inCollection]: [{ type: listType, id: list }],
    [childOf]: parent === undefined ? [] : [{ type: taskType, id: parent }],
  };
}

export const dateFields = ["due_at", "precision", "timezone"] as const;

/** Where Marfa holds more than Google can: a time, `in_progress` or `canceled`. */
export function finerFields(row: Properties, entry: Properties): string[] {
  const open =
    entry["status"] === "not_started" && row["status"] === "in_progress";
  const closed =
    entry["status"] === "completed" && row["status"] === "canceled";
  return [
    ...(open || closed ? ["status"] : []),
    ...(finerDate(row, entry) ? dateFields : []),
  ];
}

export class TooLong extends Error {
  override name = "TooLong";
}

function text(row: Properties, field: string, most: number): string {
  const value = row[field];
  if (typeof value !== "string") return "";
  if (value.length > most)
    throw new TooLong(
      `its ${field} is ${String(value.length)} characters, and Google Tasks takes ${String(most)}`,
    );
  return value;
}

function deadlineFor(date: string): Json | null {
  if (date === "") return null;
  const [year, month, day] = date.split("-").map(Number);
  if (!year || !month || !day)
    throw new UnsendableDate(`${date} is not a date`);
  return { date: { year, month, day } };
}

function isDone(row: Properties): boolean {
  return row["status"] === "completed" || row["status"] === "canceled";
}

function sameInstant(a: unknown, b: string | undefined): boolean {
  return typeof a === "string" && Date.parse(a) === Date.parse(b ?? "");
}

/**
 * The body that makes Google hold the named fields as the row does, without
 * the ones `held` has already.
 */
export function bodyFor(
  row: Properties,
  fields: { has(field: string): boolean },
  held: Task | undefined,
): Record<string, string | Json | null> {
  const body: Record<string, string | Json | null> = {};
  if (fields.has("title")) {
    const title = text(row, "title", longestTitle);
    const was = held?.title ?? "";
    if (title !== was && !(was === "" && title === untitledTask))
      body["title"] = title;
  }
  if (fields.has("body")) {
    const notes = text(row, "body", longestNotes);
    if (notes !== (held?.notes ?? ""))
      body["notes"] = notes === "" ? null : notes;
  }
  // A date the row leaves out, and nobody cleared, stands when its precision or timezone changes.
  if (
    fields.has("due_at") ||
    (typeof row["due_at"] === "string" &&
      dateFields.some((field) => fields.has(field)))
  ) {
    const { due_at, timezone } = datedOf(row);
    const day = due_at === null ? undefined : dayOf(due_at, timezone);
    if (day !== held?.due)
      body["due"] = day === undefined ? null : `${day}T00:00:00.000Z`;
  }
  if (fields.has("deadline")) {
    const value = row["deadline"];
    const day = typeof value === "string" ? value.slice(0, 10) : "";
    if (day !== (held?.deadline ?? "")) body["deadline"] = deadlineFor(day);
  }
  if (fields.has("status") || fields.has("completed_at")) {
    const done =
      fields.has("status") || held === undefined ? isDone(row) : held.done;
    const at = row["completed_at"];
    const restated =
      fields.has("completed_at") &&
      typeof at === "string" &&
      !sameInstant(at, held?.completed);
    if (done && (held?.done !== true || restated)) {
      body["status"] = "completed";
      if (typeof at === "string") body["completed"] = at;
    } else if (!done && held?.done === true) {
      body["status"] = "needsAction";
      body["completed"] = null;
    }
  }
  return body;
}
