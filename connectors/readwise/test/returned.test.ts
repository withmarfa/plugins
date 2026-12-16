import { describe, expect, it } from "vitest";
import { fixture } from "./support.js";

type Run = Awaited<ReturnType<typeof fixture>>;
type Vendor = Run["vendor"];

const highlightType = "readwise.highlight";
const excerpt = "excerpt-of";
const day = 24 * 60 * 60 * 1000;

interface Shape {
  settings?: Record<string, unknown>;
  incremental?: boolean;
  pageSize?: number;
  sources?: number;
  each?: number;
  addresses?: boolean;
}

/** An app's highlights over many sources; without `addresses` they look as Kindle's do. */
async function library({
  settings = {},
  incremental = false,
  pageSize = Infinity,
  sources = 4,
  each = 20,
  addresses = true,
}: Shape = {}) {
  const run = await fixture(settings, incremental, pageSize);
  const own: Vendor["sources"] = [];
  for (let at = 0; at < sources; at++)
    own.push({
      user_book_id: 100 + at,
      source: addresses ? "podcasts" : "kindle",
      title: `Episode ${String(at)}`,
      author: "A. Speaker",
      category: addresses ? "podcasts" : "books",
      updated_at: "2026-09-01T09:00:00Z",
      highlights: Array.from({ length: each }, (_, index) => {
        const id = 1_000 + at * each + index;
        return {
          id,
          text: `The passage numbered ${String(id)} that the app first sent`,
          color: "yellow",
          location: index * 10,
          location_type: addresses ? "time_offset" : "location",
          highlighted_at: new Date(
            Date.parse("2026-08-01T09:00:00Z") + id * 60_000,
          ).toISOString(),
          created_at: "2026-09-01T09:00:00Z",
          updated_at: "2026-09-01T09:00:00Z",
          ...(addresses && { url: `https://app.example/snip/${String(id)}` }),
        };
      }),
    });
  const { vendor, marfa } = run;
  if (settings["readwise_reader"] !== true) {
    vendor.sources.splice(0, Infinity);
    vendor.documents.clear();
  }
  vendor.sources.push(...own);
  const progress = () =>
    (marfa.connectorState?.["state"] as Record<string, unknown> | undefined)?.[
      "export"
    ] as Record<string, unknown> | undefined;
  return {
    ...run,
    progress,
    row: (id: number) => marfa.row(`primary:highlight:${String(id)}`),
    live: (id: number) =>
      vendor.sources
        .flatMap(({ highlights }) => highlights)
        .find((one) => one.id === id && one.is_deleted !== true),
    /** Runs until the export has been read to its end. */
    walk: async (): Promise<number> => {
      for (let runs = 1; runs < 9; runs++) {
        await run.once();
        if (progress()?.["walk"] === undefined) return runs;
      }
      throw new Error("The export was never read to its end");
    },
    /** Makes the next run read the whole export, as it does once a day. */
    nextDay: () => {
      const saved = progress();
      if (saved !== undefined)
        saved["fullAt"] = new Date(Date.now() - 2 * day).toISOString();
    },
  };
}
type Library = Awaited<ReturnType<typeof library>>;

const linkedId = (properties: Record<string, unknown>) =>
  Number(/:highlight:(\d+)$/.exec(String(properties["canonical_key"]))?.[1]);

