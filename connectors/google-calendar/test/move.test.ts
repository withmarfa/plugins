import { describe, expect, it } from "vitest";
import { startsOf } from "../../../scripts/proof/google-calendar-stub.js";
import { move, msOf, Repeating } from "../src/move.js";
import { datesIn, keyOf, type Cancellation } from "../src/recurrence.js";
import { daysAfter, instantAt, localDate } from "../src/time.js";
import { googleDates } from "./google-dates.js";

const london = "Europe/London";

function at(text: string, zone = london): Cancellation {
  if (text.length === 10) return { kind: "day", day: text };
  const ms = text.endsWith("Z")
    ? Date.parse(text)
    : instantAt(zone, Date.parse(`${text}Z`));
  return { kind: "instant", ms };
}

function repeating(start: string, lines: string[], zone = london): Repeating {
  const first = at(start, zone);
  return new Repeating(
    { zone, allDay: first.kind === "day", start: first },
    lines.map((line) => (line.startsWith("FREQ") ? `RRULE:${line}` : line)),
  );
}

// The dates of a series up to a day, as the stand-in for Google works them out.
function datesOf({ series, lines }: Repeating, until: string): string[] {
  const { start, zone } = series;
  const time =
    start.kind === "day"
      ? { date: start.day }
      : { dateTime: new Date(start.ms).toISOString(), timeZone: zone };
  return startsOf(
    { start: time, recurrence: lines },
    Date.parse(until) + 86_400_000,
  ).map((ms) =>
    keyOf(
      start.kind === "day"
        ? { kind: "day", day: new Date(ms).toISOString().slice(0, 10) }
        : { kind: "instant", ms },
    ),
  );
}

function dayOf(date: Cancellation, zone: string): string {
  return date.kind === "day" ? date.day : localDate(zone, date.ms);
}

function stamp(date: Cancellation): string {
  const text = new Date(msOf(date)).toISOString().replace(/[-:]|\.\d{3}/g, "");
  return date.kind === "day" ? text.slice(0, 8) : text;
}

function without(date: Cancellation): string {
  return `EXDATE${date.kind === "day" ? ";VALUE=DATE" : ""}:${stamp(date)}`;
}

describe("a series' dates", () => {
  it.each(googleDates)(
    "are Google's, in %s from %s with %s",
    (zone, start, rule, text) => {
      const series = repeating(start, [rule], zone);
      const dates = text.split(" ").map((one) => at(one));
      const wanted = dates.map(keyOf);
      const days = dates.map((one) => dayOf(one, zone));
      const last = days.at(-1) ?? "";
      const end = daysAfter(last, /COUNT|UNTIL/.test(rule) ? 60 : 0);
      const found: string[] = [];
      for (let day = days[0] ?? ""; day <= end; day = daysAfter(day, 1))
        if (series.keeps(series.on(day))) found.push(keyOf(series.on(day)));
      expect(found).toEqual(wanted);
      // The stand-in, which the tests below rely on, knows the rules they use.
      if (!/YEARLY|BYMONTHDAY|WKST|1MO,3MO|DAILY;BYDAY/.test(rule))
        expect(datesOf(series, last).slice(0, wanted.length)).toEqual(wanted);
    },
  );

  it.each(["FREQ=YEARLY;BYDAY=20MO", "FREQ=HOURLY;INTERVAL=24"])(
    "can't be told for %s",
    (rule) => {
      const series = repeating("2027-05-17T10:00", [rule]);
      expect(series.repeats("2028-05-15")).toBeUndefined();
      expect(series.keeps(at("2028-05-15T10:00"))).toBe(false);
    },
  );

  it("count an extra date, and a start on the second time that the clocks show it", () => {
    const series = repeating("2027-10-31T01:30Z", [
      "FREQ=WEEKLY;COUNT=2",
      "RDATE:20271103T120000Z",
    ]);
    expect(series.keeps(series.series.start)).toBe(true);
    expect(series.keeps(at("2027-11-03T12:00"))).toBe(true);
    expect(series.keeps(at("2027-11-03T01:30"))).toBe(false);
  });
});

const names = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

function randomOf(seed: number) {
  let state = seed;
  const upTo = (most: number): number => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * most);
  };
  return {
    upTo,
    of: <T>(some: readonly T[]): T => some[upTo(some.length)] as T,
  };
}

