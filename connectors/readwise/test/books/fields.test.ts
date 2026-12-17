import { expect, it } from "vitest";
import { BooksRefused } from "../../src/books/client.js";
import { asked } from "../../src/books/fields.js";
import { carrying, changeOf, rowOf } from "../carrying.js";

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

const [early, late] = ["2026-11-02", "2026-11-30"];
it.each([
  [["started_reading_at"], "started_reading_at"],
  [["finished_reading_at"], "finished_reading_at"],
  [["started_reading_at", "finished_reading_at"], "finished_reading_at"],
])(
  "refuses one of two dates out of order and no more, where %s changed",
  (changed, field) => {
    const row = {
      started_reading_at: late,
      finished_reading_at: early,
      review: "Good.",
    };
    const { fields, refused } = ask(row, "review", ...changed);
    expect([...refused.keys()]).toEqual([field]);
    expect(Object.keys(fields).sort()).toEqual(
      ["review", ...changed].filter((name) => name !== field).sort(),
    );
  },
);

it("sends the rest where Books refuses a start by the end it now holds", async () => {
  const run = await carrying({ readwise_books: true });
  const book = run.vendor.books.book({
    finished_reading_at: "2026-11-10T12:00:00Z",
  });
  const row = rowOf("book", {
    canonical_key: `primary:book:${String(book.id)}`,
    started_reading_at: "2026-11-15",
    finished_reading_at: "2026-11-20",
    review: "Good.",
  });
  const changed = new Set(["started_reading_at", "review"]);
  await expect(
    run.change(changeOf("updated", row, { changed })),
  ).rejects.toThrow(
    "started_reading_at (It can't be before the start.). The rest was sent",
  );
  expect(book).toMatchObject({ started_reading_at: null, review: "Good." });
});

it("gives Books' own reason where it refuses a field that was not sent", () => {
  const { message } = new BooksRefused({
    message: "The request was not valid.",
    details: [{ field: "items.0.title", message: "It is too long." }],
  });
  expect(message).toContain("title: It is too long.");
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
