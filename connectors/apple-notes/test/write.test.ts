import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Row } from "../../../kit/test/scripted-server.js";
import type { NotesFolder } from "../../../scripts/proof/apple-notes-stub.js";
import { newMemory, quietDue } from "../src/memory.js";
import { quietMs } from "../src/write.js";
import {
  confirmation,
  fileRow,
  folderRow,
  noteRow,
  ok,
  problems,
  tagsOf,
} from "./helpers.js";
import { noteType, world, type World } from "./world.js";

let w: World;
let home: NotesFolder;

beforeEach(async () => {
  w = await world();
  home = w.bridge.folder("Notes");
});

afterEach(async () => {
  await w.close();
});

const writes = (path: RegExp) =>
  w.bridge.writes().filter((one) => path.test(one.target));

function problem(prefix: string): string {
  return Object.entries(problems(w))
    .filter(([key]) => key.startsWith(prefix))
    .map(([, message]) => message)
    .join("\n");
}

const copies = (): Row[] =>
  w.marfa.rows.filter((row) =>
    (w.marfa.tags.get(row.id) ?? []).includes("conflicted-copy"),
  );

function person(properties: Record<string, unknown>): Row {
  return w.marfa.insert(undefined, properties, noteType, "person");
}

// A note Notes holds and Marfa has read.
async function held(
  body: string,
  options: { title?: string; folder?: NotesFolder; tags?: string[] } = {},
) {
  const note = w.bridge.note(
    options.folder ?? home,
    options.title ?? "Plan",
    body,
    {
      tags: options.tags ?? [],
    },
  );
  await ok(w);
  return { note, row: noteRow(w, note.id) };
}

describe("a note made in Marfa", () => {
  it("is made in its folder with its text, tags and pin, and linked once", async () => {
    const work = w.bridge.folder("Work");
    await ok(w);
    const row = person({
      title: "Groceries",
      body: "For the week\n\n- [ ] Milk",
    });
    w.marfa.drawEdge(row.id, folderRow(w, work.id).id, "in-collection");
    w.marfa.setTags(row.id, ["favorite", "food"]);
    await ok(w);
    await ok(w);
    const link = String(w.marfa.byId(row.id).properties["note_id"]);
    const made = w.bridge.notes.get(link);
    expect(made).toMatchObject({
      title: "Groceries",
      folder: work.id,
      pinned: true,
      tags: ["food"],
    });
    expect(made?.body).toContain("For the week\n\n- [ ] Milk");
    expect(writes(/\/v1\/notes\/notes$/)).toHaveLength(1);
    expect(writes(/\/tags$/)).toHaveLength(1);
    expect(writes(/\/pin$/)).toHaveLength(1);
    expect(Object.keys(problems(w))).toEqual([]);
    expect(
      w.marfa.rows.filter((one) => one.properties["title"] === "Groceries"),
    ).toHaveLength(1);
  });

  it("sends text changed while its tags waited, after the tag line they add to the note", async () => {
    const row = person({ title: "Groceries", body: "For the week" });
    w.marfa.setTags(row.id, ["food"]);
    w.bridge.unavailableNext = { target: /\/tags$/, reason: "note_settling" };
    await ok(w);
    const link = String(w.marfa.byId(row.id).properties["note_id"]);
    expect(problem("unreachable-in:")).toContain("note_settling");
    w.marfa.edit(row.id, { body: "For the week\n\nMilk" });
    await ok(w);
    await ok(w);
    expect(w.bridge.notes.get(link)).toMatchObject({
      body: "For the week\n\n#food\n\nMilk",
      tags: ["food"],
    });
    expect(writes(/\/append$/).map((one) => one.body)).toMatchObject([
      { text: "Milk" },
    ]);
    expect(copies()).toEqual([]);
    expect(problem("declined:")).toBe("");
    expect(problem("conflict-lost:")).toBe("");
    await ok(w);
    expect(writes(/\/append$/)).toHaveLength(1);
    expect(copies()).toEqual([]);
  });

  it("is made in the default folder when it is in none", async () => {
    w.bridge.folder("Work");
    const row = person({ title: "Loose" });
    await ok(w);
    const link = String(w.marfa.byId(row.id).properties["note_id"]);
    expect(w.bridge.notes.get(link)).toMatchObject({
      folder: home.id,
      body: "",
    });
  });

  it("waits until the row has been still for the quiet period", async () => {
    const row = person({ title: "Draft", body: "Half a thou" });
    w.clock.at = Date.parse(w.marfa.byId(row.id).updated_at) + 30_000;
    await ok(w);
    expect(writes(/\/v1\/notes\/notes$/)).toEqual([]);
    expect(problem("declined:")).toBe("");
    expect(w.memory.quiet.size).toBe(1);
    w.clock.at += quietMs;
    await ok(w);
    expect(writes(/\/v1\/notes\/notes$/)).toHaveLength(1);
    expect(w.memory.quiet.size).toBe(0);
  });

  it("is made once when the bridge loses its answer", async () => {
    const row = person({ title: "Once", body: "Only once" });
    w.bridge.loseNext = /\/v1\/notes\/notes$/;
    await ok(w);
    expect(w.marfa.byId(row.id).properties["note_id"]).toBeUndefined();
    await ok(w);
    const made = [...w.bridge.notes.values()].filter(
      (one) => one.title === "Once",
    );
    expect(made).toHaveLength(1);
    expect(w.marfa.byId(row.id).properties["note_id"]).toBe(made[0]?.id);
    const sent = writes(/\/v1\/notes\/notes$/);
    expect(sent.map((one) => one.status)).toEqual([504, 200]);
    expect((sent[0]?.body as { request: string }).request).toBe(
      (sent[1]?.body as { request: string }).request,
    );
  });

  it("is linked at once when the lost answer names the note", async () => {
    const row = person({ title: "Named" });
    w.bridge.loseNext = /\/v1\/notes\/notes$/;
    w.bridge.loseNamesId = true;
    await ok(w);
    const link = w.marfa.byId(row.id).properties["note_id"];
    expect(w.bridge.notes.has(String(link))).toBe(true);
    await ok(w);
    expect(w.bridge.notes.size).toBe(1);
    expect(w.marfa.byId(row.id).properties["note_id"]).toBe(link);
  });

  it("finishes its tags once a note too new for Shortcuts settles", async () => {
    w.bridge.settleMs = 5_000;
    const row = person({ title: "Fresh" });
    w.marfa.setTags(row.id, ["later"]);
    await ok(w);
    const link = String(w.marfa.byId(row.id).properties["note_id"]);
    expect(w.bridge.notes.get(link)?.tags).toEqual([]);
    expect(problem("declined:")).toBe("");
    w.harness.clock.advance(6_000);
    await ok(w);
    expect(w.bridge.notes.get(link)?.tags).toEqual(["later"]);
    expect(w.bridge.notes.size).toBe(1);
  });

  for (const [what, properties, reason] of [
    ["no title", { title: "" }, "title"],
    ["a title over two lines", { title: "One\nTwo" }, "one line"],
    [
      "a Markdown title and text",
      { title: "Costs * 2", body: "Some text" },
      "heading",
    ],
  ] as const) {
    it(`is refused with ${what}`, async () => {
      person(properties);
      await ok(w);
      expect(writes(/\/v1\/notes\/notes$/)).toEqual([]);
      expect(problem("change-refused:")).toContain(reason);
    });
  }

  for (const [what, body] of [
    ["a star bullet", "Shop\n\n* Milk"],
    ["an underscore", "Rename snake_case"],
    ["a bare link", "See https://example.com"],
    ["an indented line", "Top\n    Indented"],
    ["an unclosed code fence", "```\ncode"],
  ] as const) {
    it(`is refused, and kept in Marfa, when Notes would store ${what} in another form`, async () => {
      const row = person({ title: "Written", body });
      await ok(w);
      expect(writes(/\/v1\/notes\/notes$/)).toEqual([]);
      expect(problem("change-refused:")).toContain("another form");
      expect(w.marfa.byId(row.id)).toMatchObject({ state: "active" });
      expect(w.marfa.byId(row.id).properties).toMatchObject({ body });
      expect(w.marfa.byId(row.id).properties["note_id"]).toBeUndefined();
    });
  }

  it("is made with Markdown Notes stores as written", async () => {
    const body =
      "Plan\n\n- [ ] Milk\n- [x] Eggs\n\n**Bold** and [a link](https://example.com)";
    const row = person({ title: "Written", body: `\n${body}\n\n` });
    await ok(w);
    const link = String(w.marfa.byId(row.id).properties["note_id"]);
    expect(w.bridge.notes.get(link)?.body).toBe(body);
    expect(problem("change-refused:")).toBe("");
  });

  it("with a Markdown title and no text is made as plain text", async () => {
    const row = person({ title: "Costs * 2" });
    await ok(w);
    expect(writes(/\/v1\/notes\/notes$/)[0]?.body).toMatchObject({
      format: "text",
    });
    expect(w.marfa.byId(row.id).properties["note_id"]).toBeDefined();
  });

  it("in a shared folder is refused before the bridge is asked", async () => {
    const family = w.bridge.folder("Family", { shared: true });
    await ok(w);
    const row = person({ title: "For everyone" });
    w.marfa.drawEdge(row.id, folderRow(w, family.id).id, "in-collection");
    await ok(w);
    expect(writes(/\/v1\/notes\/notes$/)).toEqual([]);
    expect(problem("change-refused:")).toContain("shared");
  });
});

