import { describe, expect, it } from "vitest";
import {
  firstRead,
  floorAfter,
  maxBackCataloguePerFeed,
  selection,
} from "../src/window.js";

const day = 24 * 60 * 60 * 1000;
const start = Date.parse("2026-01-01T00:00:00Z");
// Newest first, as feeds list them: item 0 is the newest.
const daily = (count: number): (number | undefined)[] =>
  Array.from({ length: count }, (_, at) => start + (count - at) * day);

describe("which episodes a read writes", () => {
  it("writes the newest 10 of a new feed, and sets the floor at the 10th once all 10 are written", () => {
    const dates = daily(25);
    const chosen = selection(dates, undefined, {
      backCatalogue: false,
      room: 0,
    });
    expect(chosen.take).toBe(firstRead);
    expect(chosen.order.slice(0, chosen.take)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
    const after = floorAfter(chosen, undefined, new Set());
    expect(after.floor).toEqual({ at: new Date(dates[9] ?? 0).toISOString() });
    expect(after.complete).toBe(false);
  });

  it("sets no floor while fewer than 10 are written, so a short first read is topped up later", () => {
    const short = daily(4);
    const chosen = selection(short, undefined, {
      backCatalogue: false,
      room: 0,
    });
    expect(chosen.take).toBe(4);
    expect(floorAfter(chosen, undefined, new Set()).floor).toBeUndefined();
    const late = selection(daily(25), undefined, {
      backCatalogue: false,
      room: 0,
    });
    expect(floorAfter(late, undefined, new Set([3])).floor).toBeUndefined();
  });

  it("writes every episode at or above the floor, so a new one arrives and a backdated one does not", () => {
    const dates = daily(25);
    const floor = { at: new Date(dates[9] ?? 0).toISOString() };
    const newer = [start + 40 * day, ...dates];
    expect(
      selection(newer, floor, { backCatalogue: false, room: 0 }).take,
    ).toBe(11);
    const backdated = [
      ...dates.slice(0, 12),
      start + 13.5 * day,
      ...dates.slice(12),
    ];
    const chosen = selection(backdated, floor, {
      backCatalogue: false,
      room: 0,
    });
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
    const chosen = selection(dates, undefined, {
      backCatalogue: false,
      room: 0,
    });
    expect(chosen.order).toEqual([0, 3, 1, 2, 4]);
  });

  it("keeps the floor of a feed with no dates as a count from its oldest end", () => {
    const undated = Array.from({ length: 30 }, () => undefined);
    const chosen = selection(undated, undefined, {
      backCatalogue: false,
      room: 0,
    });
    const after = floorAfter(chosen, undefined, new Set());
    expect(after.floor).toEqual({ count: 20 });
    const grown = [undefined, undefined, ...undated];
    expect(
      selection(grown, after.floor, { backCatalogue: false, room: 0 }).take,
    ).toBe(12);
  });

  it("brings the back catalogue 500 at a time within the run's room, moving the floor down to the oldest written", () => {
    const dates = daily(1_200);
    const floor = { at: new Date(dates[9] ?? 0).toISOString() };
    const first = selection(dates, floor, { backCatalogue: true, room: 2_000 });
    expect(first.take).toBe(10 + maxBackCataloguePerFeed);
    const moved = floorAfter(first, floor, new Set());
    expect(moved.floor).toEqual({
      at: new Date(dates[509] ?? 0).toISOString(),
    });
    expect(moved.complete).toBe(false);
    const tight = selection(dates, moved.floor, {
      backCatalogue: true,
      room: 120,
    });
    expect(tight.take).toBe(510 + 120);
    const last = selection(
      dates,
      { at: new Date(dates[1_099] ?? 0).toISOString() },
      {
        backCatalogue: true,
        room: 2_000,
      },
    );
    expect(last.take).toBe(1_200);
    const done = floorAfter(
      last,
      { at: new Date(dates[1_099] ?? 0).toISOString() },
      new Set(),
    );
    expect(done).toEqual({
      floor: { at: new Date(dates[1_199] ?? 0).toISOString() },
      complete: true,
    });
  });

  it("moves the floor no further than the first episode left late", () => {
    const dates = daily(100);
    const floor = { at: new Date(dates[9] ?? 0).toISOString() };
    const chosen = selection(dates, floor, {
      backCatalogue: true,
      room: 2_000,
    });
    expect(chosen.take).toBe(100);
    const after = floorAfter(chosen, floor, new Set([40, 70]));
    expect(after).toEqual({
      floor: { at: new Date(dates[39] ?? 0).toISOString() },
      complete: false,
    });
    expect(floorAfter(chosen, floor, new Set([5])).floor).toEqual(floor);
  });

  it("never raises the floor once set", () => {
    const dates = daily(30);
    const floor = { at: new Date(dates[20] ?? 0).toISOString() };
    const chosen = selection(dates, floor, { backCatalogue: false, room: 0 });
    expect(chosen.take).toBe(21);
    expect(floorAfter(chosen, floor, new Set()).floor).toEqual(floor);
  });
});