type Random = ReturnType<typeof randomOf>;

interface Kind {
  readonly from: string;
  readonly to?: string;
  /** How far the start moves. */
  readonly days?: number;
  readonly hours?: number;
  /** How far an owner who moves the start so means the other dates to move. */
  readonly by?: number;
  readonly first?: string;
  readonly hour?: number;
  readonly isAbroad?: boolean;
  readonly allDay?: "before" | "after";
}

const weekly = (days: readonly string[]) =>
  `FREQ=WEEKLY;BYDAY=${days.join(",")}`;
const usual = (random: Random) =>
  random.of(["FREQ=DAILY", "FREQ=WEEKLY", "FREQ=MONTHLY"]);

const kinds: Record<string, (random: Random) => Kind> = {
  "to another time": (random) => ({
    from: usual(random),
    hours: random.of([-1.5, -1, -0.5, 0.5, 1, 2, 4]),
  }),
  "to a later one of its weekdays": (random) => {
    const week = [
      ["MO", "TU", "WE", "TH", "FR"],
      ["MO", "WE"],
      ["TU", "TH"],
    ];
    const days = random.of(week);
    const gap = names.indexOf(days[1] ?? "") - names.indexOf(days[0] ?? "");
    return {
      from: weekly(days),
      days: gap + 7 * random.of([0, 0, 1, 2]),
      hours: random.of([0, -2, -1, 1, 2]),
      first: days[0] ?? "",
    };
  },
  "to other weekdays, its rule too": (random) => {
    const by = random.of([1, 2, 3, -1, -2]);
    const days = random.of([["MO"], ["MO", "WE"], ["TU", "TH"], ["MO", "TU"]]);
    const later = days.map(
      (day) => names[(names.indexOf(day) + by + 7) % 7] ?? "",
    );
    return {
      from: weekly(days),
      to: weekly(later),
      days: by,
      by,
      hours: random.of([0, -2, 1, 2]),
      first: days[0] ?? "",
    };
  },
  "to another weekday, which its rule doesn't name": (random) => {
    const days = random.of([1, 2, 3, -1, -2, -3, 7, 14]);
    const by = days % 7 === 0 ? 0 : days;
    return { from: "FREQ=WEEKLY", days, by, hours: random.of([0, -2, 2]) };
  },
  "to another week, of every other": (random) => {
    const days = random.of([7, 14, -7, 1, 2]);
    const by = days % 14 === 0 ? 0 : days;
    const hours = random.of([0, 1, -1]);
    return { from: "FREQ=WEEKLY;INTERVAL=2", days, by, hours };
  },
  "to a later day, of every day": (random) => ({
    from: "FREQ=DAILY",
    days: random.of([1, 2, 7]),
    hours: random.of([0, -2, 2]),
  }),
  "over midnight, of every day": (random) => ({
    from: "FREQ=DAILY",
    days: 1,
    by: 1,
    hour: 23,
    hours: random.of([-23, -22.5, -22]),
  }),
  "to another day of the month": (random) => {
    const days = random.of([1, 3, 5, -1, -2]);
    return { from: "FREQ=MONTHLY", days, by: days };
  },
  "from first Mondays to first Tuesdays": () => ({
    from: "FREQ=MONTHLY;BYDAY=1MO",
    to: "FREQ=MONTHLY;BYDAY=1TU",
    days: 1,
    by: 1,
    first: "MO",
  }),
  "to the same time in another zone": (random) => ({
    from: usual(random),
    isAbroad: true,
  }),
  "to all day": (random) => ({ from: usual(random), allDay: "after" }),
  "from all day": (random) => ({ from: usual(random), allDay: "before" }),
};
const timed = (on: string, time: number) =>
  `${on}T${new Date(time * 3_600_000).toISOString().slice(11, 16)}`;
const zones = [
  london,
  "America/New_York",
  "Australia/Sydney",
  "America/Santiago",
  "Asia/Tokyo",
];

