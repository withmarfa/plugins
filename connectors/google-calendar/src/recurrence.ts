import { compact, dayStart, localDate, wallClockToInstant } from "./time.js";

export type Cancellation =
  | { readonly kind: "instant"; readonly ms: number }
  | { readonly kind: "day"; readonly day: string };

const line = /^(EXDATE|RDATE)((?:;[^:;]*)*):(.*)$/is;
const dateOnly = /^(\d{4})(\d{2})(\d{2})$/;
const dateTime = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/;

export function valuesOf(
  text: string,
  zone: string,
  name = "EXDATE",
): { raw: string; at?: Cancellation }[] {
  const match = line.exec(text.trim());
  if (match?.[1]?.toUpperCase() !== name) return [];
  const params = new Map<string, string>();
  for (const param of (match[2] ?? "").split(";")) {
    const at = param.indexOf("=");
    if (at > 0) {
      params.set(
        param.slice(0, at).toUpperCase(),
        param.slice(at + 1).replace(/^"|"$/g, ""),
      );
    }
  }
  return (match[3] ?? "").split(",").map((raw) => {
    const value = raw.trim();
    const day = dateOnly.exec(value);
    if (day !== null) {
      return {
        raw,
        at: {
          kind: "day",
          day: `${day[1] ?? ""}-${day[2] ?? ""}-${day[3] ?? ""}`,
        },
      };
    }
    const time = dateTime.exec(value);
    if (time === null) return { raw };
    const wall = {
      year: Number(time[1]),
      month: Number(time[2]),
      day: Number(time[3]),
      hour: Number(time[4]),
      minute: Number(time[5]),
      second: Number(time[6]),
    };
    if (time[7] === "Z") {
      const ms = Date.UTC(
        wall.year,
        wall.month - 1,
        wall.day,
        wall.hour,
        wall.minute,
        wall.second,
      );
      return { raw, at: { kind: "instant", ms } };
    }
    try {
      const ms = wallClockToInstant(params.get("TZID") ?? zone, wall);
      return { raw, at: { kind: "instant", ms } };
    } catch {
      // A zone the database does not know: Marfa refuses such a line too.
      return { raw };
    }
  });
}

export function removed(
  lines: readonly string[],
  zone: string,
): { instants: Set<number>; days: Set<string> } {
  const instants = new Set<number>();
  const days = new Set<string>();
  for (const { at } of lines.flatMap((text) => valuesOf(text, zone))) {
    if (at?.kind === "instant") instants.add(at.ms);
    if (at?.kind === "day") days.add(at.day);
  }
  return { instants, days };
}

export interface Series {
  readonly zone: string;
  readonly allDay: boolean;
}

// The date as Google names the occurrence it cancels, however a line writes it, or `undefined` where it is none of the series'.
export function occurrenceAt(
  at: Cancellation | undefined,
  { zone, allDay }: Series,
): Cancellation | undefined {
  if (at === undefined || (at.kind === "day") === allDay) return at;
  if (at.kind === "day") return undefined;
  const day = localDate(zone, at.ms);
  return dayStart(zone, day) === at.ms ? { kind: "day", day } : undefined;
}

export function datesIn(
  lines: readonly string[],
  zone: string,
): Cancellation[] {
  return lines
    .flatMap((text) => valuesOf(text, zone))
    .flatMap(({ at }) => at ?? []);
}

export function takenOut(
  lines: readonly string[],
  series: Series,
): Map<string, Cancellation> {
  const out = new Map<string, Cancellation>();
  for (const at of datesIn(lines, series.zone)) {
    const one = occurrenceAt(at, series);
    if (one !== undefined) out.set(keyOf(one), one);
  }
  return out;
}

/** Whether two sets of lines that take no date out repeat alike. Google writes an `RDATE` back in the series' own zone (live calendar, 2026-12-24). */
export function sameRules(
  a: readonly string[],
  b: readonly string[],
  series: Series,
): boolean {
  const key = (lines: readonly string[]) =>
    [
      ...new Set(
        lines.flatMap((text) => {
          const extra = valuesOf(text, series.zone, "RDATE");
          return extra.length === 0
            ? [text.trim().split(/[:;]/).sort().join(";")]
            : extra.map(({ raw, at }) => {
                const one = occurrenceAt(at, series);
                return `RDATE;${one === undefined ? raw.trim() : keyOf(one)}`;
              });
        }),
      ),
    ]
      .sort()
      .join("\n");
  return key(a) === key(b);
}

