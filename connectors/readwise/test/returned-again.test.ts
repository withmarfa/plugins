import { describe, expect, it } from "vitest";
import {
  day,
  doubled,
  few,
  first,
  highlightType,
  linkedId,
  problems,
  seen,
  sendings,
} from "./returned-library.js";

describe("a library an earlier sending doubled", () => {
  it.each([
    ["in the first run of this version", false],
    ["after a run of this version", true],
  ])(
    "changes nothing when its app sends every highlight a third time %s",
    async (_, updated) => {
      const run = await doubled({ each: 8 });
      const { marfa, copyOf, vendor } = run;
      expect(run.rows(highlightType)).toHaveLength(16);
      const clean = [0, 1, 2, 3, 4, 5].map((at) => copyOf(1_000 + at));
      const [edited, tagged, archived, binned, purged, noted] = clean as [
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      marfa.edit(edited, { text: "Cleaned", color: "blue" });
      marfa.setTags(tagged, ["mine"]);
      marfa.edit(archived, { text: "Cleaned and archived" });
      marfa.transition(archived, "archived");
      marfa.trash(binned);
      marfa.trash(purged);
      marfa.purgeById(purged);
      marfa.edit(noted, { note: "My note" });
      if (updated) await run.walk();
      const before = seen(run);
      for (let times = 0; times < 2; times++) {
        const live = await run.returns();
        expect(seen(run)).toEqual(before);
        expect(sendings(vendor)).toEqual([]);
        expect(problems(run)).toContain("readwise:returned");
        expect(
          [edited, tagged, archived].map((id) =>
            linkedId(marfa.byId(id).properties),
          ),
        ).toEqual(live.slice(0, 3));
      }
    },
  );

  it.each([true, false, "shared"] as const)(
    "keeps a copy cleaned up at Readwise, and one then binned, addresses %s",
    async (addresses) => {
      const run = await doubled({ addresses });
      const { marfa, vendor, copyOf } = run;
      const [cleaned, binned, purged] = [1_000, 1_001, 1_002].map(copyOf) as [
        string,
        string,
        string,
      ];
      for (const id of [cleaned, binned, purged])
        Object.assign(run.live(linkedId(marfa.byId(id).properties)) ?? {}, {
          text: `Cleaned at Readwise ${id}`,
          updated_at: new Date().toISOString(),
        });
      run.nextDay();
      await run.walk();
      expect(marfa.byId(cleaned).properties["text"]).toMatch(/^Cleaned/);
      marfa.trash(binned);
      marfa.trash(purged);
      await run.walk();
      marfa.purgeById(purged);
      await run.walk();
      const before = seen(run);
      const sent = sendings(vendor);
      for (let times = 0; times < 2; times++) {
        const live = await run.returns();
        expect(seen(run)).toEqual(before);
        expect(linkedId(marfa.byId(cleaned).properties)).toBe(live[0]);
      }
      expect(sendings(vendor)).toEqual(sent);
    },
  );

  it.each([
    ["the next one", false, true],
    ["it", true, false],
    ["each of them", true, true],
  ])(
    "keeps a copy cleaned up at Readwise where %s came under a source of its own",
    async (_, earlier, next) => {
      const run = await doubled({ addresses: false }, () => earlier);
      const { marfa, vendor, copyOf } = run;
      const [cleaned, binned] = [copyOf(1_000), copyOf(1_001)];
      for (const id of [cleaned, binned])
        Object.assign(run.live(linkedId(marfa.byId(id).properties)) ?? {}, {
          text: "Cleaned at Readwise",
          updated_at: new Date().toISOString(),
        });
      run.nextDay();
      await run.walk();
      marfa.trash(binned);
      await run.walk();
      const before = seen(run).filter(({ type }) => type === highlightType);
      vendor.deleteSent(true);
      const [live] = vendor.sendAgain(() => next);
      run.nextDay();
      await run.walk();
      expect(seen(run).filter(({ type }) => type === highlightType)).toEqual(
        before,
      );
      expect(linkedId(marfa.byId(cleaned).properties)).toBe(live);
    },
  );

  it.each([
    ["an earlier row with no address", false, 1],
    ["a later row with an address of its own", true, 0],
  ])(
    "never takes %s for a deleted passage marked at the same place and time",
    async (_, addresses, binned) => {
      const run = await few({ addresses });
      const { marfa } = run;
      const pair = run.source().highlights.slice(0, 2);
      const [gone, kept] = binned === 0 ? pair : pair.toReversed();
      if (!gone || !kept) throw new Error("no highlights");
      Object.assign(kept, {
        text: "Other words",
        location: gone.location,
        highlighted_at: gone.highlighted_at,
      });
      run.nextDay();
      await run.walk();
      marfa.trash(run.id(gone.id));
      await run.walk();
      kept.is_deleted = true;
      run.source().highlights.push({ ...gone, id: 5_001, is_deleted: false });
      run.nextDay();
      await run.walk();
      expect(() => run.row(5_001)).toThrow();
      expect(run.held(gone.id).state).toBe("trashed");
      expect(run.held(kept.id)).toMatchObject({
        state: "archived",
        properties: {
          text: "Other words",
          canonical_key: `primary:highlight:${String(kept.id)}`,
        },
      });
    },
  );

  it("tells apart two passages marked at one place and time, where one was cleaned up at Readwise and binned", async () => {
    const run = await few({ addresses: false });
    const { marfa, vendor } = run;
    const [one, other] = run.source().highlights;
    if (!one || !other) throw new Error("no highlights");
    Object.assign(other, {
      location: one.location,
      highlighted_at: one.highlighted_at,
    });
    run.nextDay();
    await run.walk();
    const settings = run.settings;
    settings["readwise_returned_highlights"] = "Take the source's copy";
    const [first = 0, second = 0] = await run.returns();
    delete settings["readwise_returned_highlights"];
    Object.assign(run.live(first) ?? {}, {
      text: "Cleaned at Readwise",
      updated_at: new Date().toISOString(),
    });
    run.nextDay();
    await run.walk();
    marfa.trash(run.row(first).id);
    await run.walk();
    const kept = run.row(second).id;
    const before = seen(run);
    vendor.deleteSent(true);
    const live = vendor.sendAgain();
    // The other passage comes back a run before the one in the bin does.
    const [late] = run.source().highlights.splice(
      run.source().highlights.findIndex(({ id }) => id === live[0]),
      1,
    );
    if (late === undefined) throw new Error("no copy");
    run.nextDay();
    await run.walk();
    run.source().highlights.push(late);
    run.nextDay();
    await run.walk();
    expect(seen(run)).toEqual(before);
    expect(linkedId(marfa.byId(kept).properties)).toBe(live[1]);
  });

  it.each(["archived", "trashed"] as const)(
    "gives a reworded passage its own copy where another at its place and time was %s",
    async (state) => {
      const run = await few({ addresses: false });
      const { marfa } = run;
      const [one, other] = run.source().highlights;
      if (!one || !other) throw new Error("no highlights");
      Object.assign(other, {
        location: one.location,
        highlighted_at: one.highlighted_at,
      });
      // The stub remembers what the app first sent from here on, and deletes nothing yet.
      run.vendor.deleteSent();
      run.nextDay();
      await run.walk();
      const reworded = run.row(other.id).id;
      const put = run.row(one.id).id;
      if (state === "trashed") marfa.trash(put);
      else marfa.transition(put, "archived");
      Object.assign(other, {
        text: "Cleaned at Readwise",
        updated_at: new Date().toISOString(),
      });
      run.nextDay();
      await run.walk();
      const [, copy] = await run.returns();
      expect(linkedId(marfa.byId(reworded).properties)).toBe(copy);
      expect(marfa.byId(put).state).toBe(state);
    },
  );

  it("loses no edit where this version doubled it when its wait ended", async () => {
    const run = await few();
    const { marfa, vendor } = run;
    const copies = vendor.sendAgain();
    for (const id of copies)
      Object.assign(run.live(id) ?? {}, {
        created_at: new Date(Date.now() - 3 * day).toISOString(),
      });
    run.nextDay();
    await run.walk();
    expect(run.rows(highlightType)).toHaveLength(8);
    const copy = run.row(copies[0] ?? 0).id;
    marfa.edit(copy, { text: "Cleaned" });
    marfa.edit(run.id(1_001), { text: "Cleaned the first" });
    marfa.trash(run.row(copies[1] ?? 0).id);
    await run.walk();
    await run.returns();
    expect(marfa.byId(copy)).toMatchObject({
      state: "active",
      properties: { text: "Cleaned" },
    });
    expect(run.held(1_000).state).toBe("archived");
    expect(run.held(1_001)).toMatchObject({
      state: "active",
      properties: { text: "Cleaned the first" },
    });
    expect(run.rows(highlightType)).toHaveLength(8);
  });

  it("gives each copy a row of its own where two highlights look the same", async () => {
    const run = await few({ addresses: false });
    const same = { text: "Said twice", location: 5 };
    for (const one of run.source().highlights.slice(0, 2))
      Object.assign(one, same, { highlighted_at: "2026-08-01T09:00:00Z" });
    run.nextDay();
    await run.walk();
    run.marfa.edit(run.id(1_000), { text: "Cleaned one" });
    run.marfa.edit(run.id(1_001), { text: "Cleaned the other" });
    await run.walk();
    const before = seen(run);
    await run.returns();
    expect(seen(run)).toEqual(before);
  });
});

describe("one process that runs many times", () => {
  it("sends an edit made in Marfa after a return", async () => {
    const run = await few();
    const { marfa, id } = run;
    marfa.edit(id(1_000), { text: "Cleaned" });
    await run.once();
    const [live = 0] = await run.returns();
    marfa.edit(id(1_000), { text: "Cleaned again", note: "Mine" });
    run.nextDay();
    await run.walk();
    expect(run.live(live)).toMatchObject({
      text: "Cleaned again",
      note: "Mine",
    });
  });

  it("sends an edit still waiting when the return is read", async () => {
    const run = await few();
    const { marfa, vendor, id, held } = run;
    marfa.edit(id(1_000), { text: "Cleaned once" });
    await run.walk();
    vendor.writes.splice(0, Infinity);
    marfa.edit(id(1_000), { text: "Cleaned" });
    marfa.setTags(id(1_000), ["mine"]);
    const [live = 0] = await run.returns();
    await run.once();
    expect(held(1_000).properties["text"]).toBe("Cleaned");
    expect(run.live(live)).toMatchObject({ text: "Cleaned" });
    expect(sendings(vendor)).toEqual([
      `PATCH /v2/highlights/${String(live)}/`,
      `POST /v2/highlights/${String(live)}/tags/`,
    ]);
  });
});

it("keeps the row of a highlight changed later than its copy", async () => {
  const run = await few();
  const { vendor, held } = run;
  Object.assign(run.live(1_000) ?? {}, {
    note: "Added at Readwise",
    updated_at: new Date().toISOString(),
  });
  run.nextDay();
  await run.walk();
  vendor.deleteSent(true);
  const live = vendor.sendAgain();
  for (const id of live)
    Object.assign(run.live(id) ?? {}, { updated_at: "2026-09-02T09:00:00Z" });
  run.nextDay();
  await run.walk();
  expect(held(1_000)).toMatchObject({
    state: "active",
    properties: {
      canonical_key: `primary:highlight:${String(live[0])}`,
      note: "Added at Readwise",
    },
  });
  Object.assign(run.live(live[0] ?? 0) ?? {}, {
    note: "Changed at Readwise",
    updated_at: new Date().toISOString(),
  });
  run.nextDay();
  await run.walk();
  expect(held(1_000).properties["note"]).toBe("Changed at Readwise");
});

it("knows a highlight marked since the last whole read, where others return with it", async () => {
  const run = await few();
  const [one] = run.source().highlights;
  if (one === undefined) throw new Error("no highlight");
  run.source().highlights.push({
    ...one,
    id: 1_900,
    url: "https://app.example/snip/1900",
    text: "Marked today",
    highlighted_at: new Date().toISOString(),
  });
  await run.walk();
  const { id } = run.row(1_900);
  run.marfa.edit(id, { text: "Cleaned" });
  await run.walk();
  const saved = run.progress();
  if (saved !== undefined) saved["finished"] = "2026-09-01T09:00:00Z";
  const before = seen(run);
  await run.returns();
  expect(seen(run)).toEqual(before);
});

it("knows returned highlights where no progress was saved", async () => {
  const run = await few();
  const { marfa, id } = run;
  marfa.edit(id(1_000), { text: "Cleaned" });
  marfa.trash(id(1_001));
  await run.walk();
  const before = seen(run);
  for (const field of ["completed", "finished", "fullAt"])
    Reflect.deleteProperty(run.progress() ?? {}, field);
  await run.returns();
  expect(seen(run)).toEqual(before);
});

describe("a highlight like one the person deleted", () => {
  it.each([
    ["went to the bin", false],
    ["was purged", true],
  ])(
    "comes in where it was marked after the first one %s",
    async (_, purged) => {
      const run = await few({ addresses: false });
      const { marfa, id } = run;
      marfa.trash(id(1_000));
      if (purged) marfa.purgeById(id(1_000));
      const after = new Date().toISOString();
      await run.walk();
      const [one] = run.source().highlights;
      if (one === undefined) throw new Error("no highlight");
      run
        .source()
        .highlights.push(
          { ...one, id: 5_001, highlighted_at: after, is_deleted: false },
          { ...one, id: 5_002, is_deleted: false },
        );
      run.nextDay();
      await run.walk();
      expect(run.row(5_001)).toMatchObject({ state: "active" });
      expect(() => run.row(5_002)).toThrow();
    },
  );

  it("waits, and says so, while the first one still stands at Readwise", async () => {
    const run = await few({
      settings: { readwise_reader_inbound_only: true },
    });
    const { marfa, vendor, id } = run;
    marfa.trash(id(1_000));
    await run.walk();
    const [live = 0] = vendor.sendAgain();
    Object.assign(run.live(live) ?? {}, {
      created_at: new Date(Date.now() - 3 * day).toISOString(),
    });
    for (let days = 0; days < 2; days++) {
      run.nextDay();
      await run.walk();
      expect(() => run.row(live)).toThrow();
      expect(marfa.problems.get("readwise")).toEqual({
        "readwise:returned-waiting": expect.stringMatching(
          /^1 highlight .* is still in Readwise/,
        ) as unknown,
      });
      await run.walk();
      expect(problems(run)).toEqual(["readwise:returned-waiting"]);
    }
    const [one] = run.source().highlights;
    if (one !== undefined) one.is_deleted = true;
    run.nextDay();
    await run.walk();
    expect(problems(run)).toEqual(["readwise:returned"]);
    expect(() => run.row(live)).toThrow();
  });
});

describe("an address", () => {
  const changed = {
    text: "The app's words, changed",
    highlighted_at: "2026-07-01T09:00:00Z",
    is_deleted: false,
  };

  it("is a match on its own where one highlight was marked there", async () => {
    const run = await few();
    run.marfa.edit(run.id(1_000), { text: "Cleaned" });
    run.marfa.trash(run.id(1_001));
    await run.walk();
    const before = seen(run);
    const [one, two] = run.source().highlights;
    if (!one || !two) throw new Error("no highlights");
    one.is_deleted = true;
    run
      .source()
      .highlights.push(
        { ...one, ...changed, id: 5_001 },
        { ...two, ...changed, id: 5_002 },
      );
    run.nextDay();
    await run.walk();
    expect(seen(run)).toEqual(before);
  });

  it.each([
    ["while its row is active", false],
    ["once its row is archived", true],
  ])(
    "does not hide another passage marked there after the first was deleted at Readwise, %s",
    async (_, archived) => {
      const run = await few();
      run.marfa.edit(run.id(1_000), { note: "Mine" });
      await run.walk();
      const [one] = run.source().highlights;
      if (one === undefined) throw new Error("no highlight");
      one.is_deleted = true;
      // Marked offline before the last read ended, and passed on after it.
      const marked = new Date(Date.now() - 60_000).toISOString();
      if (archived) {
        run.nextDay();
        await run.walk();
      }
      run.source().highlights.push({
        ...one,
        id: 5_001,
        text: "Another passage of the page",
        note: "",
        location: 777,
        highlighted_at: marked,
        created_at: new Date().toISOString(),
        is_deleted: false,
      });
      run.nextDay();
      await run.walk();
      expect(run.row(5_001)).toMatchObject({
        state: "active",
        properties: { text: "Another passage of the page" },
      });
      expect(run.held(1_000)).toMatchObject({
        state: "archived",
        properties: { note: "Mine", text: first(1_000) },
      });
    },
  );

  it.each([
    ["its place", { location: 0 }],
    ["its words", { location: 777, text: first(1_000) }],
  ])("still names a copy dated later that keeps %s", async (_, kept) => {
    const run = await few();
    run.marfa.edit(run.id(1_000), { text: "Cleaned" });
    await run.walk();
    const before = seen(run);
    const [one] = run.source().highlights;
    if (one === undefined) throw new Error("no highlight");
    one.is_deleted = true;
    run.source().highlights.push({
      ...one,
      text: "The app's words, changed",
      ...kept,
      id: 5_001,
      highlighted_at: new Date(Date.now() - 60_000).toISOString(),
      is_deleted: false,
    });
    run.nextDay();
    await run.walk();
    expect(seen(run)).toEqual(before);
  });

  it("is none where several were marked there, in their own words", async () => {
    const run = await few();
    const url = "https://app.example/page";
    for (const one of run.source().highlights) one.url = url;
    run.nextDay();
    await run.walk();
    const [one] = run.source().highlights;
    if (one === undefined) throw new Error("no highlight");
    one.is_deleted = true;
    run.source().highlights.push({ ...one, ...changed, id: 5_001 });
    run.nextDay();
    await run.walk();
    expect(run.row(5_001)).toMatchObject({ state: "active" });
    expect(run.held(1_000).state).toBe("archived");
  });
});