describe("text added in Marfa", () => {
  it("is appended to the end of the note", async () => {
    const { note, row } = await held("First");
    w.marfa.edit(row.id, { body: "First\n\nSecond" });
    await ok(w);
    expect(writes(/\/append$/).map((one) => one.body)).toMatchObject([
      { text: "Second", format: "markdown" },
    ]);
    expect(w.bridge.notes.get(note.id)?.body).toBe("First\n\nSecond");
    await ok(w);
    expect(w.bridge.writes()).toHaveLength(1);
    expect(noteRow(w, note.id).properties["body"]).toBe("First\n\nSecond");
  });

  it("is prepended after the title", async () => {
    const { note, row } = await held("Body");
    w.marfa.edit(row.id, { body: "Lead\n\nBody" });
    await ok(w);
    expect(writes(/\/prepend$/).map((one) => one.body)).toMatchObject([
      { text: "Lead" },
    ]);
    expect(w.bridge.notes.get(note.id)?.body).toBe("Lead\n\nBody");
  });

  it("adds a checklist item after the last one", async () => {
    const { note, row } = await held(
      "Shop\n\n- [ ] Milk\n- [ ] Eggs\n\nThanks",
    );
    w.marfa.edit(row.id, {
      body: "Shop\n\n- [ ] Milk\n- [ ] Eggs\n- [ ] Bread\n\nThanks",
    });
    await ok(w);
    expect(writes(/\/checklist$/).map((one) => one.body)).toMatchObject([
      { item: "Bread" },
    ]);
    expect(w.bridge.notes.get(note.id)?.body).toBe(
      "Shop\n\n- [ ] Milk\n- [ ] Eggs\n- [ ] Bread\n\nThanks",
    );
  });

  it("is sent as several writes in order, each on the note the last left", async () => {
    const { note, row } = await held("- [ ] Milk\n\nMiddle");
    w.marfa.edit(row.id, {
      body: "Top\n\n- [ ] Milk\n- [ ] Tea\n\nMiddle\n\nEnd",
    });
    await ok(w);
    expect(w.bridge.writes().map((one) => one.target.split("/").pop())).toEqual(
      ["prepend", "checklist", "append"],
    );
    expect(w.bridge.notes.get(note.id)?.body).toBe(
      "Top\n\n- [ ] Milk\n- [ ] Tea\n\nMiddle\n\nEnd",
    );
    expect(problem("declined:")).toBe("");
  });

  it("is not written until the row has been still for the quiet period", async () => {
    const { note, row } = await held("First");
    w.marfa.edit(row.id, { body: "First\n\nSec" });
    w.clock.at = Date.parse(w.marfa.byId(row.id).updated_at) + 10_000;
    await ok(w);
    expect(w.bridge.writes()).toEqual([]);
    w.marfa.edit(row.id, { body: "First\n\nSecond" });
    w.clock.at = Date.parse(w.marfa.byId(row.id).updated_at) + quietMs;
    await ok(w);
    expect(w.bridge.notes.get(note.id)?.body).toBe("First\n\nSecond");
    expect(w.bridge.writes()).toHaveLength(1);
  });

  it("is not sent again when the bridge loses the answer of a write that landed", async () => {
    const { note, row } = await held("First");
    w.bridge.loseNext = /\/append$/;
    w.marfa.edit(row.id, { body: "First\n\nSecond" });
    await ok(w);
    await ok(w);
    expect(writes(/\/append$/).map((one) => one.status)).toEqual([504]);
    expect(w.bridge.notes.get(note.id)?.body).toBe("First\n\nSecond");
    expect(problem("declined:")).toBe("");
    expect(copies()).toEqual([]);
  });

  it("is sent once more when the note changed in Notes in another way", async () => {
    const { note, row } = await held("First");
    w.bridge.beforeWrite = () => {
      w.bridge.beforeWrite = undefined;
      w.bridge.edit(note.id, { pinned: true });
    };
    w.marfa.edit(row.id, { body: "First\n\nSecond" });
    await ok(w);
    expect(writes(/\/append$/).map((one) => one.status)).toEqual([409, 200]);
    expect(w.bridge.notes.get(note.id)?.body).toBe("First\n\nSecond");
  });

  it("is declined with a copy when the note's text changed in Notes as it was written", async () => {
    const { note, row } = await held("First");
    w.bridge.beforeWrite = () => {
      w.bridge.beforeWrite = undefined;
      w.bridge.edit(note.id, { body: "First, edited on the phone" });
    };
    w.marfa.edit(row.id, { body: "First\n\nSecond" });
    await ok(w);
    expect(writes(/\/append$/).map((one) => one.status)).toEqual([409]);
    expect(w.bridge.notes.get(note.id)?.body).toBe(
      "First, edited on the phone",
    );
    expect(copies().map((one) => one.properties["body"])).toEqual([
      "First\n\nSecond",
    ]);
  });

  it("is declined with a copy when the note changed in Notes while it waited", async () => {
    const { note, row } = await held("First");
    w.marfa.edit(row.id, { body: "First\n\nSecond" });
    w.clock.at = Date.parse(w.marfa.byId(row.id).updated_at) + 10_000;
    await ok(w);
    // Notes says it changed before Marfa's edit, as a phone that synced late
    // does, so the kit offers Marfa's edit to be carried.
    w.bridge.edit(note.id, { body: "First\n\nFrom the phone" }).modified =
      "2026-09-24T23:00:00.000Z";
    w.clock.at += quietMs;
    await ok(w);
    expect(problem("declined:")).toContain("changed in Notes");
    await ok(w);
    expect(w.bridge.writes()).toEqual([]);
    expect(w.bridge.notes.get(note.id)?.body).toBe("First\n\nFrom the phone");
    expect(copies().map((one) => one.properties["body"])).toEqual([
      "First\n\nSecond",
    ]);
  });

  it("is carried by a connector started again while it waited", async () => {
    const { note, row } = await held("First");
    w.marfa.edit(row.id, { body: "First\n\nSecond" });
    w.clock.at = Date.parse(w.marfa.byId(row.id).updated_at) + 10_000;
    await ok(w);
    expect(w.bridge.writes()).toEqual([]);
    Object.assign(w.memory, newMemory());
    w.clock.at += quietMs;
    await ok(w);
    expect(writes(/\/append$/).map((one) => one.body)).toMatchObject([
      { text: "Second" },
    ]);
    expect(w.bridge.notes.get(note.id)?.body).toBe("First\n\nSecond");
    expect(problem("declined:")).toBe("");
    expect(copies()).toEqual([]);
  });

  it("is carried into an empty note by a connector started again", async () => {
    const { note, row } = await held("");
    expect(row.properties["body"]).toBeUndefined();
    w.marfa.edit(row.id, { body: "Written in Marfa" });
    Object.assign(w.memory, newMemory());
    await ok(w);
    expect(w.bridge.notes.get(note.id)?.body).toBe("Written in Marfa");
    expect(problem("declined:")).toBe("");
  });

  it("is declined with a copy after a restart when Notes lost text while it waited", async () => {
    const { note, row } = await held("First\n\nOld");
    w.marfa.edit(row.id, { body: "First\n\nOld\n\nNew" });
    w.clock.at = Date.parse(w.marfa.byId(row.id).updated_at) + 10_000;
    await ok(w);
    // Dated before Marfa last read the note, so the kit takes it for a read
    // that lagged and offers Marfa's edit: only the connector sees the loss.
    w.bridge.edit(note.id, { body: "First" }).modified =
      "2026-09-24T23:00:00.000Z";
    Object.assign(w.memory, newMemory());
    w.clock.at += quietMs;
    await ok(w);
    expect(problem("declined:")).toContain("changed in Notes");
    expect(w.bridge.writes()).toEqual([]);
    expect(w.bridge.notes.get(note.id)?.body).toBe("First");
    expect(copies().map((one) => one.properties["body"])).toEqual([
      "First\n\nOld\n\nNew",
    ]);
  });

  it("is kept as a copy after a restart when Notes lost text later than it", async () => {
    const { note, row } = await held("First\n\nOld");
    w.marfa.edit(row.id, { body: "First\n\nOld\n\nNew" });
    w.clock.at = Date.parse(w.marfa.byId(row.id).updated_at) + 10_000;
    await ok(w);
    w.bridge.edit(note.id, { body: "First" });
    Object.assign(w.memory, newMemory());
    w.clock.at += quietMs;
    await ok(w);
    expect(problem("conflict-lost:")).toContain("conflicted copy");
    expect(copies().map((one) => one.properties["body"])).toEqual([
      "First\n\nOld\n\nNew",
    ]);
    await ok(w);
    expect(w.bridge.writes()).toEqual([]);
    expect(w.bridge.notes.get(note.id)?.body).toBe("First");
    expect(noteRow(w, note.id).properties["body"]).toBe("First");
  });

  it("is declined, and stays in the row, when Marfa's history no longer holds the text it was made from", async () => {
    const { note, row } = await held("First");
    w.marfa.edit(row.id, { body: "First\n\nSecond" });
    w.marfa.snapshots.set(row.id, []);
    await ok(w);
    expect(problem("declined:")).toContain("no longer holds the text");
    // With no agreed body the kit has nothing to put back, so the row is
    // where the edit stays.
    expect(noteRow(w, note.id).properties["body"]).toBe("First\n\nSecond");
    expect(copies()).toEqual([]);
    await ok(w);
    expect(w.bridge.writes()).toEqual([]);
    expect(w.bridge.notes.get(note.id)?.body).toBe("First");
    w.bridge.edit(note.id, { body: "First\n\nFrom the phone" });
    await ok(w);
    expect(copies().map((one) => one.properties["body"])).toEqual([
      "First\n\nSecond",
    ]);
    expect(noteRow(w, note.id).properties["body"]).toBe(
      "First\n\nFrom the phone",
    );
  });

  it("never writes back text Notes removed, after a change was declined", async () => {
    const { note, row } = await held("First\n\nOld");
    w.marfa.edit(row.id, { body: "First\n\nOld\n\nNew" });
    w.bridge.edit(note.id, { body: "First" }).modified =
      "2026-09-24T23:00:00.000Z";
    await ok(w);
    expect(problem("declined:")).toContain("changed in Notes");
    w.marfa.edit(row.id, { body: "First\n\nOld\n\nAgain" });
    await ok(w);
    expect(writes(/\/(append|prepend)$/)).toEqual([]);
    expect(w.bridge.notes.get(note.id)?.body).toBe("First");
  });

  it("reads a line typed under the last line, with no blank line, as an append", async () => {
    const { note, row } = await held("First\n\nSecond");
    w.marfa.edit(row.id, { body: "First\n\nSecond\nThird" });
    await ok(w);
    expect(writes(/\/append$/).map((one) => one.body)).toMatchObject([
      { text: "Third" },
    ]);
    expect(w.bridge.notes.get(note.id)?.body).toBe("First\n\nSecond\n\nThird");
    expect(problem("declined:")).toBe("");
  });

  it("is declined with a copy when Notes stores the text another way, saying it reached Notes", async () => {
    const { note, row } = await held("First");
    w.bridge.stores = (text) => text.toUpperCase();
    w.marfa.edit(row.id, { body: "First\n\nSecond" });
    await ok(w);
    expect(writes(/\/append$/)).toHaveLength(1);
    expect(problem("declined:")).toContain("reached Notes");
    expect(w.bridge.notes.get(note.id)?.body).toBe("First\n\nSECOND");
    expect(copies().map((one) => one.properties["body"])).toEqual([
      "First\n\nSecond",
    ]);
  });

  it("gives way to a later edit made in Notes while it waited", async () => {
    const { note, row } = await held("First");
    w.marfa.edit(row.id, { body: "First\n\nSecond" });
    w.clock.at = Date.parse(w.marfa.byId(row.id).updated_at) + 10_000;
    await ok(w);
    w.bridge.edit(note.id, { body: "First\n\nFrom the phone" });
    w.clock.at += quietMs;
    await ok(w);
    expect(w.bridge.writes()).toEqual([]);
    expect(problem("conflict-lost:")).toContain("body");
    expect(noteRow(w, note.id).properties["body"]).toBe(
      "First\n\nFrom the phone",
    );
    expect(copies().map((one) => one.properties["body"])).toEqual([
      "First\n\nSecond",
    ]);
  });
});

