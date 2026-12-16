import { describe, expect, it } from "vitest";
import {
  firstRead,
  floorAfter,
  maxBackCataloguePerFeed,
  selection,
  tiesOf,
} from "../src/window.js";

const day = 24 * 60 * 60 * 1000;
const start = Date.parse("2026-01-01T00:00:00Z");
// Newest first, as feeds list them: item 0 is the newest.
const daily = (count: number): (number | undefined)[] =>
  Array.from({ length: count }, (_, at) => start + (count - at) * day);
const listed = (dates: readonly (number | undefined)[]) =>
  dates.map((date, at) => ({ date, key: `k${String(at)}` }));
const floorOf = (dates: readonly (number | undefined)[], at: number) => ({
  at: new Date(dates[at] ?? 0).toISOString(),
  key: `k${String(at)}`,
});

describe("which episodes a read writes", () => {
  it("writes the newest 10 of a new feed, and sets the floor at the 10th once all 10 are written", () => {
    const dates = daily(25);
    const chosen = selection(listed(dates), undefined, {
      backCatalogue: false,
      room: 0,
    });
    expect(chosen.take).toBe(firstRead);
    expect(chosen.order.slice(0, chosen.take)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
    const after = floorAfter(chosen, undefined);
    expect(after.floor).toEqual(floorOf(dates, 9));
    expect(after.complete).toBe(false);
  });

  it("sets no floor while fewer than 10 are written, so a short first read is topped up later", () => {
    const short = daily(4);
    const chosen = selection(listed(short), undefined, {
      backCatalogue: false,
      room: 0,
    });
    expect(chosen.take).toBe(4);
    expect(floorAfter(chosen, undefined).floor).toBeUndefined();
    const late = selection(listed(daily(25)), undefined, {
      backCatalogue: false,
      room: 0,
    });
    expect(floorAfter(late, undefined, 3).floor).toBeUndefined();
  });

  it("writes every episode at or above the floor, so a new one arrives and a backdated one does not", () => {
    const dates = daily(25);
    const floor = floorOf(dates, 9);
    const newer = [start + 40 * day, ...dates];
    const shifted = [{ date: newer[0], key: "new" }, ...listed(dates)];
    expect(
      selection(shifted, floor, { backCatalogue: false, room: 0 }).take,
    ).toBe(11);
    const backdated = [
      ...dates.slice(0, 12),
      start + 13.5 * day,
      ...dates.slice(12),
    ];
    const chosen = selection(
      [
        ...listed(dates.slice(0, 12)),
        { date: backdated[12], key: "backdated" },
        ...listed(dates).slice(12),
      ],
      floor,
      { backCatalogue: false, room: 0 },
    );
    expect(chosen.take).toBe(10);
    expect(chosen.order.slice(0, chosen.take)).not.toContain(12);
  });

  it("places an undated episode by the dated one before it in the feed, and one before any dated at the top", () => {
    const dates = [
      undefined,
      start + 3 * day,
      undefined,
      start + 5 * day,
      start + day,
    ];
    const chosen = selection(listed(dates), undefined, {
      backCatalogue: false,
      room: 0,
    });
    expect(chosen.order).toEqual([0, 3, 1, 2, 4]);
  });

  it("keeps the floor of a feed with no dates as a count from its oldest end", () => {
    const undated = Array.from({ length: 30 }, () => undefined);
    const chosen = selection(listed(undated), undefined, {
      backCatalogue: false,
      room: 0,
    });
    const after = floorAfter(chosen, undefined);
    expect(after.floor).toEqual({ count: 20 });
    const grown = [undefined, undefined, ...undated];
    expect(
      selection(listed(grown), after.floor, { backCatalogue: false, room: 0 })
        .take,
    ).toBe(12);
  });

  it("brings the back catalogue 500 at a time within the run's room, moving the floor down to the oldest written", () => {
    const dates = daily(1_200);
    const floor = floorOf(dates, 9);
    const first = selection(listed(dates), floor, {
      backCatalogue: true,
      room: 2_000,
    });
    expect(first.take).toBe(10 + maxBackCataloguePerFeed);
    const moved = floorAfter(first, floor);
    expect(moved.floor).toEqual(floorOf(dates, 509));
    expect(moved.complete).toBe(false);
    const tight = selection(listed(dates), moved.floor, {
      backCatalogue: true,
      room: 120,
    });
    expect(tight.take).toBe(510 + 120);
    const last = selection(listed(dates), floorOf(dates, 1_099), {
      backCatalogue: true,
      room: 2_000,
    });
    expect(last.take).toBe(1_200);
    expect(floorAfter(last, floorOf(dates, 1_099))).toEqual({
      floor: floorOf(dates, 1_199),
      complete: true,
    });
  });

  it("moves the floor no further than the first episode it could not keep waiting", () => {
    const dates = daily(100);
    const floor = floorOf(dates, 9);
    const chosen = selection(listed(dates), floor, {
      backCatalogue: true,
      room: 2_000,
    });
    expect(chosen.take).toBe(100);
    expect(floorAfter(chosen, floor, 40)).toEqual({
      floor: floorOf(dates, 39),
      complete: false,
    });
    expect(floorAfter(chosen, floor, 5).floor).toEqual(floor);
  });

  it("admits of the episodes that share the floor's date only the one that set it and those written already", () => {
    const shared = start + 10 * day;
    const season = listed(Array.from({ length: 24 }, () => shared));
    const first = selection(season, undefined, {
      backCatalogue: false,
      room: 0,
    });
    const after = floorAfter(first, undefined);
    expect(after.floor).toEqual({
      at: new Date(shared).toISOString(),
      key: "k9",
    });
    expect(tiesOf(season, after.floor)).toHaveLength(24);
    const written = new Set(first.order.slice(0, first.take));
    const next = selection(
      [{ date: shared + day, key: "new" }, ...season],
      after.floor,
      {
        backCatalogue: false,
        room: 0,
        admit: new Set([...written].map((position) => position + 1)),
      },
    );
    expect(next.take).toBe(11);
  });

  it("places an undated episode of an oldest-first feed by the dated one before it, and those before any dated as the oldest", () => {
    const dates = [undefined, start + day, undefined, start + 2 * day];
    expect(
      selection(listed(dates), undefined, { backCatalogue: false, room: 0 })
        .order,
    ).toEqual([3, 2, 1, 0]);
  });

  it("never raises the floor once set", () => {
    const dates = daily(30);
    const floor = floorOf(dates, 20);
    const chosen = selection(listed(dates), floor, {
      backCatalogue: false,
      room: 0,
    });
    expect(chosen.take).toBe(21);
    expect(floorAfter(chosen, floor).floor).toEqual(floor);
  });
});
