import { describe, expect, it } from "vitest";
import { carrying, changeOf, rowOf } from "../carrying.js";
import { shelves, type Shelves } from "./shelves.js";

const inCollection = "in-collection";
const highlightsIn = "readwise.highlights-in";
const work = { title: "The Paper Lighthouse", author: "Ines Varga" };

const posts = (run: Shelves) =>
  run
    .sent()
    .filter(([line]) => typeof line === "string" && line.startsWith("POST"))
    .length;

describe("a book made in Marfa", () => {
  it("is made in Books with what the person filled in, once, and keeps its row", async () => {
    const run = await shelves();
    const list = run.books.list("Winter");
    await run.once();
    const { id } = run.made("book", {
      ...work,
      shelf: "finished",
      rating: 4,
      notes: "For me",
    });
    run.marfa.drawEdge(id, run.listRow(list.id).id, inCollection);
    await run.once();
    await run.once();
    const [book] = run.books.books;
    expect(run.books.books).toHaveLength(1);
    expect(book).toMatchObject({
      status: "finished",
      rating: 4,
      list_ids: [list.id],
    });
    expect(posts(run)).toBe(2);
    expect(run.rows("readwise.book")).toHaveLength(1);
    expect(run.row(book?.id ?? 0)).toMatchObject({
      id,
      properties: { ...work, readwise_rating: 4, notes: "For me" },
    });
    expect(run.problems()).toEqual({});
  });

  it("takes the book Books already has, by its ISBN in either form", async () => {
    const run = await shelves();
    const book = run.books.book({
      ...work,
      product: { id: "p1", isbn: "9780306406157" },
      note: "From the app",
    });
    run.books.shelve(book, "deleted");
    await run.once();
    const { id } = run.made("book", {
      title: "Lighthouse",
      isbn: "0-306-40615-2",
      notes: "For me",
    });
    await run.once();
    await run.once();
    expect(posts(run)).toBe(0);
    expect(book.status).toBe("want_to_read");
    expect(run.rows("readwise.book").map((row) => row.id)).toEqual([id]);
    expect(run.row(book.id).properties).toMatchObject({
      ...work,
      notes: "For me",
      readwise_note: "From the app",
    });
    expect(run.problems()).toEqual({});
  });

  it("is refused where it names no book, or names several", async () => {
    const run = await shelves();
    run.books.book(work);
    run.books.book(work);
    await run.once();
    const { id: none } = run.made("book", { title: "Untold" });
    const { id: several } = run.made("book", work);
    await run.once();
    expect(posts(run)).toBe(0);
    const said = Object.entries(run.problems());
    const about = (id: string) =>
      said.find(([key]) => key.includes(id))?.[1] ?? "";
    expect(about(none)).toContain("needs an `isbn`");
    expect(about(several)).toContain("several books like this one");
  });

  it.each(["lost", "garbled"] as const)(
    "is made once where the answer to its create was %s",
    async (how) => {
      const run = await shelves();
      await run.once();
      const { id } = run.made("book", { ...work, shelf: "finished" });
      run.vendor.fail(how, /^POST .*books$/);
      await run.once();
      await run.once();
      expect(run.books.books).toHaveLength(1);
      expect(run.books.books[0]?.status).toBe("finished");
      expect(run.rows("readwise.book").map((row) => row.id)).toEqual([id]);
      expect(run.problems()).toEqual({});
    },
  );

  it.each([
    ["that overtakes its create", 1],
    ["once a later run linked it", 2],
  ])(
    "is deleted by a trash %s, where the lost create made it",
    async (_, before) => {
      const run = await shelves();
      await run.once();
      const { id } = run.made("book", work);
      run.vendor.fail("lost", /^POST .*books$/);
      for (let runs = 0; runs < before; runs += 1) await run.once();
      expect(run.books.books).toHaveLength(1);
      run.marfa.trash(id);
      await run.once();
      await run.once();
      expect(run.books.books[0]?.status).toBe("deleted");
      expect(run.rows("readwise.book")).toHaveLength(1);
      expect(run.problems()).toEqual({});
    },
  );

  it("goes back to the deleted shelf that it was taken off", async () => {
    const run = await shelves();
    const book = run.books.book(work);
    run.books.shelve(book, "deleted");
    await run.once();
    const { id } = run.made("book", work);
    await run.once();
    expect(run.row(book.id).id).toBe(id);
    expect(book.status).toBe("want_to_read");
    run.marfa.trash(id);
    await run.once();
    expect(run.books.books).toEqual([book]);
    expect(book.status).toBe("deleted");
    expect(run.problems()).toEqual({});
  });

  it("stays on the shelf that it was on before the item was made", async () => {
    const run = await shelves();
    await run.once();
    const book = run.books.book({ ...work, status: "finished" });
    const { id } = run.made("book", work);
    await run.once();
    expect(run.row(book.id).id).toBe(id);
    run.marfa.trash(id);
    await run.once();
    expect(book.status).toBe("finished");
    expect(Object.keys(run.problems())).toEqual([`declined:${id}`]);
  });

  it("leaves every other book to the person, where a trash overtakes its create", async () => {
    const run = await shelves();
    const older = run.books.book({
      ...work,
      creation_origin: "api",
      title: "",
    });
    await run.once();
    const { id } = run.made("book", work);
    run.vendor.fail("down", /^POST .*books$/);
    await run.once();
    const theirs = run.books.book(work);
    older.title = work.title;
    run.marfa.trash(id);
    await run.once();
    await run.once();
    for (const book of [older, theirs]) {
      expect(book.status).toBe("want_to_read");
      expect(run.row(book.id).state).toBe("active");
    }
  });

  it("renamed and binned before its answer came is deleted by the name it was sent under", async () => {
    const run = await shelves();
    const older = run.books.book({ ...work, creation_origin: "api" });
    await run.once();
    const { id } = run.made("book", { ...work, title: "The Paper Light" });
    run.vendor.fail("lost", /^POST .*books$/);
    await run.once();
    run.marfa.edit(id, { title: work.title });
    run.marfa.trash(id);
    await run.once();
    await run.once();
    expect(older.status).toBe("want_to_read");
    expect(run.row(older.id).state).toBe("active");
    expect(run.books.books.at(-1)).toMatchObject({
      title: "The Paper Light",
      status: "deleted",
    });
    expect(run.problems()).toEqual({});
  });

  it("by its ISBN alone is one row where its answer was lost, and takes what Readwise fills in", async () => {
    const run = await shelves();
    await run.once();
    const typed = {
      isbn: "9780306406157",
      description: "A keeper alone.",
      page_count: 212,
      published_at: "1998-03-01T00:00:00Z",
      language: "en",
      url: "https://example.com/lighthouse",
      author: "Ines Varga",
    };
    const { id } = run.made("book", { title: "Lighthouse", ...typed });
    run.marfa.edit(id, { title: null });
    run.vendor.fail("lost", /^POST .*books$/);
    for (let runs = 0; runs < 3; runs += 1) {
      await run.once();
      expect(run.rows("readwise.book").map((row) => row.id)).toEqual([id]);
    }
    const [book] = run.books.books;
    if (book === undefined) throw new Error("no book was made");
    expect(run.row(book.id).properties).toMatchObject(typed);
    run.books.fillIn(
      book,
      { isbn: "9780140328721", page_count: 240, summary: null },
      work,
    );
    for (let runs = 0; runs < 2; runs += 1) await run.once();
    expect(run.row(book.id)).toMatchObject({
      id,
      properties: {
        ...typed,
        ...work,
        isbn: "9780140328721",
        page_count: 240,
      },
    });
    run.books.fillIn(book, { isbn: "9780140328722" });
    await run.once();
    expect(run.row(book.id).properties["page_count"] ?? null).toBeNull();
    expect(run.books.books).toHaveLength(1);
    expect(run.problems()).toEqual({});
  });

  it("by its ISBN alone waits for Readwise to fill it in before a trash that overtook it deletes it", async () => {
    const run = await shelves();
    await run.once();
    const { id } = run.made("book", { isbn: "9780306406157" });
    run.vendor.fail("lost", /^POST .*books$/);
    await run.once();
    run.marfa.trash(id);
    await run.once();
    const [book] = run.books.books;
    if (book === undefined) throw new Error("no book was made");
    expect(book.status).toBe("want_to_read");
    expect(Object.values(run.problems()).join()).toContain("yet to fill in");
    run.books.fillIn(book, { isbn: "9780306406157" }, work);
    await run.once();
    expect(book.status).toBe("deleted");
    expect(run.rows("readwise.book").map((row) => row.id)).toEqual([id]);
    expect(run.problems()).toEqual({});
  });

  it("waiting for its answer holds back no book that has a row of its own", async () => {
    const run = await shelves();
    await run.once();
    const lost = run.made("book", { isbn: "9780306406157" });
    run.vendor.fail("lost", /^POST .*books$/);
    await run.once();
    run.marfa.trash(lost.id);
    const { id } = run.made("book", { isbn: "9780140328721" });
    await run.once();
    const other = run.books.books.at(-1);
    if (other === undefined) throw new Error("no book was made");
    other.rating = 4;
    await run.once();
    expect(run.row(other.id)).toMatchObject({
      id,
      properties: { readwise_rating: 4 },
    });
  });

  it("refused a field, is linked and then settled by a later edit", async () => {
    const run = await shelves();
    await run.once();
    const { id } = run.made("book", { ...work, shelf: "paused" });
    await run.once();
    expect(Object.values(run.problems()).join()).toContain("shelf (Turn on");
    expect(run.marfa.byId(id).properties["shelf"]).toBe("paused");
    run.marfa.edit(id, { shelf: "finished" });
    await run.once();
    await run.once();
    expect(run.books.books).toHaveLength(1);
    expect(run.books.books[0]?.status).toBe("finished");
    expect(run.problems()).toEqual({});
  });
});

