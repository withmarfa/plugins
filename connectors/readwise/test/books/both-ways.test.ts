import { describe, expect, it } from "vitest";
import { shelves } from "./shelves.js";

const inCollection = "in-collection";

describe("a book both ways", () => {
  it("brings the book, its list and its sessions, and then has nothing left to say", async () => {
    const run = await shelves();
    const list = run.books.list("For the train", "Short ones");
    const { id } = run.books.book({
      title: "The Paper Lighthouse",
      author: "Ines Varga",
      status: "paused",
      rating: 4.5,
      review: "Kept me up.",
      note: "Lent to Sam",
      progress: 0.4,
      list_ids: [list.id],
    });
    const session = run.books.session({ book_id: id });
    await run.once();
    expect(run.row(id)).toMatchObject({
      state: "active",
      properties: {
        title: "The Paper Lighthouse",
        shelf: "paused",
        progress: "started",
        readwise_rating: 4.5,
        rating: 5,
        review: "Kept me up.",
        notes: "Lent to Sam",
        reading_progress: 0.4,
      },
    });
    expect(run.listRow(list.id).properties).toMatchObject({
      title: "For the train",
      description: "Short ones",
    });
    expect(run.joined(run.row(id).id, inCollection)).toEqual([
      run.listRow(list.id).id,
    ]);
    expect(run.sessions(id)).toMatchObject([
      { started_at: session["started_at"], device: "Maker Reader One" },
    ]);
    const { version } = run.row(id);
    await run.once();
    expect(run.row(id).version).toBe(version);
    expect(run.sent()).toEqual([]);
    expect(run.problems()).toEqual({});
  });

  it("sends each edit once, and brings back what Books changes", async () => {
    const run = await shelves();
    const { id } = run.books.book({ status: "currently_reading" });
    await run.once();
    run.edit(id, {
      shelf: "finished",
      readwise_rating: 3.75,
      review: "Better the second time.",
      finished_reading_at: "2026-12-01",
      manual_total_pages: 212,
    });
    await run.once();
    expect(run.sent()).toEqual([
      [
        "PATCH books",
        {
          items: [
            {
              id,
              status: "finished",
              finished_reading_at: "2026-12-01T12:00:00Z",
              rating: 3.75,
              review: "Better the second time.",
              manual_total_pages: 212,
            },
          ],
        },
      ],
    ]);
    expect(run.row(id).properties).toMatchObject({
      progress: "finished",
      rating: 4,
      finished_reading_at: "2026-12-01",
    });
    const book = run.books.books.find((one) => one.id === id);
    if (book) Object.assign(book, { rating: 2, review: null });
    await run.once();
    await run.once();
    expect(run.row(id).properties).toMatchObject({
      readwise_rating: 2,
      rating: 2,
    });
    expect(run.row(id).properties["review"] ?? null).toBeNull();
    expect(run.sent()).toEqual([]);
    expect(run.problems()).toEqual({});
  });

  it("keeps a paused book paused, and a rating of 4.5 exact, when the plainer word changes nothing", async () => {
    const run = await shelves();
    run.books.turnedOn.add("paused");
    const { id } = run.books.book({ status: "paused", rating: 4.5 });
    await run.once();
    run.edit(id, { progress: null, rating: null });
    run.edit(id, { progress: "started", rating: 5, review: "So far so good." });
    await run.once();
    expect(run.sent()).toEqual([
      ["PATCH books", { items: [{ id, review: "So far so good." }] }],
    ]);
    run.edit(id, { progress: "abandoned", rating: 3 });
    await run.once();
    expect(run.books.books.at(-1)).toMatchObject({
      status: "did_not_finish",
      rating: 3,
    });
    expect(run.row(id).properties).toMatchObject({
      shelf: "did_not_finish",
      readwise_rating: 3,
    });
    // Both of a pair at once: the exact one is sent, and the other follows it.
    run.edit(id, { shelf: "finished", progress: "planned" });
    await run.once();
    await run.once();
    expect(run.books.books.at(-1)?.status).toBe("finished");
    expect(run.row(id).properties).toMatchObject({
      shelf: "finished",
      progress: "finished",
    });
    expect(run.problems()).toEqual({});
  });

  it("keeps a person's note, review and rating where Books has not changed, and a later note of Books beside theirs", async () => {
    const run = await shelves();
    const { id } = run.books.book({ note: "From the app" });
    await run.once();
    run.edit(id, { notes: "Mine" });
    await run.once();
    run.edit(id, { notes: "Mine, again", review: "Good." });
    await run.once();
    const book = run.books.books.find((one) => one.id === id);
    if (book) book.note = "From the app, later";
    await run.once();
    expect(run.row(id).properties).toMatchObject({
      notes: "Mine, again",
      readwise_note: "From the app, later",
      review: "Good.",
    });
    expect(run.sent()).toEqual([
      ["PATCH books", { items: [{ id, review: "Good." }] }],
    ]);
    expect(run.problems()).toEqual({});
  });

  it("sends what Books takes, and says which field it refused and why", async () => {
    const run = await shelves();
    const { id } = run.books.book();
    await run.once();
    run.edit(id, { shelf: "paused", review: "Half of it." });
    await run.once();
    expect(run.books.books.at(-1)).toMatchObject({
      status: "want_to_read",
      review: "Half of it.",
    });
    expect(Object.values(run.problems()).join()).toContain(
      "shelf (Turn on the paused shelf in the app's Settings first.)",
    );
    expect(run.row(id).properties["shelf"]).toBe("paused");
    await run.once();
    expect(run.row(id).properties["shelf"]).toBe("paused");
    run.edit(id, { shelf: "finished" });
    await run.once();
    expect(run.books.books.at(-1)?.status).toBe("finished");
    expect(run.problems()).toEqual({});
  });

  it("sends the rest of a change whose date is out of order", async () => {
    const run = await shelves();
    const book = run.books.book({
      finished_reading_at: "2026-11-20T12:00:00Z",
    });
    await run.once();
    run.edit(book.id, {
      started_reading_at: "2026-11-25",
      review: "Slow at first.",
    });
    await run.once();
    expect(book).toMatchObject({
      started_reading_at: null,
      review: "Slow at first.",
    });
    expect(Object.values(run.problems()).join()).toContain(
      "started_reading_at (a book can't be finished before it was started)",
    );
  });

  it("moves a binned book to the deleted shelf, back when it is restored, and never again once purged", async () => {
    const run = await shelves();
    const { id } = run.books.book({ status: "finished" });
    await run.once();
    const { id: row } = run.row(id);
    run.marfa.trash(row);
    await run.once();
    expect(run.books.books.at(-1)?.status).toBe("deleted");
    await run.once();
    expect(run.row(id).state).toBe("trashed");
    run.marfa.restore(row);
    await run.once();
    expect(run.books.books.at(-1)?.status).toBe("finished");
    expect(run.row(id)).toMatchObject({
      state: "active",
      properties: { shelf: "finished" },
    });
    run.marfa.trash(row);
    run.marfa.purgeById(row);
    await run.once();
    await run.once();
    expect(run.books.books.at(-1)?.status).toBe("deleted");
    expect(run.rows("readwise.book")).toEqual([]);
    expect(run.problems()).toEqual({});
  });

  it.each(["trash", "purge"] as const)(
    "leaves a book put back on a shelf after its %s got no answer",
    async (act) => {
      const run = await shelves();
      const book = run.books.book({ status: "finished" });
      const { id } = book;
      await run.once();
      const row = run.row(id).id;
      run.marfa.trash(row);
      if (act === "purge") run.marfa.purgeById(row);
      run.vendor.fail("lost", /^DELETE .*books$/);
      await run.once();
      expect(book.status).toBe("deleted");
      run.books.shelve(book, "finished");
      // Books' times are to the second.
      book.status_changed_at = book.updated = "2030-01-01T00:00:00Z";
      run.sent();
      await run.once();
      if (act === "purge")
        expect(Object.values(run.problems()).join()).toContain(
          "put back on a shelf",
        );
      await run.once();
      expect(book.status).toBe("finished");
      expect(run.sent()).toEqual([]);
      if (act === "trash") expect(run.row(id).state).toBe("active");
    },
  );

  it.each([false, true])(
    "moves a book to the deleted shelf once more where the delete never reached Books (changed there since, on the same shelf: %s)",
    async (changed) => {
      const run = await shelves();
      const book = run.books.book({ status: "finished" });
      await run.once();
      run.marfa.trash(run.row(book.id).id);
      run.vendor.fail("down", /^DELETE .*books$/);
      await run.once();
      expect(book.status).toBe("finished");
      if (changed) book.updated = "2030-01-01T00:00:00Z";
      await run.once();
      expect(book.status).toBe("deleted");
      await run.once();
      expect(run.row(book.id).state).toBe("trashed");
      expect(run.problems()).toEqual({});
    },
  );

  // Lands books on a type of the owner's with a title and no shelf.
  async function unshelved(status: string, failed = false) {
    const run = await shelves();
    run.marfa.types.set("owner.book", {
      id: "owner.book",
      fields: { title: { type: "string" } },
    });
    run.marfa.mapping.version = 1;
    run.marfa.mapping.kinds["book"] = {
      enabled: true,
      target_type: "owner.book",
      tier: "feed",
    };
    const book = run.books.book({ title: "Paper", status });
    await run.once();
    const row = run.marfa.rows.find(({ type }) => type === "owner.book");
    if (row === undefined) throw new Error("no row");
    run.marfa.trash(row.id);
    if (failed) run.vendor.fail("down", /^DELETE .*books$/);
    await run.once();
    expect(book.status).toBe(failed ? status : "deleted");
    run.sent();
    return { run, book, id: row.id };
  }

  it.each(["trashed", "purged"] as const)(
    "keeps a book for its item on another type, and leaves it when a second one like it is %s",
    async (way) => {
      const run = await shelves();
      const fields = ["title", "author", "review"];
      run.marfa.types.set("owner.book", {
        id: "owner.book",
        fields: Object.fromEntries(
          fields.map((name) => [name, { type: "string" }]),
        ),
      });
      run.marfa.mapping.version = 1;
      run.marfa.mapping.kinds["book"] = {
        enabled: true,
        target_type: "owner.book",
        tier: "feed",
        owner_items: true,
        fields: Object.fromEntries(
          fields.map((name) => [name, { from: name }]),
        ),
      };
      const named = { title: "Paper", author: "Ines Varga" };
      const book = run.books.book(named);
      await run.once();
      const [row] = run.rows("owner.book");
      if (row === undefined) throw new Error("no row");
      const { id } = run.marfa.insert(
        undefined,
        { ...named, review: "Mine" },
        "owner.book",
        "person",
      );
      await run.once();
      expect(run.problems()[`change-refused:${id}`]).toContain(row.id);
      run.marfa.edit(id, { review: "Mine again" });
      await run.once();
      const leave = (item: string) => {
        run.marfa.trash(item);
        if (way === "purged") run.marfa.purgeById(item);
      };
      leave(id);
      await run.once();
      await run.once();
      expect(run.sent()).toEqual([]);

      leave(row.id);
      await run.once();
      expect(book.status).toBe("deleted");
    },
  );

  it("puts a restored book back on its shelf when the mapping has no shelf", async () => {
    const { run, book, id } = await unshelved("finished");
    run.marfa.restore(id);
    await run.once();
    expect(run.sent()).toEqual([
      ["PATCH books", { items: [{ id: book.id, status: "finished" }] }],
    ]);
    expect(run.problems()).not.toHaveProperty(`readwise:books-shelf:${id}`);
  });

  it("puts a restored book back on the shelf it was moved to just before the bin, which no run had read, on its row too", async () => {
    const run = await shelves();
    const book = run.books.book({ title: "Paper", status: "want_to_read" });
    await run.once();
    const { id } = run.row(book.id);
    run.books.shelve(book, "finished");
    run.marfa.trash(id);
    await run.once();
    expect(book.status).toBe("deleted");
    run.marfa.restore(id);
    await run.once();
    await run.once();
    expect(book.status).toBe("finished");
    expect(run.marfa.byId(id).properties["shelf"]).toBe("finished");
  });

  it.each(["before the bin", "in the bin"])(
    "puts a restored book on the shelf that a person chose in Marfa %s, over one Readwise moved it to before that",
    async (when) => {
      const run = await shelves();
      const book = run.books.book({ title: "Paper", status: "want_to_read" });
      await run.once();
      const { id } = run.row(book.id);
      const choose = () => run.marfa.edit(id, { shelf: "currently_reading" });
      run.books.shelve(book, "finished");
      run.marfa.advance(Math.max(0, Date.now() - run.marfa.time) + 5_000);
      if (when === "before the bin") choose();
      run.marfa.trash(id);
      await run.once();
      if (when === "in the bin") choose();
      run.marfa.restore(id);
      await run.once();
      await run.once();
      expect(book.status).toBe("currently_reading");
      expect(run.marfa.byId(id).properties["shelf"]).toBe("currently_reading");
    },
  );

  it.each([
    ["landed", false],
    ["never landed", true],
  ])(
    "leaves a restored book on the shelf chosen in Readwise after a trash that %s",
    async (_, failed) => {
      const { run, book, id } = await unshelved("want_to_read", failed);
      run.books.shelve(book, "finished");
      run.marfa.restore(id);
      await run.once();
      await run.once();
      expect(book.status).toBe("finished");
      expect(run.sent()).toEqual([]);
      expect(run.marfa.byId(id).state).toBe("active");
    },
  );

  it("says that a restored book whose shelf nobody kept went to Want to Read", async () => {
    const { run, book, id } = await unshelved("finished");
    Reflect.deleteProperty(
      run.marfa.agreements.get(id)?.record ?? {},
      "beforeTrash",
    );
    run.marfa.restore(id);
    await run.once();
    expect(book.status).toBe("want_to_read");
    expect(run.problems()[`readwise:books-shelf:${id}`]).toContain(
      "isn't known",
    );
  });

  it("archives a book deleted in Books with its last shelf, and brings back a binned one put on a shelf there", async () => {
    const run = await shelves();
    run.books.book();
    const deleted = run.books.book({ status: "paused" });
    const binned = run.books.book({ status: "paused" });
    await run.once();
    run.books.shelve(deleted, "deleted");
    run.marfa.trash(run.row(binned.id).id);
    await run.once();
    expect(run.row(deleted.id)).toMatchObject({
      state: "archived",
      properties: { shelf: "paused" },
    });
    run.books.shelve(deleted, "finished");
    run.books.shelve(binned, "finished");
    await run.once();
    for (const { id } of [deleted, binned])
      expect(run.row(id)).toMatchObject({
        state: "active",
        properties: { shelf: "finished" },
      });
    expect(Object.keys(run.problems())).toEqual([
      `revived:${run.row(binned.id).id}`,
    ]);
  });
});

