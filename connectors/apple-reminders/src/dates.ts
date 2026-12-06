import type { Due } from "./library.js";

const calendarDate = /^(\d{4})-(\d{2})-(\d{2})$/;
const wallTime = /^(\d{2}):(\d{2})$/;
const minuteMs = 60_000;

/** A due date Marfa cannot send, with the reason for the owner. */
export class UnsendableDate extends Error {
  override name = "UnsendableDate";
}

export function isZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

interface Wall {
  readonly date: string;
  readonly time: string;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

export function wallOf(at: number, timeZone: string): Wall {
  const read: Record<string, string> = {};
  for (const part of new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(at)) {
    read[part.type] = part.value;
  }
  return {
    date: `${pad(Number(read["year"]), 4)}-${pad(Number(read["month"]))}-${pad(Number(read["day"]))}`,
    time: `${pad(Number(read["hour"]))}:${pad(Number(read["minute"]))}`,
  };
}

function utcOf(date: string, time: string): number {
  const [, year, month, day] = calendarDate.exec(date) ?? [];
  const [, hour, minute] = wallTime.exec(time) ?? [];
  const at = new Date(
    Date.UTC(
      2000,
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
    ),
  );
  // Date.UTC reads a year below 100 as 19xx, so the year is set apart.
  at.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  return at.getTime();
}

function offsetAt(at: number, timeZone: string): number {
  const wall = wallOf(at, timeZone);
  return utcOf(wall.date, wall.time) - Math.floor(at / minuteMs) * minuteMs;
}

/**
 * The instant a clock in the zone shows as this date and time. A time the
 * clocks skip reads by the offset before the change, and one they show twice
 * is the earlier of the two.
 */
export function instantOf(
  date: string,
  time: string,
  timeZone: string,
): number {
  const wall = utcOf(date, time);
  const day = 86_400_000;
  const candidates = [
    offsetAt(wall - day, timeZone),
    offsetAt(wall + day, timeZone),
  ]
    .map((offset) => wall - offset)
    .filter((at) => {
      const shown = wallOf(at, timeZone);
      return shown.date === date && shown.time === time;
    })
    .sort((a, b) => a - b);
  return candidates[0] ?? wall - offsetAt(wall - day, timeZone);
}

export interface DueFields {
  readonly due_at: string | null;
  readonly precision: "day" | "time" | null;
  readonly due_timezone: string | null;
}

/** The task's fields for a date as Reminders holds it, where `macZone` is the zone a floating time is read in. */
export function fieldsOfDue(due: Due | null, macZone: string): DueFields {
  if (due === null)
    return { due_at: null, precision: null, due_timezone: null };
  if (due.time === null)
    return { due_at: due.date, precision: "day", due_timezone: null };
  const zone = due.timeZone ?? macZone;
  return {
    due_at: new Date(instantOf(due.date, due.time, zone)).toISOString(),
    precision: "time",
    due_timezone: due.timeZone,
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

/**
 * The date to send for a task's `due_at`, `precision` and `due_timezone`. A
 * calendar date, or any `precision` coarser than a time, is all-day. A time
 * with no zone keeps the form `served` has (floating stays floating, a zone
 * stays), and is in the Mac's zone for a reminder with none.
 */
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
