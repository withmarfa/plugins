import { instantOf, isZone, wallOf } from "@withmarfa/connector/zones";
import type { Due } from "./library.js";

const calendarDate = /^(\d{4})-(\d{2})-(\d{2})$/;

export class UnsendableDate extends Error {
  override name = "UnsendableDate";
}

export interface DueFields {
  readonly due_at: string | null;
  readonly precision: "day" | "time" | null;
  readonly timezone: string | null;
}

// A task has no floating time in Marfa, so one is stated in the Mac's zone.
export function fieldsOfDue(due: Due | null, macZone: string): DueFields {
  if (due === null) return { due_at: null, precision: null, timezone: null };
  if (due.time === null)
    return { due_at: due.date, precision: "day", timezone: null };
  const zone = due.timeZone ?? macZone;
  return {
    due_at: new Date(instantOf(due.date, due.time, zone)).toISOString(),
    precision: "time",
    timezone: zone,
  };
}

function checkedDate(date: string): string {
  const match = calendarDate.exec(date);
  if (match === null) throw new UnsendableDate(`${date} is not a date`);
  const year = Number(match[1]);
  if (year < 1 || year > 9999)
    throw new UnsendableDate(
      `Reminders takes a date in the years 1 to 9999, not ${date}`,
    );
  return date;
}

// The date to send for a task's `due_at`, `precision` and `timezone`. A
// calendar date, or any `precision` coarser than a time, is all-day. A time
// with no zone keeps the form `served` has (floating stays floating, a zone
// stays), and is in the Mac's zone for a reminder with none.
export function dueOfFields(
  dueAt: unknown,
  precision: unknown,
  dueTimezone: unknown,
  served: Due | null | undefined,
  macZone: string,
): Due | null {
  if (typeof dueAt !== "string" || dueAt === "") return null;
  const isCalendar = calendarDate.test(dueAt);
  const allDay =
    precision === "day" ||
    precision === "month" ||
    precision === "year" ||
    (precision !== "time" && isCalendar);
  const at = isCalendar ? Number.NaN : Date.parse(dueAt);
  if (!isCalendar && Number.isNaN(at))
    throw new UnsendableDate(`${dueAt} is not a date Reminders can hold`);
  if (allDay) {
    return {
      date: checkedDate(isCalendar ? dueAt : wallOf(at, macZone).date),
      time: null,
      timeZone: null,
    };
  }
  let zone: string | null;
  if (typeof dueTimezone === "string" && dueTimezone !== "") {
    if (!isZone(dueTimezone))
      throw new UnsendableDate(`${dueTimezone} is not a time zone`);
    zone = dueTimezone;
  } else if (served !== null && served !== undefined && served.time !== null) {
    zone = served.timeZone;
  } else {
    zone = macZone;
  }
  const instant = isCalendar ? instantOf(dueAt, "00:00", zone ?? macZone) : at;
  const wall = wallOf(instant, zone ?? macZone);
  return { date: checkedDate(wall.date), time: wall.time, timeZone: zone };
}

export function sameDue(a: Due | null, b: Due | null): boolean {
  if (a === null || b === null) return a === b;
  return a.date === b.date && a.time === b.time && a.timeZone === b.timeZone;
}
