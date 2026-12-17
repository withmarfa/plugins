import { describe, expect, it } from "vitest";
import { instantOf, isZone, wallOf } from "../src/zones.js";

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