describe("a note's folder", () => {
  const folders = (row: Row) => w.marfa.targetsOf(row.id, "in-collection");
  const takeOut = (row: Row) => {
    for (const one of w.marfa.edges.filter(
      ({ from_id: from, edge_type: type }) =>
        from === row.id && type === "in-collection",
    ))
      w.marfa.removeEdge(one.id);
  };

  it("is Marfa's where both sides moved the note, and the other is named", async () => {
    const [work, home] = [w.bridge.folder("Work"), w.bridge.folder("Home")];
    const { note, row } = await held("First");
    takeOut(row);
    w.marfa.drawEdge(row.id, folderRow(w, work.id).id, "in-collection");
    w.bridge.edit(note.id, { folder: home.id });
    await ok(w);
    expect(problems(w)[`move-kept:${row.id}`]).toContain(
      folderRow(w, home.id).id,
    );
    await ok(w);
    expect(w.bridge.notes.get(note.id)?.folder).toBe(work.id);
    expect(folders(row)).toEqual([folderRow(w, work.id).id]);
    expect(writes(/./)).toHaveLength(1);
  });

  it("stays where a person took the note out of it, with a condition", async () => {
    const { note, row } = await held("First");
    takeOut(row);
    await ok(w);
    const folder = folderRow(w, note.folder).id;
    expect(problems(w)[`one-place:${row.id}:in-collection`]).toContain(folder);
    expect(folders(row)).toEqual([folder]);
    await ok(w);
    expect(problems(w)).toEqual({});
  });
});

describe("a write whose answer was lost", () => {
  it("to another folder goes back where the person moved the note back since", async () => {
    const work = w.bridge.folder("Work");
    const { note, row } = await held("First");
    const { folder: home } = note;
    const move = (to: string) => {
      const edge = w.marfa.edges.find(
        (one) => one.from_id === row.id && one.edge_type === "in-collection",
      );
      w.marfa.removeEdge(edge?.id ?? "");
      w.marfa.drawEdge(row.id, folderRow(w, to).id, "in-collection");
    };
    move(work.id);
    w.bridge.loseNext = /\/move$/;
    await ok(w);
    expect(w.bridge.notes.get(note.id)?.folder).toBe(work.id);
    move(home);
    await ok(w);
    await ok(w);
    expect(w.bridge.notes.get(note.id)?.folder).toBe(home);
    expect(w.marfa.targetsOf(row.id, "in-collection")).toEqual([
      folderRow(w, home).id,
    ]);
  });

  for (const [what, added] of [
    ["a table", "| a | b |\n| --- | --- |\n| 1 | 2 |"],
    ["an emoji line", "\u{1F469}‍\u{1F469}‍\u{1F467}"],
    ["a link", "[site](https://b.example)"],
  ] as const) {
    it(`is sent again when it did not land, for ${what}`, async () => {
      const { note, row } = await held("First");
      w.bridge.dropNext = /\/append$/;
      w.marfa.edit(row.id, { body: `First\n\n${added}` });
      await ok(w);
      expect(w.bridge.notes.get(note.id)?.body).toBe("First");
      await ok(w);
      expect(writes(/\/append$/).map((one) => one.status)).toEqual([504, 200]);
      expect(w.bridge.notes.get(note.id)?.body).toBe(`First\n\n${added}`);
      expect(problem("declined:")).toBe("");
    });
  }

  for (const [what, lose] of [
    ["landed", "loseNext"],
    ["didn't land", "dropNext"],
  ] as const) {
    it(`keeps no later change in Notes from Marfa once it's undone, where it ${what}`, async () => {
      const { note, row } = await held("First");
      w.bridge[lose] = /\/append$/;
      w.marfa.edit(row.id, { body: "First\n\nSecond" });
      await ok(w);
      w.marfa.edit(row.id, { body: "First" });
      await ok(w);
      expect(copies().map((one) => one.properties["body"])).toEqual(
        lose === "loseNext" ? ["First"] : [],
      );
      const { body } = w.bridge.notes.get(note.id) ?? {};
      expect(w.marfa.byId(row.id).properties["body"]).toBe(body);
      await ok(w);
      w.bridge.edit(note.id, { body: "From the phone" });
      await ok(w);
      await ok(w);
      expect(w.marfa.byId(row.id).properties["body"]).toBe("From the phone");
      expect(w.bridge.notes.get(note.id)?.body).toBe("From the phone");
    });
  }

  for (const [what, before, after] of [
    ["a tick", "- [ ] Milk", "- [x] Milk"],
    [
      "a changed link",
      "Read [site](https://a.example)",
      "Read [site](https://b.example)",
    ],
  ] as const) {
    it(`leaves no later edit unwritten, for ${what}`, async () => {
      const { note, row } = await held(before);
      w.bridge.dropNext = /\/append$/;
      w.marfa.edit(row.id, { body: `${before}\n\nMore` });
      await ok(w);
      w.marfa.edit(row.id, { body: after });
      await ok(w);
      expect(problem("declined:")).not.toBe("");
      expect(copies().map((one) => one.properties["body"])).toEqual([after]);
      expect(w.bridge.notes.get(note.id)?.body).toBe(before);
    });
  }
});

