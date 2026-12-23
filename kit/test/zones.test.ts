import { describe, expect, it } from "vitest";
import {
  dayOf,
  instantOf,
  isZone,
  UnsendableDate,
  wallOf,
} from "../src/zones.js";

const iso = (date: string, time: string, zone: string) =>
  new Date(instantOf(date, time, zone)).toISOString();

describe("wallOf and instantOf", () => {
  it.each([
    ["Asia/Tokyo", "2031-03-14T15:30:00.000Z", "2031-03-15", "00:30"],
    ["America/Los_Angeles", "2031-03-15T06:30:00.000Z", "2031-03-14", "23:30"],
    ["Asia/Kolkata", "2031-03-14T18:30:00.000Z", "2031-03-15", "00:00"],
    ["UTC", "0099-12-31T23:59:00.000Z", "0099-12-31", "23:59"],
  ])("read the same clock in %s both ways", (zone, at, date, time) => {
    expect(wallOf(Date.parse(at), zone)).toEqual({ date, time });
    expect(iso(date, time, zone)).toBe(at);
  });

  it("reads a time the clocks skip by the offset before the change", () => {
    expect(iso("2031-03-09", "02:30", "America/New_York")).toBe(
      "2031-03-09T07:30:00.000Z",
    );
  });

  it("reads a time the clocks show twice as the earlier one", () => {
    expect(iso("2031-11-02", "01:30", "America/New_York")).toBe(
      "2031-11-02T05:30:00.000Z",
    );
  });
});

it("knows a time zone from a name that is none", () => {
  expect(isZone("Europe/London")).toBe(true);
  expect(isZone("Mars/Olympus")).toBe(false);
});

describe("dayOf", () => {
  it.each([
    ["2031-07-04", "America/New_York", "2031-07-04"],
    ["2031-07-04", null, "2031-07-04"],
    ["2031-07-04T15:00:00Z", "Asia/Tokyo", "2031-07-05"],
    ["2031-12-25T00:00:00.000Z", undefined, "2031-12-25"],
    ["2031-12-25T00:00:00.000Z", "", "2031-12-25"],
    ["2031-07-04T10:00:00Z", "Pacific/Kiritimati", "2031-07-05"],
    ["2031-07-04T10:59:00Z", "Pacific/Pago_Pago", "2031-07-03"],
    ["2031-07-04T00:30:00+09:00", null, "2031-07-03"],
  ])("reads %s in %s as %s", (dueAt, timezone, day) => {
    expect(dayOf(dueAt, timezone)).toBe(day);
  });

  it("reads the first instant of a day whose midnight the clocks skip as that day", () => {
    const zone = "America/Santiago";
    const at = iso("2026-09-06", "00:00", zone);
    expect(wallOf(Date.parse(at), zone).time).toBe("01:00");
    expect(dayOf(at, zone)).toBe("2026-09-06");
  });

  it.each([
    ["next week", null, "next week is not a date"],
    ["2031-07-04T15:00:00Z", "Mars/Olympus", "Mars/Olympus is not a time zone"],
  ])("refuses %s in %s", (dueAt, timezone, said) => {
    expect(() => dayOf(dueAt, timezone)).toThrow(new UnsendableDate(said));
  });
});