// The dates that go ahead or don't once Google has taken a move, and those a run names.
function taken(
  from: Repeating,
  to: Repeating,
  own: readonly string[],
  named: readonly Cancellation[],
  until: string,
) {
  const moved = move(from, to, [...from.lines, ...own], named);
  const { zone } = from.series;
  const inFirst = datesIn(moved.first ?? [], zone).map(keyOf);
  const out = new Set([
    ...datesIn(moved.lines, zone).map(keyOf),
    // Google leaves these cancelled.
    ...named.map(keyOf).filter((key) => !inFirst.includes(key)),
  ]);
  const dates = datesOf(moved.to, until);
  return {
    dates,
    out: dates.filter((key) => out.has(key)),
    lost: moved.lost.map(keyOf),
    at: (date: Cancellation, by: number) =>
      keyOf(moved.to.on(daysAfter(dayOf(date, zone), by))),
  };
}

function pickOff(random: Random, series: Repeating, until: string) {
  const dates = datesOf(series, until).slice(1, 60);
  const off = [1, 2, 3].map((): Cancellation => {
    const key = random.of(dates);
    return key.startsWith("d")
      ? { kind: "day", day: key.slice(1) }
      : { kind: "instant", ms: Number(key.slice(1)) };
  });
  const named = off.filter(() => random.upTo(2) === 0);
  const own = off.filter((one) => !named.includes(one)).map(without);
  return { off, named, own };
}

describe("a series moved", () => {
  it.each(Object.entries(kinds))(
    "%s calls off no date that went ahead, and names each called-off one that it doesn't keep",
    (_, sampleOf) => {
      const random = randomOf(11);
      for (let turn = 0; turn < 60; turn += 1) {
        const sample = sampleOf(random);
        const { from, to = from, days = 0, hours = 0, by = 0 } = sample;
        const { first, hour = random.of([7, 9, 13, 19]), allDay } = sample;
        const zone = random.of(zones);
        const abroad = sample.isAbroad === true ? random.of(zones) : zone;
        let day = daysAfter("2027-01-05", random.upTo(300));
        while (
          first !== undefined &&
          (names[new Date(day).getUTCDay()] !== first ||
            (from.includes("1MO") && Number(day.slice(8)) > 7))
        )
          day = daysAfter(day, 1);
        const later = daysAfter(day, days);
        const before = allDay === "before" ? day : timed(day, hour);
        const after = allDay === "after" ? later : timed(later, hour + hours);
        const old = repeating(before, [from], zone);
        const { off, named, own } = pickOff(random, old, daysAfter(day, 390));

        const { dates, out, lost, at } = taken(
          old,
          repeating(after, [to], abroad),
          own,
          named,
          daysAfter(day, 400),
        );

        const said = `${zone} ${from} ${before} to ${abroad} ${to} ${after}, without ${off.map(stamp).join()}`;
        const wanted = off.map((one) => at(one, by));
        for (const key of out)
          expect(wanted, `${said}: ${key} is called off`).toContain(key);
        for (const one of off) {
          const key = at(one, by);
          const isKept = dates.includes(key)
            ? out.includes(key)
            : dayOf(one, zone) < later;
          if (!isKept)
            expect(lost, `${said}: ${key} is unnamed`).toContain(keyOf(one));
        }
      }
    },
  );

  it("to any other rule moves its called-off dates alike, or names them", () => {
    const random = randomOf(5);
    const rules = [
      "FREQ=DAILY",
      "FREQ=DAILY;INTERVAL=3",
      "FREQ=WEEKLY",
      "FREQ=WEEKLY;INTERVAL=2",
      weekly(["MO", "WE", "FR"]),
      weekly(["TU", "TH"]),
      weekly(["MO", "TU", "WE", "TH", "FR"]),
      "FREQ=MONTHLY",
      "FREQ=MONTHLY;BYDAY=1MO",
      "FREQ=MONTHLY;BYDAY=3FR",
      "FREQ=MONTHLY;BYDAY=-1FR",
    ];
    for (let turn = 0; turn < 400; turn += 1) {
      const day = daysAfter("2027-01-05", random.upTo(300));
      const days = random.upTo(36) - 14;
      const later = daysAfter(day, days);
      const [from, to] = [random.of(rules), random.of(rules)];
      const [before, after] = [
        timed(day, 9),
        random.of([later, timed(later, 9), timed(later, 11)]),
      ];
      const old = repeating(before, [from]);
      const { off, named, own } = pickOff(random, old, daysAfter(day, 390));

      const { out, lost, at } = taken(
        old,
        repeating(after, [to]),
        own,
        named,
        daysAfter(day, 440),
      );

      const said = `${from} ${before} to ${to} ${after}, without ${off.map(stamp).join()}`;
      const isRight = [0, days].some((by) => {
        const wanted = off.map((one) => at(one, by));
        const asItWas = off.map(keyOf);
        return (
          out.every((key) => wanted.includes(key) || asItWas.includes(key)) &&
          off.every(
            (one) =>
              out.includes(at(one, by)) ||
              out.includes(keyOf(one)) ||
              dayOf(one, london) < later ||
              lost.includes(keyOf(one)),
          )
        );
      });
      expect(isRight, `${said}: out ${out.join()}, lost ${lost.join()}`).toBe(
        true,
      );
    }
  });
});