it("makes a restored book again where Books lost it, with its note and its highlights", async () => {
  const run = await shelves();
  const list = run.books.list("Winter");
  const book = run.books.book({
    ...work,
    status: "finished",
    note: "Lent to Sam",
    list_ids: [list.id],
  });
  await run.once();
  const { id } = run.row(book.id);
  run.marfa.trash(id);
  await run.once();
  run.books.books.splice(0);
  run.marfa.restore(id);
  for (let runs = 0; runs < 3; runs += 1) await run.once();
  expect(run.books.books).toHaveLength(1);
  const [again] = run.books.books;
  expect(again).toMatchObject({
    ...work,
    status: "finished",
    list_ids: [list.id],
  });
  expect(run.rows("readwise.book")).toHaveLength(1);
  expect(run.row(again?.id ?? 0)).toMatchObject({
    id,
    state: "active",
    properties: { notes: "Lent to Sam", shelf: "finished" },
  });
  expect(run.joined(id, inCollection)).toEqual([run.listRow(list.id).id]);
  expect(run.problems()).toEqual({});
});

describe("a list", () => {
  it("is made, filled, renamed and emptied from Marfa, and follows Books the other way", async () => {
    const run = await shelves();
    const [one, two] = [run.books.book(), run.books.book()];
    await run.once();
    const { id } = run.made("list", { title: "Winter" });
    for (let runs = 0; runs < 3; runs += 1) await run.once();
    const edge = run.marfa.drawEdge(run.row(one.id).id, id, inCollection);
    await run.once();
    const [list] = run.books.lists;
    if (list === undefined) throw new Error("no list was made");
    expect(run.books.lists).toHaveLength(1);
    expect(one.list_ids).toEqual([list.id]);
    run.marfa.edit(id, { title: "Spring", description: "Light ones" });
    run.marfa.removeEdge(edge.id);
    two.list_ids = [list.id];
    await run.once();
    await run.once();
    expect(list).toMatchObject({ name: "Spring", description: "Light ones" });
    expect(one.list_ids).toEqual([]);
    expect(run.joined(run.row(one.id).id, inCollection)).toEqual([]);
    expect(run.joined(run.row(two.id).id, inCollection)).toEqual([id]);
    expect(run.problems()).toEqual({});
  });

  it("is made once where the answer to its create was lost, even renamed since", async () => {
    const run = await shelves();
    run.books.list("Winter");
    await run.once();
    const { id } = run.made("list", { title: "Winter" });
    run.vendor.fail("lost", /^POST .*lists$/);
    await run.once();
    run.marfa.edit(id, { title: "Spring" });
    await run.once();
    await run.once();
    expect(run.books.lists.map(({ name }) => name)).toEqual([
      "Winter",
      "Spring",
    ]);
    expect(run.rows("readwise.list")).toHaveLength(2);
    expect(run.problems()).toEqual({});
  });

  it("comes back with its books where the answer to its delete was lost", async () => {
    const run = await shelves();
    const list = run.books.list("Winter");
    const book = run.books.book({ status: "finished", list_ids: [list.id] });
    await run.once();
    const { id } = run.listRow(list.id);
    run.marfa.trash(id);
    run.vendor.fail("lost", /^DELETE .*lists/);
    await run.once();
    expect(run.books.lists).toEqual([]);
    run.marfa.restore(id);
    await run.once();
    await run.once();
    expect(run.books.lists.map(({ name }) => name)).toEqual(["Winter"]);
    expect(book.list_ids).toEqual([run.books.lists[0]?.id]);
    expect(run.marfa.byId(id).state).toBe("active");
    expect(run.problems()).toEqual({});
  });

  it("deleted from Marfa comes back with its books, those restored with it or after it included", async () => {
    const run = await shelves();
    const list = run.books.list("Winter");
    const member = () =>
      run.books.book({ status: "finished", list_ids: [list.id] });
    const [stays, binned, later] = [member(), member(), member()];
    await run.once();
    const { id } = run.listRow(list.id);
    run.marfa.trash(id);
    run.marfa.trash(run.row(binned.id).id);
    run.marfa.trash(run.row(later.id).id);
    await run.once();
    expect(run.books.lists).toEqual([]);
    expect(stays.status).toBe("finished");
    expect(run.joined(run.row(stays.id).id, inCollection)).toEqual([id]);
    run.marfa.restore(id);
    run.marfa.restore(run.row(binned.id).id);
    await run.once();
    await run.once();
    run.marfa.restore(run.row(later.id).id);
    await run.once();
    await run.once();
    const [again] = run.books.lists;
    expect(run.books.lists).toHaveLength(1);
    expect(again?.name).toBe("Winter");
    for (const book of [stays, binned, later]) {
      expect(book).toMatchObject({ status: "finished", list_ids: [again?.id] });
      expect(run.joined(run.row(book.id).id, inCollection)).toEqual([id]);
    }
    expect(run.problems()).toEqual({});
  });

  it("made again has the name and description that Books gave it just before the bin, which no run had read, on its row too", async () => {
    const run = await shelves();
    const list = run.books.list("Winter");
    await run.once();
    const { id } = run.listRow(list.id);
    Object.assign(list, { name: "Theirs", description: "Written in Books" });
    run.marfa.trash(id);
    await run.once();
    expect(run.books.lists).toEqual([]);
    run.marfa.restore(id);
    await run.once();
    await run.once();
    expect(run.books.lists).toMatchObject([
      { name: "Theirs", description: "Written in Books" },
    ]);
    expect(run.marfa.byId(id).properties).toMatchObject({
      title: "Theirs",
      description: "Written in Books",
    });
  });

  it("on a type that holds no books runs quietly, and comes back without them, with a condition", async () => {
    const run = await shelves();
    run.marfa.types.set("owner.list", {
      id: "owner.list",
      fields: { title: { type: "string" } },
    });
    run.marfa.mapping.version = 1;
    run.marfa.mapping.kinds["list"] = {
      enabled: true,
      target_type: "owner.list",
      tier: "feed",
    };
    const list = run.books.list("Winter");
    const book = run.books.book({ status: "finished", list_ids: [list.id] });
    for (let runs = 0; runs < 3; runs += 1) await run.once();
    const [row] = run.rows("owner.list");
    expect(row?.properties["title"]).toBe("Winter");
    expect(run.joined(run.row(book.id).id, inCollection)).toEqual([]);
    expect(run.sent()).toEqual([]);
    expect(Object.keys(run.problems())).toEqual([
      "mapping-connection:book:in-collection",
    ]);
    const id = String(row?.id);
    run.marfa.trash(id);
    await run.once();
    expect(run.books.lists).toEqual([]);
    run.marfa.restore(id);
    await run.once();
    expect(run.books.lists.map(({ name }) => name)).toEqual(["Winter"]);
    expect(book.list_ids).toEqual([]);
    expect(run.problems()[`readwise:books-members:${id}`]).toContain(
      "made again in Readwise Books without its books",
    );

    const bookRow = run.row(book.id).id;
    run.marfa.trash(bookRow);
    await run.once();
    run.marfa.restore(bookRow);
    await run.once();
    expect(book.status).toBe("finished");
    expect(run.problems()[`readwise:books-members:${bookRow}`]).toContain(
      "without its lists",
    );
  });

  it("of Readwise's fills beside the person's own collection and a list still to be made", async () => {
    const run = await shelves();
    const list = run.books.list("Winter");
    const book = run.books.book();
    await run.once();
    const { id } = run.row(book.id);
    const theirs = run.marfa.insert(
      undefined,
      { title: "Mine" },
      "core.collection",
    );
    const waiting = run.made("list", { title: "" });
    for (const target of [theirs, waiting])
      run.marfa.drawEdge(id, target.id, inCollection);
    await run.once();
    book.list_ids = [list.id];
    for (let runs = 0; runs < 2; runs += 1) await run.once();
    const held = [theirs.id, waiting.id];
    expect(run.joined(id, inCollection)).toEqual([
      ...held,
      run.listRow(list.id).id,
    ]);
    book.list_ids = [];
    for (let runs = 0; runs < 2; runs += 1) await run.once();
    expect(run.joined(id, inCollection)).toEqual(held);
  });

  it("made again counts as missing no book that is still to be made itself", async () => {
    const run = await carrying({ readwise_books: true });
    const book = run.vendor.books.book();
    run.members.push(
      rowOf("book", { canonical_key: `primary:book:${String(book.id)}` }),
      rowOf("book", work, { id: "row-unmade" }),
    );
    const row = rowOf("list", {
      canonical_key: "primary:list:lost",
      title: "Winter",
    });
    expect(await run.remake(changeOf("restored", row))).toBe(true);
    expect(book.list_ids).toEqual([run.vendor.books.lists[0]?.id]);
    expect([...run.conditions]).toEqual([]);
  });

  it("deleted at Readwise keeps its books in Marfa", async () => {
    const run = await shelves();
    const list = run.books.list("Winter");
    const book = run.books.book({ list_ids: [list.id] });
    await run.once();
    const { id } = run.listRow(list.id);
    run.books.lists.splice(0);
    run.books.list("Spring");
    book.list_ids = [];
    await run.once();
    await run.once();
    expect(run.joined(run.row(book.id).id, inCollection)).toEqual([id]);
    expect(run.sent()).toEqual([]);
  });
});