export function withoutBack(
  text: string,
  series: Series,
  isBack: (key: string) => boolean,
): string[] {
  const values = valuesOf(text, series.zone);
  const left = values.filter(({ at }) => {
    const one = occurrenceAt(at, series);
    return one === undefined || !isBack(keyOf(one));
  });
  if (left.length === values.length) return [text];
  if (left.length === 0) return [];
  const head = text.slice(0, text.indexOf(":") + 1);
  return [`${head}${left.map(({ raw }) => raw).join(",")}`];
}

// Google's own `EXDATE` lines are kept as they came; the occurrences it cancelled by name follow in one line of their own,
// in UTC for a timed series (an instant is exact across a clock change) and `EXDATE;VALUE=DATE` for an all-day one, in order.
export function withCancellations(
  lines: readonly string[],
  cancelled: readonly Cancellation[],
  zone: string,
): string[] {
  const held = removed(lines, zone);
  const instants = new Set<number>();
  const days = new Set<string>();
  for (const one of cancelled) {
    if (one.kind === "instant" && !held.instants.has(one.ms)) {
      instants.add(one.ms);
    }
    if (one.kind === "day" && !held.days.has(one.day)) days.add(one.day);
  }
  const added: string[] = [];
  if (instants.size > 0) {
    added.push(
      `EXDATE:${[...instants]
        .sort((a, b) => a - b)
        .map(compact)
        .join(",")}`,
    );
  }
  if (days.size > 0) {
    added.push(
      `EXDATE;VALUE=DATE:${[...days]
        .sort()
        .map((day) => day.replaceAll("-", ""))
        .join(",")}`,
    );
  }
  return [...lines, ...added];
}

// Lines this connector added earlier: a cancellation outside the window a later read asks Google about is not lost when the lines are made again.
export function carried(
  before: readonly string[],
  own: readonly string[],
  zone: string,
  after: { readonly ms: number; readonly day: string },
): Cancellation[] {
  const was = removed(before, zone);
  const google = removed(own, zone);
  return [
    ...[...was.instants]
      .filter((ms) => !google.instants.has(ms) && ms > after.ms)
      .map((ms): Cancellation => ({ kind: "instant", ms })),
    ...[...was.days]
      .filter((day) => !google.days.has(day) && day > after.day)
      .map((day): Cancellation => ({ kind: "day", day })),
  ];
}

// An occurrence's id ends in its start.
const idSuffix = /_(\d{8}T\d{6}Z|\d{8})$/;

export function cancellationOf(event: {
  readonly id: string;
  readonly originalStartTime:
    | {
        readonly dateTime: string | undefined;
        readonly date: string | undefined;
      }
    | undefined;
}): Cancellation | undefined {
  const original = event.originalStartTime;
  if (original?.dateTime !== undefined) {
    const ms = Date.parse(original.dateTime);
    if (Number.isFinite(ms)) return { kind: "instant", ms };
  }
  if (
    original?.date !== undefined &&
    dateOnly.test(original.date.replaceAll("-", ""))
  ) {
    return { kind: "day", day: original.date };
  }
  const tail = idSuffix.exec(event.id)?.[1];
  if (tail === undefined) return undefined;
  const day = dateOnly.exec(tail);
  if (day !== null) {
    return {
      kind: "day",
      day: `${day[1] ?? ""}-${day[2] ?? ""}-${day[3] ?? ""}`,
    };
  }
  const time = dateTime.exec(tail);
  if (time === null) return undefined;
  return {
    kind: "instant",
    ms: Date.UTC(
      Number(time[1]),
      Number(time[2]) - 1,
      Number(time[3]),
      Number(time[4]),
      Number(time[5]),
      Number(time[6]),
    ),
  };
}

export function keyOf(one: Cancellation): string {
  return one.kind === "instant" ? `t${String(one.ms)}` : `d${one.day}`;
}
