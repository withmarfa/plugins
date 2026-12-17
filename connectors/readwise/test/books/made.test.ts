import { describe, expect, it } from "vitest";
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

  it("is deleted by a trash that overtakes its create, where the create made it", async () => {
    const run = await shelves();
    await run.once();
    const { id } = run.made("book", work);
    run.vendor.fail("lost", /^POST .*books$/);
    await run.once();
    expect(run.books.books).toHaveLength(1);
    run.marfa.trash(id);
    await run.once();
    await run.once();
    expect(run.books.books[0]?.status).toBe("deleted");
    expect(run.rows("readwise.book")).toHaveLength(1);
    expect(run.problems()).toEqual({});
  });

  it("leaves a book that was there before to the person, where a trash overtakes its create", async () => {
    const run = await shelves();
    await run.once();
    const { id } = run.made("book", work);
    run.vendor.fail("down", /^POST .*books$/);
    await run.once();
    const theirs = run.books.book(work);
    run.marfa.trash(id);
    await run.once();
    await run.once();
    expect(theirs.status).toBe("want_to_read");
    expect(run.row(theirs.id).state).toBe("active");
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
