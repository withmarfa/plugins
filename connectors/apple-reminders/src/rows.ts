import type { Entry, TypeDefinition } from "@withmarfa/connector";
import { fieldsOfDue, instantOf, wallOf } from "./dates.js";
import type { Due, Library, List, Reminder, Repeat } from "./library.js";
import reminderDefinition from "./apple.reminders.reminder.json" with { type: "json" };
import listDefinition from "./apple.reminders.list.json" with { type: "json" };

export const reminderType = reminderDefinition as TypeDefinition;
export const listType = listDefinition as TypeDefinition;
export const inCollection = "in-collection";
export const childOf = "child-of";

export const untitledReminder = "Untitled reminder";
export const untitledList = "Untitled list";

export const reminderKey = (id: string): string => `reminder:${id}`;
export const listKey = (id: string): string => `list:${id}`;

export type Priority = "low" | "medium" | "high";

/** Reminders shows 1 to 4 as high, 5 as medium and 6 to 9 as low; 0 is none. */
export function priorityOf(value: number): Priority | null {
  if (value >= 1 && value <= 4) return "high";
  if (value === 5) return "medium";
  if (value >= 6 && value <= 9) return "low";
  return null;
}

/** `urgent` has no place in Reminders, so it is sent as high. */
export function priorityNumber(word: unknown): number {
  switch (word) {
    case "low":
      return 9;
    case "medium":
      return 5;
    case "high":
    case "urgent":
      return 1;
    default:
      return 0;
  }
}

export function priorityWordOf(word: unknown): Priority | null {
  return priorityOf(priorityNumber(word));
}

/** Whether Marfa may write the list, and why not. */
export function listEditability(list: List): {
  editable: boolean;
  reason: string | null;
} {
  if (list.shared)
    return {
      editable: false,
      reason: "The list is shared, and Marfa never changes a shared list.",
    };
  if (list.readOnly === true)
    return { editable: false, reason: "Reminders keeps the list read only." };
  return { editable: true, reason: null };
}

/** The lists the connector reads: ordinary lists of an active account. */
export function readLists(library: Library): List[] {
  const active = new Set(
    library.accounts.filter((one) => one.active).map((one) => one.id),
  );
  return library.lists.filter(
    (list) =>
      list.kind === "list" && list.account !== null && active.has(list.account),
  );
}

const units = ["day", "week", "month", "year"] as const;

function hasParts(rule: Repeat["rules"][number]): boolean {
  return [
    rule.daysOfTheWeek,
    rule.daysOfTheMonth,
    rule.daysOfTheYear,
    rule.weeksOfTheYear,
    rule.monthsOfTheYear,
    rule.setPositions,
  ].some((part) => part !== null && part.length > 0);
}

/** How the reminder repeats, in words. The frequencies are EventKit's numbers. */
export function repeatsOf(repeat: Repeat | null): string | null {
  if (repeat === null) return null;
  const said = repeat.rules.map((rule) => {
    const unit = rule.frequency === null ? undefined : units[rule.frequency];
    if (!repeat.decoded || unit === undefined)
      return "Repeats by a rule Marfa can't read in full";
    const every = rule.interval ?? 1;
    let words =
      every === 1 ? `Every ${unit}` : `Every ${String(every)} ${unit}s`;
    if (hasParts(rule)) words += ", with more to the rule in Reminders";
    if (rule.occurrenceCount !== null && rule.occurrenceCount > 0)
      words += `, ${String(rule.occurrenceCount)} times`;
    if (rule.endDate !== null) words += `, until ${rule.endDate.slice(0, 10)}`;
    return words;
  });
  return said.length === 0 ? null : said.join("; ");
}

// Whether the zone keeps one offset all year, so a rule that advances in UTC
// keeps the wall time.
function steady(at: number, timeZone: string): boolean {
  const year = new Date(at).getUTCFullYear();
  const offsets = new Set<number>();
  for (let month = 0; month < 24; month += 1) {
    const when = Date.UTC(year, month, 1);
    const wall = wallOf(when, timeZone);
    offsets.add(instantOf(wall.date, wall.time, "UTC") - when);
  }
  return offsets.size === 1;
}