describe("an edit sent as several writes", () => {
  const before = "- [ ] Milk\n\nMiddle";
  const wanted = "Top\n\n- [ ] Milk\n\nMiddle\n\nEnd";

  it("says which part reached Notes when a later write is declined, and keeps the whole edit", async () => {
    const { note, row } = await held(before);
    w.bridge.refuseNext = { target: /\/append$/, code: "title_too_common" };
    w.marfa.edit(row.id, { body: wanted });
    await ok(w);
    expect(problem("declined:")).toContain(
      "the text added at the start already reached Notes",
    );
    expect(copies().map((one) => one.properties["body"])).toEqual([wanted]);
    expect(w.bridge.notes.get(note.id)?.body).toBe(`Top\n\n${before}`);
  });

  it("sends only what is left after a write that couldn't be made yet", async () => {
    const { note, row } = await held(before);
    w.bridge.unavailableNext = { target: /\/append$/, reason: "write_failed" };
    w.marfa.edit(row.id, { body: wanted });
    await ok(w);
    expect(w.bridge.notes.get(note.id)?.body).toBe(`Top\n\n${before}`);
    await ok(w);
    expect(writes(/\/prepend$/)).toHaveLength(1);
    expect(writes(/\/append$/).map((one) => one.status)).toEqual([503, 200]);
    expect(w.bridge.notes.get(note.id)?.body).toBe(wanted);
    expect(problem("declined:")).toBe("");
    expect(copies()).toEqual([]);
  });

  it("says what already reached Notes once it's undone part way, and shows what Notes holds", async () => {
    const { note, row } = await held(before);
    w.bridge.unavailableNext = { target: /\/append$/, reason: "write_failed" };
    w.marfa.edit(row.id, { body: wanted });
    await ok(w);
    w.marfa.edit(row.id, { body: before });
    await ok(w);
    expect(problem("undone-in-part:")).toContain(
      "the text added at the start had already reached Notes",
    );
    expect(w.marfa.byId(row.id).properties["body"]).toBe(`Top\n\n${before}`);
    w.bridge.edit(note.id, { body: before });
    await ok(w);
    expect(w.marfa.byId(row.id).properties["body"]).toBe(before);
    expect(writes(/\/append$/)).toHaveLength(1);
  });

  it.each([
    ["at the start had already", /\/prepend$/, "loseNext", `Top\n\n${before}`],
    [
      "at the start and the text added at the end had already",
      /\/append$/,
      "loseNext",
      wanted,
    ],
    ["at the start had already", /\/append$/, "dropNext", `Top\n\n${before}`],
  ] as const)(
    "says that the text added %s reached Notes, once it's undone after a write of %s with no answer (%s)",
    async (said, target, lose, left) => {
      const { row } = await held(before);
      w.bridge[lose] = target;
      w.marfa.edit(row.id, { body: wanted });
      await ok(w);
      w.marfa.edit(row.id, { body: before });
      await ok(w);
      expect(problem("undone-in-part:")).toContain(said);
      expect(w.marfa.byId(row.id).properties["body"]).toBe(left);
    },
  );

  it("says what may have reached Notes once it's undone after the note changed there too", async () => {
    const { note, row } = await held(before);
    w.bridge.loseNext = /\/prepend$/;
    w.marfa.edit(row.id, { body: wanted });
    await ok(w);
    w.bridge.edit(note.id, { body: `Top\n\n${before}\n\nPhone` });
    w.marfa.edit(row.id, { body: before });
    await ok(w);
    expect(problem("undone-in-part:")).toContain(
      "the text added at the start may already have reached Notes",
    );
  });

  for (const [what, lose, appends] of [
    ["landed", "loseNext", [504]],
    ["did not land", "dropNext", [504, 200]],
  ] as const) {
    it(`never sends a landed write again when a later one's answer is lost and it ${what}`, async () => {
      const { note, row } = await held(before);
      w.bridge[lose] = /\/append$/;
      w.marfa.edit(row.id, { body: wanted });
      await ok(w);
      await ok(w);
      expect(writes(/\/prepend$/)).toHaveLength(1);
      expect(writes(/\/append$/).map((one) => one.status)).toEqual(appends);
      expect(w.bridge.notes.get(note.id)?.body).toBe(wanted);
      expect(problem("declined:")).toBe("");
    });
  }

  for (const [what, answer, readsFail] of [
    ["isn't one the connector reads", [], false],
    ["leaves the note out and Notes can't be read again", {}, true],
  ] as const) {
    it(`finishes the edit when its first write landed and its answer ${what}`, async () => {
      const { note, row } = await held(before);
      w.bridge.answerNext = { target: /\/prepend$/, answer };
      if (readsFail)
        w.bridge.beforeWrite = () => {
          w.bridge.beforeWrite = undefined;
          w.bridge.unavailable = "notes_not_running";
        };
      w.marfa.edit(row.id, { body: wanted });
      await w.once();
      expect(w.bridge.notes.get(note.id)?.body).toBe(`Top\n\n${before}`);
      w.bridge.unavailable = undefined;
      await ok(w);
      expect(writes(/\/prepend$/)).toHaveLength(1);
      expect(w.bridge.notes.get(note.id)?.body).toBe(wanted);
      expect(problem("declined:")).toBe("");
      expect(problem("conflict-lost:")).toBe("");
      expect(copies()).toEqual([]);
      expect(noteRow(w, note.id).properties["body"]).toBe(wanted);
    });
  }

  it("finishes the edit when a later write landed and its answer isn't one the connector reads", async () => {
    const { note, row } = await held(before);
    w.bridge.answerNext = { target: /\/append$/, answer: [] };
    w.marfa.edit(row.id, { body: wanted });
    expect(await w.once()).not.toBe(0);
    expect(w.bridge.notes.get(note.id)?.body).toBe(wanted);
    await ok(w);
    expect(writes(/\/(prepend|append)$/)).toHaveLength(2);
    expect(problem("declined:")).toBe("");
    expect(copies()).toEqual([]);
    expect(noteRow(w, note.id).properties["body"]).toBe(wanted);
  });

  it("keeps the rest waiting while a tag on the same row is refused, and sends it once the tag changes", async () => {
    const { note, row } = await held(before);
    w.bridge.unavailableNext = { target: /\/append$/, reason: "write_failed" };
    w.marfa.edit(row.id, { body: wanted });
    await ok(w);
    expect(w.bridge.notes.get(note.id)?.body).toBe(`Top\n\n${before}`);
    w.bridge.unavailableNext = { target: /\/append$/, reason: "write_failed" };
    w.marfa.setTags(row.id, ["2026"]);
    await ok(w);
    expect(problem("")).toContain('"2026"');
    await ok(w);
    expect(problem("conflict-lost:")).toBe("");
    expect(problem("declined:")).toBe("");
    expect(noteRow(w, note.id).properties["body"]).toBe(wanted);
    w.bridge.unavailableNext = undefined;
    w.marfa.setTags(row.id, ["y2026"]);
    await ok(w);
    expect(w.bridge.notes.get(note.id)).toMatchObject({
      body: `${wanted}\n\n#y2026`,
      tags: ["y2026"],
    });
    expect(writes(/\/prepend$/)).toHaveLength(1);
    expect(problem("conflict-lost:")).toBe("");
    expect(copies()).toEqual([]);
  });

  it("keeps the whole edit as a copy when a move to a shared folder is declined while the rest waits", async () => {
    const family = w.bridge.folder("Family", { shared: true });
    const { note, row } = await held(before);
    w.bridge.unavailableNext = { target: /\/append$/, reason: "write_failed" };
    w.marfa.edit(row.id, { body: wanted });
    await ok(w);
    const into = w.marfa.edges.find(
      (one) => one.from_id === row.id && one.edge_type === "in-collection",
    );
    w.marfa.removeEdge(into?.id ?? "");
    w.marfa.drawEdge(row.id, folderRow(w, family.id).id, "in-collection");
    await ok(w);
    expect(problem("declined:")).toContain("shared");
    expect(copies().map((one) => one.properties["body"])).toEqual([wanted]);
    await ok(w);
    expect(problem("conflict-lost:")).toBe("");
    expect(writes(/\/append$/).map((one) => one.status)).toEqual([503]);
    expect(w.bridge.notes.get(note.id)).toMatchObject({
      body: `Top\n\n${before}`,
      folder: home.id,
    });
    expect(noteRow(w, note.id).properties["body"]).toBe(`Top\n\n${before}`);
  });

  it("reads a later edit from what already reached Notes", async () => {
    const { note, row } = await held(before);
    w.bridge.unavailableNext = { target: /\/append$/, reason: "write_failed" };
    w.marfa.edit(row.id, { body: wanted });
    await ok(w);
    w.marfa.edit(row.id, { body: `${wanted}\n\nMore` });
    await ok(w);
    expect(writes(/\/prepend$/)).toHaveLength(1);
    expect(writes(/\/append$/).map((one) => one.body)).toMatchObject([
      { text: "End" },
      { text: "End\n\nMore" },
    ]);
    expect(w.bridge.notes.get(note.id)?.body).toBe(`${wanted}\n\nMore`);
    expect(problem("declined:")).toBe("");
  });

  for (const [what, phone] of [
    ["", undefined],
    [" and Notes changes", "From the phone"],
  ] as const) {
    it(`keeps the whole edit as a copy when the connector starts again part way${what}`, async () => {
      const { note, row } = await held(before);
      w.bridge.unavailableNext = {
        target: /\/append$/,
        reason: "write_failed",
      };
      w.marfa.edit(row.id, { body: wanted });
      await ok(w);
      expect(w.bridge.notes.get(note.id)?.body).toBe(`Top\n\n${before}`);
      const inNotes = `Top\n\n${before}${phone === undefined ? "" : `\n\n${phone}`}`;
      if (phone !== undefined) w.bridge.edit(note.id, { body: inNotes });
      Object.assign(w.memory, newMemory());
      await ok(w);
      expect(problem("conflict-lost:")).toContain("body");
      expect(copies().map((one) => one.properties["body"])).toEqual([wanted]);
      expect(noteRow(w, note.id).properties["body"]).toBe(inNotes);
      await ok(w);
      expect(writes(/\/prepend$/)).toHaveLength(1);
      expect(writes(/\/append$/).map((one) => one.status)).toEqual([503]);
      expect(w.bridge.notes.get(note.id)?.body).toBe(inNotes);
    });
  }

  it("keeps the whole edit, and reads Notes again, when Notes changes before the rest is sent", async () => {
    const { note, row } = await held(before);
    w.bridge.unavailableNext = { target: /\/append$/, reason: "write_failed" };
    w.marfa.edit(row.id, { body: wanted });
    await ok(w);
    expect(noteRow(w, note.id).properties["body"]).toBe(wanted);
    w.bridge.edit(note.id, { body: `Top\n\n${before}\n\nFrom the phone` });
    await ok(w);
    expect(writes(/\/append$/).map((one) => one.status)).toEqual([503]);
    expect(problem("declined:")).toContain(
      "the text added at the start already reached Notes",
    );
    expect(copies().map((one) => one.properties["body"])).toEqual([wanted]);
    await ok(w);
    expect(noteRow(w, note.id).properties["body"]).toBe(
      `Top\n\n${before}\n\nFrom the phone`,
    );
  });
});

