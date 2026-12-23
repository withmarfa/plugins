import { afterEach, describe, expect, it, vi } from "vitest";
import { pastTheLimit } from "../carrying.js";
import { shelves, type Shelves } from "./shelves.js";

afterEach(() => {
  vi.useRealTimers();
});

const inCollection = "in-collection";
const on = { readwise_books: true };
const off = { readwise_books: false };
const at = (hours: number) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + hours * 60 * 60 * 1000);
};

describe("with Books off", () => {
  it("asks nothing of Books and writes no book or list, where the same run with it on does both", async () => {
    const run = await shelves(off);
    const list = run.books.list("Winter");
    const kept = run.books.book({ list_ids: [list.id] });
    await run.once();
    expect(run.asked()).toEqual([]);
    expect(run.rows("readwise.book")).toEqual([]);
    await run.once(on);
    expect(run.asked()).not.toEqual([]);
    run.edit(kept.id, { review: "Written with it off." });
    run.marfa.edit(run.listRow(list.id).id, { title: "Spring" });
    run.marfa.trash(run.made("book", { title: "One", author: "Two" }).id);
    const { version } = run.row(kept.id);
    kept.rating = 5;
    await run.once();
    expect(run.asked()).toEqual([]);
    expect(run.row(kept.id).version).toBe(version);
    expect(run.problems()).toEqual({});
  });

  it("never sends an edit made before Books was turned on", async () => {
    const run = await shelves();
    const list = run.books.list("Winter");
    const { id } = run.books.book({ list_ids: [list.id] });
    await run.once();
    await run.once(off);
    run.edit(id, { review: "Written with it off.", shelf: "finished" });
    run.marfa.edit(run.listRow(list.id).id, { title: "Spring" });
    run.made("book", { title: "Made with it off", author: "A. Writer" });
    const other = run.books.list("Summer");
    run.marfa.removeEdge(run.marfa.edges.at(-1)?.id ?? "");
    await run.once(off);
    run.sent();
    for (let runs = 0; runs < 2; runs += 1) await run.once();
    expect(run.sent()).toEqual([]);
    run.edit(id, { review: "Written with it on." });
    run.marfa.drawEdge(run.row(id).id, run.listRow(other.id).id, inCollection);
    await run.once();
    expect(run.sent()).toEqual([
      ["PATCH books", { items: [{ id, review: "Written with it on." }] }],
      [`POST lists/${other.id}/books`, { ids: [id] }],
    ]);
  });

  it("sends nothing where Readwise is never to be changed, and leaves the edit be", async () => {
    const run = await shelves({ readwise_reader_inbound_only: true });
    const { id } = run.books.book({ rating: 3 });
    await run.once();
    run.edit(id, { review: "For me only." });
    await run.once();
    expect(run.sent()).toEqual([]);
    expect(run.row(id).properties["review"]).toBe("For me only.");
  });
});

const broken = {
  "an answer it cannot read": "garbled",
  "a refused token": "unauthorized",
  "no Books on the account": "forbidden",
  "a rate limit": "throttled",
  "a fault of its own": "down",
  "a dropped connection": "lost",
} as const;
type Broken = (typeof broken)[keyof typeof broken];

/** One new highlight at Readwise, and whether it reached Marfa. */
function newHighlight({ vendor, rows }: Shelves) {
  vendor.sources[1]?.highlights.push({ id: 22, text: "A later passage" });
  return () =>
    rows("readwise.highlight").some(
      ({ properties }) => properties["text"] === "A later passage",
    );
}

describe.each(Object.entries(broken))("Books answering with %s", (_, how) => {
  // Past the wait a rate limit asks for, so the next run may ask again.
  const recover = (run: Shelves, fault: Broken) => {
    if (fault === "throttled") pastTheLimit();
    return run.once();
  };

  it("to a read stops nothing else, archives nothing and loses no edit", async () => {
    const run = await shelves({ readwise_reader: true });
    const book = run.books.book();
    await run.once();
    const landed = newHighlight(run);
    const article = run.vendor.documents.get("doc-1");
    if (article) article.title = "A later title";
    run.edit(book.id, { review: "Mine." });
    book.status = "deleted";
    run.vendor.fail(how, /^GET .*books$/);
    await run.once();
    expect(landed()).toBe(true);
    expect(run.marfa.row("primary:source:1").properties["title"]).toBe(
      "A later title",
    );
    expect(run.row(book.id).state).toBe("active");
    expect(run.row(book.id).properties["review"]).toBe("Mine.");
    expect(Object.keys(run.problems())).toEqual(["readwise:books"]);
    book.status = "finished";
    await recover(run, how);
    expect(book.review).toBe("Mine.");
    expect(run.row(book.id).properties).toMatchObject({
      review: "Mine.",
      shelf: "finished",
    });
    expect(run.problems()).toEqual({});
  });

  it("to the look before a create leaves it for the next run", async () => {
    const run = await shelves();
    await run.once();
    const landed = newHighlight(run);
    run.made("book", { title: "The Paper Lighthouse", author: "Ines Varga" });
    run.vendor.fail(how, /^GET .*books$/);
    await run.once();
    expect(landed()).toBe(true);
    expect(run.books.books).toEqual([]);
    await recover(run, how);
    expect(run.books.books).toHaveLength(1);
    expect(run.problems()).toEqual({});
  });

  it("to a write stops nothing else, and the edit goes next run", async () => {
    const run = await shelves();
    const book = run.books.book();
    await run.once();
    const landed = newHighlight(run);
    const highlight = run.marfa.row("primary:highlight:21");
    run.edit(book.id, { review: "Mine." });
    run.marfa.edit(highlight.id, { note: "Also mine" });
    run.vendor.fail(how, /^PATCH .*books$/);
    await run.once();
    expect(landed()).toBe(true);
    expect(run.vendor.sources[1]?.highlights[0]?.note).toBe("Also mine");
    expect(run.row(book.id).properties["review"]).toBe("Mine.");
    expect(Object.keys(run.problems())).not.toEqual([]);
    await recover(run, how);
    expect(book.review).toBe("Mine.");
    expect(run.row(book.id).properties["review"]).toBe("Mine.");
    expect(run.problems()).toEqual({});
  });
});

