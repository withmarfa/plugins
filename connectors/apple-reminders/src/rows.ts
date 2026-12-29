import type { Entry, TypeDefinition } from "@withmarfa/connector";
import { dueOfFields, fieldsOfDue, sameDue } from "./dates.js";
import type { Due, Library, List, Reminder, Repeat } from "./library.js";
import reminderDefinition from "./apple.reminders.reminder.json" with { type: "json" };
import listDefinition from "./apple.reminders.list.json" with { type: "json" };

export const reminderType = reminderDefinition as TypeDefinition;
export const listType = listDefinition as TypeDefinition;
// A published plugin never narrows, so the types still declare these; `retired` clears them from existing rows.
export const retiredReminderFields = [
  "editable",
  "uneditable_reason",
  "due_timezone",
];
export const retiredListFields = ["editable", "uneditable_reason"];
export const inCollection = "in-collection";
export const childOf = "child-of";

export const untitledReminder = "Untitled reminder";
export const untitledList = "Untitled list";

export const reminderKey = (id: string): string => `reminder:${id}`;
export const listKey = (id: string): string => `list:${id}`;

export type Priority = "low" | "medium" | "high";

// Reminders shows 1 to 4 as high, 5 as medium and 6 to 9 as low; 0 is none.
export function priorityOf(value: number): Priority | null {
  if (value >= 1 && value <= 4) return "high";
  if (value === 5) return "medium";
  if (value >= 6 && value <= 9) return "low";
  return null;
}

// `urgent` has no place in Reminders, so it is sent as high.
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

// Reminders holds a reminder open or completed, and a priority only as low, medium or high. It gives a due date back in one form, whichever it was sent in.
export function finerFields(
  row: Readonly<Record<string, unknown>>,
  entry: Readonly<Record<string, unknown>>,
): string[] {
  const finer: string[] = [];
  const open =
    entry["status"] === "not_started" && row["status"] === "in_progress";
  const closed =
    entry["status"] === "completed" && row["status"] === "canceled";
  if (open || closed) finer.push("status");
  if (entry["priority"] === "high" && row["priority"] === "urgent")
    finer.push("priority");
  if (isSameDate(row, entry)) finer.push("due_at");
  return finer;
}

type Properties = Readonly<Record<string, unknown>>;

function isSameDate(row: Properties, entry: Properties): boolean {
  // Reminders took the time away.
  if (row["precision"] === "time" && entry["precision"] === "day") return false;
  const zone = entry["timezone"];
  const macZone = typeof zone === "string" ? zone : "UTC";
  const due = (dueAt: unknown): Due | null =>
    dueOfFields(dueAt, entry["precision"], zone, undefined, macZone);
  try {
    const mine = due(row["due_at"]);
    return mine !== null && sameDue(mine, due(entry["due_at"]));
  } catch {
    // A date that Reminders can't hold is no form of one that it holds.
    return false;
  }
}

// The day that a due date shows on a clock in its own zone. A rule repeats by the
// day at the shortest (EventKit, EKRecurrenceFrequency), so a completion always
// moves the day, and another time on the same day is no other occurrence. One
// that can't be read may repeat within a day, so there the time counts.
function shownAt(row: Properties, entry = row): string | undefined {
  const zone = entry["timezone"];
  try {
    const due = dueOfFields(
      row["due_at"],
      row["precision"] ?? entry["precision"],
      row["timezone"] ?? zone,
      undefined,
      typeof zone === "string" ? zone : "UTC",
    );
    if (due === null) return undefined;
    const isWithinDay = String(entry["repeats"]).includes(unreadableRule);
    return isWithinDay && due.time !== null
      ? `${due.date} ${due.time}`
      : due.date;
  } catch {
    // A date that Reminders can't hold names no occurrence.
    return undefined;
  }
}

export const occurrences = {
  of: (entry: Properties): string | undefined =>
    typeof entry["repeats"] === "string" ? shownAt(entry) : undefined,
  isShown: (row: Properties, entry: Properties): boolean =>
    row["due_at"] === entry["due_at"] || shownAt(row, entry) === shownAt(entry),
  dates: ["due_at", "precision", "timezone"] as const,
  completedBy: (row: Properties): readonly string[] =>
    row["status"] === "completed" || row["status"] === "canceled"
      ? ["status"]
      : [],
};

export function readOnlyReasonOf(list: List | undefined): string | undefined {
  if (list === undefined) return "Reminders no longer lists its list.";
  if (list.shared)
    return "The list is shared, and Marfa never changes a shared list.";
  if (list.readOnly === true) return "Reminders keeps the list read only.";
  return undefined;
}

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
const unreadableRule = "Repeats by a rule Marfa can't read in full";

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

// How the reminder repeats, in words. The frequencies are EventKit's numbers.
export function repeatsOf(repeat: Repeat | null): string | null {
  if (repeat === null) return null;
  const said = repeat.rules.map((rule) => {
    const unit = rule.frequency === null ? undefined : units[rule.frequency];
    if (!repeat.decoded || unit === undefined) return unreadableRule;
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

// The rule as RFC 5545 lines, only where it can be stated exactly. A task's
// rule starts at its `due_at` and advances in its `timezone`, which
// `fieldsOfDue` gives every timed date.
export function recurrenceOf(
  repeat: Repeat | null,
  due: Due | null,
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
  const day = Number(due.date.slice(8, 10));
  if (unit === "month" && day > 28) return null;
  if (unit === "year" && due.date.slice(5) === "02-29") return null;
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
      recurrence: recurrenceOf(reminder.repeat, reminder.due),
    },
    readOnlyReason: readOnlyReasonOf(list),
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
      account_id: list.account,
      account_name: account?.name ?? null,
    },
    readOnlyReason: readOnlyReasonOf(list),
  };
}
