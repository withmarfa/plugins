import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  outboundToken,
  type OutboundRecord,
} from "../../../kit/src/outbound.js";
import type { Row } from "../../../kit/test/scripted-server.js";
import type {
  StubBookmark,
  StubCollection,
  StubHighlight,
  StubRequest,
} from "../../../scripts/proof/raindrop-stub.js";
import { world, type World } from "./world.js";

let w: World;

beforeEach(async () => {
  w = await world();
});

afterEach(async () => {
  await w.close();
});

// Moves the three clocks on together, which each start at a time of their own.
function later(ms: number): void {
  w.harness.clock.advance(ms);
  const now = w.harness.clock.now().getTime();
  w.marfa.advance(now - w.marfa.time);
  // The stub moves its own a minute on before each change.
  w.raindrop.setClock(new Date(now - 60_000).toISOString());
}

const bookmarkType = "raindrop.bookmark";
const collectionType = "raindrop.collection";
const highlightType = "raindrop.highlight";

async function ok(settings?: Record<string, unknown>): Promise<void> {
  const code = await w.once(settings);
  expect(code, JSON.stringify(w.harness.lastRun())).toBe(0);
}

async function run(settings?: Record<string, unknown>): Promise<number> {
  return w.once(settings);
}

const rowOf = (key: string): Row => {
  const found = w.marfa.rows.find((one) => one.source_id === key);
  if (found === undefined) throw new Error(`no row ${key}`);
  return found;
};

const bookmarkRow = (id: number): Row => rowOf(`bookmark:${String(id)}`);
const collectionRow = (id: number): Row => rowOf(`collection:${String(id)}`);

function copies(): Row[] {
  return w.marfa.rows.filter((one) =>
    (w.marfa.tags.get(one.id) ?? []).includes("conflicted-copy"),
  );
}

function person(type: string, properties: Record<string, unknown>): Row {
  return w.marfa.insert(undefined, properties, type, "person");
}

function sent(method: string, path: string | RegExp): StubRequest[] {
  return w.raindrop.requests.filter(
    (one) =>
      one.method === method &&
      (typeof path === "string" ? one.path === path : path.test(one.path)),
  );
}

const writes = (): string[] => w.raindrop.writes();
const problems = (): Record<string, string> => w.harness.problems();

function pending(): string[] {
  return Object.entries(problems())
    .filter(
      ([key]) =>
        key.startsWith("outbound-pending:") ||
        key.startsWith("change-refused:"),
    )
    .map(([, message]) => message);
}

function edgeOf(from: string, type: string): string {
  const found = w.marfa.edges.find(
    (one) => one.from_id === from && one.edge_type === type,
  );
  if (found === undefined) throw new Error(`no ${type} edge from ${from}`);
  return found.id;
}

function confirmation(): string {
  const held = problems()["deletes-held"] ?? "";
  const value = /raindrop_confirm_deletes=(\S+) for one run/.exec(held)?.[1];
  if (value === undefined) throw new Error(`no hold: ${held}`);
  return value;
}