it.each(["book", "list"] as const)(
  "leaves the person a %s like the one a refused token did not make",
  async (type) => {
    const run = await shelves();
    await run.once();
    const { id } = run.made(type, { ...work, title: "Winter" });
    run.vendor.fail("unauthorized", /^POST .*(books|lists)$/);
    await run.once();
    if (type === "list") run.books.list("Winter");
    else run.books.book({ ...work, title: "Winter", creation_origin: "api" });
    run.marfa.trash(id);
    await run.once();
    await run.once();
    expect(run.books.lists).toHaveLength(type === "list" ? 1 : 0);
    expect(run.books.books.map(({ status }) => status)).toEqual(
      type === "book" ? ["want_to_read"] : [],
    );
    expect(
      run
        .rows(`readwise.${type}`)
        .map(({ state }) => state)
        .sort(),
    ).toEqual(["active", "trashed"]);
    expect(run.problems()).toEqual({});
  },
);

it.each(["before", "after"])(
  "leaves a list that the person made where its create never landed, on a trash %s the two are linked",
  async (when) => {
    const run = await shelves();
    await run.once();
    const { id } = run.made("list", { title: "Winter" });
    run.vendor.fail("down", /^POST .*lists$/);
    await run.once();
    const theirs = run.books.list("Winter");
    if (when === "after") await run.once();
    run.marfa.trash(id);
    await run.once();
    expect(run.books.lists).toEqual([theirs]);
    expect(Object.keys(run.problems())).toEqual([
      `${when === "after" ? "declined" : "readwise:books-left"}:${id}`,
    ]);
  },
);