describe("a change Notes can't take", () => {
  for (const [what, before, after, reason] of [
    ["changed text", "One\n\nTwo", "One, changed\n\nTwo", "changes or removes"],
    ["removed text", "One\n\nTwo", "Two", "changes or removes"],
    ["text added inside", "One\n\nTwo", "One\n\nBetween\n\nTwo", "inside"],
    ["a ticked item", "- [ ] Milk", "- [x] Milk", "ticks"],
    ["a divider", "First", "First\n\n---", "Notes would store"],
    ["a line of tags only", "First", "First\n\n#urgent", "tags only"],
    [
      "a line of tags only inside an append",
      "First",
      "First\n\nSecond\n\n#urgent\n\nThird",
      "tags only",
    ],
    ["a changed escape", "Costs 2 \\* 3", "Costs 2 * 3", "is written"],
    [
      "an attachment",
      "[Image: cat.png]\n\nText",
      "[Image: cat.png]\n\nText\n\nMore",
      "attachment",
    ],
  ] as const) {
    it(`is declined with a copy for ${what}`, async () => {
      const { note, row } = await held(before);
      w.marfa.edit(row.id, { body: after });
      await ok(w);
      expect(w.bridge.writes()).toEqual([]);
      expect(problem("declined:")).toContain(reason);
      expect(copies().map((one) => one.properties["body"])).toEqual([after]);
      expect(noteRow(w, note.id).properties["body"]).toBe(before);
      await ok(w);
      expect(copies()).toHaveLength(1);
    });
  }

  it("is declined with one copy, whose trip to the bin leaves the note, where notes land on another type", async () => {
    w.marfa.mapping.version = 1;
    w.marfa.mapping.kinds["note"] = {
      enabled: true,
      target_type: "core.note",
      tier: "library",
    };
    const { note, row } = await held("First");
    expect(row.type).toBe("core.note");
    w.marfa.edit(row.id, { title: "Renamed" });
    for (let runs = 0; runs < 4; runs += 1) await ok(w);
    const [copy, ...more] = copies();
    expect([copy?.properties["title"], more]).toEqual(["Renamed", []]);
    w.marfa.trash(copy?.id ?? "");
    await ok(w);
    w.marfa.purgeById(copy?.id ?? "");
    await ok(w);
    expect(w.bridge.writes()).toEqual([]);
    expect(w.bridge.notes.has(note.id)).toBe(true);
  });

  it("is declined with a copy for a new title", async () => {
    const { note, row } = await held("Body");
    w.marfa.edit(row.id, { title: "Renamed" });
    await ok(w);
    expect(w.bridge.writes()).toEqual([]);
    expect(problem("declined:")).toContain("title");
    expect(copies().map((one) => one.properties["title"])).toEqual(["Renamed"]);
    expect(noteRow(w, note.id).properties["title"]).toBe("Plan");
  });

  for (const code of ["title_too_common", "a_code_not_known_yet"]) {
    it(`is declined with a copy when the bridge refuses it as ${code}`, async () => {
      const { note, row } = await held("First");
      w.bridge.refuseNext = { target: /\/append$/, code };
      w.marfa.edit(row.id, { body: "First\n\nSecond" });
      await ok(w);
      expect(problem("declined:")).not.toBe("");
      expect(copies().map((one) => one.properties["body"])).toEqual([
        "First\n\nSecond",
      ]);
      expect(w.bridge.notes.get(note.id)?.body).toBe("First");
    });
  }

  it("declines with a copy a tick that follows a refused append", async () => {
    const { note, row } = await held("- [ ] Milk");
    w.bridge.refuseNext = { target: /\/append$/, code: "title_too_common" };
    w.marfa.edit(row.id, { body: "- [ ] Milk\n\nMore" });
    await ok(w);
    w.marfa.edit(noteRow(w, note.id).id, { body: "- [x] Milk" });
    await ok(w);
    expect(problem("declined:")).toContain("ticks");
    expect(copies().map((one) => one.properties["body"])).toEqual([
      "- [ ] Milk\n\nMore",
      "- [x] Milk",
    ]);
    expect(w.bridge.notes.get(note.id)?.body).toBe("- [ ] Milk");
  });

  it("gives its reasons as clauses the run's report can join", async () => {
    const shared = w.bridge.note(home, "Shared", "Text", { shared: true });
    const { row } = await held("Body");
    w.marfa.edit(row.id, { title: "Renamed" });
    w.marfa.edit(noteRow(w, shared.id).id, { body: "Mine" });
    await ok(w);
    const reasons = Object.entries(problems(w))
      .filter(([key]) => key.startsWith("declined:"))
      .map(([, one]) => one.split("; ")[0] ?? "");
    expect(reasons).toHaveLength(2);
    for (const reason of reasons) expect(reason).not.toMatch(/\.(?:\s|$)/u);
  });

  it("waits when the bridge can't write yet", async () => {
    const { note, row } = await held("First");
    w.bridge.writesUnavailable = "notes_starting";
    w.marfa.edit(row.id, { body: "First\n\nSecond" });
    await ok(w);
    expect(problem("declined:")).toBe("");
    expect(quietDue(w.memory, w.clock.at + 30_000)).toBe(false);
    expect(quietDue(w.memory, w.clock.at + 31_000)).toBe(true);
    w.bridge.writesUnavailable = undefined;
    await ok(w);
    expect(w.bridge.notes.get(note.id)?.body).toBe("First\n\nSecond");
  });

  for (const [what, reason, setUp] of [
    [
      "locked",
      "The note is locked in Notes.",
      () => w.bridge.note(home, "Locked", "", { locked: true }),
    ],
    [
      "in a shared folder",
      "The folder is shared in Notes.",
      () =>
        w.bridge.note(
          w.bridge.folder("Family", { shared: true }),
          "Ours",
          "Text",
        ),
    ],
    [
      "shared",
      "The note is shared in Notes.",
      () => w.bridge.note(home, "Shared", "Text", { shared: true }),
    ],
    [
      "outside iCloud",
      "The note is not in iCloud.",
      () => {
        const other = w.bridge.account("On My Mac");
        other.kind = "local";
        return w.bridge.note(
          w.bridge.folder("Local", { account: other.id }),
          "Here",
          "Text",
        );
      },
    ],
  ] as const) {
    it(`is declined before the bridge is asked for a note ${what}`, async () => {
      const note = setUp();
      await ok(w);
      const row = noteRow(w, note.id);
      expect(row.read_only_reason).toBe(reason);
      expect(row.properties).not.toHaveProperty("editable");
      expect(row.properties).not.toHaveProperty("uneditable_reason");
      w.marfa.edit(row.id, { body: "Text\n\nMore" });
      await ok(w);
      expect(w.bridge.writes()).toEqual([]);
      expect(problem("declined:")).not.toBe("");
    });
  }

  it("is declined while the row Marfa holds is marked read only, though Notes no longer says so", async () => {
    const note = w.bridge.note(home, "Shared", "Text", { shared: true });
    w.bridge.note(home, "Spare", "Text");
    await ok(w);
    const row = noteRow(w, note.id);
    expect(row.read_only_reason).toBe("The note is shared in Notes.");
    w.bridge.edit(note.id, { shared: false });
    w.marfa.trash(row.id);
    await ok(w);
    expect(w.marfa.byId(row.id).read_only_reason).toBe(
      "The note is shared in Notes.",
    );
    expect(w.bridge.writes()).toEqual([]);
    expect(w.bridge.notes.has(note.id)).toBe(true);
    expect(problem("declined:")).toContain("the note is shared in Notes");
  });
});

