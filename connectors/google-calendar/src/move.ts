import {
  datesIn,
  keyOf,
  occurrenceAt,
  sameRules,
  valuesOf,
  withCancellations,
  type Cancellation,
  type Series,
} from "./recurrence.js";
import {
  clockAt,
  compact,
  daysAfter,
  daysBetween,
  instantAt,
  localDate,
  nextDay,
} from "./time.js";

const dayMs = 86_400_000;
const weekdays = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const compared = new Set([
  "FREQ",
  "INTERVAL",
  "COUNT",
  "UNTIL",
  "WKST",
  "BYDAY",
  "BYMONTHDAY",
  "BYMONTH",
]);

type Rule = ReadonlyMap<string, string>;

function ruleOf(line: string): Rule {
  return new Map(
    line
      .trim()
      .toUpperCase()
      .replace(/^RRULE[^:]*:/, "")
      .split(";")
      .map((part) => part.split("=", 2) as [string, string]),
  );
}

// Whether a rule without its end repeats on `day`, or `undefined` where it has a part not compared here.
function repeatsOn(
  rule: Rule,
  first: string,
  day: string,
): boolean | undefined {
  const values = (name: string) => rule.get(name)?.split(",");
  const [from, at] = [new Date(first), new Date(day)];
  const byDay = values("BYDAY");
  const byMonthDay = values("BYMONTHDAY");
  const byMonth = values("BYMONTH");
  const isAnyDay = byDay === undefined && byMonthDay === undefined;
  const frequency = rule.get("FREQ") ?? "";
  if ([...rule.keys()].some((name) => !compared.has(name))) return undefined;
  if (frequency === "YEARLY" && byMonth === undefined && !isAnyDay)
    return undefined;
  const weekStart = weekdays.indexOf(rule.get("WKST") ?? "MO");
  const week = (date: Date) =>
    Math.floor((date.getTime() / dayMs + 4 - weekStart) / 7);
  const month = (date: Date) => date.getUTCFullYear() * 12 + date.getUTCMonth();
  const periods = {
    DAILY: daysBetween(first, day),
    WEEKLY: week(at) - week(from),
    MONTHLY: month(at) - month(from),
    YEARLY: at.getUTCFullYear() - from.getUTCFullYear(),
  }[frequency];
  if (periods === undefined) return undefined;
  const date = at.getUTCDate();
  const daysInMonth = new Date(
    Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0),
  ).getUTCDate();
  const fromEnd = daysInMonth - date + 1;
  const isNamed = (name: string) => {
    const nth = Number.parseInt(name, 10);
    return (
      name.endsWith(weekdays[at.getUTCDay()] ?? "") &&
      (Number.isNaN(nth) ||
        nth === Math.ceil(date / 7) ||
        nth === -Math.ceil(fromEnd / 7))
    );
  };
  return (
    periods % Number(rule.get("INTERVAL") ?? 1) === 0 &&
    (byMonth?.includes(String(at.getUTCMonth() + 1)) ??
      (frequency !== "YEARLY" || at.getUTCMonth() === from.getUTCMonth())) &&
    (byDay?.some(isNamed) ?? true) &&
    (byMonthDay?.some((one) => [date, -fromEnd].includes(Number(one))) ??
      true) &&
    (!isAnyDay ||
      frequency === "DAILY" ||
      (frequency === "WEEKLY"
        ? at.getUTCDay() === from.getUTCDay()
        : date === from.getUTCDate()))
  );
}

function dayOf(at: Cancellation, zone: string): string {
  return at.kind === "day" ? at.day : localDate(zone, at.ms);
}

export function msOf(at: Cancellation): number {
  return at.kind === "day" ? Date.parse(at.day) : at.ms;
}

export interface Start extends Series {
  readonly start: Cancellation;
}

function endOf(rule: Rule): number | undefined {
  const [end] = valuesOf(`EXDATE:${rule.get("UNTIL") ?? ""}`, "UTC");
  return end?.at && msOf(end.at);
}

/** When a series repeats. `undefined` is where a rule has a part that isn't compared. */
export class Repeating {
  readonly first: string;
  readonly extras: ReadonlySet<string>;
  private readonly rules: readonly Rule[];

