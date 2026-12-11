import type { TodoistItem } from "./todoist.js";

const days = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;

const dayNames: ReadonlyMap<string, number> = new Map([
  ["sun", 0],
  ["sunday", 0],
  ["mon", 1],
  ["monday", 1],
  ["tue", 2],
  ["tues", 2],
  ["tuesday", 2],
  ["wed", 3],
  ["weds", 3],
  ["wednesday", 3],
  ["thu", 4],
  ["thur", 4],
  ["thurs", 4],
  ["thursday", 4],
  ["fri", 5],
  ["friday", 5],
  ["sat", 6],
  ["saturday", 6],
]);

// Applied to whitespace already one space wide, so no alternative repeats and each position costs a constant.
const dayBreak = / ?, ?| and | ?& ?/;

interface Wall {
  year: number;
  month: number;
  day: number;
  weekday: number;
  minutes: number;
}

function wallIn(at: number, timeZone: string): Wall | undefined {
  try {
    const read: Record<string, string> = {};
    for (const part of new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
    }).formatToParts(at)) {
      read[part.type] = part.value;
    }
    const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(
      read["weekday"] ?? "",
    );
    return {
      year: Number(read["year"]),
      month: Number(read["month"]),
      day: Number(read["day"]),
      weekday,
      minutes: Number(read["hour"]) * 60 + Number(read["minute"]),
    };
  } catch {
    return undefined;
  }
}

function clock(
  hour: string,
  minute: string | undefined,
  meridiem: string | undefined,
): number | undefined {
  let h = Number(hour);
  const m = minute === undefined ? 0 : Number(minute);
  if (m > 59) return undefined;
  if (meridiem === undefined) {
    if (h > 23) return undefined;
  } else {
    if (h < 1 || h > 12) return undefined;
    h = (h % 12) + (meridiem === "pm" ? 12 : 0);
  }
  return h * 60 + m;
}

function weekdays(list: string): number[] | undefined {
  const found: number[] = [];
  for (const name of list.split(dayBreak)) {
    const day = dayNames.get(name);
    if (day === undefined) return undefined;
    found.push(day);
  }
  return new Set(found).size === found.length ? found : undefined;
}

// The rule advances in the task's `timezone`, so it is stated in the zone the due is read in, and never without one.
// Todoist words the repeat in the account's language and only English is read.
export function recurrenceRules(
  due: TodoistItem["due"],
  dueAt: string | undefined,
  zone: string | undefined,
): string[] | undefined {
  if (
    due?.is_recurring !== true ||
    typeof due.string !== "string" ||
    dueAt === undefined ||
    zone === undefined ||
    (due.lang != null && due.lang !== "en")
  ) {
    return undefined;
  }
  const wall = wallIn(Date.parse(dueAt), zone);
  if (wall === undefined) return undefined;
  // One space between words, so every later pattern sees single spaces.
  let words = due.string.trim().toLowerCase().split(/\s+/).join(" ");
  const atIndex = words.lastIndexOf(" at ");
  if (atIndex >= 0) {
    const timed = /^(\d{1,2})(?::(\d{2}))? ?(am|pm)?$/.exec(
      words.slice(atIndex + 4),
    );
    if (timed !== null) {
      const named = clock(timed[1] ?? "", timed[2], timed[3]);
      if (named === undefined || named !== wall.minutes) return undefined;
      words = words.slice(0, atIndex);
    }
  }
  const line = (rule: string): string[] => [`RRULE:${rule}`];
  const every = (interval: number): string =>
    interval === 1 ? "" : `;INTERVAL=${String(interval)}`;
  const interval = (text: string | undefined, other: boolean): number =>
    other ? 2 : text === undefined ? 1 : Number(text);
  let match: RegExpExecArray | null;

  if (words === "daily") return line("FREQ=DAILY");
  if ((match = /^every (?:(\d+) |(other) )?days?$/.exec(words))) {
    const step = interval(match[1], match[2] !== undefined);
    return step < 1 ? undefined : line(`FREQ=DAILY${every(step)}`);
  }
  if ((match = /^every (?:(\d+) |(other) )?(?:week|weeks)$/.exec(words))) {
    const step = interval(match[1], match[2] !== undefined);
    return step < 1 ? undefined : line(`FREQ=WEEKLY${every(step)}`);
  }
  if (/^every (?:weekday|workday)s?$/.test(words)) {
    return wall.weekday >= 1 && wall.weekday <= 5
      ? line("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR")
      : undefined;
  }
  if (words.startsWith("every ")) {
    const listed = weekdays(words.slice(6));
    if (listed !== undefined) {
      if (!listed.includes(wall.weekday)) return undefined;
      return line(
        `FREQ=WEEKLY;BYDAY=${listed
          .sort((a, b) => a - b)
          .map((day) => days[day])
          .join(",")}`,
      );
    }
  }
  if ((match = /^every (?:(\d+) |(other) )?months?$/.exec(words))) {
    const step = interval(match[1], match[2] !== undefined);
    return step < 1 || wall.day > 28
      ? undefined
      : line(`FREQ=MONTHLY${every(step)}`);
  }
  if ((match = /^every (\d{1,2})(?:st|nd|rd|th)$/.exec(words))) {
    const day = Number(match[1]);
    return day >= 1 && day <= 28 && day === wall.day
      ? line(`FREQ=MONTHLY;BYMONTHDAY=${String(day)}`)
      : undefined;
  }
  if (words === "every last day") {
    const next = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + 1));
    return next.getUTCDate() === 1
      ? line("FREQ=MONTHLY;BYMONTHDAY=-1")
      : undefined;
  }
  if ((match = /^every (?:(\d+) |(other) )?(?:year|years|yr)$/.exec(words))) {
    const step = interval(match[1], match[2] !== undefined);
    return step < 1 || (wall.month === 2 && wall.day === 29)
      ? undefined
      : line(`FREQ=YEARLY${every(step)}`);
  }
  return undefined;
}