describe("tags, the pin and the folder", () => {
  it("are carried one write each", async () => {
    const work = w.bridge.folder("Work");
    const { note, row } = await held("Text", { tags: ["old"] });
    w.bridge.edit(note.id, { body: "Text\n\n#old" });
    await ok(w);
    w.marfa.setTags(row.id, ["new", "favorite"]);
    w.marfa.removeEdge(
      w.marfa.edges.find(
        (one) => one.from_id === row.id && one.edge_type === "in-collection",
      )?.id ?? "",
    );
    w.marfa.drawEdge(row.id, folderRow(w, work.id).id, "in-collection");
    await ok(w);
    expect(w.bridge.notes.get(note.id)).toMatchObject({
      tags: ["new"],
      pinned: true,
      folder: work.id,
    });
    expect(Object.keys(problems(w))).toEqual([]);
    await ok(w);
    expect(tagsOf(w, row.id)).toEqual(["favorite", "new"]);
    expect(noteRow(w, note.id).properties["folder_id"]).toBe(work.id);
  });

  describe("on a note whose text Notes can't read", () => {
    async function unreadable() {
      const made = await held("First draft");
      w.bridge.edit(made.note.id, { unreadable: ["body"] });
      await ok(w);
      expect(noteRow(w, made.note.id).properties["body"]).toBe("First draft");
      return made;
    }

    const moveTo = (row: Row, folder: NotesFolder) => {
      w.marfa.removeEdge(
        w.marfa.edges.find(
          (one) => one.from_id === row.id && one.edge_type === "in-collection",
        )?.id ?? "",
      );
      w.marfa.drawEdge(row.id, folderRow(w, folder.id).id, "in-collection");
    };

    it("holds an edit to its text in Marfa and says so, sends the rest, and sends the text once Notes can read it", async () => {
      const work = w.bridge.folder("Work");
      const { note, row } = await unreadable();
      const still = () => {
        w.clock.at =
          Date.parse(w.marfa.byId(row.id).updated_at) + quietMs + 1_000;
      };
      w.marfa.edit(row.id, { body: "First draft\n\nMine" });
      w.marfa.setTags(row.id, ["favorite"]);
      moveTo(row, work);
      still();
      for (let run = 0; run < 2; run += 1) {
        await ok(w);
        expect(w.bridge.notes.get(note.id)).toMatchObject({
          body: "First draft",
          pinned: true,
          folder: work.id,
        });
        expect(noteRow(w, note.id).properties["body"]).toBe(
          "First draft\n\nMine",
        );
        expect(problems(w)[`edit-waits:${row.id}`]).toContain("can't be read");
      }
      expect(w.bridge.writes()).toHaveLength(2);
      expect(copies()).toEqual([]);
      expect(problem("declined:")).toBe("");

      w.bridge.edit(note.id, { unreadable: [] });
      still();
      await ok(w);
      // The read's own write of the note's dates starts the quiet period again.
      still();
      await ok(w);
      expect(w.bridge.notes.get(note.id)?.body).toBe("First draft\n\nMine");
      expect(noteRow(w, note.id).properties["body"]).toBe(
        "First draft\n\nMine",
      );
      expect(copies()).toEqual([]);
      expect(problem("edit-waits:")).toBe("");
    });

    it("keeps the row's text when a tag is added", async () => {
      const { note, row } = await unreadable();
      w.marfa.setTags(row.id, ["food"]);
      await ok(w);
      expect(w.bridge.notes.get(note.id)?.tags).toEqual(["food"]);
      expect(noteRow(w, note.id).properties["body"]).toBe("First draft");
      await ok(w);
      expect(noteRow(w, note.id).properties["body"]).toBe("First draft");
    });

    it("keeps the row's text when it is pinned", async () => {
      const { note, row } = await unreadable();
      w.marfa.setTags(row.id, ["favorite"]);
      await ok(w);
      expect(w.bridge.notes.get(note.id)?.pinned).toBe(true);
      expect(noteRow(w, note.id).properties["body"]).toBe("First draft");
      await ok(w);
      expect(noteRow(w, note.id).properties["body"]).toBe("First draft");
    });

    it("keeps the row's text when it is moved to another folder", async () => {
      const work = w.bridge.folder("Work");
      const { note, row } = await unreadable();
      moveTo(row, work);
      await ok(w);
      expect(w.bridge.notes.get(note.id)?.folder).toBe(work.id);
      expect(noteRow(w, note.id).properties["body"]).toBe("First draft");
      await ok(w);
      expect(noteRow(w, note.id).properties["body"]).toBe("First draft");
    });
  });

  describe("a tag line Notes writes into the note's text", () => {
    it("is the connector's own when it added the tag, so text added after it is sent", async () => {
      const { note, row } = await held("First");
      w.marfa.setTags(row.id, ["food"]);
      await ok(w);
      expect(w.bridge.notes.get(note.id)?.body).toBe("First\n\n#food");
      const now = String(noteRow(w, note.id).properties["body"]);
      w.marfa.edit(row.id, { body: `${now}\n\nMilk` });
      await ok(w);
      expect(w.bridge.notes.get(note.id)?.body).toBe("First\n\n#food\n\nMilk");
      expect(copies()).toEqual([]);
      expect(problem("declined:")).toBe("");
    });

    it("is the connector's own when it added the tag with text, so a later edit is sent", async () => {
      const { note, row } = await held("First");
      w.marfa.edit(row.id, { body: "First\n\nSecond" });
      w.marfa.setTags(row.id, ["food"]);
      await ok(w);
      expect(w.bridge.notes.get(note.id)?.body).toBe(
        "First\n\nSecond\n\n#food",
      );
      expect(noteRow(w, note.id).properties["body"]).toBe(
        "First\n\nSecond\n\n#food",
      );
      w.marfa.edit(row.id, { body: "First\n\nSecond\n\n#food\n\nThird" });
      await ok(w);
      expect(w.bridge.notes.get(note.id)?.body).toBe(
        "First\n\nSecond\n\n#food\n\nThird",
      );
      expect(writes(/\/append$/).map((one) => one.body)).toMatchObject([
        { text: "Second" },
        { text: "Third" },
      ]);
      expect(copies()).toEqual([]);
      expect(problem("declined:")).toBe("");
      expect(problem("conflict-lost:")).toBe("");
    });

    it("goes with the tag removed in Marfa, beside text added after it, and the row follows", async () => {
      const { note, row } = await held("First");
      w.marfa.setTags(row.id, ["food"]);
      await ok(w);
      w.marfa.setTags(row.id, []);
      w.marfa.edit(row.id, { body: "First\n\n#food\n\nMilk" });
      await ok(w);
      await ok(w);
      expect(w.bridge.notes.get(note.id)).toMatchObject({
        body: "First\n\nMilk",
        tags: [],
      });
      expect(noteRow(w, note.id).properties["body"]).toBe("First\n\nMilk");
      expect(copies()).toEqual([]);
      expect(problem("declined:")).toBe("");
      expect(problem("conflict-lost:")).toBe("");
    });

    it("from the phone, once read, is the note's text, and text added after it is sent", async () => {
      const { note, row } = await held("First");
      w.marfa.setTags(row.id, ["food"]);
      await ok(w);
      w.bridge.edit(note.id, {
        body: "First\n\n#food\n\n#phone",
        tags: ["food", "phone"],
      });
      await ok(w);
      expect(noteRow(w, note.id).properties["body"]).toBe(
        "First\n\n#food\n\n#phone",
      );
      w.marfa.edit(row.id, { body: "First\n\n#food\n\n#phone\n\nMilk" });
      await ok(w);
      expect(w.bridge.notes.get(note.id)?.body).toBe(
        "First\n\n#food\n\n#phone\n\nMilk",
      );
      expect(copies()).toEqual([]);
    });

    it("from the phone while an edit waits is a change in Notes, even beside the connector's own", async () => {
      const row = person({ title: "Groceries", body: "For the week" });
      w.marfa.setTags(row.id, ["food"]);
      w.bridge.unavailableNext = {
        target: /\/tags$/,
        reason: "note_settling",
      };
      await ok(w);
      const link = String(w.marfa.byId(row.id).properties["note_id"]);
      w.marfa.edit(row.id, { body: "For the week\n\nMilk" });
      w.clock.at = Date.parse(w.marfa.byId(row.id).updated_at) + 10_000;
      await ok(w);
      expect(w.bridge.notes.get(link)?.body).toBe("For the week\n\n#food");
      // Dated before Marfa's edit, as a phone that synced late is, so the kit
      // offers Marfa's edit to be carried.
      w.bridge.edit(link, {
        body: "For the week\n\n#food\n\n#phone",
        tags: ["food", "phone"],
      }).modified = "2026-09-24T23:00:00.000Z";
      w.clock.at = Date.parse(w.marfa.byId(row.id).updated_at) + quietMs;
      await ok(w);
      expect(problem("declined:")).toContain("changed in Notes");
      expect(writes(/\/append$/)).toEqual([]);
      expect(w.bridge.notes.get(link)?.body).toBe(
        "For the week\n\n#food\n\n#phone",
      );
      expect(copies().map((one) => one.properties["body"])).toEqual([
        "For the week\n\nMilk",
      ]);
    });

    it("typed in Marfa is declined, even when it names the tag the connector added", async () => {
      const { note, row } = await held("First", { title: "Typed" });
      w.marfa.edit(row.id, { body: "First\n\nSecond" });
      w.marfa.setTags(row.id, ["food"]);
      await ok(w);
      const typed = "First\n\nSecond\n\n#food\n\nMilk\n\n#food";
      w.marfa.edit(row.id, { body: typed });
      await ok(w);
      expect(problem("declined:")).toContain("line of tags only");
      expect(writes(/\/append$/).map((one) => one.body)).toMatchObject([
        { text: "Second" },
      ]);
      expect(w.bridge.notes.get(note.id)?.body).toBe(
        "First\n\nSecond\n\n#food",
      );
      expect(copies().map((one) => one.properties["body"])).toEqual([typed]);
    });
  });

  it("leaves a tag Notes holds inside other text, puts it back, and says why", async () => {
    const { note, row } = await held("Text about #work", { tags: ["work"] });
    w.marfa.setTags(row.id, []);
    await ok(w);
    expect(problem("tags-declined:")).toContain("tag_not_alone");
    expect(tagsOf(w, row.id)).toEqual(["work"]);
    expect(copies()).toEqual([]);
    await ok(w);
    expect(writes(/\/tags$/).map((one) => one.status)).toEqual([422]);
    expect(w.bridge.notes.get(note.id)?.tags).toEqual(["work"]);
  });
});