describe("a bookmark made in Marfa", () => {
  it("is made in Raindrop in its collection and linked, once", async () => {
    const reading = w.raindrop.collection("Reading");
    await ok();
    const row = person(bookmarkType, {
      url: "https://example.org/a",
      title: "A page",
      notes: "Read later",
    });
    w.marfa.drawEdge(row.id, collectionRow(reading._id).id, "in-collection");
    await ok();
    const [create] = sent("POST", "raindrop");
    expect(create?.body).toEqual({
      link: "https://example.org/a",
      title: "A page",
      note: "Read later",
      important: false,
      collection: { $id: reading._id },
    });
    expect(w.raindrop.bookmarks.size).toBe(1);
    const [made] = [...w.raindrop.bookmarks.values()];
    expect(w.marfa.byId(row.id).properties["raindrop_id"]).toBe(
      String(made?._id),
    );
    await ok();
    expect(sent("POST", "raindrop")).toHaveLength(1);
    expect(
      w.marfa.rows.filter((one) => one.type === bookmarkType),
    ).toHaveLength(1);
  });

  it("goes to Unsorted with its tags and favorite, and Raindrop fills a missing title", async () => {
    await ok();
    const row = person(bookmarkType, { url: "https://example.org/b" });
    w.marfa.setTags(row.id, ["reading", "favorite"]);
    await ok();
    const [create] = sent("POST", "raindrop");
    expect(create?.body).toEqual({
      link: "https://example.org/b",
      tags: ["reading"],
      important: true,
      collection: { $id: -1 },
      pleaseParse: {},
    });
    const [made] = [...w.raindrop.bookmarks.values()];
    expect(made?.tags).toEqual(["reading"]);
    expect(made?.important).toBe(true);
    expect(made?.title).toBe("Parsed https://example.org/b");
    await ok();
    await ok();
    // Made with them, so no tag write follows and nothing moves in Marfa.
    expect(sent("PUT", /^raindrops?\//)).toEqual([]);
    expect([...(w.marfa.tags.get(row.id) ?? [])].sort()).toEqual([
      "favorite",
      "reading",
    ]);
  });

  it("is refused with no address, and nothing is sent", async () => {
    await ok();
    person(bookmarkType, { title: "No address" });
    await run();
    expect(sent("POST", "raindrop")).toHaveLength(0);
    expect(pending().join()).toContain("no address");
  });
});

describe("a create whose answer was lost", () => {
  it("is matched to what it made, and no duplicate is made", async () => {
    await ok();
    w.raindrop.lose(/^POST raindrop$/);
    const row = person(bookmarkType, {
      url: "https://example.org/lost",
      title: "Lost",
    });
    w.marfa.setTags(row.id, ["kept"]);
    await run();
    expect(w.raindrop.bookmarks.size).toBe(1);
    expect(w.marfa.byId(row.id).properties["raindrop_id"]).toBeUndefined();
    await ok();
    expect(sent("POST", "raindrop")).toHaveLength(1);
    // Once to read what was there before the create, once to look for it.
    expect(sent("POST", "import/url/exists")).toHaveLength(2);
    expect(w.raindrop.bookmarks.size).toBe(1);
    const [made] = [...w.raindrop.bookmarks.values()];
    expect(w.marfa.byId(row.id).properties["raindrop_id"]).toBe(
      String(made?._id),
    );
    expect(made?.tags).toEqual(["kept"]);
    expect(
      w.marfa.rows.filter((one) => one.type === bookmarkType),
    ).toHaveLength(1);
  });

  it.each([
    { order: ["raindrop", "marfa"], ends: "Mine", said: "conflict-kept" },
    { order: ["marfa", "raindrop"], ends: "Theirs", said: "conflict-lost" },
  ] as const)(
    "leaves a note that both sides set since to the later of them: $order",
    async ({ order, ends, said }) => {
      await ok();
      later(0);
      w.raindrop.lose(/^POST raindrop$/);
      const { id } = person(bookmarkType, {
        url: "https://example.org/both",
        title: "Both",
      });
      await run();
      const [made] = [...w.raindrop.bookmarks.keys()];
      const sets = {
        raindrop: () => {
          w.raindrop.edit(made ?? 0, { note: "Theirs" });
        },
        marfa: () => {
          w.marfa.edit(id, { notes: "Mine" });
        },
      };
      for (const side of order) {
        later(3_600_000);
        sets[side]();
      }
      later(60_000);
      await ok();
      expect(problems()).toHaveProperty(`${said}:${id}`);
      await ok();
      expect(w.raindrop.bookmarks.get(made ?? 0)?.note).toBe(ends);
      expect(w.marfa.byId(id).properties["notes"]).toBe(ends);
    },
  );

  // Sets Raindrop's clock so the next thing it makes is stamped `skew` from Marfa's clock.
  function skewed(skew: number): void {
    const now = w.harness.clock.now().getTime();
    // The stub moves its clock a minute on before each thing it makes.
    w.raindrop.setClock(new Date(now + skew - 60_000).toISOString());
  }

  const skews: [string, number][] = [
    ["5 s behind", -5_000],
    ["90 s behind", -90_000],
    ["90 s ahead", 90_000],
  ];

  for (const [label, skew] of skews) {
    it(`links the bookmark it made with Raindrop's clock ${label}`, async () => {
      await ok();
      w.raindrop.lose(/^POST raindrop$/);
      const row = person(bookmarkType, {
        url: "https://example.org/skew",
        title: "Skew",
      });
      skewed(skew);
      await run();
      await ok();
      expect(sent("POST", "raindrop")).toHaveLength(1);
      expect(w.raindrop.bookmarks.size).toBe(1);
      const [made] = [...w.raindrop.bookmarks.values()];
      expect(w.marfa.byId(row.id).properties["raindrop_id"]).toBe(
        String(made?._id),
      );
      expect(pending()).toEqual([]);
      expect(
        w.marfa.rows.filter((one) => one.type === bookmarkType),
      ).toHaveLength(1);
    });

    it(`links the collection it made with Raindrop's clock ${label}`, async () => {
      await ok();
      w.raindrop.lose(/^POST collection$/);
      const row = person(collectionType, { title: "Skewed" });
      skewed(skew);
      await run();
      await ok();
      expect(sent("POST", "collection")).toHaveLength(1);
      const made = [...w.raindrop.collections.values()].filter(
        (one) => one.title === "Skewed",
      );
      expect(made).toHaveLength(1);
      expect(w.marfa.byId(row.id).properties["collection_id"]).toBe(
        String(made[0]?._id),
      );
      expect(pending()).toEqual([]);
      expect(
        w.marfa.rows.filter((one) => one.type === collectionType),
      ).toHaveLength(1);
    });
  }

  it("is sent again without looking after a 429, which made nothing", async () => {
    await ok();
    w.raindrop.refuse(/^POST raindrop$/, 429);
    person(bookmarkType, { url: "https://example.org/busy", title: "Busy" });
    await run();
    expect(w.raindrop.bookmarks.size).toBe(0);
    w.harness.clock.advance(120_000);
    await ok();
    // Each send reads what is there before it, and nothing looks for what the refused one made.
    expect(sent("POST", "import/url/exists")).toHaveLength(2);
    expect(sent("GET", /^raindrop\//)).toHaveLength(0);
    expect(sent("POST", "raindrop")).toHaveLength(2);
    expect(w.raindrop.bookmarks.size).toBe(1);
  });

  it("reads what is there again before it is sent again after a 429", async () => {
    await ok();
    w.raindrop.refuse(/^POST raindrop$/, 429);
    const row = person(bookmarkType, {
      url: "https://example.org/again",
      title: "Again",
    });
    await run();
    const owners = w.raindrop.bookmark("Again", {
      link: "https://example.org/again",
    });
    w.raindrop.lose(/^POST raindrop$/);
    w.harness.clock.advance(120_000);
    await run();
    await ok();
    const made = [...w.raindrop.bookmarks.values()].find(
      (one) => one._id !== owners._id,
    );
    expect(w.marfa.byId(row.id).properties["raindrop_id"]).toBe(
      String(made?._id),
    );
    expect(pending()).toEqual([]);
  });

  it("links no bookmark of the owner's after a 429 whose read before sending again failed", async () => {
    await ok();
    w.raindrop.refuse(/^POST raindrop$/, 429);
    const row = person(bookmarkType, {
      url: "https://example.org/kept",
      title: "Kept",
    });
    await run();
    // The read before sending again fails, so nothing is sent.
    w.raindrop.refuse(/^POST import\/url\/exists$/, 503);
    w.harness.clock.advance(120_000);
    await run();
    expect(sent("POST", "raindrop")).toHaveLength(1);
    const owners = w.raindrop.bookmark("Kept", {
      link: "https://example.org/kept",
    });
    w.harness.clock.advance(120_000);
    await ok();
    const linked = w.marfa.byId(row.id).properties["raindrop_id"];
    expect(linked).not.toBe(String(owners._id));
    expect(w.raindrop.bookmarks.size).toBe(2);
    expect(linked).toBe(
      String(
        [...w.raindrop.bookmarks.values()].find((one) => one._id !== owners._id)
          ?._id,
      ),
    );
  });

  it.each([
    ["sent again after a 429", /^collections$/],
    ["first sent", /^collection\/\d+$/],
  ])(
    "links no bookmark of the owner's where the read of its collection failed before it was %s",
    async (when, read) => {
      const reading = w.raindrop.collection("Reading");
      w.raindrop.collection("Stays");
      await ok();
      const row = person(bookmarkType, {
        url: "https://example.org/kept",
        title: "Kept",
      });
      w.marfa.drawEdge(row.id, collectionRow(reading._id).id, "in-collection");
      if (when === "first sent") w.raindrop.removeCollection(reading._id);
      else {
        w.raindrop.refuse(/^POST raindrop$/, 429);
        await run();
      }
      const before = sent("POST", "raindrop").length;
      // Refused only from here, so that the run gets as far as the create.
      w.raindrop.beforeRequest = (method, path) => {
        if (path === "import/url/exists")
          w.raindrop.refuse(read, 503, undefined, 100);
      };
      w.harness.clock.advance(120_000);
      await run();
      w.raindrop.beforeRequest = undefined;
      w.raindrop.recover();
      expect(sent("POST", "raindrop")).toHaveLength(before);
      const owners = w.raindrop.bookmark("Kept", {
        link: "https://example.org/kept",
      });
      w.harness.clock.advance(120_000);
      await ok();
      await ok();
      const linked = w.marfa.byId(row.id).properties["raindrop_id"];
      expect(linked).toEqual(expect.any(String));
      expect(linked).not.toBe(String(owners._id));
      w.marfa.trash(row.id);
      await ok();
      expect(w.raindrop.bookmarks.get(owners._id)?.collection.$id).toBe(-1);
    },
  );

  it("made nothing where Raindrop refused the token, so it is made once the token works, and a bookmark saved by hand since is left alone", async () => {
    await ok();
    const [first, second] = ["first", "second"].map((title) =>
      person(bookmarkType, { url: `https://example.org/${title}`, title }),
    ) as [Row, Row];
    w.raindrop.refuse(/^POST raindrop$/, 401);
    const before = w.raindrop.requests.length;
    expect(await run()).toBe(4);
    expect(sent("POST", "raindrop")).toHaveLength(1);
    // Nothing more goes with the token once it is refused.
    expect(w.raindrop.requests.slice(before).at(-1)?.path).toBe("raindrop");
    expect(pending()).toEqual([]);
    const owners = w.raindrop.bookmark("first", {
      link: "https://example.org/first",
    });
    await ok();
    expect(w.raindrop.bookmarks.size).toBe(3);
    const links = [first, second].map(
      ({ id }) => w.marfa.byId(id).properties["raindrop_id"],
    );
    expect(links).not.toContain(undefined);
    expect(links).not.toContain(String(owners._id));
    expect(problems()).toEqual({});
  });

  it("is made no more once a trash overtakes it, and stays", async () => {
    await ok();
    w.raindrop.lose(/^POST raindrop$/);
    const row = person(bookmarkType, {
      url: "https://example.org/gone",
      title: "Gone",
    });
    await run();
    w.marfa.trash(row.id);
    await ok();
    expect(sent("POST", "raindrop")).toHaveLength(1);
    await ok();
    expect(sent("POST", "raindrop")).toHaveLength(1);
    const [made] = [...w.raindrop.bookmarks.values()];
    expect(made?.collection.$id).toBe(-1);
  });
});

describe("an edit made in Marfa", () => {
  it("sends each changed field under Raindrop's name", async () => {
    const one = w.raindrop.bookmark("One", {
      reminder: { date: "2026-10-01T09:00:00.000Z" },
    });
    await ok();
    w.marfa.edit(bookmarkRow(one._id).id, {
      title: "One, renamed",
      description: "About it",
      notes: "Mine",
      image_url: "https://example.org/cover.png",
    });
    await ok();
    const [put] = sent("PUT", `raindrop/${String(one._id)}`);
    expect(put?.body).toEqual({
      title: "One, renamed",
      excerpt: "About it",
      note: "Mine",
      cover: "https://example.org/cover.png",
    });
    w.marfa.edit(bookmarkRow(one._id).id, { reminder_at: null });
    await ok();
    expect(sent("PUT", `raindrop/${String(one._id)}`)[1]?.body).toEqual({
      reminder: null,
    });
    expect(w.raindrop.bookmarks.get(one._id)?.reminder).toBeUndefined();
  });

  it("refuses text longer than Raindrop keeps, and cuts none", async () => {
    const one = w.raindrop.bookmark("One");
    await ok();
    w.marfa.edit(bookmarkRow(one._id).id, { notes: "x".repeat(10_001) });
    await run();
    expect(sent("PUT", /^raindrop\//)).toHaveLength(0);
    expect(pending().join()).toContain("10000 Raindrop keeps");
  });

  it("applies tags to Raindrop's own list and sends the favorite as important", async () => {
    const one = w.raindrop.bookmark("One", { tags: ["a", "b"] });
    await ok();
    // Raindrop gains a tag Marfa has not read yet.
    w.raindrop.bookmarks.get(one._id)?.tags.push("d");
    const row = bookmarkRow(one._id);
    w.marfa.setTags(row.id, ["b", "c", "favorite"]);
    await ok();
    const puts = sent("PUT", /^raindrops?\//);
    const tags = puts.find((put) => Object.hasOwn(put.body as object, "tags"))
      ?.body as { tags: string[]; important?: boolean };
    expect(tags.tags).toEqual(["b", "d", "c"]);
    expect(JSON.stringify(puts)).not.toContain('"favorite"');
    expect(w.raindrop.bookmarks.get(one._id)?.important).toBe(true);
    expect(w.raindrop.bookmarks.get(one._id)?.tags).toEqual(["b", "d", "c"]);
  });

  it("is declined in a collection the account can only view", async () => {
    const shared = w.raindrop.collection("Shared", {
      access: { level: 1, draggable: false },
    });
    const one = w.raindrop.bookmark("One", {
      collection: { $id: shared._id },
    });
    const passage = w.raindrop.highlight(one._id, "A passage", "yellow");
    await ok();
    expect(bookmarkRow(one._id).read_only_reason).toBe(
      "The account can only view the collection this is in, in Raindrop.",
    );
    expect(rowOf(`highlight:${passage._id}`).read_only_reason).toBe(
      "The account can only view the collection this is in, in Raindrop.",
    );
    expect(collectionRow(shared._id).read_only_reason).toBe(
      "The account can only view this collection in Raindrop.",
    );
    w.marfa.edit(bookmarkRow(one._id).id, { title: "Mine now" });
    await ok();
    expect(writes()).toEqual([]);
    expect(bookmarkRow(one._id).properties["title"]).toBe("One");
    expect(JSON.stringify(problems())).toContain("can only view");
  });

  it("loses its mark once the account may change its collection", async () => {
    const shared = w.raindrop.collection("Shared", {
      access: { level: 2, draggable: false },
    });
    const one = w.raindrop.bookmark("One", {
      collection: { $id: shared._id },
    });
    const mine = w.raindrop.bookmark("Mine");
    await ok();
    expect(bookmarkRow(one._id).read_only_reason).not.toBeNull();
    expect(bookmarkRow(mine._id).read_only_reason ?? null).toBeNull();

    shared.access = { level: 4, draggable: true };
    w.raindrop.bookmark("Another", { collection: { $id: shared._id } });
    await ok();
    expect(bookmarkRow(one._id).read_only_reason).toBeNull();
    expect(collectionRow(shared._id).read_only_reason).toBeNull();
  });

  it("keeps a note Marfa lost as a conflicted copy, and writes Raindrop's", async () => {
    const one = w.raindrop.bookmark("One", { note: "First" });
    await ok();
    w.marfa.edit(bookmarkRow(one._id).id, { notes: "Written in Marfa" });
    w.harness.clock.advance(120_000);
    w.raindrop.edit(one._id, { note: "Written in Raindrop" });
    await ok();
    expect(bookmarkRow(one._id).properties["notes"]).toBe(
      "Written in Raindrop",
    );
    expect(writes()).toEqual([]);
    expect(copies().map((copy) => copy.properties["notes"])).toEqual([
      "Written in Marfa",
    ]);
    expect(w.raindrop.bookmarks.size).toBe(1);
  });

  it("keeps the bookmark when a conflicted copy of it mapped onto another type goes to the bin", async () => {
    w.marfa.mapping.version = 1;
    w.marfa.mapping.kinds["bookmark"] = {
      enabled: true,
      target_type: "core.bookmark",
      tier: "library",
    };
    const one = w.raindrop.bookmark("One", { note: "First" });
    await ok();
    w.marfa.edit(bookmarkRow(one._id).id, { notes: "Written in Marfa" });
    w.harness.clock.advance(120_000);
    w.raindrop.edit(one._id, { note: "Written in Raindrop" });
    await ok();
    const [copy] = copies();
    expect(copy).toMatchObject({
      type: "core.bookmark",
      properties: { notes: "Written in Marfa" },
    });
    w.marfa.trash(copy?.id ?? "");
    await ok();
    w.marfa.purgeById(copy?.id ?? "");
    await ok();
    expect(writes()).toEqual([]);
    expect(w.raindrop.bookmarks.size).toBe(1);
  });

  it("keeps no copy of a note Raindrop changed alone", async () => {
    const one = w.raindrop.bookmark("One", { note: "First" });
    await ok();
    w.harness.clock.advance(120_000);
    w.raindrop.edit(one._id, { note: "Written in Raindrop" });
    await ok();
    expect(bookmarkRow(one._id).properties["notes"]).toBe(
      "Written in Raindrop",
    );
    expect(copies()).toEqual([]);
  });

  it("sends nothing in read-only mode", async () => {
    const one = w.raindrop.bookmark("One");
    await ok();
    w.marfa.edit(bookmarkRow(one._id).id, { title: "Changed" });
    w.marfa.trash(bookmarkRow(one._id).id);
    person(bookmarkType, { url: "https://example.org/new" });
    await ok({ raindrop_read_only: true });
    expect(writes()).toEqual([]);
  });
});

describe("a move between collections", () => {
  it("moves the bookmark, and out of every collection to Unsorted", async () => {
    const a = w.raindrop.collection("A");
    const b = w.raindrop.collection("B");
    const one = w.raindrop.bookmark("One", { collection: { $id: a._id } });
    await ok();
    const row = bookmarkRow(one._id);
    w.marfa.removeEdge(edgeOf(row.id, "in-collection"));
    w.marfa.drawEdge(row.id, collectionRow(b._id).id, "in-collection");
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.collection.$id).toBe(b._id);
    w.marfa.removeEdge(edgeOf(row.id, "in-collection"));
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.collection.$id).toBe(-1);
    expect(problems()).toEqual({});
  });

  it("that both sides made keeps the later one, and names the other", async () => {
    const a = w.raindrop.collection("A");
    const b = w.raindrop.collection("B");
    const c = w.raindrop.collection("C");
    const one = w.raindrop.bookmark("One", { collection: { $id: a._id } });
    await ok();
    const row = bookmarkRow(one._id);
    w.marfa.removeEdge(edgeOf(row.id, "in-collection"));
    w.marfa.drawEdge(row.id, collectionRow(b._id).id, "in-collection");
    w.raindrop.move(one._id, c._id);
    await ok();
    expect(problems()[`move-lost:${row.id}`]).toContain(
      collectionRow(b._id).id,
    );
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.collection.$id).toBe(c._id);
    expect(w.marfa.targetsOf(row.id, "in-collection")).toEqual([
      collectionRow(c._id).id,
    ]);
  });

  it("that got no answer goes back where the person moved the bookmark back since", async () => {
    const a = w.raindrop.collection("A");
    const b = w.raindrop.collection("B");
    const one = w.raindrop.bookmark("One", { collection: { $id: a._id } });
    await ok();
    const row = bookmarkRow(one._id);
    const move = (to: number): void => {
      w.marfa.removeEdge(edgeOf(row.id, "in-collection"));
      w.marfa.drawEdge(row.id, collectionRow(to).id, "in-collection");
    };
    move(b._id);
    w.raindrop.lose(/^PUT raindrop\//);
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.collection.$id).toBe(b._id);
    move(a._id);
    await ok();
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.collection.$id).toBe(a._id);
    expect(w.marfa.targetsOf(row.id, "in-collection")).toEqual([
      collectionRow(a._id).id,
    ]);
  });

  it("keeps one collection, takes the second edge back and says so", async () => {
    const a = w.raindrop.collection("A");
    const b = w.raindrop.collection("B");
    const one = w.raindrop.bookmark("One", { collection: { $id: a._id } });
    await ok();
    const row = bookmarkRow(one._id);
    w.marfa.drawEdge(row.id, collectionRow(b._id).id, "in-collection");
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.collection.$id).toBe(b._id);
    expect(w.marfa.targetsOf(row.id, "in-collection")).toEqual([
      collectionRow(b._id).id,
    ]);
    expect(JSON.stringify(problems())).toContain("sits in one collection");
  });

  it("is declined into a collection the account can only view, and put back", async () => {
    const a = w.raindrop.collection("A");
    const shared = w.raindrop.collection("Shared", {
      access: { level: 2, draggable: false },
    });
    const one = w.raindrop.bookmark("One", { collection: { $id: a._id } });
    const two = w.raindrop.bookmark("Two", { collection: { $id: a._id } });
    await ok();
    const moved = bookmarkRow(one._id);
    w.marfa.removeEdge(edgeOf(moved.id, "in-collection"));
    w.marfa.drawEdge(moved.id, collectionRow(shared._id).id, "in-collection");
    const added = bookmarkRow(two._id);
    w.marfa.drawEdge(added.id, collectionRow(shared._id).id, "in-collection");
    await ok();
    for (const row of [moved, added]) {
      expect(problems()[`declined:${row.id}`]).toContain("can only view");
    }
    await ok();
    expect(writes()).toEqual([]);
    for (const row of [moved, added]) {
      expect(w.marfa.targetsOf(row.id, "in-collection")).toEqual([
        collectionRow(a._id).id,
      ]);
    }
  });

  it("made in Marfa in a collection the account can only view is declined, stays there, and is never made in Unsorted", async () => {
    const shared = w.raindrop.collection("Shared", {
      access: { level: 1, draggable: false },
    });
    await ok();
    const row = person(bookmarkType, {
      url: "https://example.org/a",
      title: "A page",
    });
    w.marfa.drawEdge(row.id, collectionRow(shared._id).id, "in-collection");
    await ok();
    expect(problems()[`declined:${row.id}`]).toContain("can only view");
    expect(w.marfa.targetsOf(row.id, "in-collection")).toEqual([
      collectionRow(shared._id).id,
    ]);
    w.marfa.edit(row.id, { title: "A page, retitled" });
    await ok();
    expect(writes()).toEqual([]);
    expect(w.raindrop.bookmarks.size).toBe(0);
    expect(w.marfa.targetsOf(row.id, "in-collection")).toEqual([
      collectionRow(shared._id).id,
    ]);
  });

  it("is declined out of a collection the account can only view, and put back", async () => {
    const a = w.raindrop.collection("A");
    const shared = w.raindrop.collection("Shared", {
      access: { level: 1, draggable: false },
    });
    const one = w.raindrop.bookmark("One", {
      collection: { $id: shared._id },
    });
    const two = w.raindrop.bookmark("Two", {
      collection: { $id: shared._id },
    });
    await ok();
    const moved = bookmarkRow(one._id);
    w.marfa.removeEdge(edgeOf(moved.id, "in-collection"));
    w.marfa.drawEdge(moved.id, collectionRow(a._id).id, "in-collection");
    const unsorted = bookmarkRow(two._id);
    w.marfa.removeEdge(edgeOf(unsorted.id, "in-collection"));
    await ok();
    for (const row of [moved, unsorted]) {
      expect(problems()[`declined:${row.id}`]).toContain("can only view");
    }
    await ok();
    expect(writes()).toEqual([]);
    for (const row of [moved, unsorted]) {
      expect(w.marfa.targetsOf(row.id, "in-collection")).toEqual([
        collectionRow(shared._id).id,
      ]);
    }
  });
});

describe("a trash, purge and restore made in Marfa", () => {
  it("moves the bookmark to Raindrop's Trash with no DELETE, and it stays trashed", async () => {
    const a = w.raindrop.collection("A");
    const one = w.raindrop.bookmark("One", { collection: { $id: a._id } });
    await ok();
    w.marfa.trash(bookmarkRow(one._id).id);
    await ok();
    expect(writes()).toEqual([`PUT raindrop/${String(one._id)}`]);
    expect(w.raindrop.bookmarks.get(one._id)?.collection.$id).toBe(-99);
    await ok();
    expect(bookmarkRow(one._id).state).toBe("trashed");
    expect(bookmarkRow(one._id).properties["raindrop_collection"]).toBe(
      String(a._id),
    );
  });

  it("never sends DELETE for a bookmark already in Raindrop's Trash", async () => {
    const one = w.raindrop.bookmark("One");
    await ok();
    w.raindrop.toTrash(one._id);
    w.marfa.trash(bookmarkRow(one._id).id);
    await ok();
    expect(sent("DELETE", /^raindrop\//)).toHaveLength(0);
    expect(w.raindrop.bookmarks.has(one._id)).toBe(true);
  });

  it("leaves a purged bookmark in Raindrop's Trash unless purges are carried", async () => {
    // Raindrop's clock runs ahead of Marfa's here, and the purges came after.
    const before = { lastUpdate: "2026-01-01T00:00:00.000Z" };
    const one = w.raindrop.bookmark("One", before);
    const two = w.raindrop.bookmark("Two", before);
    await ok();
    w.marfa.trash(bookmarkRow(one._id).id);
    w.marfa.purgeById(bookmarkRow(one._id).id);
    await ok();
    expect(sent("DELETE", /^raindrop\//)).toHaveLength(0);
    expect(w.raindrop.bookmarks.get(one._id)?.collection.$id).toBe(-99);

    w.marfa.trash(bookmarkRow(two._id).id);
    w.marfa.purgeById(bookmarkRow(two._id).id);
    await ok({ raindrop_purge_deletes: true });
    // To Trash first, so the DELETE only ever reaches a bookmark there.
    expect(writes().slice(-2)).toEqual([
      `PUT raindrop/${String(two._id)}`,
      `DELETE raindrop/${String(two._id)}`,
    ]);
    expect(w.raindrop.bookmarks.has(two._id)).toBe(false);
  });

  describe("whose move to Trash got no answer", () => {
    const space = (id: number) => w.raindrop.bookmarks.get(id)?.collection.$id;
    const put = (id: number) => new RegExp(`^PUT raindrop/${String(id)}$`);
    const moves = (id: number): number =>
      sent("PUT", new RegExp(`^raindrop/${String(id)}$`)).length;
    const restore = (id: number): void => {
      w.raindrop.move(id, -1);
    };
    const lose = async (id: number, ...purge: true[]): Promise<string> => {
      const row = bookmarkRow(id).id;
      w.marfa.trash(row);
      if (purge.length > 0) w.marfa.purgeById(row);
      w.raindrop.lose(put(id));
      await ok();
      expect([space(id), moves(id)]).toEqual([-99, 1]);
      return row;
    };

    it.each([false, true])(
      "leaves it where someone restored it, and its row comes back (mapped onto another type: %s)",
      async (isMapped) => {
        if (isMapped) mapped("bookmark", "core.bookmark");
        const one = w.raindrop.bookmark("One");
        await ok();
        const row = await lose(one._id);
        restore(one._id);
        await ok();
        await ok();
        expect([space(one._id), moves(one._id)]).toEqual([-1, 1]);
        expect(w.marfa.byId(row).state).toBe("active");
      },
    );

    it("leaves it where someone restored it after its purge, and says so", async () => {
      const one = w.raindrop.bookmark("One");
      await ok();
      await lose(one._id, true);
      restore(one._id);
      await ok();
      expect(Object.values(problems()).join()).toContain("restored or changed");
      await ok();
      expect([space(one._id), moves(one._id)]).toEqual([-1, 1]);
    });

    it("moves nothing again where nobody restored it", async () => {
      const one = w.raindrop.bookmark("One");
      await ok();
      const row = await lose(one._id);
      await ok();
      await ok();
      expect([space(one._id), moves(one._id)]).toEqual([-99, 1]);
      expect(w.marfa.byId(row).state).toBe("trashed");
      expect(problems()).toEqual({});
    });
  });

  it("brings a bookmark out of Trash into the collection it was in", async () => {
    const a = w.raindrop.collection("A");
    const one = w.raindrop.bookmark("One", { collection: { $id: a._id } });
    await ok();
    const row = bookmarkRow(one._id);
    w.marfa.trash(row.id);
    await ok();
    w.marfa.restore(row.id);
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.collection.$id).toBe(a._id);
    expect(w.marfa.byId(row.id).state).toBe("active");
  });

  it("leaves in Raindrop a highlight that goes to the bin with its bookmark, and makes none on its restore", async () => {
    const one = w.raindrop.bookmark("One");
    const lit = w.raindrop.highlight(one._id, "Lit");
    await ok();
    const row = bookmarkRow(one._id);
    const { id } = rowOf(`highlight:${lit._id}`);
    const highlightWrites = () =>
      sent("PUT", /^raindrop\//).filter((each) =>
        JSON.stringify(each.body).includes("highlights"),
      );
    w.marfa.trash(row.id);
    await ok();
    await ok();
    expect(w.marfa.byId(id).state).toBe("trashed");
    w.marfa.restore(row.id);
    await ok();
    await ok();
    expect(w.marfa.byId(id).state).toBe("active");
    expect(highlightWrites()).toEqual([]);
    expect(problems()).toEqual({});
    // The witness: binned on its own, it is removed there.
    w.marfa.trash(id);
    await ok();
    expect(highlightWrites()).toHaveLength(1);
    expect(w.raindrop.bookmarks.get(one._id)?.highlights).toEqual([]);
  });

  it.each([
    ["failed", 503],
    ["Raindrop refused", 403],
  ])(
    "brings what Raindrop changed before a trash that %s once the row is restored",
    async (_, status) => {
      const one = w.raindrop.bookmark("One");
      const lit = w.raindrop.highlight(one._id, "Lit");
      await ok();
      const ids = [bookmarkRow(one._id).id, rowOf(`highlight:${lit._id}`).id];
      w.raindrop.edit(one._id, {
        title: "Theirs",
        tags: ["theirs"],
        important: true,
        highlights: [{ ...lit, note: "Theirs" }],
      });
      // The highlight goes on its own: one that goes with its bookmark stays.
      for (const id of ids.toReversed()) w.marfa.trash(id);
      w.raindrop.refuse(/^PUT raindrop\//, status, undefined, 2);
      await ok();
      for (const id of ids) w.marfa.restore(id);
      await ok();
      const [title, note] = ids.map((id) => w.marfa.byId(id).properties);
      expect([title?.["title"], note?.["note"]]).toEqual(["Theirs", "Theirs"]);
      expect(w.marfa.tags.get(ids[0] ?? "")).toEqual(["theirs", "favorite"]);
      expect(one.title).toBe("Theirs");
      expect(problems()).toEqual({});
    },
  );

  function mapped(kind: "bookmark" | "highlight", target: string): void {
    w.marfa.mapping.version += 1;
    w.marfa.mapping.kinds[kind] = {
      enabled: true,
      target_type: target,
      tier: "feed",
    };
    w.marfa.saveMapping();
  }

  const restoredUnsorted = (id: string): string | undefined =>
    problems()[`raindrop-restored-unsorted:${id}`];

  async function readingAndTwo() {
    mapped("bookmark", "core.bookmark");
    const reading = w.raindrop.collection("Reading");
    const two = w.raindrop.bookmark("Two", {
      collection: { $id: reading._id },
    });
    await ok();
    return { reading, two, id: bookmarkRow(two._id).id };
  }

  const collectionsOf = (id: string): string[] =>
    w.marfa.edges
      .filter((one) => one.from_id === id && one.edge_type === "in-collection")
      .map((one) => one.to_id);

  it("restores a mapped bookmark to the collection it was in", async () => {
    const { reading, two, id } = await readingAndTwo();
    w.marfa.trash(id);
    await ok();
    w.marfa.restore(id);
    await ok();
    expect(two.collection.$id).toBe(reading._id);
    await ok();
    expect(collectionsOf(id)).toEqual([collectionRow(reading._id).id]);
    expect(problems()).toEqual({});
  });

  it("restores a mapped bookmark whose trash lost its answer to the collection it was in", async () => {
    const { reading, two, id } = await readingAndTwo();
    w.raindrop.lose(/^PUT raindrop\//);
    w.marfa.trash(id);
    await run();
    expect(two.collection.$id).toBe(-99);
    w.marfa.restore(id);
    await ok();
    expect(two.collection.$id).toBe(reading._id);
  });

  it("restores a bookmark whose kind was mapped elsewhere, its rows rewritten, while it was in the bin", async () => {
    const reading = w.raindrop.collection("Reading");
    const two = w.raindrop.bookmark("Two", {
      collection: { $id: reading._id },
    });
    await ok();
    const { id } = bookmarkRow(two._id);
    w.marfa.trash(id);
    await ok();
    mapped("bookmark", "core.bookmark");
    w.marfa.mapping.rewrites = [
      {
        number: 1,
        version: w.marfa.mapping.version,
        kinds: ["bookmark"],
        requested_at: w.harness.clock.now().toISOString(),
      },
    ];
    await ok();
    expect(w.marfa.agreements.get(id)?.record).toHaveProperty("beforeTrash");
    w.marfa.restore(id);
    await ok();
    await ok();
    expect(two.collection.$id).toBe(reading._id);
  });

  it("puts a mapped bookmark in the collection a person chose while it was in the bin", async () => {
    const { reading, two, id } = await readingAndTwo();
    const later = w.raindrop.collection("Later");
    await ok();
    w.marfa.trash(id);
    await ok();
    w.marfa.drawEdge(id, collectionRow(later._id).id, "in-collection");
    w.marfa.restore(id);
    await ok();
    expect(two.collection.$id).toBe(later._id);
    expect(reading._id).not.toBe(later._id);
  });

  it("restores to Unsorted, and says so, where the collection is gone or was never kept", async () => {
    const { reading, two, id } = await readingAndTwo();
    const three = w.raindrop.bookmark("Three", {
      collection: { $id: w.raindrop.collection("Stays")._id },
    });
    await ok();
    const other = bookmarkRow(three._id).id;
    w.marfa.trash(id);
    w.marfa.trash(other);
    await ok();
    w.raindrop.collections.delete(reading._id);
    Reflect.deleteProperty(w.harness.agreement(other) ?? {}, "beforeTrash");
    w.marfa.restore(id);
    w.marfa.restore(other);
    await ok();
    expect([two.collection.$id, three.collection.$id]).toEqual([-1, -1]);
    expect(restoredUnsorted(id)).toContain(
      `no longer has the collection ${String(reading._id)}`,
    );
    expect(restoredUnsorted(other)).toContain("isn't known");
  });

  it.each([
    ["Raindrop still has it", false],
    ["Raindrop deleted it for good", true],
  ])(
    "keeps a bookmark out of the collection it was taken out of before its trash, where %s",
    async (_, deleted) => {
      const a = w.raindrop.collection("A");
      const one = w.raindrop.bookmark("One", { collection: { $id: a._id } });
      await ok();
      const { id } = bookmarkRow(one._id);
      w.marfa.removeEdge(edgeOf(id, "in-collection"));
      w.marfa.trash(id);
      await ok();
      if (deleted) w.raindrop.remove(one._id);
      w.marfa.restore(id);
      await ok();
      await ok();
      const [now] = [...w.raindrop.bookmarks.values()];
      expect(now?.collection.$id).toBe(-1);
      expect(collectionsOf(id)).toEqual([]);
      expect(restoredUnsorted(id)).toBeUndefined();
    },
  );

  it("makes a bookmark again after Raindrop deleted it for good", async () => {
    const a = w.raindrop.collection("A");
    const one = w.raindrop.bookmark("One", { collection: { $id: a._id } });
    await ok();
    const row = bookmarkRow(one._id);
    w.marfa.trash(row.id);
    await ok();
    w.raindrop.remove(one._id);
    w.marfa.restore(row.id);
    await ok();
    expect(w.raindrop.bookmarks.size).toBe(1);
    const [made] = [...w.raindrop.bookmarks.values()];
    expect(made?._id).not.toBe(one._id);
    expect(made?.collection.$id).toBe(a._id);
    expect(w.marfa.byId(row.id).properties["raindrop_id"]).toBe(
      String(made?._id),
    );
  });

  it("makes a bookmark again with its tags and favorite, and removes none in Marfa", async () => {
    const one = w.raindrop.bookmark("One", {
      tags: ["a", "b"],
      important: true,
    });
    await ok();
    const row = bookmarkRow(one._id);
    w.marfa.trash(row.id);
    await ok();
    w.raindrop.remove(one._id);
    w.marfa.restore(row.id);
    await ok();
    const create = sent("POST", "raindrop")[0]?.body as Record<string, unknown>;
    expect(create["tags"]).toEqual(["a", "b"]);
    expect(create["important"]).toBe(true);
    const [made] = [...w.raindrop.bookmarks.values()];
    expect(made?.tags).toEqual(["a", "b"]);
    expect(made?.important).toBe(true);
    await ok();
    expect([...(w.marfa.tags.get(row.id) ?? [])].sort()).toEqual([
      "a",
      "b",
      "favorite",
    ]);
    expect(made?.tags).toEqual(["a", "b"]);
  });
});

describe("a large batch of deletes", () => {
  it("is held until the owner confirms it, then sent", async () => {
    const all = Array.from({ length: 24 }, (_, at) =>
      w.raindrop.bookmark(`B ${String(at)}`),
    );
    await ok();
    for (const one of all) w.marfa.trash(bookmarkRow(one._id).id);
    expect(await run()).not.toBe(0);
    expect(sent("DELETE", /^raindrop\//)).toHaveLength(0);
    const value = confirmation();
    expect(value).toMatch(/^24:/);
    await ok({ raindrop_confirm_deletes: value });
    expect(sent("PUT", /^raindrop\//)).toHaveLength(24);
    expect(
      all.every(
        (one) => w.raindrop.bookmarks.get(one._id)?.collection.$id === -99,
      ),
    ).toBe(true);
  });

  it("names the operation, so a confirmation of trashes releases no purges", async () => {
    const all = Array.from({ length: 24 }, (_, at) =>
      w.raindrop.bookmark(`B ${String(at)}`),
    );
    await ok();
    for (const one of all) {
      w.marfa.trash(bookmarkRow(one._id).id);
      w.marfa.purgeById(bookmarkRow(one._id).id);
    }
    expect(await run()).not.toBe(0);
    expect(problems()["deletes-held"]).toContain("24 by trash");
    const trashes = confirmation();
    // The same purges, now deleting for good, are another batch.
    expect(
      await run({
        raindrop_confirm_deletes: trashes,
        raindrop_purge_deletes: true,
      }),
    ).not.toBe(0);
    expect(writes()).toEqual([]);
    expect(problems()["deletes-held"]).toContain("24 by purge");
    const purges = confirmation();
    expect(purges).not.toBe(trashes);
    await ok({
      raindrop_confirm_deletes: purges,
      raindrop_purge_deletes: true,
    });
    expect(sent("DELETE", /^raindrop\//)).toHaveLength(24);
  });
});

describe.each(["trash", "purge"] as const)(
  "a collection deleted in Marfa with its bookmarks by a %s",
  (act) => {
    const inTrash = (id: number): boolean =>
      w.raindrop.bookmarks.get(id)?.collection.$id === -99;
    const remove = (id: string): void => {
      w.marfa.trash(id);
      if (act === "purge") w.marfa.purgeById(id);
      // What Raindrop changes from here on is later than that.
      w.raindrop.setClock("2026-09-25T12:00:00.000Z");
    };
    beforeEach(() => {
      w.raindrop.setClock("2026-09-01T00:00:00.000Z");
    });

    it.each(["bookmark", "collection"])(
      "takes them all to Trash though Raindrop was down for one of them (%s first)",
      async (first) => {
        const reading = w.raindrop.collection("Reading");
        const inReading = {
          collection: { $id: reading._id },
          collectionId: reading._id,
        };
        const one = w.raindrop.bookmark("One", inReading);
        const two = w.raindrop.bookmark("Two", inReading);
        const other = w.raindrop.bookmark("Other");
        await ok();
        const rows = [bookmarkRow(one._id), bookmarkRow(two._id)];
        const top = collectionRow(reading._id);
        for (const { id } of first === "bookmark"
          ? [...rows, top]
          : [top, ...rows])
          remove(id);
        w.raindrop.refuse(new RegExp(`^PUT raindrop/${String(one._id)}$`), 503);
        await ok();
        await ok();
        expect([one, two].map(({ _id }) => inTrash(_id))).toEqual([true, true]);
        expect(w.raindrop.collections.has(reading._id)).toBe(false);
        expect(inTrash(other._id)).toBe(false);
        await ok();
        const said = Object.keys(problems());
        expect(said.filter((key) => key !== "remembered")).toEqual([]);
      },
    );

    it("goes itself where Raindrop refused one of theirs", async () => {
      const reading = w.raindrop.collection("Reading");
      const one = w.raindrop.bookmark("One", {
        collection: { $id: reading._id },
        collectionId: reading._id,
      });
      await ok();
      const top = collectionRow(reading._id).id;
      remove(bookmarkRow(one._id).id);
      remove(top);
      w.raindrop.refuse(
        new RegExp(`^PUT raindrop/${String(one._id)}$`),
        400,
        undefined,
        10,
      );
      await ok();
      expect(w.raindrop.collections.has(reading._id)).toBe(false);
      expect(Object.keys(problems()).join()).toContain("change-refused:");
    });
  },
);

it("removes a highlight only once its bookmark's move to Trash was answered", async () => {
  const one = w.raindrop.bookmark("One");
  const lit = w.raindrop.highlight(one._id, "Lit");
  await ok();
  const move = new RegExp(`^PUT raindrop/${String(one._id)}$`);
  const { id } = rowOf(`highlight:${lit._id}`);
  w.raindrop.refuse(move, 503);
  w.marfa.trash(id);
  await ok();
  w.raindrop.refuse(move, 503);
  w.marfa.trash(bookmarkRow(one._id).id);
  await ok();
  expect(problems()[`unreachable:${id}`]).toContain("waits until Raindrop");
  await ok();
  await ok();
  expect(w.raindrop.bookmarks.get(one._id)?.collection.$id).toBe(-99);
  expect(w.raindrop.bookmarks.get(one._id)?.highlights).toEqual([]);
  expect(problems()).toEqual({});
});

describe("a bookmark whose move to Trash got no answer", () => {
  let one: StubBookmark;
  let row: string;
  const moves = (): RegExp => new RegExp(`^PUT raindrop/${String(one._id)}$`);
  const lit = (text: string): Row => {
    const made = person(highlightType, { text });
    w.marfa.drawEdge(made.id, row, "excerpt-of");
    return made;
  };
  const texts = (): string[] =>
    (w.raindrop.bookmarks.get(one._id)?.highlights ?? []).map(
      (each) => each.text,
    );
  const ends = (space: number, state: string): void => {
    expect(w.raindrop.bookmarks.get(one._id)?.collection.$id).toBe(space);
    expect(w.marfa.byId(row).state).toBe(state);
  };

  beforeEach(async () => {
    one = w.raindrop.bookmark("One");
    await ok();
    row = bookmarkRow(one._id).id;
  });

  it.each([1, 2])(
    "still goes to Trash with %s of its highlights just made in Marfa",
    async (count) => {
      const passages = ["First", "Second"].slice(0, count);
      const made = passages.map(lit);
      const states = () => made.map(({ id }) => w.marfa.byId(id).state);
      w.marfa.trash(row);
      w.raindrop.refuse(moves(), 503, undefined, 1 + count);
      await ok();
      expect(texts()).toEqual([]);
      await ok();
      await ok();
      await ok();
      ends(-99, "trashed");
      expect(texts()).toEqual([]);
      expect(states()).toEqual(made.map(() => "trashed"));
      w.marfa.restore(row);
      await ok();
      ends(-1, "active");
      expect(states()).toEqual(made.map(() => "active"));
      expect(texts()).toEqual(passages);
    },
  );

  it("keeps no highlight as sent that was made after the first try", async () => {
    w.marfa.trash(row);
    w.raindrop.refuse(moves(), 503, undefined, 3);
    await ok();
    const { id } = lit("First");
    const waits = (): unknown[] =>
      ((w.marfa.connectorState?.["outbound"] ?? []) as OutboundRecord[]).map(
        ({ change }) => change.item.id,
      );
    for (let run = 0; run < 2; run += 1) {
      await ok();
      expect(waits()).toEqual([row]);
      expect(problems()).toHaveProperty(`unreachable:${id}`);
    }
    expect(texts()).toEqual([]);
    await ok();
    ends(-99, "trashed");
    await ok();
    expect(waits()).toEqual([]);
    expect(w.marfa.byId(id).state).toBe("active");
  });

  it("still goes to Trash with a highlight restored in Marfa", async () => {
    const first = w.raindrop.highlight(one._id, "First");
    await ok();
    const { id } = rowOf(`highlight:${first._id}`);
    w.marfa.trash(id);
    await ok();
    expect(texts()).toEqual([]);
    w.marfa.restore(id);
    w.marfa.trash(row);
    w.raindrop.refuse(moves(), 503, undefined, 2);
    await ok();
    expect(texts()).toEqual([]);
    await ok();
    await ok();
    await ok();
    ends(-99, "trashed");
  });

  it("still goes to Trash where a highlight that may have been made is binned too", async () => {
    const { id } = lit("First");
    w.raindrop.lose(moves());
    await ok();
    expect(texts()).toEqual(["First"]);
    w.marfa.trash(id);
    w.marfa.trash(row);
    w.raindrop.refuse(moves(), 503, undefined, 2);
    await ok();
    expect(texts()).toEqual(["First"]);
    await ok();
    await ok();
    await ok();
    ends(-99, "trashed");
    expect(texts()).toEqual(["First"]);
  });

  it("brings its row back where somebody took it out of Trash, and then takes the highlight", async () => {
    w.marfa.trash(row);
    w.raindrop.lose(moves());
    await ok();
    ends(-99, "trashed");
    w.raindrop.move(one._id, -1);
    lit("First");
    await ok();
    await ok();
    await ok();
    ends(-1, "active");
    expect(texts()).toEqual(["First"]);
  });
});

it("reads on as usual while a purge stands that Raindrop refused after giving no answer", async () => {
  const one = w.raindrop.bookmark("One");
  const two = w.raindrop.bookmark("Two");
  await ok();
  const { id } = bookmarkRow(one._id);
  w.marfa.trash(id);
  w.marfa.purgeById(id);
  w.raindrop.refuse(new RegExp(`^PUT raindrop/${String(one._id)}$`), 503);
  await ok();
  w.raindrop.refuse(
    new RegExp(`^PUT raindrop/${String(one._id)}$`),
    400,
    undefined,
    10,
  );
  await ok();
  const reads = async (): Promise<number> => {
    const before = w.raindrop.pages().length;
    await ok();
    return w.raindrop.pages().length - before;
  };
  w.raindrop.edit(two._id, { title: "Two, edited" });
  expect(await reads()).toBeGreaterThan(0);
  expect(await reads()).toBe(0);
});

describe("a collection and its 300 bookmarks purged at once", () => {
  it("reach Trash whole, though the vendor stops partway and the rest is confirmed again", async () => {
    w.raindrop.setClock("2026-09-01T00:00:00.000Z");
    const reading = w.raindrop.collection("Reading");
    const all = Array.from({ length: 300 }, (_, at) =>
      w.raindrop.bookmark(`B ${String(at)}`, {
        note: "n".repeat(3_000),
        collection: { $id: reading._id },
        collectionId: reading._id,
      }),
    );
    await ok();
    const rows = [
      collectionRow(reading._id),
      ...all.map((one) => bookmarkRow(one._id)),
    ];
    for (const { id } of rows) {
      w.marfa.trash(id);
      w.marfa.purgeById(id);
    }
    // What Raindrop changes from here on is later than the purges.
    w.raindrop.setClock("2026-09-25T12:00:00.000Z");
    expect(await run()).not.toBe(0);
    const value = confirmation();
    expect(value).toMatch(/^301:/);
    for (const one of all.slice(100))
      w.raindrop.refuse(new RegExp(`^PUT raindrop/${String(one._id)}$`), 503);
    await ok({ raindrop_confirm_deletes: value });
    expect(problems()["purges-unsent"]).toContain("wait for a later run");
    expect(w.harness.kept()["loggedPurges"]).toBeDefined();
    expect(await run()).not.toBe(0);
    const rest = confirmation();
    expect(rest).toMatch(/^200:/);
    // Raindrop answers the rest, so one run sends all of them.
    w.raindrop.recover();
    await ok({ raindrop_confirm_deletes: rest });
    // Deleting the collection moved each to Unsorted, so each reads as changed
    // since its purge, and its row is made again before the purge is sent.
    expect(bookmarkRow(all[299]?._id ?? 0).id).not.toBe(rows[300]?.id);
    expect(
      all.filter(
        (one) => w.raindrop.bookmarks.get(one._id)?.collection.$id !== -99,
      ),
    ).toEqual([]);
    expect(w.harness.kept()["loggedPurges"]).toBeUndefined();
  });
});

describe("a run started by a change in Marfa", () => {
  it("reads only the rows it carried", async () => {
    const one = w.raindrop.bookmark("One");
    w.raindrop.bookmark("Two");
    const exit = w.begin({}, ["--every", "1h", "--look-every", "5s"]);
    await w.harness.clock.sleeping(5000);
    const runs = w.marfa.runs.length;
    const from = w.raindrop.requests.length;
    w.marfa.edit(bookmarkRow(one._id).id, { title: "One, renamed" });
    await w.harness.clock.wake(5000);
    await vi.waitFor(() => {
      expect(w.marfa.runs.at(runs)?.outcome).toBeDefined();
    }, 10_000);
    expect(w.harness.lastRun()).toMatchObject({ outcome: "succeeded" });
    w.harness.stop();
    expect(await exit).toBe(0);
    const paths = w.raindrop.requests.slice(from).map((one) => one.path);
    expect(paths).toContain(`raindrop/${String(one._id)}`);
    expect(paths.filter((path) => path.startsWith("raindrops/"))).toEqual([]);
    expect(paths).not.toContain("collections");
    expect(w.raindrop.bookmarks.get(one._id)?.title).toBe("One, renamed");
  });
});

describe("a collection", () => {
  it("made, renamed and moved in Marfa is so in Raindrop", async () => {
    const top = w.raindrop.collection("Top");
    await ok();
    const row = person(collectionType, { title: "Nested" });
    w.marfa.drawEdge(collectionRow(top._id).id, row.id, "parent-of");
    await ok();
    const made = [...w.raindrop.collections.values()].find(
      (one) => one.title === "Nested",
    );
    expect(made?.parent).toEqual({ $id: top._id });
    expect(w.marfa.byId(row.id).properties["collection_id"]).toBe(
      String(made?._id),
    );
    w.marfa.edit(row.id, { title: "Renamed" });
    await ok();
    expect(made?.title).toBe("Renamed");
    w.marfa.removeEdge(edgeOf(collectionRow(top._id).id, "parent-of"));
    await ok();
    expect(made?.parent).toBeNull();
  });

  it("the account does not own is declined", async () => {
    const theirs = w.raindrop.collection("Theirs", {
      access: { level: 3, draggable: true },
    });
    await ok();
    expect(collectionRow(theirs._id).read_only_reason).toBe(
      "The account doesn't own this collection in Raindrop.",
    );
    w.marfa.edit(collectionRow(theirs._id).id, { title: "Mine" });
    await ok();
    expect(writes()).toEqual([]);
    expect(collectionRow(theirs._id).properties["title"]).toBe("Theirs");
  });

  it("Raindrop does not let the account move is declined and put back under its parent", async () => {
    const top = w.raindrop.collection("Top");
    const other = w.raindrop.collection("Other");
    const theirs = w.raindrop.collection("Theirs", {
      parent: { $id: top._id },
      access: { level: 3, draggable: false },
    });
    await ok();
    const row = collectionRow(theirs._id);
    w.marfa.removeEdge(edgeOf(collectionRow(top._id).id, "parent-of"));
    w.marfa.drawEdge(collectionRow(other._id).id, row.id, "parent-of");
    await ok();
    expect(problems()[`declined:${row.id}`]).toContain("move it");
    await ok();
    expect(writes()).toEqual([]);
    expect(
      w.marfa.edges
        .filter((one) => one.edge_type === "parent-of" && one.to_id === row.id)
        .map((one) => one.from_id),
    ).toEqual([collectionRow(top._id).id]);
  });

  it("in a collection the account can only view stays trashed in Marfa when its trash is declined", async () => {
    const shared = w.raindrop.collection("Shared", {
      access: { level: 1, draggable: false },
    });
    const one = w.raindrop.bookmark("One", {
      collection: { $id: shared._id },
    });
    await ok();
    w.marfa.trash(bookmarkRow(one._id).id);
    await ok();
    expect(problems()[`declined:${bookmarkRow(one._id).id}`]).toContain(
      "can only view",
    );
    await ok();
    expect(writes()).toEqual([]);
    expect(bookmarkRow(one._id).state).toBe("trashed");
  });

  it("trashed in Marfa is deleted with those nested in it, its bookmarks left in Unsorted", async () => {
    const top = w.raindrop.collection("Top");
    const child = w.raindrop.collection("Child", {
      parent: { $id: top._id },
    });
    const one = w.raindrop.bookmark("One", { collection: { $id: top._id } });
    const two = w.raindrop.bookmark("Two", { collection: { $id: child._id } });
    await ok();
    w.marfa.trash(collectionRow(top._id).id);
    await ok();
    expect(w.raindrop.collections.size).toBe(0);
    expect(w.raindrop.bookmarks.get(one._id)?.collection.$id).toBe(-1);
    expect(w.raindrop.bookmarks.get(two._id)?.collection.$id).toBe(-1);
    expect(writes()).toEqual([
      `PUT raindrops/${String(top._id)}`,
      `PUT raindrops/${String(child._id)}`,
      `DELETE collection/${String(top._id)}`,
    ]);
    await ok();
    expect(bookmarkRow(one._id).state).toBe("active");
    expect(w.marfa.targetsOf(bookmarkRow(one._id).id, "in-collection")).toEqual(
      [],
    );
    expect(bookmarkRow(one._id).properties["raindrop_collection"]).toBe(
      undefined,
    );
  });

  it("is not deleted while a bookmark is left in it", async () => {
    const top = w.raindrop.collection("Top");
    const one = w.raindrop.bookmark("One", { collection: { $id: top._id } });
    await ok();
    w.raindrop.stuck.add(one._id);
    w.marfa.trash(collectionRow(top._id).id);
    await run();
    expect(sent("DELETE", /^collection\//)).toHaveLength(0);
    expect(w.raindrop.collections.has(top._id)).toBe(true);
    expect(JSON.stringify(problems())).toContain("still holds some");
  });

  it("restored after Raindrop deleted it is made again under its parent", async () => {
    const top = w.raindrop.collection("Top");
    const child = w.raindrop.collection("Child", {
      parent: { $id: top._id },
    });
    await ok();
    const row = collectionRow(child._id);
    w.raindrop.removeCollection(child._id);
    await ok();
    expect(w.marfa.byId(row.id).state).toBe("archived");
    w.marfa.trash(row.id);
    await ok();
    w.marfa.restore(row.id);
    await ok();
    const made = [...w.raindrop.collections.values()].find(
      (one) => one.title === "Child",
    );
    expect(made?.parent).toEqual({ $id: top._id });
    expect(w.marfa.byId(row.id).properties["collection_id"]).toBe(
      String(made?._id),
    );
  });

  it("restored with its parent is made again under the parent's new collection", async () => {
    const top = w.raindrop.collection("Top");
    const child = w.raindrop.collection("Child", {
      parent: { $id: top._id },
    });
    await ok();
    const topRow = collectionRow(top._id);
    const childRow = collectionRow(child._id);
    w.marfa.trash(topRow.id);
    await ok();
    expect(w.raindrop.collections.size).toBe(0);
    expect(w.marfa.byId(childRow.id).trashed_by_cascade).toBe(true);
    w.marfa.restore(topRow.id);
    await ok();
    const madeTop = [...w.raindrop.collections.values()].find(
      (one) => one.title === "Top",
    );
    const madeChild = [...w.raindrop.collections.values()].find(
      (one) => one.title === "Child",
    );
    expect(madeTop?._id).not.toBe(top._id);
    expect(madeChild?._id).not.toBe(child._id);
    expect(madeChild?.parent).toEqual({ $id: madeTop?._id });
    expect(w.marfa.byId(childRow.id).properties["collection_id"]).toBe(
      String(madeChild?._id),
    );
    expect(w.marfa.byId(childRow.id).state).toBe("active");
  });

  describe("put in the bin and restored", () => {
    const restoredKey = (id: string): string =>
      `raindrop-collection-restored:${id}`;
    const spaceNow = (one: { _id: number }): number | undefined =>
      w.raindrop.bookmarks.get(one._id)?.collection.$id;
    const placeInMarfa = (one: { _id: number }): string[] =>
      w.marfa.targetsOf(bookmarkRow(one._id).id, "in-collection");
    const called = (title: string): number => {
      const found = [...w.raindrop.collections.values()].filter(
        (one) => one.title === title,
      );
      expect(found).toHaveLength(1);
      return found[0]?._id ?? 0;
    };
    const many = (count: number, space: number) =>
      Array.from({ length: count }, (_, at) =>
        w.raindrop.bookmark(`In ${String(space)}: ${String(at)}`, {
          collection: { $id: space },
        }),
      );
    async function nested() {
      const top = w.raindrop.collection("Top");
      const child = w.raindrop.collection("Child", {
        parent: { $id: top._id },
      });
      const inTop = many(3, top._id);
      const inChild = many(2, child._id);
      const loose = w.raindrop.bookmark("Loose");
      await ok();
      const [topId, childId] = [top, child].map(
        (one) => collectionRow(one._id).id,
      ) as [string, string];
      const isWhole = (): void => {
        expect(inTop.map(spaceNow)).toEqual(inTop.map(() => called("Top")));
        expect(inChild.map(spaceNow)).toEqual(
          inChild.map(() => called("Child")),
        );
        expect(inTop.map(placeInMarfa)).toEqual(inTop.map(() => [topId]));
        expect(inChild.map(placeInMarfa)).toEqual(inChild.map(() => [childId]));
        expect(spaceNow(loose)).toBe(-1);
        expect(problems()).toEqual({});
      };
      return { top, child, topId, childId, inTop, inChild, isWhole };
    }

    it.each([0, 3])(
      "holds the bookmarks it held, and so do those nested in it, after %i runs in between",
      async (runs) => {
        const { topId, isWhole } = await nested();
        w.marfa.trash(topId);
        await ok();
        expect(w.raindrop.collections.size).toBe(0);
        for (let left = runs; left > 0; left -= 1) await ok();
        w.marfa.restore(topId);
        await ok();
        await ok();
        isWhole();
        const count = writes().length;
        await ok();
        expect(writes()).toHaveLength(count);
      },
    );

    it("leaves a bookmark filed elsewhere since, in Raindrop or in Marfa, and counts those deleted since", async () => {
      const top = w.raindrop.collection("Top");
      const other = w.raindrop.collection("Other");
      const all = many(120, top._id);
      const [inRaindrop, inMarfa, unsent, trashed, gone] = all as [
        StubBookmark,
        StubBookmark,
        StubBookmark,
        StubBookmark,
        StubBookmark,
      ];
      await ok();
      const { id } = collectionRow(top._id);
      const otherRow = collectionRow(other._id).id;
      w.marfa.trash(id);
      await ok();
      await ok();
      w.raindrop.move(inRaindrop._id, other._id);
      w.raindrop.toTrash(trashed._id);
      w.raindrop.remove(gone._id);
      w.marfa.drawEdge(bookmarkRow(inMarfa._id).id, otherRow, "in-collection");
      await ok();
      w.marfa.restore(id);
      w.marfa.drawEdge(bookmarkRow(unsent._id).id, otherRow, "in-collection");
      await ok();
      expect(problems()[restoredKey(id)]).toContain(
        "without 2 of the 120 bookmarks it held: 2 deleted or archived since",
      );
      await ok();
      for (const one of [inRaindrop, inMarfa, unsent]) {
        expect(spaceNow(one)).toBe(other._id);
        expect(placeInMarfa(one)).toEqual([otherRow]);
      }
      expect(spaceNow(trashed)).toBe(-99);
      const rest = all.slice(5);
      expect(new Set(rest.map(spaceNow))).toEqual(new Set([called("Top")]));
      expect(rest.map(placeInMarfa)).toEqual(rest.map(() => [id]));
      expect(problems()).toEqual({});
    });

    it.each([
      ["sent again", false],
      ["overtaken by the restore", true],
    ])(
      "holds them where its trash stopped before the delete and is %s",
      async (_, overtaken) => {
        const { top, topId, isWhole } = await nested();
        w.marfa.trash(topId);
        w.raindrop.refuse(/^DELETE collection\//, 503);
        await run();
        expect(w.raindrop.collections.has(top._id)).toBe(true);
        expect(w.raindrop.writes().slice(0, 2)).toEqual([
          expect.stringMatching(/^PUT raindrops/),
          expect.stringMatching(/^PUT raindrops/),
        ]);
        if (!overtaken) {
          await ok();
          expect(w.raindrop.collections.size).toBe(0);
        }
        w.marfa.restore(topId);
        await ok();
        await ok();
        isWhole();
        expect(w.raindrop.collections.has(top._id)).toBe(overtaken);
      },
    );

    it("adds to what each kept a bookmark put in it, or moved from one to another, before its trash is sent again", async () => {
      const { top, child, topId, inTop, inChild } = await nested();
      w.marfa.trash(topId);
      w.raindrop.refuse(/^DELETE collection\//, 503);
      await run();
      const [lateTop] = many(1, top._id) as [StubBookmark];
      const [lateChild] = many(1, child._id) as [StubBookmark];
      const [toChild] = inTop as [StubBookmark];
      const [toTop] = inChild as [StubBookmark];
      w.raindrop.move(toChild._id, child._id);
      w.raindrop.move(toTop._id, top._id);
      await ok();
      w.marfa.restore(topId);
      await ok();
      await ok();
      for (const one of [lateTop, toTop, ...inTop.slice(1)])
        expect(spaceNow(one)).toBe(called("Top"));
      for (const one of [lateChild, toChild, ...inChild.slice(1)])
        expect(spaceNow(one)).toBe(called("Child"));
      expect(problems()).toEqual({});
    });

    it.each([
      ["once", 0],
      ["again after Raindrop failed it", 1],
    ])(
      "leaves out a bookmark taken out of it in Marfa just before, sent %s, and takes in one put there",
      async (_, failures) => {
        const top = w.raindrop.collection("Top");
        const [stays, leaves] = many(2, top._id) as [
          StubBookmark,
          StubBookmark,
        ];
        const [comes] = many(1, -1) as [StubBookmark];
        await ok();
        const { id } = collectionRow(top._id);
        w.marfa.removeEdge(edgeOf(bookmarkRow(leaves._id).id, "in-collection"));
        w.marfa.drawEdge(bookmarkRow(comes._id).id, id, "in-collection");
        w.marfa.trash(id);
        // Read again in the same run.
        for (const one of [leaves, comes])
          w.raindrop.edit(one._id, { note: "Changed" });
        if (failures > 0) {
          w.raindrop.refuse(
            new RegExp(`^PUT raindrop/${String(leaves._id)}$`),
            503,
            undefined,
            failures,
          );
          await run();
          expect(w.raindrop.collections.has(top._id)).toBe(true);
        }
        await ok();
        expect(w.raindrop.collections.has(top._id)).toBe(false);
        w.marfa.restore(id);
        await ok();
        expect([stays, leaves, comes].map(spaceNow)).toEqual([
          called("Top"),
          -1,
          called("Top"),
        ]);
        expect(problems()).toEqual({});
      },
    );

    it.each([false, true])(
      "gives a bookmark to the collection it was in last, restored later: %s",
      async (isLater) => {
        const [first, second] = ["First", "Second"].map((title) =>
          w.raindrop.collection(title),
        ) as [StubCollection, StubCollection];
        const [one] = many(1, first._id) as [StubBookmark];
        await ok();
        const [firstId, secondId] = [first, second].map(
          ({ _id }) => collectionRow(_id).id,
        ) as [string, string];
        w.marfa.trash(firstId);
        await ok();
        w.raindrop.move(one._id, second._id);
        await ok();
        w.marfa.trash(secondId);
        await ok();
        w.marfa.restore(firstId);
        if (isLater) {
          await ok();
          expect(spaceNow(one)).toBe(-1);
        }
        w.marfa.restore(secondId);
        await ok();
        expect(spaceNow(one)).toBe(called("Second"));
        expect(problems()).toEqual({});
      },
    );

    it("leaves in Raindrop a nested one that isn't in the bin", async () => {
      const { child, topId, childId, inChild } = await nested();
      w.marfa.trash(childId);
      w.marfa.trash(topId);
      w.marfa.restore(childId);
      await ok();
      await ok();
      expect([...w.raindrop.collections.values()]).toEqual([
        expect.objectContaining({ _id: child._id, parent: null }),
      ]);
      expect(inChild.map(spaceNow)).toEqual(inChild.map(() => child._id));
      expect(w.marfa.byId(childId).state).toBe("active");
    });

    it.each([
      ["put in the bin", false],
      ["restored after that", true],
    ])(
      "takes no bookmark made in it that Raindrop failed to make before it was %s, and holds it once restored",
      async (_, isRestored) => {
        const top = w.raindrop.collection("Top");
        await ok();
        const { id } = collectionRow(top._id);
        const row = person(bookmarkType, { url: "https://example.org/a" });
        w.marfa.drawEdge(row.id, id, "in-collection");
        w.marfa.trash(id);
        w.raindrop.refuse(/^POST raindrop$/, 503);
        await run();
        expect(w.raindrop.collections.size).toBe(0);
        if (!isRestored) {
          await ok();
          expect(sent("POST", "raindrop").at(-1)?.body).toMatchObject({
            collection: { $id: -1 },
          });
        }
        w.marfa.restore(id);
        await ok();
        await ok();
        expect(w.raindrop.bookmarks.size).toBe(1);
        const [made] = [...w.raindrop.bookmarks.values()];
        expect(made?.collection.$id).toBe(called("Top"));
        expect(w.marfa.targetsOf(row.id, "in-collection")).toEqual([id]);
        expect(problems()).toEqual({});
      },
    );

    it.each([
      ["made in it", "before the next run", 0],
      ["made in it", "after it", 1],
      ["made in Unsorted meanwhile", "before the next run", 0],
      ["made in Unsorted meanwhile", "after it", 1],
    ])(
      "holds a bookmark %s whose create lost its answer, once restored %s",
      async (where, _, runs) => {
        const top = w.raindrop.collection("Top");
        await ok();
        const { id } = collectionRow(top._id);
        const row = person(bookmarkType, { url: "https://example.org/a" });
        w.marfa.drawEdge(row.id, id, "in-collection");
        w.marfa.trash(id);
        if (where !== "made in it") {
          w.raindrop.refuse(/^POST raindrop$/, 503);
          await run();
        }
        w.raindrop.lose(/^POST raindrop$/);
        await run();
        expect(w.raindrop.bookmarks.size).toBe(1);
        for (let left = runs; left > 0; left -= 1) await ok();
        w.marfa.restore(id);
        await ok();
        await ok();
        expect(w.raindrop.bookmarks.size).toBe(1);
        const [made] = [...w.raindrop.bookmarks.values()];
        expect(made?.collection.$id).toBe(called("Top"));
        expect(w.marfa.targetsOf(row.id, "in-collection")).toEqual([id]);
        expect(problems()).toEqual({});
      },
    );

    it.each<[string, (id: number) => void, Record<string, unknown>]>([
      [
        "renames it",
        (id) => {
          w.raindrop.edit(id, { title: "Renamed" });
        },
        { title: "Renamed" },
      ],
      [
        "adds a note to it",
        (id) => {
          w.raindrop.edit(id, { note: "Theirs" });
        },
        { notes: "Theirs" },
      ],
      [
        "saves its address again",
        () => {
          w.raindrop.bookmark("A page", { link: "https://example.org/a" });
        },
        {},
      ],
    ])(
      "keeps one bookmark whose create lost its answer where the owner %s in Raindrop while it waits",
      async (_, acts, properties) => {
        const top = w.raindrop.collection("Top");
        await ok();
        const { id } = collectionRow(top._id);
        const row = person(bookmarkType, {
          url: "https://example.org/a",
          title: "A page",
          notes: "Mine",
        });
        w.marfa.drawEdge(row.id, id, "in-collection");
        w.marfa.trash(id);
        w.raindrop.lose(/^POST raindrop$/);
        await run();
        const [made] = [...w.raindrop.bookmarks.keys()];
        w.marfa.restore(id);
        await run();
        acts(made ?? 0);
        const held = w.raindrop.bookmarks.size;
        await ok();
        await ok();
        expect(w.raindrop.bookmarks.size).toBe(held);
        expect(w.marfa.byId(row.id).properties).toMatchObject({
          raindrop_id: String(made),
          ...properties,
        });
        expect(problems()).toEqual({});
      },
    );

    it("leaves a bookmark where the owner filed it in Raindrop though the collection isn't made again", async () => {
      const top = w.raindrop.collection("Top");
      const other = w.raindrop.collection("Other");
      await ok();
      const { id } = collectionRow(top._id);
      const row = person(bookmarkType, { url: "https://example.org/a" });
      w.marfa.drawEdge(row.id, id, "in-collection");
      w.marfa.trash(id);
      w.raindrop.lose(/^POST raindrop$/);
      await run();
      const [made] = [...w.raindrop.bookmarks.keys()];
      w.raindrop.move(made ?? 0, other._id);
      w.marfa.restore(id);
      w.raindrop.refuse(/^POST collection$/, 403, undefined, 100);
      await run();
      await run();
      expect(w.raindrop.bookmarks.get(made ?? 0)?.collection.$id).toBe(
        other._id,
      );
      expect(w.marfa.targetsOf(row.id, "in-collection")).toEqual([
        collectionRow(other._id).id,
      ]);
      expect(problems()).not.toHaveProperty(`unreachable:${row.id}`);
    });

    it.each([429, 503])(
      "holds a nested one whose create Raindrop answered with %s before it went to the bin",
      async (status) => {
        const top = w.raindrop.collection("Top");
        w.raindrop.collection("Stays");
        await ok();
        const { id } = collectionRow(top._id);
        const child = person(collectionType, { title: "Child" });
        w.marfa.drawEdge(id, child.id, "parent-of");
        w.raindrop.refuse(/^POST collection$/, status);
        await run();
        w.harness.clock.advance(120_000);
        w.marfa.trash(id);
        await ok();
        w.marfa.restore(id);
        await ok();
        await ok();
        const made = [...w.raindrop.collections.values()].find(
          ({ title }) => title === "Child",
        );
        expect(made?.parent?.$id).toBe(called("Top"));
        expect(problems()).toEqual({});
      },
    );

    it.each([
      [
        "its create lost its answer",
        () => {
          w.raindrop.lose(/^POST collection$/);
        },
      ],
      [
        "Raindrop failed while they were put back",
        () => {
          w.raindrop.refuse(/^PUT raindrops\/-1$/, 503);
        },
      ],
      [
        "the answer to putting them back was lost",
        () => {
          w.raindrop.lose(/^PUT raindrops\/-1$/);
        },
      ],
    ])("is made once and holds them where %s", async (_, breaks) => {
      const { topId, isWhole } = await nested();
      w.marfa.trash(topId);
      await ok();
      w.marfa.restore(topId);
      breaks();
      await run();
      await ok();
      await ok();
      isWhole();
    });

    // The first refill is the parent's, the second the nested one's.
    const failsAt = (nth: number): void => {
      let seen = 0;
      w.raindrop.beforeRequest = (method, path) => {
        if (method !== "PUT" || path !== "raindrops/-1") return;
        seen += 1;
        if (seen === nth) w.raindrop.refuse(/^PUT raindrops\/-1$/, 503);
      };
    };

    it("holds all of a nested one's after Raindrop failed halfway through them", async () => {
      const { child, topId, childId, isWhole } = await nested();
      const more = many(148, child._id);
      await ok();
      w.marfa.trash(topId);
      await ok();
      w.marfa.restore(topId);
      failsAt(3);
      await run();
      await ok();
      await ok();
      isWhole();
      expect(new Set(more.map(spaceNow))).toEqual(new Set([called("Child")]));
      expect(more.map(placeInMarfa)).toEqual(more.map(() => [childId]));
    });

    it.each([
      ["its own", 1],
      ["a nested one's", 2],
    ])(
      "is emptied again where it goes back to the bin while %s are put back, and holds them after another restore",
      async (_, nth) => {
        const { topId, isWhole } = await nested();
        w.marfa.trash(topId);
        await ok();
        w.marfa.restore(topId);
        failsAt(nth);
        await run();
        w.marfa.trash(topId);
        await ok();
        await ok();
        expect(w.raindrop.collections.size).toBe(0);
        w.marfa.restore(topId);
        await ok();
        await ok();
        isWhole();
      },
    );

    it("keeps the title that its mapping leaves out", async () => {
      w.marfa.types.set("owner.shelf", {
        id: "owner.shelf",
        parent: "core.collection",
        link_field: "collection_id",
        fields: { collection_id: { type: "string" } },
      });
      w.marfa.mapping.version += 1;
      w.marfa.mapping.kinds["collection"] = {
        enabled: true,
        target_type: "owner.shelf",
        fields: { collection_id: { from: "collection_id" } },
      };
      w.marfa.saveMapping();
      const top = w.raindrop.collection("Top");
      const [one] = many(1, top._id) as [StubBookmark];
      await ok();
      const { id } = collectionRow(top._id);
      expect(w.marfa.byId(id).properties["title"]).toBeUndefined();
      w.marfa.trash(id);
      await ok();
      w.marfa.restore(id);
      await ok();
      expect(spaceNow(one)).toBe(called("Top"));
      expect(problems()).toEqual({});
    });

    it("has the title and the place that Raindrop gave it just before the bin, which no run had read, on its row too", async () => {
      const [from, to] = [
        w.raindrop.collection("From"),
        w.raindrop.collection("To"),
      ];
      const one = w.raindrop.collection("Old", { parent: { $id: from._id } });
      await ok();
      const { id } = collectionRow(one._id);
      one.title = "Named in Raindrop";
      one.parent = { $id: to._id };
      w.marfa.trash(id);
      await ok();
      expect(w.raindrop.collections.has(one._id)).toBe(false);
      w.marfa.restore(id);
      await ok();
      await ok();
      const again = [...w.raindrop.collections.values()].filter(
        ({ title }) => title === "Named in Raindrop",
      );
      expect(again).toMatchObject([{ parent: { $id: to._id } }]);
      expect(w.marfa.byId(id).properties["title"]).toBe("Named in Raindrop");
      const under = (row: Row) => w.marfa.targetsOf(row.id, "parent-of");
      expect(under(collectionRow(to._id))).toEqual([id]);
      expect(under(collectionRow(from._id))).toEqual([]);
    });

    it("isn't taken as moved where Raindrop never listed the one it is in", async () => {
      const one = w.raindrop.collection("One", { parent: { $id: 987_654 } });
      await ok();
      const { id } = collectionRow(one._id);
      w.marfa.trash(id);
      await ok();
      expect(w.raindrop.collections.has(one._id)).toBe(false);
      expect(w.harness.agreement(id)).not.toHaveProperty("newer");
    });

    it("goes back where it was, and says so, where Raindrop moved it into one that is in the bin too", async () => {
      const [from, to] = [
        w.raindrop.collection("From"),
        w.raindrop.collection("To"),
      ];
      const one = w.raindrop.collection("One", { parent: { $id: from._id } });
      await ok();
      const { id } = collectionRow(one._id);
      const { id: toId } = collectionRow(to._id);
      one.parent = { $id: to._id };
      w.marfa.trash(id);
      await ok();
      w.marfa.trash(toId);
      await ok();
      w.marfa.restore(id);
      await ok();
      expect(problems()).toEqual({
        [`restored-apart:${id}:child-of`]: `the vendor had changed the child-of connections of ${id} just before its trash, to ${toId}, which is in the bin, so its restore leaves it connected to ${collectionRow(from._id).id} instead`,
      });
      await ok();
      const parents = [...w.raindrop.collections.values()].map(
        ({ title, parent }) => [title, parent?.$id],
      );
      expect(parents).toEqual([
        ["From", undefined],
        ["One", from._id],
      ]);
      expect(problems()).toEqual({});
    });

    it("says so where what it held was never kept", async () => {
      const top = w.raindrop.collection("Top");
      many(1, top._id);
      await ok();
      const { id } = collectionRow(top._id);
      w.marfa.trash(id);
      await ok();
      Reflect.deleteProperty(w.harness.agreement(id) ?? {}, "beforeTrash");
      w.marfa.restore(id);
      await ok();
      expect(problems()[restoredKey(id)]).toContain("isn't known");
    });

    it("keeps nothing and moves nothing while a large batch of deletes is held, and holds them after it is confirmed", async () => {
      const { top, topId, isWhole } = await nested();
      const doomed = many(25, -1);
      await ok();
      w.marfa.trash(topId);
      for (const one of doomed) w.marfa.trash(bookmarkRow(one._id).id);
      await run();
      expect(writes()).toEqual([]);
      expect(w.harness.agreement(topId)).not.toHaveProperty("beforeTrash");
      await ok({ raindrop_confirm_deletes: confirmation() });
      expect(w.raindrop.collections.has(top._id)).toBe(false);
      w.marfa.restore(topId);
      await ok();
      await ok();
      isWhole();
    });

    it.each(
      ["before", "after"].flatMap((trashed) =>
        ["before", "with", "after"].map((restored) => [trashed, restored]),
      ),
    )(
      "takes back a bookmark put in the bin %s it and restored %s it",
      async (trashed, restored) => {
        const top = w.raindrop.collection("Top");
        const [one] = many(1, top._id) as [StubBookmark];
        await ok();
        const [bookmark, collection] = [
          bookmarkRow(one._id).id,
          collectionRow(top._id).id,
        ];
        const inTurn = async (
          when: string | undefined,
          move: (id: string) => void,
        ): Promise<void> => {
          const ids = [collection, bookmark];
          if (when === "before") ids.reverse();
          for (const id of ids) {
            move(id);
            if (when !== "with") await ok();
          }
          await ok();
        };
        await inTurn(trashed, (id) => w.marfa.trash(id));
        expect(spaceNow(one)).toBe(-99);
        await inTurn(restored, (id) => w.marfa.restore(id));
        expect(spaceNow(one)).toBe(called("Top"));
      },
    );

    it("takes back a bookmark restored with it that waited until Raindrop had it again", async () => {
      const top = w.raindrop.collection("Top");
      const [one] = many(1, top._id) as [StubBookmark];
      await ok();
      const ids = [bookmarkRow(one._id).id, collectionRow(top._id).id];
      for (const id of ids) w.marfa.trash(id);
      await ok();
      for (const id of ids) w.marfa.restore(id);
      w.raindrop.refuse(/^POST collection$/, 503);
      await run();
      expect(spaceNow(one)).toBe(-99);
      expect(problems()[`unreachable:${ids[0] ?? ""}`]).toContain(
        "waits until Raindrop has",
      );
      await ok();
      expect(spaceNow(one)).toBe(called("Top"));
      expect(placeInMarfa(one)).toEqual([ids[1]]);
      expect(problems()).toEqual({});
    });

    it("keeps the newest where it held more than there is room for, and counts the rest, with room of its own for a nested one's", async () => {
      const top = w.raindrop.collection("Top");
      const child = w.raindrop.collection("Child", {
        parent: { $id: top._id },
      });
      const older = many(3, child._id);
      const all = Array.from({ length: 3_000 }, (_, at) => {
        // As far apart as one account's are among everyone's.
        w.raindrop.nextId += 1 + ((at * 7_919) % 100_003);
        return w.raindrop.bookmark(String(at), {
          collection: { $id: top._id },
        });
      });
      await ok();
      const { id } = collectionRow(top._id);
      w.marfa.trash(id);
      await ok();
      const kept = w.harness.agreement(id)?.["beforeTrash"];
      expect(Buffer.byteLength(JSON.stringify(kept))).toBeLessThanOrEqual(
        8 * 1024,
      );
      w.marfa.restore(id);
      await ok();
      const back = all.filter((one) => spaceNow(one) === called("Top"));
      expect(back.length).toBeGreaterThan(1_500);
      expect(back).toEqual(all.slice(-back.length));
      expect(problems()[restoredKey(id)]).toContain(
        `without ${String(3_000 - back.length)} of the 3000 bookmarks it held`,
      );
      expect(older.map(spaceNow)).toEqual(older.map(() => called("Child")));
    }, 60_000);
  });

  it("restored while Raindrop still has it is not made again", async () => {
    const top = w.raindrop.collection("Top");
    const one = w.raindrop.bookmark("One", { collection: { $id: top._id } });
    await ok();
    const row = collectionRow(top._id);
    w.raindrop.stuck.add(one._id);
    w.marfa.trash(row.id);
    await run();
    expect(w.raindrop.collections.has(top._id)).toBe(true);
    w.raindrop.stuck.delete(one._id);
    w.marfa.restore(row.id);
    await ok();
    expect(sent("POST", "collection")).toHaveLength(0);
    expect(w.raindrop.collections.size).toBe(1);
    expect(w.marfa.byId(row.id).properties["collection_id"]).toBe(
      String(top._id),
    );
  });
});

describe("a highlight", () => {
  it("made in Marfa is made on its bookmark and linked", async () => {
    const one = w.raindrop.bookmark("One");
    await ok();
    const row = person(highlightType, {
      text: "A passage",
      note: "Why",
      color: "blue",
    });
    w.marfa.drawEdge(row.id, bookmarkRow(one._id).id, "excerpt-of");
    await ok();
    const [put] = sent("PUT", `raindrop/${String(one._id)}`);
    expect(put?.body).toEqual({
      highlights: [{ text: "A passage", note: "Why", color: "blue" }],
    });
    const made = w.raindrop.bookmarks.get(one._id)?.highlights[0];
    expect(w.marfa.byId(row.id).properties["highlight_id"]).toBe(made?._id);
  });

  it("edited sends its note and color and never its text", async () => {
    const one = w.raindrop.bookmark("One");
    const h = w.raindrop.highlight(one._id, "A passage");
    await ok();
    const row = rowOf(`highlight:${h._id}`);
    w.marfa.edit(row.id, { note: "Later", raindrop_color: "teal" });
    await ok();
    const [put] = sent("PUT", `raindrop/${String(one._id)}`);
    expect(put?.body).toEqual({
      highlights: [{ _id: h._id, note: "Later", color: "teal" }],
    });
    w.marfa.edit(row.id, { raindrop_color: "magenta" });
    await run();
    expect(sent("PUT", `raindrop/${String(one._id)}`)).toHaveLength(1);
    expect(pending().join()).toContain("magenta");
  });

  it("trashed is removed, and restored is made again", async () => {
    const one = w.raindrop.bookmark("One");
    const h = w.raindrop.highlight(one._id, "A passage");
    await ok();
    const row = rowOf(`highlight:${h._id}`);
    w.marfa.trash(row.id);
    await ok();
    expect(sent("PUT", `raindrop/${String(one._id)}`)[0]?.body).toEqual({
      highlights: [{ _id: h._id, text: "" }],
    });
    expect(w.raindrop.bookmarks.get(one._id)?.highlights).toEqual([]);
    w.marfa.restore(row.id);
    await ok();
    const made = w.raindrop.bookmarks.get(one._id)?.highlights[0];
    expect(made?.text).toBe("A passage");
    expect(w.marfa.byId(row.id).properties["highlight_id"]).toBe(made?._id);
  });

  // A target that holds the passage alone.
  function quoted(): void {
    w.marfa.types.set("my.quote", {
      id: "my.quote",
      fields: { text: { type: "string" } },
    });
    w.marfa.mapping.version = 1;
    w.marfa.mapping.kinds["highlight"] = {
      enabled: true,
      target_type: "my.quote",
      tier: "feed",
    };
    w.marfa.saveMapping();
  }

  it("restored is made again with the note and color its mapping leaves out", async () => {
    quoted();
    const one = w.raindrop.bookmark("One");
    const h = w.raindrop.highlight(one._id, "A passage", "teal");
    h.note = "Mine";
    await ok();
    const row = rowOf(`highlight:${h._id}`);
    w.marfa.trash(row.id);
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.highlights).toEqual([]);
    w.marfa.restore(row.id);
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.highlights[0]).toMatchObject({
      text: "A passage",
      note: "Mine",
      color: "teal",
    });
  });

  it("trashed stays in Raindrop where its mapping leaves out a note too long to keep", async () => {
    quoted();
    const one = w.raindrop.bookmark("One");
    const h = w.raindrop.highlight(one._id, "A passage");
    h.note = "n".repeat(9_000);
    await ok();
    const row = rowOf(`highlight:${h._id}`);
    w.marfa.trash(row.id);
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.highlights).toHaveLength(1);
    expect(problems()[`declined:${row.id}`]).toContain(
      "the mapping leaves out its note",
    );
  });

  it("restored has the note and color that Raindrop changed just before the bin, which no run had read, on its row too", async () => {
    const one = w.raindrop.bookmark("One");
    const h = w.raindrop.highlight(one._id, "A passage", "teal");
    h.note = "Old";
    await ok();
    const { id } = rowOf(`highlight:${h._id}`);
    h.note = "Written in Raindrop";
    h.color = "pink";
    w.raindrop.edit(one._id, {});
    w.marfa.trash(id);
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.highlights).toEqual([]);
    w.marfa.restore(id);
    await ok();
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.highlights).toMatchObject([
      { text: "A passage", note: "Written in Raindrop", color: "pink" },
    ]);
    expect(w.marfa.byId(id).properties).toMatchObject({
      note: "Written in Raindrop",
      raindrop_color: "pink",
    });
  });

  it("goes though Marfa refused the bookmark that it's on, which Raindrop didn't change", async () => {
    const one = w.raindrop.bookmark("One");
    const h = w.raindrop.highlight(one._id, "A passage", "teal");
    w.marfa.entryRefusals.set(`bookmark:${String(one._id)}`, {
      status: 400,
      code: "invalid_properties",
      message: "no",
    });
    await run();
    await run();
    w.marfa.trash(rowOf(`highlight:${h._id}`).id);
    await run();
    expect(w.raindrop.bookmarks.get(one._id)?.highlights).toEqual([]);
  });

  it("restored has the note that a person wrote in the bin, over the one Raindrop had", async () => {
    const one = w.raindrop.bookmark("One");
    const h = w.raindrop.highlight(one._id, "A passage", "teal");
    await ok();
    const { id } = rowOf(`highlight:${h._id}`);
    Object.assign(h, { note: "Written in Raindrop", color: "pink" });
    w.marfa.trash(id);
    await ok();
    // The two stand-ins' clocks start apart.
    w.marfa.advance(Math.max(0, Date.now() - w.marfa.time) + 3_600_000);
    w.marfa.edit(id, { note: "Mine" });
    w.marfa.restore(id);
    await ok();
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.highlights).toMatchObject([
      { note: "Mine", color: "pink" },
    ]);
    expect(w.marfa.byId(id).properties["note"]).toBe("Mine");
  });

  it("trashed stays in Raindrop where the note it was given there is too long to keep", async () => {
    const one = w.raindrop.bookmark("One");
    const h = w.raindrop.highlight(one._id, "A passage");
    await ok();
    const { id } = rowOf(`highlight:${h._id}`);
    h.note = "n".repeat(9_000);
    w.marfa.trash(id);
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.highlights).toHaveLength(1);
    expect(JSON.stringify(problems())).toContain(
      `the vendor changed note of ${id} just before it went to the bin, and Marfa has no room to keep that for a restore`,
    );
  });

  it("restored is made again on its bookmark as Raindrop made it again", async () => {
    const one = w.raindrop.bookmark("One");
    const h = w.raindrop.highlight(one._id, "A passage");
    await ok();
    const row = rowOf(`highlight:${h._id}`);
    const bookmark = bookmarkRow(one._id);
    w.marfa.trash(row.id);
    w.marfa.trash(bookmark.id);
    await ok();
    w.raindrop.remove(one._id);
    w.marfa.restore(bookmark.id);
    await ok();
    const [again] = [...w.raindrop.bookmarks.values()];
    expect(again?._id).not.toBe(one._id);
    expect(w.marfa.byId(row.id).properties["raindrop_bookmark"]).toBe(
      String(one._id),
    );
    w.marfa.restore(row.id);
    await ok();
    const made = w.raindrop.bookmarks.get(again?._id ?? 0)?.highlights[0];
    expect(made?.text).toBe("A passage");
    expect(w.marfa.byId(row.id).properties["highlight_id"]).toBe(made?._id);
  });

  it("restored while Raindrop still has it is not made again", async () => {
    const one = w.raindrop.bookmark("One");
    const h = w.raindrop.highlight(one._id, "A passage");
    w.raindrop.highlight(w.raindrop.bookmark("Two")._id, "Stays");
    await ok();
    const row = rowOf(`highlight:${h._id}`);
    const kept = w.raindrop.bookmarks.get(one._id)?.highlights ?? [];
    const [only] = kept.splice(0, 1);
    w.harness.clock.advance(2 * 24 * 60 * 60 * 1000);
    await ok();
    expect(w.marfa.byId(row.id).state).toBe("archived");
    if (only !== undefined) kept.push(only);
    w.marfa.transition(row.id, "active");
    await ok();
    expect(sent("PUT", `raindrop/${String(one._id)}`)).toHaveLength(0);
    expect(w.raindrop.bookmarks.get(one._id)?.highlights).toHaveLength(1);
    expect(w.marfa.byId(row.id).state).toBe("active");
    expect(w.marfa.byId(row.id).properties["highlight_id"]).toBe(h._id);
  });

  describe("that went to the bin with its bookmark", () => {
    async function binned() {
      const one = w.raindrop.bookmark("One");
      const [lost, kept] = ["Lost", "Kept"].map((text) =>
        w.raindrop.highlight(one._id, text),
      ) as [StubHighlight, StubHighlight];
      await ok();
      const rows = {
        bookmark: bookmarkRow(one._id).id,
        lost: rowOf(`highlight:${lost._id}`).id,
        kept: rowOf(`highlight:${kept._id}`).id,
      };
      const lose = () => {
        w.raindrop.edit(one._id, { highlights: [kept] });
      };
      return { one, rows, lose };
    }
    const made = () =>
      sent("PUT", /^raindrop\//).flatMap(
        ({ body }) =>
          (body as { highlights?: { _id?: string; text?: string }[] })
            .highlights ?? [],
      );
    const states = (...ids: string[]) =>
      ids.map((id) => w.marfa.byId(id).state);

    it.each([true, false])(
      "is archived once its bookmark is restored, where somebody deleted it in Raindrop meanwhile, a run in between: %s",
      async (isRun) => {
        const { one, rows, lose } = await binned();
        w.marfa.trash(rows.bookmark);
        await ok();
        lose();
        if (isRun) await ok();
        w.marfa.restore(rows.bookmark);
        await ok();
        await ok();
        expect(states(rows.bookmark, rows.lost, rows.kept)).toEqual([
          "active",
          "archived",
          "active",
        ]);
        expect(made()).toEqual([]);
        expect(w.raindrop.bookmarks.get(one._id)?.highlights).toMatchObject([
          { text: "Kept" },
        ]);
        expect(problems()).toEqual({});
      },
    );

    it("is made again where it was put in the bin by itself first", async () => {
      const { one, rows } = await binned();
      w.marfa.trash(rows.lost);
      w.marfa.trash(rows.bookmark);
      await ok();
      w.marfa.restore(rows.bookmark);
      w.marfa.restore(rows.lost);
      await ok();
      expect(states(rows.lost, rows.kept)).toEqual(["active", "active"]);
      expect(
        w.raindrop.bookmarks.get(one._id)?.highlights.map(({ text }) => text),
      ).toEqual(["Kept", "Lost"]);
    });

    it("is made again with the edit where its own trash deleted it in Raindrop before", async () => {
      const { one, rows } = await binned();
      w.marfa.trash(rows.lost);
      await ok();
      expect(one.highlights).toMatchObject([{ text: "Kept" }]);
      w.marfa.restore(rows.lost);
      w.marfa.edit(rows.lost, { note: "Mine" });
      w.marfa.trash(rows.bookmark);
      await ok();
      w.marfa.restore(rows.bookmark);
      await ok();
      await ok();
      expect(states(rows.lost, rows.kept)).toEqual(["active", "active"]);
      expect(w.raindrop.bookmarks.get(one._id)?.highlights).toMatchObject([
        { text: "Kept" },
        { text: "Lost", note: "Mine" },
      ]);
      expect(problems()).toEqual({});
    });

    it("stays active, with Raindrop's refusal to make it again, where its own trash deleted it before", async () => {
      const { one, rows } = await binned();
      w.marfa.trash(rows.lost);
      await ok();
      w.marfa.restore(rows.lost);
      w.raindrop.refuse(/^PUT raindrop\//, 403, undefined, 9);
      await run();
      const refusal = {
        [`change-refused:${rows.lost}`]: expect.anything() as unknown,
      };
      expect(problems()).toEqual(refusal);
      w.marfa.trash(rows.bookmark);
      await run();
      w.marfa.restore(rows.bookmark);
      await run();
      expect(states(rows.lost, rows.kept)).toEqual(["active", "active"]);
      expect(problems()).toMatchObject(refusal);
      expect(one.highlights).toMatchObject([{ text: "Kept" }]);
    });

    it.each(["its bookmark's", "Marfa's own"])(
      "is made again where it is restored by itself after %s trash",
      async (whose) => {
        const { one, rows, lose } = await binned();
        if (whose === "Marfa's own") w.marfa.trash(rows.lost, null);
        else w.marfa.trash(rows.bookmark);
        await ok();
        lose();
        w.marfa.restore(rows.lost);
        await ok();
        await ok();
        expect(w.marfa.byId(rows.lost).state).toBe("active");
        expect(
          w.raindrop.bookmarks.get(one._id)?.highlights.map(({ text }) => text),
        ).toEqual(["Kept", "Lost"]);
      },
    );

    it("is made again with a bookmark that Raindrop deleted for good, though a run stopped before it", async () => {
      const { one, rows } = await binned();
      w.marfa.trash(rows.bookmark);
      await ok();
      w.raindrop.remove(one._id);
      w.marfa.restore(rows.bookmark);
      let puts = 0;
      w.raindrop.beforeRequest = (method, path) => {
        if (method !== "PUT" || !path.startsWith("raindrop/")) return;
        puts += 1;
        if (puts === 2) w.raindrop.refuse(/^PUT raindrop\//, 503);
      };
      await run();
      const [again] = [...w.raindrop.bookmarks.values()];
      expect(again?.highlights).toHaveLength(1);
      later(600_000);
      await ok();
      expect(puts).toBe(3);
      expect(again?.highlights.map(({ text }) => text).sort()).toEqual([
        "Kept",
        "Lost",
      ]);
      await ok();
      expect(states(rows.bookmark, rows.lost, rows.kept)).toEqual([
        "active",
        "active",
        "active",
      ]);
    });

    it("is archived where Raindrop refused its bookmark's trash, and somebody then deleted the bookmark there", async () => {
      const { one, rows } = await binned();
      w.marfa.trash(rows.bookmark);
      w.raindrop.refuse(/^PUT raindrop\//, 403, undefined, 9);
      await run();
      w.raindrop.recover();
      w.raindrop.remove(one._id);
      w.marfa.restore(rows.bookmark);
      await ok();
      expect(states(rows.lost, rows.kept)).toEqual(["archived", "archived"]);
      expect(w.raindrop.bookmarks.size).toBe(0);
      expect(made()).toEqual([]);
    });
  });

  it("edited on a bookmark Raindrop deleted meanwhile is refused", async () => {
    const one = w.raindrop.bookmark("One");
    const h = w.raindrop.highlight(one._id, "A passage");
    await ok();
    w.raindrop.remove(one._id);
    w.marfa.edit(rowOf(`highlight:${h._id}`).id, { note: "Too late" });
    await run();
    expect(writes()).toEqual([]);
  });
});

function between(
  match: (method: string, path: string) => boolean,
  then: () => void,
): void {
  let done = false;
  w.raindrop.beforeRequest = (method, path) => {
    if (done || !match(method, path)) return;
    done = true;
    then();
  };
}

const writing = (method: string): boolean => method !== "GET";

// Makes a bookmark in Marfa that Raindrop answered it has, but that the connector
// is yet to file in its collection, which isn't made again.
async function unfiled(settings?: Record<string, unknown>) {
  const top = w.raindrop.collection("Top");
  await ok(settings);
  const { id } = collectionRow(top._id);
  const row = person(bookmarkType, { url: "https://example.org/unfiled" });
  w.marfa.drawEdge(row.id, id, "in-collection");
  w.marfa.trash(id);
  w.raindrop.refuse(/^POST raindrop$/, 503);
  await run(settings);
  later(600_000);
  w.raindrop.refuse(/^GET raindrop\/\d+$/, 503, undefined, 9);
  await run(settings);
  w.raindrop.recover();
  later(600_000);
  w.marfa.restore(id);
  w.raindrop.refuse(/^POST collection$/, 503, undefined, 9);
  await run(settings);
  w.raindrop.recover();
  const [made = 0] = [...w.raindrop.bookmarks.keys()];
  const [held] = (w.marfa.connectorState?.["outbound"] ??
    []) as OutboundRecord[];
  expect(held?.request).toMatchObject({ op: "create", made: String(made) });
  later(600_000);
  return { row, made };
}

// Restores a collection that Raindrop deleted, which has it again but not yet what
// it held.
async function unfilled(title: string) {
  const top = w.raindrop.collection(title);
  const one = w.raindrop.bookmark("Held", { collection: { $id: top._id } });
  await ok();
  const { id } = collectionRow(top._id);
  w.marfa.trash(id);
  await ok();
  w.marfa.restore(id);
  w.raindrop.refuse(/^PUT raindrops\/-1$/, 503);
  await run();
  const [made = 0] = [...w.raindrop.collections.keys()];
  return { id, made, held: one._id };
}

describe("a trash never deletes for good", () => {
  it("moves to Trash with a write that is safe when the bookmark got there first", async () => {
    const a = w.raindrop.collection("A");
    const one = w.raindrop.bookmark("One", { collection: { $id: a._id } });
    await ok();
    w.marfa.trash(bookmarkRow(one._id).id);
    between(writing, () => {
      w.raindrop.toTrash(one._id);
    });
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.collection.$id).toBe(-99);
    expect(sent("DELETE", /^raindrop\//)).toHaveLength(0);
    expect(sent("PUT", `raindrop/${String(one._id)}`)[0]?.body).toEqual({
      collection: { $id: -99 },
    });
  });

  it("undoes a create that it was yet to file the same way", async () => {
    const { row, made } = await unfiled();
    w.marfa.trash(row.id);
    between(
      (method, path) => writing(method) && path === `raindrop/${String(made)}`,
      () => {
        w.raindrop.toTrash(made);
      },
    );
    await ok();
    expect(w.raindrop.bookmarks.get(made)?.collection.$id).toBe(-99);
    expect(sent("DELETE", /^raindrop\//)).toHaveLength(0);
  });
});

describe("a trash that overtakes a create with no answer", () => {
  const same = { url: "https://example.org/same", title: "Same" };
  interface Case {
    readonly type: string;
    readonly link: string;
    readonly post: RegExp;
    /** Makes an item of the kind in Marfa, and answers its row. */
    readonly make: () => Row;
    /** Makes one just like it in Raindrop, as the owner would, and answers its ID. */
    readonly own: () => string;
    /** Those that Raindrop has outside Trash. */
    readonly held: () => string[];
  }
  let page: StubBookmark;
  const texts = (): string[] =>
    (w.raindrop.bookmarks.get(page._id)?.highlights ?? []).map(
      ({ _id }) => _id,
    );
  const cases: Record<string, Case> = {
    bookmark: {
      type: bookmarkType,
      link: "raindrop_id",
      post: /^POST raindrop$/,
      make: () => person(bookmarkType, same),
      own: () => String(w.raindrop.bookmark("Same", { link: same.url })._id),
      held: () =>
        [...w.raindrop.bookmarks.values()]
          .filter(
            ({ _id, collection }) => _id !== page._id && collection.$id !== -99,
          )
          .map(({ _id }) => String(_id)),
    },
    collection: {
      type: collectionType,
      link: "collection_id",
      post: /^POST collection$/,
      make: () => person(collectionType, { title: "Same" }),
      own: () => String(w.raindrop.collection("Same")._id),
      held: () => [...w.raindrop.collections.keys()].map(String),
    },
    highlight: {
      type: highlightType,
      link: "highlight_id",
      post: new RegExp("^PUT raindrop/"),
      make: () => {
        const row = person(highlightType, { text: "Same" });
        w.marfa.drawEdge(row.id, bookmarkRow(page._id).id, "excerpt-of");
        return row;
      },
      own: () => w.raindrop.highlight(page._id, "Same", "yellow")._id,
      held: texts,
    },
  };
  const kinds = Object.keys(cases);
  const of = (kind: string): Case => {
    const found = cases[kind];
    if (found === undefined) throw new Error(kind);
    return found;
  };
  const linkOf = ({ id }: Row, { link }: Case): unknown =>
    w.marfa.byId(id).properties[link];
  const goes = {
    trash: ({ id }: Row) => {
      w.marfa.trash(id);
    },
    purge: ({ id }: Row) => {
      w.marfa.trash(id);
      w.marfa.purgeById(id);
    },
  };
  const ways = kinds.flatMap((kind) =>
    (["trash", "purge"] as const).map((way) => ({ kind, way })),
  );
  const purges = { raindrop_purge_deletes: true };

  beforeEach(async () => {
    page = w.raindrop.bookmark("Page");
    later(0);
    await ok(purges);
  });

  const saidOf = ({ id }: Row): string | undefined =>
    problems()[`raindrop-left:${id}`];
  const activeAt = (id: string, one: Case): Row[] =>
    w.marfa.rows.filter(
      ({ type, state, properties }) =>
        type === one.type && state === "active" && properties[one.link] === id,
    );

  it.each(ways)(
    "leaves the $kind that the create made, on a $way, until its new item goes to the bin",
    async ({ kind, way }) => {
      const one = of(kind);
      const row = one.make();
      w.raindrop.lose(one.post);
      await run(purges);
      const [made = ""] = one.held();
      goes[way](row);
      await ok(purges);
      expect(one.held()).toEqual([made]);
      expect(saidOf(row)).toContain(`may be it or may be yours (${made})`);
      const [again] = activeAt(made, one);
      if (again === undefined) throw new Error("it didn't come in");
      expect(again.id).not.toBe(row.id);
      await ok(purges);
      expect(problems()).toEqual({});
      goes.trash(again);
      await ok(purges);
      expect(one.held()).toEqual([]);
    },
  );

  it.each(ways)(
    "leaves the $kind that the owner made a moment later, where the create never landed, on a $way",
    async ({ kind, way }) => {
      const one = of(kind);
      const row = one.make();
      w.raindrop.refuse(one.post, 503);
      await run(purges);
      later(60_000);
      const id = one.own();
      goes[way](row);
      await ok(purges);
      expect(saidOf(row)).toContain(id);
      await ok(purges);
      expect(one.held()).toEqual([id]);
      expect(activeAt(id, one)).toHaveLength(1);
      expect(problems()).toEqual({});
    },
  );

  it.each(ways)(
    "says nothing of a $kind that never landed, on a $way",
    async ({ kind, way }) => {
      const one = of(kind);
      const row = one.make();
      w.raindrop.refuse(one.post, 503);
      await run(purges);
      goes[way](row);
      await ok(purges);
      await ok(purges);
      expect(one.held()).toEqual([]);
      expect(problems()).toEqual({});
    },
  );

  it.each(ways)(
    "leaves the $kind that another item holds, and says nothing, on a $way",
    async ({ kind, way }) => {
      const one = of(kind);
      const first = one.make();
      const second = one.make();
      w.raindrop.refuse(one.post, 503);
      await run(purges);
      expect(one.held()).toEqual([linkOf(second, one)]);
      goes[way](first);
      await ok(purges);
      expect(problems()).toEqual({});
      await ok(purges);
      expect(one.held()).toEqual([linkOf(second, one)]);
      expect(w.marfa.byId(second.id).state).toBe("active");
      expect(problems()).toEqual({});
    },
  );

  it.each(ways)(
    "leaves the one $kind there to another item whose create has no answer either, on a $way",
    async ({ kind, way }) => {
      const one = of(kind);
      const first = one.make();
      const second = one.make();
      w.raindrop.lose(one.post);
      w.raindrop.refuse(one.post, 503);
      await run(purges);
      const [made = ""] = one.held();
      goes[way](first);
      await ok(purges);
      await ok(purges);
      expect(one.held()).toEqual([made]);
      expect(activeAt(made, one).map(({ id }) => id)).toEqual([second.id]);
      expect(problems()).toEqual({});
    },
  );

  it.each(ways)(
    "brings in each $kind that may be it at the next run, though reads have passed it, on a $way",
    async ({ kind, way }) => {
      const one = of(kind);
      const row = one.make();
      w.raindrop.lose(one.post);
      await run(purges);
      // The create waits, since the connector can't tell which of the two it made.
      one.own();
      const both = one.held();
      expect(both).toHaveLength(2);
      for (let hours = 0; hours < 36; hours += 9) {
        later(9 * 3_600_000);
        w.raindrop.bookmark(`Later ${String(hours)}`);
        await run(purges);
        expect(both.flatMap((id) => activeAt(id, one))).toEqual([]);
      }
      goes[way](row);
      await ok(purges);
      await ok(purges);
      expect(both.flatMap((id) => activeAt(id, one))).toHaveLength(2);
      expect(problems()).toEqual({});
    },
  );

  it.each(ways)(
    "takes away the $kind that its row was linked to just before the run was killed, on a $way",
    async ({ kind, way }) => {
      const one = of(kind);
      const row = one.make();
      const { states, agreements } = w.marfa;
      const kept: { states: typeof states; agreements: typeof agreements }[] =
        [];
      between(
        (method, path) => one.post.test(`${method} ${path}`),
        () => {
          kept.push(structuredClone({ states, agreements }));
        },
      );
      await run(purges);
      const [then] = kept;
      if (then === undefined) throw new Error("nothing was sent");
      // Leaves what the connector had saved by then, as a killed run does.
      states.clear();
      for (const [key, value] of then.states) states.set(key, value);
      agreements.clear();
      for (const [key, value] of then.agreements) agreements.set(key, value);
      expect(one.held()).toEqual([linkOf(row, one)]);
      later(600_000);
      goes[way](row);
      await ok(purges);
      expect(one.held()).toEqual([]);
      await ok(purges);
      expect(problems()).toEqual({});
    },
  );

  it.each(ways)(
    "deletes no $kind that 0.0.62 had found by comparing, on a $way",
    async ({ kind, way }) => {
      const one = of(kind);
      const row = one.make();
      w.raindrop.lose(one.post);
      await run(purges);
      const [made = ""] = one.held();
      const [record] = (w.marfa.connectorState?.["outbound"] ??
        []) as OutboundRecord[];
      if (record === undefined) throw new Error("nothing is journaled");
      const { token, acknowledged, ...intent } = record;
      expect([typeof token, acknowledged]).toEqual(["string", false]);
      intent.request = {
        op: "delete",
        kind,
        made,
        ...(kind === "highlight" && { bookmark: String(page._id) }),
      };
      Object.assign(record, intent, { token: outboundToken(intent) });
      goes[way](row);
      await ok(purges);
      expect(one.held()).toEqual([made]);
      expect(saidOf(row)).toContain(made);
      await ok(purges);
      expect(activeAt(made, one)).toHaveLength(1);
      expect(problems()).toEqual({});
    },
  );

  it.each(kinds)(
    "reads what happens to the %s of another item while a create of one alike waits",
    async (kind) => {
      const one = of(kind);
      one.make();
      const second = one.make();
      w.raindrop.refuse(one.post, 503);
      await run(purges);
      later(3_600_000);
      if (kind === "highlight")
        w.raindrop.edit(page._id, { note: "Read again" });
      else if (kind === "bookmark")
        w.raindrop.edit(Number(linkOf(second, one)), { note: "Theirs" });
      else
        Object.assign(
          w.raindrop.collections.get(Number(linkOf(second, one))) ?? {},
          { public: true },
        );
      w.raindrop.refuse(one.post, 503);
      await run(purges);
      expect(w.marfa.byId(second.id).state).toBe("active");
      expect(problems()).not.toHaveProperty("archives-held");
      expect(w.marfa.byId(second.id).properties).toMatchObject(
        { bookmark: { notes: "Theirs" }, collection: { public: true } }[kind] ??
          {},
      );
    },
  );

  it("names the bookmark that the create made where somebody has renamed it in Raindrop", async () => {
    const one = of("bookmark");
    const row = one.make();
    w.raindrop.lose(one.post);
    await run();
    const [made = ""] = one.held();
    w.raindrop.edit(Number(made), { title: "Renamed" });
    w.marfa.trash(row.id);
    await ok();
    expect(saidOf(row)).toContain(made);
    expect(one.held()).toEqual([made]);
  });
});

describe("a trash of what Raindrop said it had made, but the connector was yet to finish", () => {
  const purges = { raindrop_purge_deletes: true };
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
  const spaceOf = (id: number): number | undefined =>
    w.raindrop.bookmarks.get(id)?.collection.$id;

  it.each(ways)("deletes a bookmark, on a %s", async (way) => {
    const { row, made } = await unfiled(purges);
    goes[way](row.id);
    await ok(purges);
    await ok(purges);
    expect(spaceOf(made)).toBe(way === "trash" ? -99 : undefined);
    expect(problems()).toEqual({});
  });

  it.each(
    ways.flatMap((way) =>
      (
        [
          [
            "got a note",
            (id) => {
              w.raindrop.edit(id, { note: "Mine" });
            },
          ],
          [
            "was taken out of Trash",
            (id) => {
              w.raindrop.move(id, -1);
            },
          ],
        ] as [string, (id: number) => void][]
      ).map(([what, act]) => ({ way, what, act })),
    ),
  )(
    "leaves a bookmark that $what after its first delete, on a $way, and says so",
    async ({ way, what, act }) => {
      const { row, made } = await unfiled(purges);
      goes[way](row.id);
      const moves = new RegExp(`^PUT raindrop/${String(made)}$`);
      if (what === "got a note") w.raindrop.refuse(moves, 503);
      else w.raindrop.lose(moves);
      await run(purges);
      act(made);
      await ok(purges);
      expect(spaceOf(made)).not.toBe(-99);
      expect(Object.keys(problems())).toContain(
        `${way === "trash" ? "revived" : "raindrop-left"}:${row.id}`,
      );
      await ok(purges);
      await ok(purges);
      expect(spaceOf(made)).not.toBe(-99);
      expect(
        w.marfa.rows.filter(
          ({ state, properties }) =>
            state === "active" && properties["raindrop_id"] === String(made),
        ),
      ).toHaveLength(1);
      expect(problems()).toEqual({});
    },
  );

  it.each(ways)(
    "sends the delete of an untouched bookmark again, on a %s",
    async (way) => {
      const { row, made } = await unfiled(purges);
      goes[way](row.id);
      w.raindrop.refuse(new RegExp(`^PUT raindrop/${String(made)}$`), 503);
      await run(purges);
      expect(spaceOf(made)).not.toBe(-99);
      await ok(purges);
      expect(spaceOf(made)).toBe(way === "trash" ? -99 : undefined);
    },
  );

  it("leaves a collection that was filled after its first delete", async () => {
    const { id, made } = await unfilled("Top");
    w.marfa.trash(id);
    w.raindrop.refuse(/^DELETE collection\//, 503);
    await run();
    expect(w.raindrop.collections.has(made)).toBe(true);
    const mine = w.raindrop.bookmark("Mine", { collection: { $id: made } });
    await ok();
    await ok();
    expect(w.raindrop.collections.has(made)).toBe(true);
    expect(spaceOf(mine._id)).toBe(made);
  });

  it("deletes a collection again that stayed empty after its first delete", async () => {
    const { id, made, held } = await unfilled("Top");
    w.marfa.trash(id);
    w.raindrop.refuse(/^DELETE collection\//, 503);
    await run();
    expect(w.raindrop.collections.has(made)).toBe(true);
    await ok();
    expect(w.raindrop.collections.has(made)).toBe(false);
    expect(spaceOf(held)).toBe(-1);
  });
});

describe("a token for another account", () => {
  it("sends no create before the run checks the account", async () => {
    w.raindrop.bookmark("One");
    await ok();
    w.raindrop.userId = 999;
    person(bookmarkType, { url: "https://example.org/wrong", title: "Wrong" });
    expect(await run()).toBe(4);
    expect(writes()).toEqual([]);
  });
});

describe("a lost create is matched only on proof", () => {
  it("links the one bookmark at its address that was not there before", async () => {
    const at = w.harness.clock.now().getTime();
    // The owner's own bookmark at the address, made 30 s before the create.
    w.raindrop.setClock(new Date(at - 90_000).toISOString());
    const owners = w.raindrop.bookmark("Same", {
      link: "https://example.org/same",
    });
    await ok();
    w.raindrop.lose(/^POST raindrop$/);
    const row = person(bookmarkType, {
      url: "https://example.org/same",
      title: "Same",
    });
    await run();
    const made = [...w.raindrop.bookmarks.values()].find(
      (one) => one._id !== owners._id,
    );
    if (made === undefined) throw new Error("not made");
    await ok();
    expect(w.marfa.byId(row.id).properties["raindrop_id"]).toBe(
      String(made._id),
    );
    // Only its address and title tell it from one of the owner's.
    w.marfa.trash(row.id);
    await ok();
    for (const { _id } of [made, owners])
      expect(w.raindrop.bookmarks.get(_id)?.collection.$id).toBe(-1);
    expect(problems()[`declined:${row.id}`]).toContain(String(made._id));
    expect(sent("POST", "raindrop")).toHaveLength(1);
  });

  it.each(["trash", "purge"])(
    "leaves the highlight that the owner made, where the create never landed, on a %s",
    async (way) => {
      const purges = { raindrop_purge_deletes: true };
      const page = w.raindrop.bookmark("Page");
      await ok(purges);
      const row = person(highlightType, { text: "A passage" });
      w.marfa.drawEdge(row.id, bookmarkRow(page._id).id, "excerpt-of");
      w.raindrop.refuse(/^PUT raindrop\//, 503);
      await run(purges);
      const theirs = w.raindrop.highlight(page._id, "A passage", "yellow");
      await ok(purges);
      expect(w.marfa.byId(row.id).properties["highlight_id"]).toBe(theirs._id);
      w.marfa.trash(row.id);
      if (way === "purge") w.marfa.purgeById(row.id);
      await ok(purges);
      expect(w.raindrop.bookmarks.get(page._id)?.highlights).toHaveLength(1);
      expect(problems()[`declined:${row.id}`]).toContain(theirs._id);
      await ok(purges);
      expect(problems()).toEqual({});
    },
  );

  it("touches neither of two new bookmarks at its address, and says so", async () => {
    await ok();
    w.raindrop.lose(/^POST raindrop$/);
    const row = person(bookmarkType, {
      url: "https://example.org/same",
      title: "Same",
    });
    let owners: { _id: number } | undefined;
    between(
      (method, path) => method === "POST" && path === "raindrop",
      () => {
        owners = w.raindrop.bookmark("Same", {
          link: "https://example.org/same",
        });
      },
    );
    await run();
    if (owners === undefined) throw new Error("owner's not made");
    const owner = owners;
    const made = [...w.raindrop.bookmarks.values()].find(
      (one) => one._id !== owner._id,
    );
    if (made === undefined) throw new Error("not made");
    w.marfa.trash(row.id);
    await run();
    expect(writes().filter((one) => !one.startsWith("POST"))).toEqual([]);
    expect(w.raindrop.bookmarks.get(owner._id)?.collection.$id).toBe(-1);
    expect(w.raindrop.bookmarks.get(made._id)?.collection.$id).toBe(-1);
    const said = JSON.stringify(problems());
    expect(said).toContain(String(owner._id));
    expect(said).toContain(String(made._id));
  });

  it("matches the request as sent, after the address was edited in Marfa", async () => {
    await ok();
    w.raindrop.lose(/^POST raindrop$/);
    const row = person(bookmarkType, {
      url: "https://example.org/first",
      title: "First",
    });
    await run();
    w.marfa.edit(row.id, { url: "https://example.org/second" });
    await ok();
    await ok();
    expect(sent("POST", "raindrop")).toHaveLength(1);
    expect(w.raindrop.bookmarks.size).toBe(1);
    const [made] = [...w.raindrop.bookmarks.values()];
    expect(w.marfa.byId(row.id).properties["raindrop_id"]).toBe(
      String(made?._id),
    );
    expect(made?.link).toBe("https://example.org/second");
  });

  it("links the highlight it made, not the owner's of the same passage", async () => {
    const one = w.raindrop.bookmark("One");
    await ok();
    const row = person(highlightType, { text: "A passage", note: "Mine" });
    w.marfa.drawEdge(row.id, bookmarkRow(one._id).id, "excerpt-of");
    w.raindrop.lose(new RegExp(`^PUT raindrop/${String(one._id)}$`));
    between(writing, () => {
      const theirs = w.raindrop.highlight(one._id, "A passage");
      theirs.note = "Theirs";
    });
    await run();
    await ok();
    const held = w.raindrop.bookmarks.get(one._id)?.highlights ?? [];
    expect(held).toHaveLength(2);
    const mine = held.find((one) => one.note === "Mine");
    expect(w.marfa.byId(row.id).properties["highlight_id"]).toBe(mine?._id);
  });
});

describe("a collection delete never sends a bookmark to Trash", () => {
  it("empties a collection that it was yet to fill again before it is deleted", async () => {
    const { id, made } = await unfilled("Top");
    const one = w.raindrop.bookmark("One", { collection: { $id: made } });
    w.marfa.trash(id);
    await ok();
    expect(w.raindrop.collections.has(made)).toBe(false);
    expect(w.raindrop.bookmarks.get(one._id)?.collection.$id).toBe(-1);
  });

  it("empties a nested collection Raindrop leaves out of its listings", async () => {
    const top = w.raindrop.collection("Top");
    const child = w.raindrop.collection("Child", { parent: { $id: top._id } });
    const one = w.raindrop.bookmark("One", { collection: { $id: child._id } });
    await ok();
    w.raindrop.unlisted.add(child._id);
    w.marfa.trash(collectionRow(top._id).id);
    await ok();
    expect(w.raindrop.collections.has(top._id)).toBe(false);
    expect(w.raindrop.bookmarks.get(one._id)?.collection.$id).toBe(-1);
  });

  it("checks every collection is empty just before the delete", async () => {
    const top = w.raindrop.collection("Top");
    const child = w.raindrop.collection("Child", { parent: { $id: top._id } });
    w.raindrop.bookmark("In child", { collection: { $id: child._id } });
    const late = w.raindrop.bookmark("Late");
    await ok();
    w.marfa.trash(collectionRow(top._id).id);
    between(
      (method, path) =>
        method === "PUT" && path === `raindrops/${String(child._id)}`,
      () => {
        w.raindrop.move(late._id, top._id);
      },
    );
    await ok();
    expect(w.raindrop.collections.has(top._id)).toBe(false);
    expect(w.raindrop.bookmarks.get(late._id)?.collection.$id).toBe(-1);
  });
});

describe("the delete hold", () => {
  it("counts each collection, as well as the library", async () => {
    const c = w.raindrop.collection("C");
    const all = Array.from({ length: 21 }, (_, at) =>
      w.raindrop.bookmark(`C ${String(at)}`, { collection: { $id: c._id } }),
    );
    for (let at = 0; at < 100; at += 1) w.raindrop.bookmark(`U ${String(at)}`);
    await ok();
    for (const one of all) w.marfa.trash(bookmarkRow(one._id).id);
    expect(await run()).not.toBe(0);
    expect(writes()).toEqual([]);
    expect(confirmation()).toMatch(/^21:/);
  });

  it.each([
    [100, false],
    [101, true],
  ])(
    "of %i deletes spread over collections that none of them holds: held %s",
    async (count, holds) => {
      const trashed: ReturnType<typeof w.raindrop.bookmark>[] = [];
      for (const name of ["A", "B", "C"]) {
        const c = w.raindrop.collection(name);
        for (let at = 0; at < 184; at += 1) {
          const one = w.raindrop.bookmark(`${name} ${String(at)}`, {
            collection: { $id: c._id },
          });
          if (at < 34) trashed.push(one);
        }
      }
      await ok();
      for (const one of trashed.slice(0, count))
        w.marfa.trash(bookmarkRow(one._id).id);
      if (holds) {
        expect(await run()).not.toBe(0);
        expect(writes()).toEqual([]);
        expect(confirmation()).toMatch(/^101:/);
      } else {
        expect(await run(), pending().join()).toBe(0);
        expect(writes()).not.toEqual([]);
      }
    },
  );

  it("counts a bookmark Raindrop refuses in the library and sends the rest", async () => {
    const all = Array.from({ length: 21 }, (_, at) =>
      w.raindrop.bookmark(`B ${String(at)}`),
    );
    for (let at = 0; at < 100; at += 1) w.raindrop.bookmark(`U ${String(at)}`);
    const other = w.raindrop.bookmark("Other");
    await ok();
    const [refused] = all as [(typeof all)[number]];
    w.raindrop.refuse(
      new RegExp(`^raindrop/${String(refused._id)}$`),
      403,
      undefined,
      100,
    );
    for (const one of all) w.marfa.trash(bookmarkRow(one._id).id);
    w.marfa.edit(bookmarkRow(other._id).id, { title: "Other, renamed" });
    await run();
    expect(w.raindrop.bookmarks.get(other._id)?.title).toBe("Other, renamed");
    expect(
      all
        .slice(1)
        .every(
          (one) => w.raindrop.bookmarks.get(one._id)?.collection.$id === -99,
        ),
    ).toBe(true);
    expect(w.raindrop.bookmarks.get(refused._id)?.collection.$id).toBe(-1);
    expect(pending().join()).toContain("403");
  });

  it("holds a batch over the limit with a refused bookmark counted in the library", async () => {
    const all = Array.from({ length: 24 }, (_, at) =>
      w.raindrop.bookmark(`B ${String(at)}`),
    );
    await ok();
    const [refused] = all as [(typeof all)[number]];
    w.raindrop.refuse(
      new RegExp(`^raindrop/${String(refused._id)}$`),
      403,
      undefined,
      100,
    );
    for (const one of all) w.marfa.trash(bookmarkRow(one._id).id);
    expect(await run()).not.toBe(0);
    expect(writes()).toEqual([]);
    expect(confirmation()).toMatch(/^24:/);
  });

  it("counts from Raindrop's state, not the trash Marfa last read", async () => {
    const all = Array.from({ length: 21 }, (_, at) =>
      w.raindrop.bookmark(`B ${String(at)}`),
    );
    await ok();
    for (const one of all) w.raindrop.toTrash(one._id);
    await ok();
    expect(bookmarkRow(all[0]?._id ?? 0).properties["in_trash"]).toBe(true);
    for (const one of all) w.raindrop.move(one._id, -1);
    for (const one of all) w.marfa.trash(bookmarkRow(one._id).id);
    expect(await run()).not.toBe(0);
    expect(writes()).toEqual([]);
  });

  it("counts the collections nested in a collection that it was yet to fill again", async () => {
    const { id, made } = await unfilled("Parent");
    const before = sent("DELETE", /^collection\//).length;
    for (let at = 0; at < 21; at += 1) {
      w.raindrop.collection(`Child ${String(at)}`, { parent: { $id: made } });
    }
    w.marfa.trash(id);
    expect(await run()).not.toBe(0);
    expect(sent("DELETE", /^collection\//)).toHaveLength(before);
    expect(confirmation()).toMatch(/^22:/);
  });

  it("counts nothing for creates with no answer, which delete nothing", async () => {
    await ok();
    w.raindrop.lose(/^POST raindrop$/, 21);
    const rows = Array.from({ length: 21 }, (_, at) =>
      person(bookmarkType, { url: `https://example.org/${String(at)}` }),
    );
    await run();
    for (const { id } of rows) w.marfa.trash(id);
    await ok();
    expect(problems()).not.toHaveProperty("deletes-held");
    expect(
      [...w.raindrop.bookmarks.values()].map(
        ({ collection }) => collection.$id,
      ),
    ).toEqual(rows.map(() => -1));
  });
});

describe("tags carried to Raindrop", () => {
  it("are added to Raindrop's list, keeping a tag it gained meanwhile", async () => {
    const one = w.raindrop.bookmark("One", { tags: ["a"] });
    await ok();
    w.marfa.setTags(bookmarkRow(one._id).id, ["a", "b"]);
    between(writing, () => w.raindrop.bookmarks.get(one._id)?.tags.push("d"));
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.tags.sort()).toEqual([
      "a",
      "b",
      "d",
    ]);
  });

  it("keep Raindrop tags named favorite and conflicted-copy", async () => {
    const one = w.raindrop.bookmark("One", {
      tags: ["favorite", "conflicted-copy", "x"],
    });
    await ok();
    const row = bookmarkRow(one._id);
    w.marfa.setTags(row.id, [...(w.marfa.tags.get(row.id) ?? []), "y"]);
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.tags.sort()).toEqual([
      "conflicted-copy",
      "favorite",
      "x",
      "y",
    ]);
    w.marfa.setTags(
      row.id,
      (w.marfa.tags.get(row.id) ?? []).filter((tag) => tag !== "x"),
    );
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.tags.sort()).toEqual([
      "conflicted-copy",
      "favorite",
      "y",
    ]);
  });
});

describe("a restore and a purge", () => {
  it("revive a bookmark moved out of Raindrop's Trash", async () => {
    const one = w.raindrop.bookmark("One");
    await ok();
    const row = bookmarkRow(one._id);
    w.marfa.trash(row.id);
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.collection.$id).toBe(-99);
    w.raindrop.move(one._id, -1);
    await ok();
    expect(w.marfa.byId(row.id).state).toBe("active");
    expect(w.marfa.byId(row.id).properties["in_trash"]).toBe(false);
  });

  it("removes a highlight trashed and purged between two runs", async () => {
    const one = w.raindrop.bookmark("One");
    const h = w.raindrop.highlight(one._id, "A passage");
    await ok();
    const row = rowOf(`highlight:${h._id}`);
    w.marfa.trash(row.id);
    w.marfa.purgeById(row.id);
    await ok();
    expect(w.raindrop.bookmarks.get(one._id)?.highlights).toEqual([]);
  });
});