it("leaves a book binned with Books off in the bin until it is moved to a shelf there", async () => {
  const run = await shelves();
  const book = run.books.book();
  await run.once();
  const { id } = run.row(book.id);
  run.marfa.trash(id);
  await run.once({ readwise_books: false });
  await run.once();
  Object.assign(book, {
    rating: 5,
    progress: 0.5,
    updated: "2026-12-10T09:00:00Z",
  });
  run.books.session({ book_id: book.id });
  await run.once();
  expect(run.row(book.id).state).toBe("trashed");
  expect(run.sessions(book.id)).toEqual([]);
  expect(book.status).toBe("want_to_read");
  expect(run.problems()).toEqual({});
  run.books.shelve(book, "finished");
  await run.once();
  expect(run.row(book.id)).toMatchObject({
    id,
    state: "active",
    properties: { shelf: "finished", rating: 5 },
  });
});

it("follows each reading session, deleted ones out, over pages and over days", async () => {
  const run = await shelves();
  run.books.paging.size = 2;
  const books = [1, 2, 3].map(() => run.books.book());
  const [first, , last] = books;
  if (first === undefined || last === undefined) throw new Error("unset");
  const sessions = books.map(({ id }) => run.books.session({ book_id: id }));
  await run.once();
  expect(books.map(({ id }) => run.sessions(id).length)).toEqual([1, 1, 1]);
  const at = "2026-12-10T09:00:00Z";
  Object.assign(sessions[0] ?? {}, { is_deleted: true, deleted_at: at });
  Object.assign(sessions[2] ?? {}, { caption: "On the train", updated: at });
  run.books.session({ book_id: last.id, updated: at });
  await run.once();
  expect(run.sessions(first.id)).toEqual([]);
  expect(run.sessions(last.id)).toHaveLength(2);
  expect(run.sessions(last.id)).toContainEqual(
    expect.objectContaining({ caption: "On the train" }),
  );
  expect(run.problems()).toEqual({});
});