describe("a row restored for a note deleted on the phone", () => {
  it("reaches Notes though another note of the same title and folder is locked", async () => {
    const kept = w.bridge.note(home, "Ledger", "Money", { locked: true });
    const { note, row } = await held("Money text", { title: "Ledger" });
    expect(noteRow(w, kept.id).properties).toMatchObject({ locked: true });
    w.bridge.deleteOnPhone(note.id);
    await ok(w);
    expect(w.marfa.byId(row.id).state).toBe("archived");

    w.marfa.transition(row.id, "active");
    await ok(w);
    await ok(w);
    expect(writes(/\/restore$/)).toHaveLength(1);
    expect(w.bridge.notes.get(note.id)?.body).toBe("Money text");
    expect(w.marfa.byId(row.id).state).toBe("active");
    expect(problems(w)).toEqual({});
  });

  it.each([
    ["alone", {}],
    ["with an edit", { body: "Money text\n\nKept" }],
  ])(
    "raises nothing for a row archived in Marfa before the run, %s",
    async (_, edit) => {
      w.bridge.note(home, "Other", "Text");
      const { note, row } = await held("Money text", { title: "Ledger" });
      if (Object.keys(edit).length > 0) w.marfa.edit(row.id, edit);
      w.marfa.transition(row.id, "archived");
      w.bridge.deleteOnPhone(note.id);
      await ok(w);
      await ok(w);
      expect(problems(w)).toEqual({});
      expect(w.marfa.byId(row.id)).toMatchObject({
        state: "archived",
        properties: { body: "Money text", ...edit },
      });
    },
  );

  it("keeps an edit made to its archived row in Marfa, raising nothing, and sends it once the row is restored", async () => {
    // Another note stays, since a read that would archive every note is held.
    w.bridge.note(home, "Other", "Text");
    const { note, row } = await held("Money text", { title: "Ledger" });
    w.bridge.deleteOnPhone(note.id);
    await ok(w);
    expect(w.marfa.byId(row.id).state).toBe("archived");

    w.marfa.edit(row.id, { body: "Money text\n\nKept" });
    await ok(w);
    await ok(w);
    expect(w.marfa.byId(row.id).properties["body"]).toBe("Money text\n\nKept");
    expect(problems(w)).toEqual({});

    w.marfa.transition(row.id, "active");
    await ok(w);
    await ok(w);
    // Notes takes a write to a note it restored only once it settles.
    w.harness.clock.advance(60_000);
    await ok(w);
    expect(w.bridge.notes.get(note.id)?.body).toBe("Money text\n\nKept");
    expect(problems(w)).toEqual({});
  });
});