describe("the lines of a moved series", () => {
  const monday = "2026-10-05T10:00";
  const payroll = "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1";
  const linesOf = (
    from: Repeating,
    to: Repeating,
    own: string[],
    edited?: { agreed: string[]; row: string[] },
  ) => {
    const { lines, lost } = move(from, to, [...from.lines, ...own], [], edited);
    return { lines, lost: lost.map(stamp) };
  };

  it("take the called-off dates along where more of them fit the new days so", () => {
    expect(
      linesOf(
        repeating(monday, [weekly(["MO", "WE", "FR"])]),
        repeating("2026-10-06T10:00", [weekly(["TU", "TH"])]),
        ["EXDATE:20261014T090000Z,20261016T090000Z"],
      ),
    ).toEqual({
      lines: [
        `RRULE:${weekly(["TU", "TH"])}`,
        "EXDATE:20261015T090000Z,20261016T090000Z",
      ],
      lost: ["20261016T090000Z"],
    });
  });

  it("keep each date where only the time changes, whatever the rule", () => {
    expect(
      linesOf(
        repeating("2026-10-30T10:00", [payroll]),
        repeating("2026-10-30T12:00", [payroll]),
        ["EXDATE:20261130T100000Z"],
      ),
    ).toEqual({
      lines: [`RRULE:${payroll}`, "EXDATE:20261130T120000Z"],
      lost: [],
    });
  });

  it("move a date of a rule that can't be compared, and name it", () => {
    expect(
      linesOf(
        repeating("2026-10-30T10:00", [payroll]),
        repeating("2026-11-30T10:00", [payroll]),
        ["EXDATE:20261231T100000Z"],
      ),
    ).toEqual({
      lines: [`RRULE:${payroll}`, "EXDATE:20261231T100000Z"],
      lost: ["20261231T100000Z"],
    });
  });

  it("fit the new days where an app writes a last Friday in another way", () => {
    expect(
      linesOf(
        repeating("2026-10-30T10:00", ["FREQ=MONTHLY;BYDAY=FR;BYSETPOS=-1"]),
        repeating("2026-10-29T10:00", ["FREQ=MONTHLY;BYDAY=-1TH"]),
        ["EXDATE:20261127T100000Z"],
      ),
    ).toEqual({
      lines: ["RRULE:FREQ=MONTHLY;BYDAY=-1TH", "EXDATE:20261126T100000Z"],
      lost: [],
    });
  });

  const mondays = repeating(monday, ["FREQ=MONTHLY;BYDAY=1MO"]);
  const fridays = repeating("2026-10-16T10:00", ["FREQ=MONTHLY;BYDAY=3FR"]);
  const november = "EXDATE:20261102T100000Z";

  it("hold a date that has no place until the move is taken back", () => {
    const away = linesOf(mondays, fridays, [november]);
    expect(away).toEqual({
      lines: [...fridays.lines, november],
      lost: ["20261102T100000Z"],
    });
    expect(linesOf(fridays, mondays, [november])).toEqual({
      lines: [...mondays.lines, november],
      lost: [],
    });
  });

  it("leave out a line that has no effect and would call off a date that goes ahead", () => {
    const at11 = repeating("2026-10-05T11:00", ["FREQ=WEEKLY"]);
    const at10 = repeating(monday, ["FREQ=WEEKLY"]);
    const stale = "EXDATE:20261012T090000Z";
    expect(linesOf(at11, at10, [stale])).toEqual({
      lines: at10.lines,
      lost: [],
    });
    const tuesdays = repeating("2026-10-06T10:00", ["FREQ=WEEKLY"]);
    expect(linesOf(tuesdays, at10, [stale])).toEqual({
      lines: at10.lines,
      lost: [],
    });
  });

  it("leave an extra date where it is", () => {
    const extra = "RDATE;TZID=Europe/London:20261007T150000";
    const off = "EXDATE:20261007T140000Z";
    const at = (time: string, ...more: string[]) =>
      repeating(`2026-10-05T${time}`, ["FREQ=WEEKLY", ...more]);
    expect(linesOf(at("10:00", extra), at("12:00", extra), [off])).toEqual({
      lines: ["RRULE:FREQ=WEEKLY", extra, off],
      lost: [],
    });
    expect(linesOf(at("10:00", extra), at("12:00"), [off]).lost).toEqual([
      "20261007T140000Z",
    ]);
    // The rule's date would take the time of the extra one, which goes ahead.
    const next = "RDATE:20261012T110000Z";
    expect(
      linesOf(at("10:00", next), at("12:00", next), ["EXDATE:20261012T090000Z"])
        .lost,
    ).toEqual(["20261012T090000Z"]);
  });

  it("aren't moved twice where an app moved the dates with the start", () => {
    const from = repeating("2026-10-05", [weekly(["MO", "TU"])]);
    const to = repeating("2026-10-06", [weekly(["TU", "WE"])]);
    const agreed = ["EXDATE;VALUE=DATE:20261012,20261013"];
    const moved = ["EXDATE;VALUE=DATE:20261013,20261014"];
    const wanted = { lines: [...to.lines, ...moved], lost: [] };
    expect(linesOf(from, to, agreed, { agreed, row: moved })).toEqual(wanted);
    expect(linesOf(from, to, agreed, { agreed, row: agreed })).toEqual(wanted);
    // The old series repeated on the moved date too.
    const toFridays = repeating("2026-10-07", [weekly(["WE", "FR"])]);
    expect(
      linesOf(
        repeating("2026-10-05", [weekly(["MO", "WE"])]),
        toFridays,
        ["EXDATE;VALUE=DATE:20261026"],
        {
          agreed: ["EXDATE;VALUE=DATE:20261026"],
          row: ["EXDATE;VALUE=DATE:20261028"],
        },
      ),
    ).toEqual({
      lines: [...toFridays.lines, "EXDATE;VALUE=DATE:20261028"],
      lost: [],
    });
    // Only the date added since is at the new time.
    expect(
      linesOf(
        repeating(monday, ["FREQ=WEEKLY"]),
        repeating("2026-10-05T12:00", ["FREQ=WEEKLY"]),
        ["EXDATE:20261012T090000Z"],
        {
          agreed: ["EXDATE:20261012T090000Z"],
          row: ["EXDATE:20261012T090000Z,20261019T110000Z"],
        },
      ).lines,
    ).toEqual([
      "RRULE:FREQ=WEEKLY",
      "EXDATE:20261012T110000Z,20261019T110000Z",
    ]);
  });

  it.each([
    [
      "to a later hour",
      "20261019T090000Z",
      "T10:00",
      "T12:00",
      "20261019T110000Z",
    ],
    [
      "to an earlier hour",
      "20261019T080000Z",
      "T10:00",
      "T08:00",
      "20261018T070000Z",
    ],
    [
      "to an hour within its last day",
      "20261019T225959Z",
      "T10:00",
      "T12:00",
      undefined,
    ],
    ["from all day", "20261019", "", "T18:00", "20261019T170000Z"],
    ["to all day", "20261019T170000Z", "T18:00", "", undefined],
  ])(
    "keep as many dates when a series that ends moves %s",
    (_, until, before, after, wanted = until) => {
      const from = repeating(`2026-10-05${before}`, [
        `FREQ=WEEKLY;UNTIL=${until}`,
      ]);
      const to = repeating(`2026-10-05${after}`, from.lines.slice());
      const moved = move(from, to, from.lines, []);
      expect(moved.lines).toEqual([`RRULE:FREQ=WEEKLY;UNTIL=${wanted}`]);
      expect(datesOf(moved.to, "2026-12-01")).toHaveLength(
        datesOf(from, "2026-12-01").length,
      );
    },
  );

  it("keep the end that an edit gives the series", () => {
    const from = repeating(monday, ["FREQ=WEEKLY;UNTIL=20261019T090000Z"]);
    const to = repeating("2026-10-05T12:00", [
      "FREQ=WEEKLY;UNTIL=20261026T100000Z",
    ]);
    expect(linesOf(from, to, []).lines).toEqual(to.lines);
  });
});