/** What a person sees of every highlight and source, without the IDs Readwise gives. */
function seen({ marfa }: Library) {
  return marfa.rows
    .filter(({ type }) => type === highlightType || type === "readwise.source")
    .map(({ id, type, state, properties: held }) => ({
      id,
      type,
      state,
      text: held["text"],
      note: held["note"],
      color: held["color"],
      title: held["title"],
      tags: [...(marfa.tags.get(id) ?? [])].sort(),
      under: marfa.edges
        .filter((edge) => edge.from_id === id && edge.edge_type === excerpt)
        .map((edge) => edge.to_id),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

const problems = ({ marfa }: Run) =>
  Object.keys(marfa.problems.get("readwise") ?? {});

/** How a person cleans highlights up in Marfa, by the way each is dealt with, in steps a run carries without waiting on Readwise's limits. */
const cleaning: ((
  marfa: Run["marfa"],
  id: string,
  text: string,
) => Record<number, () => unknown>)[] = [
  (marfa, id, text) => ({
    1: () => marfa.edit(id, { text }),
    2: () => marfa.edit(id, { note: "My note" }),
    10: () => marfa.edit(id, { text }),
  }),
  (marfa, id, text) => ({
    3: () => marfa.edit(id, { color: "blue" }),
    9: () => marfa.edit(id, { text }),
    13: () => marfa.edit(id, { text }),
  }),
  (marfa, id, text) => ({
    4: () => {
      marfa.setTags(id, ["mine", "kept"]);
    },
    5: () => {
      marfa.edit(id, { text });
      marfa.setTags(id, ["mine"]);
    },
  }),
  (marfa, id, text) => ({
    6: () => marfa.transition(id, "archived"),
    7: () => {
      marfa.trash(id);
    },
    10: () => marfa.transition(id, "archived"),
    11: () => marfa.edit(id, { text }),
  }),
  (marfa, id, text) => ({
    8: () => {
      marfa.trash(id);
    },
    11: () => marfa.edit(id, { text: `${text} twice` }),
  }),
  (marfa, id) => ({
    8: () => {
      marfa.purgeById(id);
    },
    9: () => {
      marfa.trash(id);
    },
  }),
  (marfa, id) => ({
    13: () => {
      marfa.trash(id);
    },
  }),
  (marfa, id) => ({
    13: () => {
      marfa.purgeById(id);
    },
  }),
];
const ways = 25;

async function cleanUp(run: Library): Promise<void> {
  const { marfa } = run;
  const rows = marfa.rows
    .filter(
      ({ type, properties }) =>
        type === highlightType && linkedId(properties) >= 1_000,
    )
    .map(({ id, properties }) => ({ id, highlight: linkedId(properties) }));
  for (const step of cleaning) {
    for (const { id, highlight } of rows)
      step(marfa, id, `Cleaned ${String(highlight)}`)[highlight % ways]?.();
    await run.once();
  }
  await run.walk();
}

/** Edits, bins and restores one highlight of each kind, and expects each to reach the copy its source last sent. */
async function reachesLive(run: Library, live: readonly number[]) {
  const { marfa, vendor } = run;
  const at = (way: number, state: string) => {
    const found = marfa.rows.find((row) => {
      const first = Number(row.source_id?.split(":").at(-1));
      return (
        row.type === highlightType &&
        row.state === state &&
        row.properties["readwise_source"] !== "marfa" &&
        first >= 1_000 &&
        first % ways === way
      );
    });
    if (found === undefined) throw new Error(`no row ${String(way)} ${state}`);
    return found;
  };
  const edited = at(1, "active");
  const binned = at(2, "active");
  const restored = at(7, "trashed");
  const archived = at(6, "archived");
  expect(live).toContain(linkedId(edited.properties));
  expect(live).toContain(linkedId(archived.properties));
  const posts = vendor.writes.filter(({ method }) => method === "POST").length;
  marfa.edit(edited.id, { text: "Edited after the return" });
  marfa.trash(binned.id);
  marfa.restore(restored.id);
  await run.once();
  marfa.edit(restored.id, { note: "Back again" });
  await run.once();
  expect(run.live(linkedId(edited.properties))?.text).toBe(
    "Edited after the return",
  );
  expect(run.live(linkedId(binned.properties))).toBeUndefined();
  const back = marfa.byId(restored.id);
  expect(live).toContain(linkedId(back.properties));
  expect(run.live(linkedId(back.properties))?.note).toBe("Back again");
  expect(back).toMatchObject({ state: "active" });
  expect(vendor.writes.filter(({ method }) => method === "POST")).toHaveLength(
    posts,
  );
}

const atSize = { sources: 20, each: 20 };
const manySources = { sources: 10, each: 15 };
const retitled = (index: number) => index % 50 === 0;

describe("every highlight of an app, deleted and sent again", () => {
  it.each<[string, Shape & typeof atSize, (run: Library) => Promise<number[]>]>(
    [
      [
        "with every deletion listed before the copies",
        { ...atSize, pageSize: 40 },
        async ({ vendor, walk, nextDay }) => {
          vendor.deleteSent(true);
          const live = vendor.sendAgain(retitled);
          nextDay();
          await walk();
          return live;
        },
      ],
      [
        "with every copy listed before the deletions",
        { ...manySources, pageSize: 40 },
        async ({ vendor, walk, nextDay }) => {
          const live = vendor.sendAgain(retitled);
          vendor.deleteSent();
          for (const { highlights } of vendor.sources) highlights.reverse();
          vendor.sources.reverse();
          nextDay();
          await walk();
          return live;
        },
      ],
      [
        "split across runs, with a restart in the middle",
        { ...atSize, pageSize: 8 },
        async ({ vendor, walk, nextDay, once }) => {
          vendor.deleteSent(true);
          const live = vendor.sendAgain(retitled);
          nextDay();
          vendor.fail("down", /^GET \/v2\/export\//, 110);
          await expect(once()).rejects.toThrow();
          expect(await walk()).toBeGreaterThan(1);
          return live;
        },
      ],
      [
        "deleted in one run and sent again in a later one",
        { ...manySources, pageSize: 40 },
        async ({ vendor, walk, nextDay }) => {
          vendor.deleteSent(true);
          nextDay();
          await walk();
          const live = vendor.sendAgain(retitled);
          nextDay();
          await walk();
          return live;
        },
      ],
      [
        "sent again in one run and deleted in a later one",
        { ...manySources, pageSize: 40 },
        async ({ vendor, walk, nextDay }) => {
          const live = vendor.sendAgain(retitled);
          nextDay();
          await walk();
          vendor.deleteSent();
          nextDay();
          await walk();
          return live;
        },
      ],
      [
        "in a read of only what changed",
        { ...manySources, pageSize: 40, incremental: true },
        async ({ vendor, walk, nextDay }) => {
          vendor.deleteSent(true);
          const live = vendor.sendAgain(retitled);
          await walk();
          nextDay();
          await walk();
          return live;
        },
      ],
      [
        "with Reader on",
        {
          ...manySources,
          pageSize: 200,
          settings: { readwise_reader: true },
        },
        async ({ vendor, walk, nextDay }) => {
          vendor.deleteSent(true);
          const live = vendor.sendAgain(retitled);
          nextDay();
          await walk();
          return live;
        },
      ],
      [
        "with no address, as Kindle's",
        { ...manySources, pageSize: 40, addresses: false },
        async ({ vendor, walk, nextDay }) => {
          vendor.deleteSent(true);
          const live = vendor.sendAgain(retitled);
          nextDay();
          await walk();
          return live;
        },
      ],
    ],
  )(
    "changes nothing %s, twice over",
    async (_, shape, happens) => {
      const run = await library(shape);
      await run.walk();
      await cleanUp(run);
      const before = seen(run);
      expect(before.filter(({ state }) => state === "archived")).toHaveLength(
        (2 * shape.sources * shape.each) / ways,
      );
      const sent = run.vendor.writes.length;
      let live: number[] = [];
      for (let times = 0; times < 2; times++) {
        live = await happens(run);
        expect(seen(run)).toEqual(before);
        expect(run.vendor.writes).toHaveLength(sent);
        expect(problems(run)).toEqual(["readwise:returned"]);
      }
      await reachesLive(run, live);
      const after = seen(run);
      run.nextDay();
      await run.walk();
      expect(seen(run)).toEqual(after);
    },
    300_000,
  );
});

/** A small library whose rows are named by the highlight each first held. */
async function few(shape: Shape = {}) {
  const run = await library({ sources: 1, each: 4, ...shape });
  await run.walk();
  const ids = new Map(
    run.rows(highlightType).map((row) => [linkedId(row.properties), row.id]),
  );
  return {
    ...run,
    id: (highlight: number): string => {
      const id = ids.get(highlight);
      if (id === undefined) throw new Error(`no row of ${String(highlight)}`);
      return id;
    },
    held: (highlight: number) => run.marfa.byId(ids.get(highlight) ?? ""),
    /** Every highlight deleted and sent again, then read whole. */
    returns: async (): Promise<number[]> => {
      run.vendor.deleteSent(true);
      const live = run.vendor.sendAgain();
      run.nextDay();
      await run.walk();
      return live;
    },
    source: () => {
      const [one] = run.vendor.sources;
      if (one === undefined) throw new Error("no source");
      return one;
    },
  };
}
const first = (id: number) =>
  `The passage numbered ${String(id)} that the app first sent`;
const sendings = (vendor: Vendor) =>
  vendor.writes.map(({ method, path }) => `${method} ${path}`);

describe('with "Take the source\'s copy"', () => {
  it("takes the source's words and keeps the person's as a highlight of its own, once", async () => {
    const run = await few({
      each: 6,
      settings: { readwise_returned_highlights: "Take the source's copy" },
    });
    const { marfa, id, held } = run;
    marfa.edit(id(1_000), { text: "Cleaned", note: "Mine", color: "blue" });
    marfa.setTags(id(1_000), ["kept"]);
    marfa.setTags(id(1_001), ["kept"]);
    marfa.edit(id(1_002), { text: "Cleaned and archived" });
    marfa.trash(id(1_003));
    marfa.trash(id(1_004));
    await run.once();
    marfa.transition(id(1_002), "archived");
    marfa.purgeById(id(1_004));
    await run.walk();
    const sent = run.vendor.writes.length;
    const before = run.rows(highlightType).length;

    const live = await run.returns();

    expect(held(1_000)).toMatchObject({
      state: "active",
      properties: {
        text: first(1_000),
        color: "yellow",
        canonical_key: `primary:highlight:${String(live[0])}`,
      },
    });
    expect(held(1_000).properties["note"] ?? "").toBe("");
    expect([...(marfa.tags.get(id(1_000)) ?? [])]).toEqual(
      expect.arrayContaining(["kept"]),
    );
    expect([...(marfa.tags.get(id(1_001)) ?? [])]).toEqual(["kept"]);
    expect(held(1_002)).toMatchObject({
      state: "archived",
      properties: { text: first(1_002) },
    });
    expect(held(1_003)).toMatchObject({ state: "trashed" });
    // Two copies, and the deleted two come in as new.
    expect(run.rows(highlightType)).toHaveLength(before + 4);
    for (const at of [3, 4])
      expect(run.row(live[at] ?? 0)).toMatchObject({ state: "active" });
    const copies = run
      .rows(highlightType)
      .filter((row) => marfa.tags.get(row.id)?.includes("my-version"));
    expect(
      copies.map(({ properties: { text, note } }) => [text, note]),
    ).toEqual(
      expect.arrayContaining([
        ["Cleaned", "Mine"],
        ["Cleaned and archived", undefined],
      ]),
    );
    expect(copies).toHaveLength(2);
    for (const copy of copies)
      expect(marfa.targetsOf(copy.id, excerpt)).toEqual([
        marfa.row("primary:source:100").id,
      ]);
    expect(problems(run)).toEqual(["readwise:returned"]);

    const settled = seen(run);
    const [copy] = copies;
    if (copy === undefined) throw new Error("no copy");
    run.nextDay();
    await run.walk();
    expect(seen(run)).toEqual(settled);
    marfa.edit(copy.id, { text: "Mine alone" });
    marfa.trash(copy.id);
    await run.walk();
    expect(run.vendor.writes).toHaveLength(sent);
    expect(problems(run)).toEqual(["readwise:returned"]);
  }, 60_000);
});

describe("one highlight at a time", () => {
  it("brings in a highlight that only resembles one Marfa holds or binned", async () => {
    const run = await few();
    const { marfa, vendor, id } = run;
    marfa.trash(id(1_001));
    await run.once();
    const source = run.source();
    const [one, two, three] = source.highlights;
    if (!one || !two || !three) throw new Error("no highlights");
    one.is_deleted = true;
    three.is_deleted = true;
    const old = "2026-07-01T09:00:00Z";
    const created = new Date().toISOString();
    source.highlights.push(
      // Another passage marked at the same address.
      {
        ...one,
        id: 5_001,
        text: "Another",
        highlighted_at: old,
        is_deleted: false,
      },
      // The same passage at another address.
      {
        ...two,
        id: 5_002,
        url: "https://app.example/snip/other",
        is_deleted: false,
      },
      // The passage the person binned, marked again since the last read.
      {
        ...two,
        id: 5_003,
        highlighted_at: new Date().toISOString(),
        created_at: created,
        is_deleted: false,
      },
      // The same place in the same source at another time, in other words.
      {
        ...three,
        id: 5_004,
        url: null,
        text: "Longer",
        highlighted_at: old,
        is_deleted: false,
      },
    );
    run.nextDay();
    await run.walk();
    for (const sent of [5_001, 5_002, 5_003, 5_004])
      expect(run.row(sent)).toMatchObject({ state: "active" });
    expect(run.held(1_000).state).toBe("archived");
    expect(run.held(1_001).state).toBe("trashed");
    expect(run.held(1_002).state).toBe("archived");
    expect(sendings(vendor)).toEqual(["DELETE /v2/highlights/1001/"]);
    expect(problems(run)).toEqual([]);
  });

  it("takes an edit a person makes at Readwise after a return", async () => {
    const run = await few();
    const { marfa, id, held } = run;
    marfa.edit(id(1_000), { text: "Cleaned", note: "Mine" });
    marfa.setTags(id(1_000), ["kept"]);
    await run.once();
    const [live = 0] = await run.returns();
    expect(held(1_000).properties).toMatchObject({
      text: "Cleaned",
      note: "Mine",
    });
    const there = run.live(live);
    if (there === undefined) throw new Error("no live copy");
    Object.assign(there, {
      text: "Edited at Readwise",
      updated_at: new Date().toISOString(),
      tags: [{ name: "theirs" }],
    });
    run.nextDay();
    await run.walk();
    expect(held(1_000).properties).toMatchObject({
      text: "Edited at Readwise",
      note: "Mine",
    });
    expect([...(marfa.tags.get(id(1_000)) ?? [])].sort()).toEqual([
      "kept",
      "theirs",
    ]);
  });

  it.each(["Keep mine", "Take the source's copy"])(
    'follows "%s" where the same highlight holds again what Marfa replaced',
    async (setting) => {
      const run = await few({
        settings: { readwise_returned_highlights: setting },
      });
      const { marfa, id, held } = run;
      marfa.edit(id(1_000), { text: "Cleaned", color: "blue" });
      marfa.edit(id(1_001), { text: "Cleaned" });
      await run.once();
      for (const [highlight, text] of [
        [1_000, first(1_000)],
        [1_001, "Edited at Readwise"],
      ] as const)
        Object.assign(run.live(highlight) ?? {}, {
          text,
          color: "yellow",
          updated_at: new Date().toISOString(),
        });
      const keeps = setting === "Keep mine";
      const sent = run.vendor.writes.length;
      for (let days = 0; days < 2; days++) {
        run.nextDay();
        await run.walk();
        expect(held(1_000).properties).toMatchObject(
          keeps
            ? { text: "Cleaned", color: "blue" }
            : { text: first(1_000), color: "yellow" },
        );
        expect(held(1_001).properties["text"]).toBe("Edited at Readwise");
        expect(problems(run)).toEqual(["readwise:returned"]);
        expect(marfa.problems.get("readwise")?.["readwise:returned"]).toMatch(
          /^1 highlight /,
        );
        expect(run.vendor.writes).toHaveLength(sent);
        expect(run.rows(highlightType)).toHaveLength(keeps ? 4 : 5);
      }
      marfa.edit(id(1_000), { text: "Cleaned again" });
      await run.once();
      expect(run.live(1_000)?.text).toBe("Cleaned again");
    },
  );

  it("does not bring in a highlight Marfa already made again after a restore", async () => {
    const run = await few();
    const { marfa, vendor, id } = run;
    marfa.edit(id(1_000), { text: "Cleaned" });
    await run.once();
    marfa.trash(id(1_000));
    await run.once();
    vendor.deleteSent(true);
    marfa.restore(id(1_000));
    await run.once();
    const made = linkedId(run.held(1_000).properties);
    expect(run.live(made)?.text).toBe("Cleaned");
    await run.walk();
    const before = seen(run);
    const sent = vendor.writes.length;
    for (let times = 0; times < 2; times++) {
      vendor.deleteSent(true);
      vendor.sendAgain();
      run.nextDay();
      await run.walk();
      expect(seen(run)).toEqual(
        before.map((row) => ({ ...row, state: "active" })),
      );
    }
    expect(vendor.writes).toHaveLength(sent);
    marfa.edit(id(1_000), { text: "Cleaned twice" });
    await run.once();
    expect(run.live(made)?.text).toBe("Cleaned twice");
  });

  it("matches nothing where two rows or two highlights fit, and still brings back nothing deleted", async () => {
    const run = await few({ addresses: false, each: 6 });
    const source = run.source();
    const same = { text: "Said twice", location: 5 };
    for (const one of source.highlights.slice(0, 2)) {
      Object.assign(one, same);
      one.highlighted_at = "2026-08-01T09:00:00Z";
    }
    run.nextDay();
    await run.walk();
    run.marfa.trash(run.id(1_003));
    await run.once();
    const [one, , three, binned] = source.highlights;
    if (!one || !three || !binned) throw new Error("no highlights");
    run.vendor.deleteSent(true);
    source.highlights.push(
      { ...one, id: 5_001, is_deleted: false },
      { ...three, id: 5_002, is_deleted: false },
      { ...three, id: 5_003, is_deleted: false },
      { ...binned, id: 5_004, is_deleted: false },
      { ...binned, id: 5_005, is_deleted: false },
    );
    run.nextDay();
    await run.walk();
    for (const sent of [5_001, 5_002, 5_003])
      expect(run.row(sent)).toMatchObject({ state: "active" });
    for (const sent of [5_004, 5_005]) expect(() => run.row(sent)).toThrow();
    expect(run.held(1_003).state).toBe("trashed");
  });

  it("holds a copy back while the highlight it doubles still stands, then brings it in", async () => {
    const run = await few();
    run.vendor.sendAgain();
    const [copy] = run.source().highlights.slice(4);
    run.nextDay();
    await run.walk();
    expect(run.rows(highlightType)).toHaveLength(4);
    expect(problems(run)).toEqual([]);
    if (copy === undefined) throw new Error("no copy");
    copy.created_at = new Date(Date.now() - 3 * day).toISOString();
    run.nextDay();
    await run.walk();
    expect(run.rows(highlightType)).toHaveLength(5);
    expect(run.row(copy.id)).toMatchObject({ state: "active" });
  });

  it("keeps the row of a Reader highlight that Highlights deleted and Reader sent back", async () => {
    const run = await few();
    run.vendor.sources.push({
      user_book_id: 300,
      source: "reader",
      external_id: "doc-9",
      title: "Article",
      highlights: [
        {
          id: 3_001,
          external_id: "hi-9",
          text: "Marked in Reader",
          url: "https://read.readwise.io/read/hi-9",
          highlighted_at: "2026-08-01T09:00:00Z",
        },
      ],
    });
    await run.walk();
    const { id } = run.row(3_001);
    run.marfa.edit(id, { text: "Mine" });
    await run.walk();
    const [marked] = run.vendor.sources.at(-1)?.highlights ?? [];
    if (marked === undefined) throw new Error("no highlight");
    const back = { ...marked, id: 3_002 };
    marked.is_deleted = true;
    run.vendor.sources.at(-1)?.highlights.push(back);
    run.nextDay();
    await run.walk();
    expect(run.marfa.byId(id)).toMatchObject({
      state: "active",
      properties: { canonical_key: "primary:highlight:3002", text: "Mine" },
    });
  });
});

describe("a run that stops or fails", () => {
  it.each<[string, (run: Awaited<ReturnType<typeof few>>) => string]>([
    ["a highlight", ({ id }) => `PATCH /items/${id(1_005)}`],
    ["its state", () => "PUT /connectors/connector-1/state"],
    ["what both sides agreed", () => "POST /connectors/connector-1/agreements"],
    ["a lookup", () => "POST /items/lookup"],
  ])(
    "knows every returned highlight again after Marfa refuses %s",
    async (_, routeOf) => {
      const run = await few({ each: 12 });
      const { marfa, vendor, id } = run;
      marfa.edit(id(1_000), { text: "Cleaned", note: "Mine" });
      marfa.setTags(id(1_000), ["kept"]);
      marfa.setTags(id(1_001), ["kept"]);
      await run.once();
      marfa.trash(id(1_002));
      await run.walk();
      const before = seen(run);
      vendor.deleteSent(true);
      vendor.sendAgain(retitled);
      run.nextDay();
      let failed = 0;
      for (let allowed = 0; allowed < 12; allowed++) {
        let left = allowed;
        marfa.refuseWhere(routeOf(run), () => left-- <= 0, 400, "refused");
        await run.once().catch(() => failed++);
        marfa.stopRefusing();
        expect(seen(run)).toEqual(before);
      }
      expect(failed).toBeGreaterThan(0);
      run.nextDay();
      await run.walk();
      expect(seen(run)).toEqual(before);
      expect(problems(run)).toEqual(["readwise:returned"]);
    },
    120_000,
  );
});

describe("what Readwise deletes", () => {
  it("archives a row whose highlight is deleted while it was edited in Marfa, with the edit", async () => {
    const run = await few();
    run.marfa.edit(run.id(1_000), { text: "Edited" });
    const [one] = run.source().highlights;
    if (one === undefined) throw new Error("no highlight");
    one.is_deleted = true;
    run.nextDay();
    await run.walk();
    run.nextDay();
    await run.walk();
    expect(run.held(1_000)).toMatchObject({
      state: "archived",
      properties: { text: "Edited" },
    });
  });

  it("archives nothing until it has read every copy", async () => {
    const run = await few({ each: 60, pageSize: 1 });
    const { held } = run;
    const [one] = run.source().highlights;
    if (one === undefined) throw new Error("no highlight");
    run.source().highlights.push({ ...one, id: 5_001 });
    one.is_deleted = true;
    run.nextDay();
    await run.once();
    expect(run.progress()?.["walk"]).toBeDefined();
    expect(held(1_000)).toMatchObject({ state: "active" });
    await run.walk();
    expect(held(1_000)).toMatchObject({
      state: "active",
      properties: { canonical_key: "primary:highlight:5001" },
    });
  });

  it("holds a mass deletion until it is confirmed", async () => {
    const run = await few({ each: 30 });
    run.vendor.deleteSent(true);
    run.nextDay();
    await run.walk();
    expect(
      run.rows(highlightType).every(({ state }) => state === "active"),
    ).toBe(true);
    expect(problems(run)).toHaveLength(1);
    expect(problems(run)[0]).toContain("archives");
  });
});

it.each([
  ["that only read", { on: false }],
  ["that sent Reader's", { on: true }],
])(
  "sends nothing from before the update of a version %s, and keeps it through a return",
  async (_, carried) => {
    const run = await few({ each: 8 });
    const { marfa, vendor, id } = run;
    const state = marfa.connectorState;
    if (state === undefined) throw new Error("no state");
    state["carried"] = { [highlightType]: carried, "readwise.source": carried };
    Reflect.deleteProperty(run.progress() ?? {}, "finished");
    marfa.edit(id(1_000), { text: "Cleaned", note: "Mine" });
    marfa.setTags(id(1_001), ["kept"]);
    marfa.transition(id(1_002), "archived");
    marfa.trash(id(1_003));
    marfa.trash(id(1_004));
    marfa.edit(marfa.row("primary:source:100").id, { title: "My title" });
    const before = seen(run);
    await run.walk();
    expect(vendor.writes).toEqual([]);
    expect(seen(run)).toEqual(before);
    marfa.purgeById(id(1_004));
    await run.walk();
    const live = await run.returns();
    expect(vendor.writes).toEqual([]);
    expect(seen(run)).toEqual(before.filter((row) => row.id !== id(1_004)));
    marfa.edit(id(1_000), { text: "Cleaned again" });
    await run.once();
    expect(run.live(live[0] ?? 0)?.text).toBe("Cleaned again");
  },
);

it("reads Readwise no more on a quiet day than its pages", async () => {
  const run = await library({ sources: 2, each: 20, pageSize: 10 });
  await run.walk();
  await run.walk();
  const reads = async () => {
    run.vendor.requests.length = 0;
    await run.walk();
    return run.vendor.requests.length;
  };
  run.nextDay();
  expect(await reads()).toBe(4);
  const { vendor, marfa } = run;
  for (const { id } of run.rows(highlightType).slice(0, 5)) marfa.trash(id);
  await run.walk();
  vendor.deleteSent(true);
  vendor.sendAgain();
  run.nextDay();
  expect(await reads()).toBe(16);
  run.nextDay();
  expect(await reads()).toBe(8);
});

it("keeps its notes of returned highlights within a bound and still brings back nothing deleted", async () => {
  const run = await few();
  run.marfa.trash(run.id(1_000));
  await run.walk();
  const saved = run.progress();
  if (saved === undefined) throw new Error("no progress");
  saved["returned"] = Array.from({ length: 3_000 }, (_, at) => [
    50_000 + at,
    60_000 + at,
  ]);
  const [live] = await run.returns();
  const returned = run.progress()?.["returned"] as number[][];
  expect(returned.length).toBeLessThanOrEqual(3_000);
  expect(returned.at(-1)).toEqual([live, 1_000]);
  expect(run.rows(highlightType)).toHaveLength(4);
  // As where the note of it was the one dropped.
  returned.pop();
  run.nextDay();
  await run.walk();
  expect(run.rows(highlightType)).toHaveLength(4);
});