it("deletes nothing in a run that could not count what it would delete, and holds a delete of many", async () => {
  const run = await shelves();
  const books = Array.from({ length: 100 }, () => run.books.book());
  await run.once();
  const highlight = run.marfa.row("primary:highlight:21");
  run.marfa.edit(highlight.id, { note: "Mine" });
  for (const { id } of books.slice(0, 22)) run.marfa.trash(run.row(id).id);
  const deleted = () => books.filter(({ status }) => status === "deleted");
  run.vendor.fail("down", /^GET .*books$/);
  await run.once();
  expect(run.vendor.sources[1]?.highlights[0]?.note).toBe("Mine");
  expect(deleted()).toEqual([]);
  await run.once();
  expect(deleted()).toHaveLength(22);
  expect(run.problems()).toEqual({});
  for (const { id } of books.slice(22, 52)) run.marfa.trash(run.row(id).id);
  await expect(run.once()).rejects.toThrow(
    "30 of the 78 books and lists on your shelves",
  );
  expect(deleted()).toHaveLength(22);
});

describe("what Books no longer lists", () => {
  it("is archived only once it has been gone for hours, and never for an empty answer", async () => {
    const run = await shelves();
    const [gone] = [1, 2, 3].map(() => run.books.book());
    const lists = ["Winter", "Spring"].map((name) => run.books.list(name));
    if (gone === undefined || lists[0] === undefined) throw new Error("unset");
    await run.once();
    const all = run.books.books.splice(0);
    const everyList = run.books.lists.splice(0);
    const states = () =>
      ["readwise.book", "readwise.list"].flatMap((type) =>
        run.rows(type).map(({ state }) => state),
      );
    const allActive = states();
    await run.once();
    at(7);
    await run.once();
    expect(states()).toEqual(allActive);
    run.books.books.push(...all.filter((one) => one !== gone));
    run.books.lists.push(...everyList.slice(1));
    await run.once();
    expect(states()).toEqual(allActive);
    at(7);
    await run.once();
    expect(run.row(gone.id).state).toBe("archived");
    expect(run.listRow(lists[0].id).state).toBe("archived");
    expect(states().filter((state) => state === "archived")).toHaveLength(2);
    expect(run.problems()).toEqual({});
  });

  it("stays after one read without it", async () => {
    const run = await shelves();
    const [gone] = [1, 2].map(() => run.books.book());
    if (gone === undefined) throw new Error("unset");
    await run.once();
    const at0 = run.books.books.indexOf(gone);
    run.books.books.splice(at0, 1);
    await run.once();
    run.books.books.push(gone);
    at(7);
    await run.once();
    run.books.books.splice(run.books.books.indexOf(gone), 1);
    await run.once();
    expect(run.row(gone.id).state).toBe("active");
  });
});

it("keeps the rest of a book on a shelf it does not know, and says so", async () => {
  const run = await shelves();
  const { id } = run.books.book({ status: "lent_out", rating: 4 });
  await run.once();
  expect(run.row(id).properties).toMatchObject({
    rating: 4,
    original_values: { shelf: "lent_out" },
  });
  expect(Object.keys(run.problems())).toEqual(["readwise:books-shelf"]);
});

it("reads and sends nothing under another address", async () => {
  const run = await shelves();
  const { id } = run.books.book();
  await run.once();
  run.asked();
  run.edit(id, { review: "Mine." });
  await run
    .once({ readwise_books_api_url: `${run.vendor.base}/other/books/api/v1/` })
    .catch(() => undefined);
  expect(run.asked()).toEqual([]);
  expect(Object.keys(run.problems())).toContain("readwise:books-moved");
  await run.once();
  expect(run.sent()).toHaveLength(1);
  expect(run.problems()).toEqual({});
});

it("brings the reading sessions of a book that waited, once Marfa takes the book", async () => {
  const run = await shelves();
  const waited = run.books.book();
  const latest = run.books.book();
  run.books.session({
    book_id: waited.id,
    updated: "2025-01-01T00:00:00.000Z",
  });
  run.books.session({
    book_id: latest.id,
    updated: "2026-11-05T00:00:00.000Z",
  });
  for (let more = 0; more < 210; more += 1) run.books.book();
  run.marfa.entryRefusals.set(`primary:book:${String(waited.id)}`, {
    status: 400,
    code: "invalid_properties",
    message: "too long",
  });
  await run.once();
  expect(run.marfa.connectorState?.["waitingRows"]).toHaveLength(1);
  run.marfa.entryRefusals.clear();
  for (let runs = 0; runs < 2; runs += 1) await run.once();
  expect(run.sessions(waited.id)).toHaveLength(1);
});
