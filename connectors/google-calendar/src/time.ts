const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let found = formatters.get(zone);
  if (found === undefined) {
    found = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(zone, found);
  }
  return found;
}

export function validZone(zone: string): boolean {
  try {
    formatter(zone);
    return true;
  } catch {
    return false;
  }
}

export function offsetMinutes(zone: string, ms: number): number {
  const parts = new Map<string, number>();
  for (const part of formatter(zone).formatToParts(new Date(ms))) {
    if (part.type !== "literal") parts.set(part.type, Number(part.value));
  }
  const local = Date.UTC(
    parts.get("year") ?? 1970,
    (parts.get("month") ?? 1) - 1,
    parts.get("day") ?? 1,
    parts.get("hour") ?? 0,
    parts.get("minute") ?? 0,
    parts.get("second") ?? 0,
  );
  return Math.round((local - Math.floor(ms / 1000) * 1000) / 60_000);
}

export interface WallClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

export function wallClockToInstant(zone: string, wall: WallClock): number {
  return instantAt(
    zone,
    Date.UTC(
      wall.year,
      wall.month - 1,
      wall.day,
      wall.hour,
      wall.minute,
      wall.second,
    ),
  );
}

/** What the clocks of a zone show at an instant, as if they were UTC's. */
export function clockAt(zone: string, ms: number): number {
  return ms + offsetMinutes(zone, ms) * 60_000;
}

// A time the clocks show twice is its first reading; a time they skip falls after the gap.
export function instantAt(zone: string, clock: number): number {
  const day = 86_400_000;
  const offsets = [
    ...new Set([
      offsetMinutes(zone, clock - day),
      offsetMinutes(zone, clock + day),
    ]),
  ];
  const fits = offsets
    .map((offset) => clock - offset * 60_000)
    .filter(
      (candidate) =>
        clock - offsetMinutes(zone, candidate) * 60_000 === candidate,
    );
  if (fits.length > 0) return Math.min(...fits);
  return clock - Math.min(...offsets) * 60_000;
}

const dateShape = /^(\d{4})-(\d{2})-(\d{2})$/;

export function dayStart(zone: string, date: string): number | undefined {
  const match = dateShape.exec(date);
  if (match === null) return undefined;
  const wall: WallClock = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: 0,
    minute: 0,
    second: 0,
  };
  const check = new Date(Date.UTC(wall.year, wall.month - 1, wall.day));
  if (
    check.getUTCFullYear() !== wall.year ||
    check.getUTCMonth() !== wall.month - 1 ||
    check.getUTCDate() !== wall.day
  ) {
    return undefined;
  }
  return wallClockToInstant(zone, wall);
}

export function daysAfter(date: string, days: number): string {
  const match = dateShape.exec(date);
  const at = Date.UTC(
    Number(match?.[1]),
    Number(match?.[2]) - 1,
    Number(match?.[3]) + days,
  );
  return new Date(at).toISOString().slice(0, 10);
}

export function nextDay(date: string): string {
  return daysAfter(date, 1);
}

export function daysBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / 86_400_000;
}

export function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function compact(ms: number): string {
  return iso(ms).replace(/[-:]/g, "");
}

export function localDate(zone: string, ms: number): string {
  const parts = new Map<string, string>();
  for (const part of formatter(zone).formatToParts(new Date(ms))) {
    parts.set(part.type, part.value);
  }
  const two = (value: string | undefined) => (value ?? "").padStart(2, "0");
  return `${parts.get("year") ?? ""}-${two(parts.get("month"))}-${two(parts.get("day"))}`;
}
