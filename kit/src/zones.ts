const calendarDate = /^(\d{4})-(\d{2})-(\d{2})$/;
const clockTime = /^(\d{2}):(\d{2})$/;
const minuteMs = 60_000;

/** What a clock in a time zone shows. */
export interface Wall {
  /** `YYYY-MM-DD` */
  readonly date: string;
  /** `HH:MM`, on a 24-hour clock */
  readonly time: string;
}

/** Whether the runtime knows a time zone by this name. */
export function isZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** Throws a `RangeError` for a time zone `isZone` refuses. */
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
  const [, hour, minute] = clockTime.exec(time) ?? [];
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

/** A date the connector can't send to the vendor. */
export class UnsendableDate extends Error {
  override name = "UnsendableDate";
}

/**
 * Returns the calendar day of a task's `due_at`.
 * A plain date ignores the zone. An instant uses the task's `timezone` or UTC.
 * Where the owner's mapping leaves `timezone` out, pass the zone the connector
 * reads the task's instants in, such as the account's.
 * Throws `UnsendableDate` if the instant can't be parsed or the zone is unknown.
 */
export function dayOf(dueAt: string, timezone?: string | null): string {
  if (calendarDate.test(dueAt)) return dueAt;
  const at = Date.parse(dueAt);
  if (Number.isNaN(at)) throw new UnsendableDate(`${dueAt} is not a date`);
  const zone =
    timezone === null || timezone === undefined || timezone === ""
      ? "UTC"
      : timezone;
  if (!isZone(zone)) throw new UnsendableDate(`${zone} is not a time zone`);
  return wallOf(at, zone).date;
}
