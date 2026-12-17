import { instantOf, isZone, wallOf } from "@withmarfa/connector/zones";

type Properties = Readonly<Record<string, unknown>>;

/** A task's date as Marfa states it: `due_at`, `precision` and `timezone`. */
export interface Dated {
  readonly due_at: string | null;
  readonly precision: string | null;
  readonly timezone: string | null;
}

export class UnsendableDate extends Error {
  override name = "UnsendableDate";
}

const calendarDate = /^\d{4}-\d{2}-\d{2}$/;

function textOf(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

export function datedOf(row: Properties): Dated {
  return {
    due_at: textOf(row["due_at"]),
    precision: textOf(row["precision"]),
    timezone: textOf(row["timezone"]),
  };
}

/** The same day in every time zone, since it names none. */
export function plain(day: string | undefined): Dated {
  return day === undefined
    ? { due_at: null, precision: null, timezone: null }
    : { due_at: day, precision: "day", timezone: null };
}

function same(a: Dated, b: Dated): boolean {
  return (
    a.due_at === b.due_at &&
    a.precision === b.precision &&
    a.timezone === b.timezone
  );
}

/** The day a row's own clock shows, which is the day Google is told. */
export function ownDay({ due_at, timezone }: Dated): string | undefined {
  if (due_at === null) return undefined;
  if (calendarDate.test(due_at)) return due_at;
  const at = Date.parse(due_at);
  if (Number.isNaN(at)) throw new UnsendableDate(`${due_at} is not a date`);
  if (timezone !== null && !isZone(timezone))
    throw new UnsendableDate(`${timezone} is not a time zone`);
  return wallOf(at, timezone ?? "UTC").date;
}

function dayOrNone(dated: Dated): string | undefined {
  try {
    return ownDay(dated);
  } catch (error) {
    if (error instanceof UnsendableDate) return undefined;
    throw error;
  }
}

/** Whether the row says more about the same day than the entry does. */
export function finerDate(row: Properties, entry: Properties): boolean {
  const mine = datedOf(row);
  const theirs = datedOf(entry);
  const day = dayOrNone(mine);
  return day !== undefined && day === dayOrNone(theirs) && !same(mine, theirs);
}

// The same clock time in the same zone, on another day.
function onDay(dated: Dated, day: string): Dated {
  const zone = dated.timezone ?? "UTC";
  const { time } = wallOf(Date.parse(dated.due_at ?? ""), zone);
  return {
    ...dated,
    due_at: new Date(instantOf(day, time, zone)).toISOString(),
  };
}

interface Kept {
  readonly day: string;
  readonly stated: Dated;
}

const mostKept = 2_000;

/**
 * What was last said to Marfa for each task with a time, which Google can't
 * hold: saying it again is no change, and a day moved in Google keeps the time.
 */
export class Times {
  private readonly kept: Map<string, Kept>;

  constructor(value: unknown) {
    this.kept = new Map(
      typeof value === "object" && value !== null
        ? Object.entries(value as Record<string, unknown>).flatMap(
            ([id, one]): [string, Kept][] => {
              if (!Array.isArray(one) || typeof one[0] !== "string") return [];
              const [day, due_at, precision, timezone] = one as unknown[];
              return [
                [
                  id,
                  {
                    day: day as string,
                    stated: datedOf({ due_at, precision, timezone }),
                  },
                ],
              ];
            },
          )
        : [],
    );
  }

  /**
   * How to state Google's day for a task whose row is `row`. `news` is whether
   * Google changed the task since it was last read: if not, another day in the
   * row is an edit that waits, and not a day moved in Google.
   */
  state(
    id: string,
    day: string | undefined,
    row: Properties,
    news: boolean,
  ): Dated {
    const said = plain(day);
    const held = datedOf(row);
    const own = dayOrNone(held);
    const kept = this.kept.get(id);
    if (day === undefined || own === undefined || same(held, said)) {
      // An edit still waiting may have cleared the date: until Google's day
      // moves, what was said stands.
      if (kept !== undefined && kept.day === day && !same(held, said))
        return kept.stated;
      this.kept.delete(id);
      return said;
    }
    if (kept?.day === day) return kept.stated;
    if (held.due_at?.includes("T") !== true) return said;
    if (own !== day && kept === undefined && !news) return said;
    const stated = own === day ? held : onDay(held, day);
    this.keep(id, day, stated);
    return stated;
  }

  /** After a write, what Marfa and Google agreed is what the row says. */
  agreed(id: string, day: string | undefined, row: Properties): void {
    const held = datedOf(row);
    if (day !== undefined && dayOrNone(held) === day && !same(held, plain(day)))
      this.keep(id, day, held);
    else this.kept.delete(id);
  }

  private keep(id: string, day: string, stated: Dated): void {
    this.kept.delete(id);
    this.kept.set(id, { day, stated });
    for (const oldest of this.kept.keys()) {
      if (this.kept.size <= mostKept) return;
      this.kept.delete(oldest);
    }
  }

  value(): Record<string, readonly (string | null)[]> {
    return Object.fromEntries(
      [...this.kept].map(([id, { day, stated }]) => [
        id,
        [day, stated.due_at, stated.precision, stated.timezone],
      ]),
    );
  }
}