it("makes a list of its own once a token works, beside one of its name the person made meanwhile", async () => {
  const run = await shelves();
  await run.once();
  const { id } = run.made("list", { title: "Winter" });
  run.vendor.fail("unauthorized", /^POST .*lists$/);
  await run.once();
  run.books.list("Winter");
  run.vendor.fail("lost", /^POST .*lists$/);
  await run.once();
  await run.once();
  await run.once();
  expect(run.books.lists).toHaveLength(2);
  expect(run.marfa.byId(id).properties["canonical_key"]).toBe(
    `primary:list:${run.books.lists[1]?.id ?? ""}`,
  );
  expect(run.rows("readwise.list")).toHaveLength(2);
  expect(run.problems()).toEqual({});
});

it.each(["books", "lists"])(
  "makes one of %s where the run is killed as its create lands",
  async (path) => {
    const run = await shelves();
    const type = path === "books" ? "book" : "list";
    await run.once();
    const { id } = run.made(type, { ...work, title: "Winter" });
    await run.killed("Readwise", () =>
      run.vendor.writes.some(
        (write) => write.method === "POST" && write.path.endsWith(path),
      ),
    );
    run.restart();
    for (let runs = 0; runs < 2; runs += 1) await run.once();
    expect(run.books[path as "books" | "lists"]).toHaveLength(1);
    expect(run.rows(`readwise.${type}`).map((row) => row.id)).toEqual([id]);
    expect(run.problems()).toEqual({});
  },
);