/**
 * The rule as RFC 5545 lines, only where it can be stated exactly: a task's
 * rule starts at its `due_at` and advances in UTC, so a timed date needs a
 * zone with one offset all year.
 */
export function recurrenceOf(
  repeat: Repeat | null,
  due: Due | null,
  macZone: string,
): string[] | null {
  if (repeat === null || due === null || !repeat.decoded) return null;
  const [rule, more] = repeat.rules;
  if (rule === undefined || more !== undefined || hasParts(rule)) return null;
  if (rule.endDate !== null) return null;
  if (rule.occurrenceCount !== null && rule.occurrenceCount !== 0) return null;
  const unit = rule.frequency === null ? undefined : units[rule.frequency];
  const interval = rule.interval ?? 1;
  if (unit === undefined || !Number.isInteger(interval) || interval < 1)
    return null;
  let date = due.date;
  if (due.time !== null) {
    const zone = due.timeZone ?? macZone;
    const at = instantOf(due.date, due.time, zone);
    if (!steady(at, zone)) return null;
    date = new Date(at).toISOString().slice(0, 10);
    if (unit !== "day" && unit !== "week" && date !== due.date) return null;
  }
  const day = Number(date.slice(8, 10));
  if (unit === "month" && day > 28) return null;
  if (unit === "year" && date.slice(5) === "02-29") return null;
  const freq = {
    day: "DAILY",
    week: "WEEKLY",
    month: "MONTHLY",
    year: "YEARLY",
  }[unit];
  return [
    `RRULE:FREQ=${freq}${interval === 1 ? "" : `;INTERVAL=${String(interval)}`}`,
  ];
}

export function reminderEntry(reminder: Reminder, library: Library): Entry {
  const list = library.lists.find((one) => one.id === reminder.list);
  const editability =
    list === undefined
      ? { editable: false, reason: "Reminders no longer lists its list." }
      : listEditability(list);
  const section =
    reminder.section === null
      ? undefined
      : list?.sections.find((one) => one.id === reminder.section);
  const title =
    reminder.title === null || reminder.title === ""
      ? untitledReminder
      : reminder.title;
  return {
    source_id: reminderKey(reminder.id),
    properties: {
      reminder_id: reminder.id,
      title,
      description:
        reminder.notes === null || reminder.notes === ""
          ? null
          : reminder.notes,
      status: reminder.completed ? "completed" : "not_started",
      completed_at: reminder.completed ? reminder.completionDate : null,
      ...fieldsOfDue(reminder.due, library.timeZone),
      priority: priorityOf(reminder.priority),
      url: reminder.url,
      section: section?.name ?? null,
      section_id: reminder.section,
      list_id: reminder.list,
      account_id: reminder.account,
      repeats: repeatsOf(reminder.repeat),
      recurrence: recurrenceOf(reminder.repeat, reminder.due, library.timeZone),
      editable: editability.editable,
      uneditable_reason: editability.reason,
    },
    ...(reminder.creationDate !== null && {
      occurred_at: reminder.creationDate,
    }),
    ...(reminder.changedAt !== null && { changed_at: reminder.changedAt }),
    tags: reminder.tags,
    favorite: reminder.flagged,
    connections: {
      [inCollection]: [{ type: listType.id, id: reminder.list }],
      [childOf]:
        reminder.parent === null
          ? []
          : [{ type: reminderType.id, id: reminder.parent }],
    },
  };
}

export function listEntry(list: List, library: Library): Entry {
  const account = library.accounts.find((one) => one.id === list.account);
  const group =
    list.group === null
      ? undefined
      : library.lists.find((one) => one.id === list.group);
  const editability = listEditability(list);
  return {
    source_id: listKey(list.id),
    properties: {
      list_id: list.id,
      title: list.name === null || list.name === "" ? untitledList : list.name,
      color: list.color,
      sections: list.sections.map((one) => one.name ?? ""),
      group: group?.name ?? null,
      group_id: list.group,
      shared: list.shared,
      editable: editability.editable,
      uneditable_reason: editability.reason,
      account_id: list.account,
      account_name: account?.name ?? null,
    },
  };
}