describe("a note put in the bin in Marfa", () => {
  it("goes to Recently Deleted, and comes back when restored", async () => {
    const { note, row } = await held("Keep me");
    w.marfa.trash(row.id);
    await ok(w);
    expect(w.bridge.deleted.has(note.id)).toBe(true);
    expect(w.bridge.notes.has(note.id)).toBe(false);
    w.marfa.restore(row.id);
    await ok(w);
    await ok(w);
    expect(writes(/\/restore$/)).toHaveLength(1);
    expect(w.bridge.notes.get(note.id)?.body).toBe("Keep me");
    expect(w.marfa.byId(row.id).state).toBe("active");
    expect(w.bridge.notes.size).toBe(1);
  });

  it("goes to Recently Deleted with 230 links that nobody changed, one of them named twice", async () => {
    const links = Array.from(
      { length: 230 },
      (_, at) => w.bridge.note(home, `Note ${String(at)}`, "Text", {}).id,
    );
    const { note, row } = await held("Index");
    w.bridge.edit(note.id, { links: [...links, ...links.slice(0, 1)] });
    await ok(w);
    await ok(w);
    w.marfa.trash(row.id);
    await ok(w);
    expect(problems(w)).toEqual({});
    expect(w.bridge.deleted.has(note.id)).toBe(true);
    w.marfa.restore(row.id);
    await ok(w);
    expect(problems(w)).toEqual({});
    expect(w.marfa.targetsOf(row.id, "references")).toHaveLength(230);
  });

  it("comes back in the folder that Notes had it in just before the bin, which no run had read", async () => {
    const work = w.bridge.folder("Work");
    const { note, row } = await held("Keep me");
    note.folder = work.id;
    w.marfa.trash(row.id);
    await ok(w);
    expect(w.bridge.deleted.has(note.id)).toBe(true);
    w.marfa.restore(row.id);
    await ok(w);
    await ok(w);
    expect(w.bridge.notes.get(note.id)?.folder).toBe(work.id);
    expect(w.marfa.targetsOf(row.id, "in-collection")).toEqual([
      folderRow(w, work.id).id,
    ]);
  });

  it("comes back where its delete got no answer before its row was restored", async () => {
    const { note, row } = await held("Keep me");
    w.marfa.trash(row.id);
    w.bridge.loseNext = /\/delete$/;
    await ok(w);
    expect(w.bridge.notes.has(note.id)).toBe(false);
    w.marfa.restore(row.id);
    await ok(w);
    await ok(w);
    expect(w.marfa.byId(row.id).state).toBe("active");
    expect(w.bridge.notes.get(note.id)?.body).toBe("Keep me");
    expect(problems(w)).toEqual({});
  });

  it.each([
    ["", { answered: true, dated: true }],
    [", with the date it had", { answered: true, dated: false }],
    [" after a delete with no answer", { answered: false, dated: true }],
  ])(
    "leaves Marfa's bin with its files once somebody recovers it in Notes%s",
    async (_what, { answered, dated }) => {
      const { note, row } = await held("Keep me");
      const file = w.bridge.attach(
        note,
        "a.txt",
        Buffer.from("a"),
        "text/plain",
      );
      await ok(w);
      const { modified } = note;
      w.marfa.trash(row.id);
      if (!answered) w.bridge.loseNext = /\/delete$/;
      await ok(w);
      await ok(w);
      expect(w.marfa.byId(row.id).state).toBe("trashed");
      w.bridge.restoreOnPhone(note.id);
      const back = w.bridge.notes.get(note.id);
      if (!dated && back !== undefined) back.modified = modified;
      await ok(w);
      expect(problems(w)[`revived:${row.id}`]).toContain("it was brought back");
      await ok(w);
      expect(w.marfa.byId(row.id)).toMatchObject({
        state: "active",
        properties: { body: "Keep me" },
      });
      expect(fileRow(w, file.id).state).toBe("active");
      expect(w.bridge.notes.has(note.id)).toBe(true);
      expect(writes(/./)).toHaveLength(1);
      expect(problems(w)).toEqual({});
    },
  );

  it.each([
    ["", false],
    [", the first of two never having reached it", true],
  ])(
    "stays where it is back on the phone after its delete got no answer%s",
    async (_what, isDropped) => {
      const { note, row } = await held("Keep me");
      w.marfa.trash(row.id);
      if (isDropped) {
        w.bridge.dropNext = /\/delete$/;
        await ok(w);
        expect(w.bridge.notes.has(note.id)).toBe(true);
      }
      w.bridge.loseNext = /\/delete$/;
      await ok(w);
      expect(w.bridge.notes.has(note.id)).toBe(false);
      w.bridge.restoreOnPhone(note.id);
      await ok(w);
      expect(w.marfa.byId(row.id).state).toBe("active");
      await ok(w);
      expect(w.bridge.notes.has(note.id)).toBe(true);
      expect(writes(/\/delete$/)).toHaveLength(isDropped ? 2 : 1);
    },
  );

  it("stays where Notes locked it once it was back, after its delete got no answer", async () => {
    const { note, row } = await held("Keep me");
    w.marfa.trash(row.id);
    w.bridge.loseNext = /\/delete$/;
    await ok(w);
    w.bridge.restoreOnPhone(note.id);
    w.bridge.edit(note.id, { locked: true });
    await ok(w);
    expect(w.bridge.notes.has(note.id)).toBe(true);
    expect(problems(w)).toEqual({});
  });

  it("is never made again when Notes no longer holds it", async () => {
    const { note, row } = await held("Gone soon");
    w.marfa.trash(row.id);
    await ok(w);
    w.bridge.forget(note.id);
    w.marfa.restore(row.id);
    await ok(w);
    expect(writes(/\/v1\/notes\/notes$/)).toEqual([]);
    expect(problem("declined:")).toContain("Recently Deleted");
    expect(w.bridge.notes.size).toBe(0);
  });

  // A write answered 503 asks the kit to wait before vendor calls resume, so
  // the connector's clock and the kit's are one here, and the kit's moves past
  // that wait.
  const pastTheWait = () => {
    w.harness.clock.advance(61_000);
  };
  const waitsOut = async () => {
    expect(await w.once()).not.toBe(0);
    expect(w.harness.lastRun().error).toContain("wait until");
  };

  describe("whose create the bridge never answered", () => {
    const post = /\/v1\/notes\/notes$/;
    const goes = {
      trash: (id: string) => {
        w.marfa.trash(id);
      },
      purge: (id: string) => {
        w.marfa.trash(id);
        w.marfa.purgeById(id);
      },
    };
    const ways = ["trash", "purge"] as const;
    const said = (id: string): string | undefined =>
      problems(w)[`apple-notes-left:${id}`];
    const activeAt = (id: string) =>
      w.marfa.rows.filter(
        ({ state, properties }) =>
          state === "active" && properties["note_id"] === id,
      );

    it.each(ways)(
      "leaves the note that it made, on a %s, until its new item goes to the bin",
      async (way) => {
        const row = person({ title: "Short lived" });
        w.bridge.loseNext = post;
        await ok(w);
        const [made = ""] = [...w.bridge.notes.keys()];
        goes[way](row.id);
        await ok(w);
        expect(writes(post)).toHaveLength(1);
        expect([...w.bridge.notes.keys()]).toEqual([made]);
        expect(said(row.id)).toContain("may be it or may be yours");
        const [again] = activeAt(made);
        if (again === undefined) throw new Error("it didn't come in");
        await ok(w);
        expect(problems(w)).toEqual({});
        w.marfa.trash(again.id);
        await ok(w);
        expect(w.bridge.notes.size).toBe(0);
      },
    );

    it.each(ways)(
      "leaves the person's own note of its title, on a %s, and makes none",
      async (way) => {
        const row = person({ title: "Same" });
        w.bridge.dropNext = post;
        await ok(w);
        const mine = w.bridge.note(home, "Same", "Same\n\nMy own words");
        goes[way](row.id);
        await ok(w);
        expect([...w.bridge.notes.keys()]).toEqual([mine.id]);
        await ok(w);
        expect(writes(post)).toHaveLength(1);
        expect(activeAt(mine.id)).toHaveLength(1);
      },
    );

    it.each(ways)(
      "leaves the note that another item has, on a %s, and says nothing",
      async (way) => {
        const lost = person({ title: "Same" });
        const other = person({ title: "Same" });
        w.bridge.dropNext = post;
        await ok(w);
        const link = String(w.marfa.byId(other.id).properties["note_id"]);
        goes[way](lost.id);
        await ok(w);
        await ok(w);
        expect([...w.bridge.notes.keys()]).toEqual([link]);
        expect(activeAt(link).map(({ id }) => id)).toEqual([other.id]);
        expect(problems(w)).toEqual({});
      },
    );

    it.each(ways)(
      "leaves the one note there to another item whose create has no answer either, on a %s",
      async (way) => {
        const first = person({ title: "Same" });
        const second = person({ title: "Same" });
        // Nothing comes of the first, and the answer to the second is lost.
        const fails = ["dropNext", "loseNext"] as const;
        let seen = 0;
        w.bridge.beforeWrite = (path) => {
          const isCreate = path.endsWith("/v1/notes/notes");
          const next = isCreate ? fails[seen] : undefined;
          seen += 1;
          if (next !== undefined) w.bridge[next] = post;
        };
        await ok(w);
        w.bridge.beforeWrite = undefined;
        const [made = ""] = [...w.bridge.notes.keys()];
        goes[way](first.id);
        await ok(w);
        await ok(w);
        expect([...w.bridge.notes.keys()]).toEqual([made]);
        expect(activeAt(made).map(({ id }) => id)).toEqual([second.id]);
      },
    );

    it.each(ways)(
      "deletes the note that the bridge named all the same, on a %s",
      async (way) => {
        const row = person({ title: "Short lived" });
        w.bridge.loseNext = post;
        w.bridge.loseNamesId = true;
        await ok(w);
        expect(w.bridge.notes.size).toBe(1);
        goes[way](row.id);
        await ok(w);
        expect(w.bridge.notes.size).toBe(0);
        await ok(w);
        expect(problems(w)).toEqual({});
      },
    );

    it.each(ways)(
      "leaves the named note that somebody changed after its first delete failed, on a %s",
      async (way) => {
        const row = person({ title: "Short lived" });
        w.bridge.loseNext = post;
        w.bridge.loseNamesId = true;
        await ok(w);
        const [made = ""] = [...w.bridge.notes.keys()];
        goes[way](row.id);
        w.bridge.dropNext = /\/delete$/;
        await ok(w);
        w.bridge.edit(made, { body: "Short lived\n\nMine" });
        await ok(w);
        expect([...w.bridge.notes.keys()]).toEqual([made]);
        expect(problem("declined:")).toContain("still in Notes");
      },
    );
  });

  it("is deleted when its delete wrote nothing, after a lost create", async () => {
    w.clock.at = w.harness.clock.now().getTime();
    const row = person({ title: "Short lived" });
    w.bridge.loseNext = /\/v1\/notes\/notes$/;
    w.bridge.loseNamesId = true;
    await ok(w);
    w.marfa.trash(row.id);
    w.bridge.unavailableNext = { target: /\/delete$/, reason: "write_failed" };
    await waitsOut();
    expect(w.bridge.notes.size).toBe(1);
    pastTheWait();
    w.clock.at = w.harness.clock.now().getTime();
    await ok(w);
    expect(writes(/\/delete$/).map((one) => one.status)).toEqual([503, 200]);
    expect(w.bridge.notes.size).toBe(0);
    expect(problem("declined:")).toBe("");
  });

  it("is never made when its create wrote nothing before the trash", async () => {
    w.clock.at = w.harness.clock.now().getTime();
    const row = person({ title: "Never made" });
    w.bridge.unavailableNext = {
      target: /\/v1\/notes\/notes$/,
      reason: "write_failed",
    };
    await waitsOut();
    w.marfa.trash(row.id);
    pastTheWait();
    w.clock.at = w.harness.clock.now().getTime();
    await ok(w);
    expect(writes(/\/v1\/notes\/notes$/).map((one) => one.status)).toEqual([
      503,
    ]);
    expect(writes(/\/delete$/)).toEqual([]);
    expect(w.bridge.notes.size).toBe(0);
    expect(problem("declined:")).toBe("");
  });

  it("holds a large batch of deletes until the owner confirms it", async () => {
    const all = Array.from({ length: 30 }, (_, at) =>
      w.bridge.note(home, `Note ${String(at)}`, "Text"),
    );
    await ok(w);
    for (const one of all.slice(0, 25)) w.marfa.trash(noteRow(w, one.id).id);
    expect(await w.once()).not.toBe(0);
    expect(w.bridge.writes()).toEqual([]);
    const value = confirmation(
      w,
      "deletes-held",
      "apple_notes_confirm_deletes",
    );
    await ok(w, { apple_notes_confirm_deletes: value });
    expect(w.bridge.notes.size).toBe(5);
    expect(w.bridge.deleted.size).toBe(25);
  });
});

describe("Notes kept read only", () => {
  it("carries nothing, and puts the row back", async () => {
    const { note, row } = await held("First");
    w.marfa.edit(row.id, { body: "First\n\nSecond" });
    person({ title: "Not made" });
    await ok(w, { apple_notes_read_only: true });
    expect(w.bridge.writes()).toEqual([]);
    expect(noteRow(w, note.id).properties["body"]).toBe("First");
  });

  it("sends text added while it was on with the next edit once it is off", async () => {
    const { note, row } = await held("First");
    await ok(w, { apple_notes_read_only: true });
    w.marfa.edit(row.id, { body: "First\n\nSecond" });
    await ok(w, { apple_notes_read_only: false });
    expect(w.bridge.writes()).toEqual([]);
    w.marfa.edit(row.id, { body: "First\n\nSecond\n\nThird" });

    await ok(w, { apple_notes_read_only: false });

    expect(w.bridge.notes.get(note.id)?.body).toBe("First\n\nSecond\n\nThird");
    expect(problem("declined:")).toBe("");
    expect(copies()).toEqual([]);
  });
});
