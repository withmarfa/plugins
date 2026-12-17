import { expect, it } from "vitest";
import { asked } from "../../src/books/fields.js";
import { rowOf } from "../carrying.js";

const ask = (row: Record<string, unknown>, ...changed: string[]) =>
  asked(
    rowOf("book", row),
    new Set(changed.length > 0 ? changed : Object.keys(row)),
  );

it.each([
  ["a rating between two steps", { readwise_rating: 4.3 }, "readwise_rating"],
  ["no shelf", { shelf: null }, "shelf"],
  ["the shelf Readwise keeps for itself", { shelf: "unsorted" }, "shelf"],
  ["no progress", { progress: null }, "progress"],
  ["a review too long", { review: "a".repeat(10_001) }, "review"],
  ["no total", { manual_total_pages: null }, "manual_total_pages"],
  ["a total too high", { manual_total_pages: 5_001 }, "manual_total_pages"],
  [
    "an end before the start",
    {
      started_reading_at: "2026-11-02T08:00:00+01:00",
      finished_reading_at: "2026-11-02T06:30:00Z",
    },
    "finished_reading_at",
  ],
])("refuses %s before it is sent", (_, row, field) => {
  const { fields, refused } = ask(row);
  expect([...refused.keys()]).toEqual([field]);
  expect(Object.keys(fields)).not.toContain(field);
});

it("sends a time in UTC to the second, a bare date at noon, and nothing for what was cleared", () => {
  expect(
    ask({
      started_reading_at: "2026-11-02T08:00:00.250+01:00",
      finished_reading_at: "2026-11-30",
      review: "  ",
      rating: null,
    }),
  ).toEqual({
    fields: {
      started_reading_at: "2026-11-02T07:00:00Z",
      finished_reading_at: "2026-11-30T12:00:00Z",
      review: null,
      rating: null,
    },
    refused: new Map(),
  });
});