  constructor(
    readonly series: Start,
    readonly lines: readonly string[],
  ) {
    this.first = dayOf(series.start, series.zone);
    const extras = lines.map((line) => valuesOf(line, series.zone, "RDATE"));
    this.extras = new Set(
      extras.flat().flatMap(({ at }) => {
        const one = occurrenceAt(at, series);
        return one === undefined ? [] : [keyOf(one)];
      }),
    );
    this.rules = lines.flatMap((line, at) =>
      extras[at]?.length === 0 ? [ruleOf(line)] : [],
    );
  }

  /** The date that the rule has, or would have, on a day. */
  on(day: string): Cancellation {
    const { zone, start } = this.series;
    if (start.kind === "day") return { kind: "day", day };
    const clock = clockAt(zone, start.ms) - Date.parse(this.first);
    return { kind: "instant", ms: instantAt(zone, Date.parse(day) + clock) };
  }

  /** Whether the rule, without its beginning and end, repeats on a day. */
  repeats(day: string): boolean | undefined {
    if (day === this.first) return true;
    const found = this.rules.map((rule) => repeatsOn(rule, this.first, day));
    return found.includes(undefined) ? undefined : found.includes(true);
  }

  /** `repeats`, and at that time of day. */
  has(at: Cancellation): boolean | undefined {
    const day = dayOf(at, this.series.zone);
    const isTimed = [this.series.start, this.on(day)].some(
      (one) => keyOf(one) === keyOf(at),
    );
    return isTimed && this.repeats(day);
  }

  /** Whether it is sure to have a date, its beginning and end counted. */
  keeps(at: Cancellation): boolean {
    if (this.extras.has(keyOf(at))) return true;
    const day = dayOf(at, this.series.zone);
    if (this.has(at) !== true || day < this.first) return false;
    // Google doesn't count a start that its rule doesn't name (live calendar, 2026-12-26).
    const nth = (rule: Rule): number => {
      let count = 0;
      for (let one = this.first; one <= day; one = nextDay(one))
        if (repeatsOn(rule, this.first, one) === true) count += 1;
      return count;
    };
    return (
      day === this.first ||
      this.rules.some(
        (rule) =>
          repeatsOn(rule, this.first, day) === true &&
          msOf(at) <= (endOf(rule) ?? Number.POSITIVE_INFINITY) &&
          (!rule.has("COUNT") || nth(rule) <= Number(rule.get("COUNT"))),
      )
    );
  }
}

const span = 1500;

// The days that every date of a series moves by when its start does.
function shiftOf(
  from: Repeating,
  to: Repeating,
  off: readonly string[],
): number {
  const days = daysBetween(from.first, to.first);
  if (days === 0) return 0;
  const lands = (day: string, by: number) =>
    to.repeats(daysAfter(day, by)) === true;
  const old = Array.from({ length: span }, (_, at) =>
    daysAfter(from.first, at),
  ).filter((day) => from.repeats(day) !== false);
  const fits = (by: number) => old.every((day) => lands(day, by));
  const tries: [number, number] =
    Math.abs(msOf(to.series.start) - msOf(from.series.start)) <= dayMs / 2
      ? [days, 0]
      : [0, days];
  const [left, right] = tries.map(
    (by) => off.filter((day) => lands(day, by)).length,
  ) as [number, number];
  return tries.find(fits) ?? tries[right > left ? 1 : 0];
}

// Google keeps `UNTIL` when a start moves, so the last date can fall past it, or one more before it.
function withEnd(
  line: string,
  from: Repeating,
  to: Repeating,
  by: number,
): string {
  const until = /UNTIL=([^;]+)/i.exec(line)?.[1];
  const end = endOf(ruleOf(line));
  if (
    until === undefined ||
    end === undefined ||
    !from.lines.some((one) => ruleOf(one).get("UNTIL") === until)
  )
    return line;
  const last = (series: Repeating): string => {
    const { allDay, zone } = series.series;
    const day = localDate(allDay ? "UTC" : zone, end);
    return msOf(series.on(day)) <= end ? day : daysAfter(day, -1);
  };
  const [is, was] = [last(to), daysAfter(last(from), by)];
  const between = Array.from(
    { length: Math.abs(daysBetween(is, was)) },
    (_, at) => daysAfter(is < was ? is : was, at + 1),
  );
  if (between.every((day) => to.repeats(day) === false)) return line;
  const at = to.on(was);
  return line.replace(
    until,
    at.kind === "day" ? at.day.replaceAll("-", "") : compact(at.ms),
  );
}

