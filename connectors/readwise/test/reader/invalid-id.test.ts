import { Pacer } from "@withmarfa/connector/pacer";
import { expect, it, vi } from "vitest";
import { problems } from "../returned-library.js";
import { fixture, readerOn } from "../support.js";

// A refresh of this many rows asks Reader past its 20 a minute.
vi.mock("../../src/pacing.js", () => {
  const pacer = new Pacer({ perMinute: 1_000_000 });
  return { pacerFor: () => pacer };
});

const bad = "bad\u0001id";
const said = (
  marfa: Awaited<ReturnType<typeof fixture>>["marfa"],
): string | undefined =>
  marfa.problems.get("readwise")?.["readwise:reader-invalid-id"];
const listing = (
  marfa: Awaited<ReturnType<typeof fixture>>["marfa"],
): Record<string, unknown> =>
  (marfa.connectorState?.["state"] as Record<string, unknown>)[
    "listing"
  ] as Record<string, unknown>;

it("brings in the other documents where Reader's ID of one is not valid", async () => {
  const { marfa, vendor, once } = await fixture(readerOn, false, 1);
  vendor.documents.set(bad, { id: bad, category: "article", title: "Bad" });
  vendor.documents.set("under", {
    id: "under",
    category: "highlight",
    parent_id: bad,
    content: "Under the left-out document",
  });
  const highlight = "bad\u0001highlight";
  vendor.documents.set(highlight, {
    id: highlight,
    category: "highlight",
    parent_id: "doc-1",
    content: "Left out",
  });
  vendor.documents.set("note", {
    id: "note",
    category: "note",
    parent_id: highlight,
    content: "Under the left-out highlight",
  });
  vendor.documents.set("doc-2", {
    id: "doc-2",
    category: "article",
    title: "Second",
  });
  await once();
  expect(marfa.row("primary:reader-document:doc-2").state).toBe("active");
  expect(marfa.row("primary:reader-highlight:under").state).toBe("active");
  expect(said(marfa)).toMatch(/^At least 3 Reader documents were left out: /);
  expect(marfa.problems.get("readwise")).not.toHaveProperty([
    "readwise:reader-waiting",
  ]);
  expect(listing(marfa)).toHaveProperty("completed");
  expect(listing(marfa)).not.toHaveProperty("walk");
  expect(listing(marfa)["pending"]).toEqual([]);

  // Stands on a run that does not list it, until a read of everything.
  for (const id of [bad, highlight, "note"]) vendor.documents.delete(id);
  await once();
  expect(said(marfa)).toBeDefined();
  delete listing(marfa)["fullAt"];
  await once();
  expect(said(marfa)).toBeUndefined();
  expect(marfa.rows.filter((row) => row.state === "archived")).toEqual([]);
});

it("completes a listing of two pages whose first leaves a document out", async () => {
  const { marfa, vendor, once, rows } = await fixture(readerOn);
  vendor.documents.set(bad, { id: bad, category: "article", title: "Bad" });
  for (let at = 0; at < 100; at++) {
    const id = `passage-${String(at)}`;
    vendor.documents.set(id, {
      id,
      category: "highlight",
      parent_id: "doc-1",
      content: id,
    });
  }
  await once();
  expect(listing(marfa)).toHaveProperty("completed");
  expect(rows("readwise.highlight")).toHaveLength(102);
});

// With Reader off, rows Reader manages are refreshed from a listing of it.
it("refreshes rows from a Reader listing that holds a document whose ID is not valid", async () => {
  const run = await fixture(readerOn);
  const { vendor, once, rows } = run;
  for (let at = 0; at < 30; at++) {
    const id = `saved-${String(at)}`;
    vendor.sources.push({
      user_book_id: 100 + at,
      source: "reader",
      external_id: id,
      title: `Export ${String(at)}`,
      highlights: [{ id: 500 + at, text: `Passage ${String(at)}` }],
    });
    vendor.documents.set(id, { id, category: "article", title: id });
  }
  await once();
  vendor.documents.set(bad, { id: bad, category: "article", title: "Bad" });
  vendor.documents.set("saved-0", {
    id: "saved-0",
    category: "article",
    title: "Renamed",
  });
  await once({ readwise_reader: false });
  expect(problems(run)).not.toContain("refresh listing");
  expect(
    rows("readwise.source").map((row) => row.properties["title"]),
  ).toContain("Renamed");
});