describe("a book and its highlights", () => {
  const source = (run: Shelves, id: number, more: object) =>
    run.vendor.sources.push({
      user_book_id: id,
      source: "reader",
      category: "books",
      ...work,
      highlights: [{ id: id * 10, text: `Passage ${String(id)}` }],
      ...more,
    });
  const sourceRow = (run: Shelves, id: number) =>
    run.marfa.row(`primary:source:${String(id)}`).id;

  it("are joined by ASIN, or an upload by a title and author only one has on each side", async () => {
    const run = await shelves();
    source(run, 31, {});
    source(run, 32, { source: "kindle", asin: "B000000001", title: "Other" });
    const upload = run.books.book({
      ...work,
      creation_origin: "uploaded_ebook",
    });
    const kindle = run.books.book({
      title: "Not the same words",
      product: { id: "p1", asin: "B000000001" },
    });
    const namesake = run.books.book(work);
    for (let runs = 0; runs < 2; runs += 1) await run.once();
    const joined = ({ id }: { id: number }) =>
      run.joined(run.row(id).id, highlightsIn);
    expect(joined(upload)).toEqual([sourceRow(run, 31)]);
    expect(joined(kindle)).toEqual([sourceRow(run, 32)]);
    expect(joined(namesake)).toEqual([]);
  });

  it.each(["book", "source"])(
    "are never joined by guess where a second %s has the same title and author",
    async (twin) => {
      const run = await shelves();
      source(run, 31, {});
      const uploaded = { ...work, creation_origin: "uploaded_ebook" };
      const { id } = run.books.book(uploaded);
      if (twin === "book") run.books.book(uploaded);
      else source(run, 32, {});
      for (let runs = 0; runs < 2; runs += 1) await run.once();
      expect(run.joined(run.row(id).id, highlightsIn)).toEqual([]);
    },
  );

  it("are joined where the document of the upload is in Reader's archive", async () => {
    const run = await shelves({ readwise_reader: true });
    run.vendor.documents.set("doc-9", {
      id: "doc-9",
      category: "epub",
      ...work,
      location: "archive",
    });
    const { id } = run.books.book({
      ...work,
      status: "finished",
      creation_origin: "uploaded_ebook",
    });
    for (let runs = 0; runs < 3; runs += 1) await run.once();
    const document = run
      .rows("readwise.source")
      .find((row) => row.properties["title"] === work.title);
    expect(document?.state).toBe("archived");
    expect(run.joined(run.row(id).id, highlightsIn)).toEqual([document?.id]);
  });

  it("stay apart where the connection is removed before the next run, and nothing more is written", async () => {
    const run = await shelves();
    source(run, 31, {});
    const book = run.books.book({
      ...work,
      creation_origin: "uploaded_ebook",
    });
    await run.once();
    const { id } = run.row(book.id);
    const edge = run.marfa.edges.find((one) => one.edge_type === highlightsIn);
    expect(edge?.from_id).toBe(id);
    run.marfa.removeEdge(edge?.id ?? "");
    const { version } = run.row(book.id);
    for (let runs = 0; runs < 3; runs += 1) await run.once();
    expect(run.joined(id, highlightsIn)).toEqual([]);
    expect(run.row(book.id).version).toBe(version);
    expect(run.problems()).toEqual({});
  });

  it("are joined beside a connection of the person's own", async () => {
    const run = await shelves();
    const book = run.books.book({
      ...work,
      creation_origin: "uploaded_ebook",
    });
    await run.once();
    const { id } = run.row(book.id);
    const theirs = run.marfa.insert(undefined, { title: "Mine" }, "core.note");
    run.marfa.drawEdge(id, theirs.id, highlightsIn);
    source(run, 31, {});
    for (let runs = 0; runs < 2; runs += 1) await run.once();
    expect(run.joined(id, highlightsIn)).toEqual([
      theirs.id,
      sourceRow(run, 31),
    ]);
  });

  it("stay apart once a person removes the connection, and joined through a new title", async () => {
    const run = await shelves();
    source(run, 31, {});
    const book = run.books.book({
      ...work,
      creation_origin: "uploaded_ebook",
    });
    await run.once();
    const { id } = run.row(book.id);
    const theirs = sourceRow(run, 31);
    expect(run.joined(id, highlightsIn)).toEqual([theirs]);
    await run.once();
    book.title = "The Paper Lighthouse, revised";
    await run.once();
    expect(run.joined(id, highlightsIn)).toEqual([theirs]);
    book.title = work.title;
    const edge = run.marfa.edges.find((one) => one.edge_type === highlightsIn);
    run.marfa.removeEdge(edge?.id ?? "");
    for (let runs = 0; runs < 3; runs += 1) await run.once();
    run.restart();
    await run.once();
    expect(run.joined(id, highlightsIn)).toEqual([]);
    expect(run.problems()).toEqual({});
  });
});