interface Placed {
  readonly at: Cancellation;
  // What the moved series skips for it.
  readonly skips: readonly Cancellation[];
  readonly isLost: boolean;
}

export interface Moved {
  readonly to: Repeating;
  readonly lines: string[];
  /** Google's own lines with dates that it cancelled by name and would leave cancelled, though they take the place of dates that go ahead. Send them before the move. */
  readonly first?: string[];
  /** The called-off dates that no date of the moved series is sure to replace. */
  readonly lost: readonly Cancellation[];
}

/**
 * The lines of a series once its start is changed. The dates it skips all stay
 * on their days, or all move with the start.
 *
 * `edited` holds the lines the two sides last agreed on, and those of an edit
 * in Marfa, whose dates may have been moved already.
 */
export function move(
  from: Repeating,
  changed: Repeating,
  own: readonly string[],
  cancelled: readonly Cancellation[],
  edited?: { agreed: readonly string[]; row: readonly string[] },
): Moved {
  const { zone } = from.series;
  const off = [...datesIn(own, zone), ...cancelled];
  const by = shiftOf(
    from,
    changed,
    off.map((at) => dayOf(at, zone)),
  );
  const to = new Repeating(
    changed.series,
    changed.lines.map((line) => withEnd(line, from, changed, by)),
  );
  const isSame =
    from.first === to.first && sameRules(from.lines, changed.lines, to.series);

  // Never one that takes the place of a date that goes ahead.
  const asItWas = (at: Cancellation): Cancellation[] => {
    const before = daysAfter(dayOf(at, to.series.zone), -by);
    return to.has(at) !== false && from.repeats(before) !== false ? [] : [at];
  };
  const placed = (one: Cancellation): [string, Placed] => {
    const at = occurrenceAt(one, from.series) ?? one;
    const isExtra = from.extras.has(keyOf(at));
    const extra = isExtra && to.extras.has(keyOf(at)) ? [at] : [];
    if (from.has(at) === false) {
      const skips = extra.length > 0 ? extra : asItWas(at);
      const isLost = isExtra && extra.length === 0;
      return [`as it was ${keyOf(at)}`, { at, skips, isLost }];
    }
    const day = daysAfter(dayOf(at, zone), by);
    const now = to.on(day);
    const lands = isSame || to.repeats(day);
    if (lands !== false && !to.extras.has(keyOf(now))) {
      const skips = [...extra, now];
      return [keyOf(now), { at, skips, isLost: lands !== true }];
    }
    return [
      keyOf(now),
      { at, skips: [...extra, ...asItWas(at)], isLost: true },
    ];
  };
  const dateIn = (series: Repeating, one: Cancellation) => {
    const at = occurrenceAt(one, series.series);
    return at !== undefined &&
      (series.extras.has(keyOf(at)) || series.has(at) !== false)
      ? at
      : undefined;
  };
  const row = datesIn(edited?.row ?? [], zone);
  const agreed = datesIn(edited?.agreed ?? [], zone);
  const before = new Map(agreed.map(placed));
  const listed = new Set(row.map((at) => keyOf(dateIn(to, at) ?? at)));
  const isMoved =
    row.some((at) => dateIn(to, at) && !dateIn(from, at)) ||
    (agreed.some((at) => !listed.has(keyOf(at))) &&
      [...before.keys()].every((key) => listed.has(key)));
  const inRow = new Map(
    row.map((one) => {
      const at = dateIn(to, one);
      return at !== undefined && (isMoved || !dateIn(from, one))
        ? [keyOf(at), { at, skips: [at], isLost: false }]
        : placed(one);
    }),
  );

  const out = new Map([
    ...off.map(placed).filter(([key]) => !before.has(key) || inRow.has(key)),
    ...[...inRow].filter(([key]) => !before.has(key)),
  ]);
  const skips = [...out.values()].flatMap((one) => one.skips);
  const isSkipped = new Set(skips.map(keyOf));
  const named = cancelled.filter(
    (at) => to.keeps(at) && !isSkipped.has(keyOf(at)),
  );
  return {
    to,
    lines: withCancellations(to.lines, skips, to.series.zone),
    ...(named.length > 0 && { first: withCancellations(own, named, zone) }),
    lost: [...out.values()].flatMap(({ at, isLost }) => (isLost ? [at] : [])),
  };
}
