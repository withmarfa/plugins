import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defineConnector,
  type Change,
  type ConnectionDefinition,
  type Entry,
  type Item,
} from "../src/define.js";
import { Unreachable } from "../src/rows.js";
import { Harness, linkedType, testFields } from "./harness.js";
import { start } from "./installed.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.grants = {
    type_permissions: { [linkedType.id]: "write" },
    edge_permissions: {
      "parent-of": "write",
      [nearTo.id]: "write",
      [relatedTo.id]: "write",
    },
  };
  harness.server.installConnection(nearTo);
  harness.server.installConnection(relatedTo);
});
afterEach(() => harness.close());

const childOf: ConnectionDefinition = {
  id: "child-of",
  cardinality: "many-to-one",
  cascade_on_delete: "cascade",
  from_type_constraints: [linkedType.id],
  to_type_constraints: [linkedType.id],
};

const nearTo: ConnectionDefinition = {
  id: "near-to",
  cardinality: "many-to-many",
  from_type_constraints: [linkedType.id],
  to_type_constraints: [linkedType.id],
  property_schema: { position: { type: "number" } },
};
const relatedTo: ConnectionDefinition = {
  id: "related-to",
  cardinality: "many-to-many",
  from_type_constraints: [linkedType.id],
  to_type_constraints: [linkedType.id],
};

interface Page {
  title?: string;
  note?: string;
  tags?: string[];
  favorite?: boolean;
  under?: string;
  near?: string[];
  // The place of each of those, where the vendor keeps one.
  places?: number[];
  related?: string[];
  at?: string;
}

// A vendor that deletes for good, with what is under the item.
function service(
  pages: Record<string, Page>,
  owns?: (entry: Entry) => boolean,
) {
  const held = new Map(Object.entries(pages));
  const use: {
    // What the run reads before the vendor's user changes it again.
    unread?: ReadonlySet<string>;
    fault?: "before" | "after" | undefined;
    remakes?: "limited" | "down" | undefined;
    journals?: boolean;
    // Runs once the item is read for its delete.
    asRead?: () => void;
    // Deletes with nothing read again.
    blind?: boolean;
    // What the connector keeps beside the entry.
    value?: string;
    // The item that the vendor never deletes.
    keeps?: string;
  } = {};
  const made: Change[] = [];
  const kept: boolean[] = [];
  const since: (readonly string[])[] = [];
  const entry = (id: string, page: Page): Entry => ({
    source_id: id,
    properties: { title: page.title ?? id, note: page.note, vendor_id: id },
    ...(owns === undefined && {
      connections: {
        [childOf.id]:
          page.under === undefined
            ? []
            : [{ type: linkedType.id, id: page.under }],
        [nearTo.id]: (page.near ?? []).map((one, at) => ({
          type: linkedType.id,
          id: one,
          ...(page.places !== undefined && { position: page.places[at] ?? 0 }),
        })),
        [relatedTo.id]: (page.related ?? []).map((one) => ({
          type: linkedType.id,
          id: one,
        })),
      },
    }),
    tags: page.tags ?? [],
    favorite: page.favorite === true,
    ...(page.at !== undefined && { changed_at: page.at }),
  });
  const linkOf = ({ item }: Pick<Change, "item">) =>
    String(item.properties["vendor_id"]);
  const drop = (id: string) => {
    if (id !== use.keeps) held.delete(id);
  };
  const connector = defineConnector({
    name: "test",
    source: "test",
    ...(owns === undefined && {
      connections: [childOf, nearTo, relatedTo],
      symmetric: [relatedTo.id],
    }),
    types: [
      {
        name: "entry",
        type: linkedType,
        fields: testFields,
        tags: true,
        favorite: true,
        ...(owns !== undefined && {
          policy: (_item, entry) =>
            entry === undefined || owns(entry) ? {} : { owned: false },
        }),
      },
    ],
    async run(context) {
      await context.upsert(
        linkedType.id,
        [...held]
          .filter(([id]) => use.unread?.has(id) !== true)
          .map(([id, page]) => entry(id, page)),
      );
    },
    async onChange(change, context) {
      const { item, kind, changed } = change;
      const id = linkOf(change);
      const page = held.get(id);
      const journal = async (send: () => void) => {
        const intent =
          use.journals === true
            ? (context.outbound.get(item.id) ??
              (await context.outbound.save(change, {
                request: null,
                baseline: null,
              })))
            : undefined;
        send();
        if (intent !== undefined)
          await context.outbound.acknowledge(item.id, intent.token);
      };
      if (kind === "purged" || page === undefined) {
        await journal(() => {
          drop(id);
        });
        return undefined;
      }
      if (kind !== "trashed") {
        for (const field of ["title", "note"] as const) {
          const value = item.properties[field];
          if (changed.has(field))
            page[field] = typeof value === "string" ? value : "";
        }
        const { [childOf.id]: moved, [nearTo.id]: beside } =
          change.connections ?? {};
        const links = (rows: readonly Item[] = []) =>
          rows.map((one) => linkOf({ item: one }));
        if (moved !== undefined) {
          const [over] = links(moved.added);
          Reflect.deleteProperty(page, "under");
          if (over !== undefined) page.under = over;
        }
        if (beside !== undefined)
          page.near = [
            ...(page.near ?? []).filter(
              (one) => !links(beside.removed).includes(one),
            ),
            ...links(beside.added),
          ];
        return entry(id, page);
      }
      const under = [...held].filter(([, one]) => one.under === id);
      const { items } = await context.inspect(linkedType.id, {
        links: under.map(([one]) => one),
      });
      for (const row of use.blind === true ? [] : [item, ...items]) {
        const link = linkOf({ item: row });
        const one = held.get(link);
        if (one === undefined) continue;
        if (row.state === "trashed")
          kept.push(
            await context.keepBeforeTrash(row, use.value, entry(link, one)),
          );
        else since.push(await context.changedSince(row, entry(link, one)));
      }
      use.asRead?.();
      await journal(() => {
        const { fault } = use;
        use.fault = undefined;
        if (fault === "before") throw new Unreachable("not sent");
        for (const [one] of [[id] as const, ...under]) drop(one);
        if (fault === "after") throw new Unreachable("the answer was lost");
      });
      return undefined;
    },
    async remake(change, context) {
      const { item, tags, favorite, connections } = change;
      if (held.has(linkOf(change))) return false;
      made.push(change);
      if (use.remakes === "down") throw new Unreachable("down");
      if (use.remakes === "limited")
        throw new Unreachable("limited", {
          requestNotApplied: true,
          retryAt: new Date(harness.clock.now().getTime() + 1000).toISOString(),
        });
      const id = `${linkOf(change)}+`;
      const { title, note } = item.properties;
      const over = connections?.[childOf.id]?.added[0];
      held.set(id, {
        title: String(title),
        ...(typeof note === "string" && { note }),
        tags: [...(tags?.added ?? [])],
        ...(favorite === true && { favorite }),
        ...(over !== undefined && { under: linkOf({ item: over }) }),
        ...(pages["a"]?.at !== undefined && { at: now() }),
      });
      await context.setLink(item, id, "id");
      return true;
    },
  });
  const run = () => start(connector, harness.runtime(["--once"], {}));
  return {
    held,
    use,
    made,
    kept,
    since,
    run,
    once: async () => {
      const code = await run();
      expect(code, harness.lines.join("\n")).toBe(0);
      harness.clock.advance(60_000);
      harness.server.advance(60_000);
    },
  };
}

const now = (): string => {
  harness.server.advance(1000);
  return new Date(harness.server.time).toISOString();
};
const row = (id: string) => harness.server.row(id);
const newer = (id: string) => harness.agreement(row(id).id)?.["newer"];
// Without what every run says of a purged item that the vendor still holds.
const problems = () => {
  const all = { ...harness.problems() };
  delete all["remembered"];
  return all;
};
const said = () => Object.keys(problems());

async function binned(id: string, f: ReturnType<typeof service>) {
  harness.server.trash(row(id).id);
  await f.once();
}
async function restored(id: string, f: ReturnType<typeof service>) {
  harness.server.restore(row(id).id);
  await f.once();
  await f.once();
}

const old = { title: "One", note: "Old" };
const theirs = { title: "One", note: "Theirs" };
const known = new Set<string>();

describe.each([
  ["the run read", known, false],
  ["the run read, and the connector no more", known, true],
  ["only the connector read, just before the delete", new Set(["a"]), false],
])("what the vendor changed before the trash, which %s", (_, unread, blind) => {
  const serving = (pages: Record<string, Page>) => {
    const f = service(pages);
    f.use.blind = blind;
    return f;
  };
  const changed = async (to: Page, from: Page = old) => {
    const f = serving({ a: { ...from, at: now() } });
    await f.once();
    f.use.unread = unread;
    f.held.set("a", { ...to, at: now() });
    return f;
  };

  it("is there again after a restore, and on the row", async () => {
    const f = await changed(theirs);
    await binned("a", f);
    expect([...f.held]).toEqual([]);
    expect(row("a").properties["note"]).toBe("Old");
    await restored("a", f);
    expect([...f.held]).toMatchObject([["a+", theirs]]);
    expect(row("a").properties["note"]).toBe("Theirs");
    expect(newer("a")).toBeUndefined();
    expect(said()).toEqual([]);
  });

  it("is left empty where the vendor cleared it", async () => {
    const f = await changed({ title: "One" });
    await binned("a", f);
    await restored("a", f);
    expect(f.held.get("a+")).not.toHaveProperty("note");
    expect(row("a").properties["note"]).toBeUndefined();
  });

  it("holds for tags, the favorite and connections, beside what a person tagged", async () => {
    const f = serving({
      top: {},
      other: {},
      a: { ...old, tags: ["x", "y"], under: "top", near: ["top"] },
    });
    await f.once();
    f.use.unread = unread;
    f.held.set("a", {
      ...old,
      tags: ["y", "z"],
      favorite: true,
      under: "other",
      near: ["other"],
    });
    harness.server.setTags(row("a").id, ["x", "y", "mine"]);
    await binned("a", f);
    await restored("a", f);
    const page = f.held.get("a+");
    expect(page).toMatchObject({ favorite: true, under: "other" });
    expect([...(page?.tags ?? [])].sort()).toEqual(["mine", "y", "z"]);
    expect(harness.server.targetsOf(row("other").id, "parent-of")).toEqual([
      row("a").id,
    ]);
    expect(harness.server.targetsOf(row("top").id, "parent-of")).toEqual([]);
    expect(harness.server.targetsOf(row("a").id, nearTo.id)).toEqual([
      row("other").id,
    ]);
    expect(said()).toEqual([]);
  });

  it.each([
    ["before it", "Theirs", "conflict-lost"],
    ["after it", "Mine", "conflict-kept"],
  ])(
    "meets an edit made in Marfa %s, not yet sent, as in a read",
    async (when, wins, says) => {
      const f = serving({ a: { ...old, at: now() } });
      await f.once();
      f.use.unread = unread;
      const { id } = row("a");
      const edit = () => {
        harness.server.advance(1000);
        harness.server.edit(id, { note: "Mine" });
      };
      if (when === "before it") edit();
      f.held.set("a", { ...theirs, at: now() });
      if (when === "after it") edit();
      harness.server.advance(1000);
      await binned("a", f);
      harness.server.restore(id);
      await f.once();
      expect(said()).toEqual([`${says}:${id}`]);
      await f.once();
      expect(f.held.get("a+")?.note).toBe(wins);
      expect(row("a").properties["note"]).toBe(wins);
    },
  );

  it.each(["in the bin", "after the restore"])(
    "gives way to an edit made %s",
    async (when) => {
      const f = await changed({ title: "Theirs too", note: "Theirs" });
      const { id } = row("a");
      await binned("a", f);
      if (when === "after the restore") harness.server.restore(id);
      harness.server.advance(1000);
      harness.server.edit(id, { note: "Mine" });
      if (when === "in the bin") harness.server.restore(id);
      await f.once();
      await f.once();
      const wins = { title: "Theirs too", note: "Mine" };
      expect(f.held.get("a+")).toMatchObject(wins);
      expect(row("a").properties).toMatchObject(wins);
    },
  );

  it.each([
    ["", false],
    [", journaled", true],
  ])(
    "outlasts a delete whose answer was lost, sent again to find it gone%s",
    async (_how, journals) => {
      const f = await changed(theirs);
      f.use.journals = journals;
      f.use.fault = "after";
      await binned("a", f);
      expect([...f.held]).toEqual([]);
      await f.once();
      await restored("a", f);
      expect(f.held.get("a+")?.note).toBe("Theirs");
      expect(row("a").properties["note"]).toBe("Theirs");
    },
  );

  it("is what it held last where a delete that failed is sent again", async () => {
    const f = await changed(theirs);
    f.use.fault = "before";
    await binned("a", f);
    f.held.set("a", { title: "Later", note: "Old", at: now() });
    await f.once();
    expect([...f.held]).toEqual([]);
    await restored("a", f);
    expect(f.held.get("a+")).toMatchObject({ title: "Later", note: "Old" });
  });

  it.each([
    ["with a run between", true],
    ["with none", false],
  ])(
    "is there after a trash, a restore, a trash and a restore, %s",
    async (_how, between) => {
      const f = await changed(theirs);
      const { id } = row("a");
      await binned("a", f);
      harness.server.restore(id);
      if (between) {
        await f.once();
        f.held.set("a+", { title: "Again", note: "Theirs", at: now() });
        f.use.unread = unread.size > 0 ? new Set(["a+"]) : known;
      }
      await binned("a", f);
      expect([...f.held]).toEqual([]);
      harness.server.restore(id);
      await f.once();
      await f.once();
      const last = { title: between ? "Again" : "One", note: "Theirs" };
      expect([...f.held.values()]).toMatchObject([last]);
      expect(row("a").properties).toMatchObject(last);
    },
  );

  it("isn't deleted where it's too long to keep, and goes once a run has read it", async () => {
    const note = "n".repeat(9_000);
    const f = await changed({ title: "One", note });
    const { id } = row("a");
    await binned("a", f);
    await f.once();
    expect(f.held.get("a")?.note).toBe(note);
    expect(harness.problems()[`change-refused:${id}`]).toContain(
      `the vendor changed note of ${id} just before it went to the bin, and Marfa has no room to keep that for a restore, so the item stays at the vendor`,
    );
    delete f.use.unread;
    await restored("a", f);
    expect(row("a").properties["note"]).toBe(note);
    expect(said()).toEqual([]);
    await binned("a", f);
    expect([...f.held]).toEqual([]);
    await restored("a", f);
    expect(f.held.get("a+")?.note).toBe(note);
  });

  it("isn't deleted with the item above it where it's too long to keep", async () => {
    const note = "n".repeat(13_000);
    const f = serving({ a: { ...old }, b: { ...old, under: "a" } });
    await f.once();
    f.use.unread = unread.size > 0 ? new Set(["a", "b"]) : known;
    f.held.set("b", { title: "Two", note, under: "a" });
    await binned("a", f);
    await f.once();
    expect([...f.held.keys()]).toEqual(["a", "b"]);
    expect(harness.problems()[`change-refused:${row("a").id}`]).toContain(
      `the vendor changed title, note of ${row("b").id} just before it went to the bin`,
    );
    delete f.use.unread;
    await restored("a", f);
    expect(row("b").properties["note"]).toBe(note);
    await binned("a", f);
    expect([...f.held]).toEqual([]);
  });

  it("is said where the item it moved under is in the bin, and the one it left takes it back", async () => {
    const f = serving({ top: {}, other: {}, a: { ...old, under: "top" } });
    await f.once();
    f.use.unread = unread;
    f.held.set("a", { ...old, under: "other" });
    await binned("a", f);
    await binned("other", f);
    harness.server.restore(row("a").id);
    await f.once();
    const [a, other, top] = [row("a").id, row("other").id, row("top").id];
    expect(harness.problems()).toEqual({
      [`restored-apart:${a}:child-of`]: `the vendor had changed the child-of connections of ${a} just before its trash, to ${other}, which is in the bin, so its restore leaves it connected to ${top} instead`,
    });
    await f.once();
    expect(f.held.get("a+")?.under).toBe("top");
    expect(harness.server.targetsOf(top, "parent-of")).toEqual([a]);
    expect(said()).toEqual([]);
  });

  it("is said where neither the item it moved under nor the one it left is there", async () => {
    const f = serving({ top: {}, other: {}, a: { ...old, under: "top" } });
    await f.once();
    f.use.unread = unread;
    f.held.set("a", { ...old, under: "other" });
    await binned("a", f);
    await binned("other", f);
    harness.server.purgeById(row("top").id);
    await f.once();
    harness.server.restore(row("a").id);
    await f.once();
    const [a, other] = [row("a").id, row("other").id];
    expect(harness.problems()).toEqual({
      [`restored-apart:${a}:child-of`]: `the vendor had changed the child-of connections of ${a} just before its trash, to ${other}, which is in the bin, so its restore leaves it with none`,
    });
    await f.once();
    expect(f.held.get("a+")).toMatchObject(old);
    expect(f.held.get("a+")?.under).toBeUndefined();
    expect(said()).toEqual([]);
  });

  it.each([1, 330])(
    "is said where Marfa purged the item it moved under, which the vendor still holds, or it isn't deleted: near %i",
    async (count) => {
      const near = Array.from({ length: count }, (_, at) => `t${String(at)}`);
      const f = serving({
        top: {},
        other: {},
        ...Object.fromEntries(near.map((one) => [one, {}])),
        a: { ...old, under: "top", near },
      });
      f.use.keeps = "other";
      await f.once();
      harness.server.purgeById(row("other").id);
      await f.once();
      f.use.unread = unread;
      f.held.set("a", { ...old, under: "other", near });
      const [a, top] = [row("a").id, row("top").id];
      await binned("a", f);
      if (count > 1) {
        expect(f.held.has("a")).toBe(true);
        expect(harness.problems()[`change-refused:${a}`]).toContain(
          `the vendor changed child-of of ${a} just before it went to the bin`,
        );
        delete f.use.unread;
        await restored("a", f);
        await binned("a", f);
        expect(f.held.has("a")).toBe(false);
        return;
      }
      expect(f.held.has("a")).toBe(false);
      harness.server.restore(a);
      await f.once();
      expect(problems()).toEqual({
        [`restored-apart:${a}:child-of`]: `the vendor had changed the child-of connections of ${a} just before its trash, to other, which is gone from Marfa, so its restore leaves it connected to ${top} instead`,
      });
      await f.once();
      expect(f.held.get("a+")?.under).toBe("top");
      expect(harness.server.targetsOf(top, "parent-of")).toEqual([a]);
      expect(said()).toEqual([]);
    },
  );

  it("keeps a connection to an item in the bin that the vendor had not changed, beside one that it added", async () => {
    const f = serving({ x: {}, y: {}, a: { ...old, near: ["x"] } });
    await f.once();
    f.use.unread = unread;
    f.held.set("a", { ...old, near: ["x", "y"] });
    await binned("a", f);
    harness.server.trash(row("x").id);
    await restored("a", f);
    expect(harness.server.targetsOf(row("a").id, nearTo.id).sort()).toEqual(
      [row("x").id, row("y").id].sort(),
    );
    expect(said()).toEqual([]);
  });

  it("stands over an older reading that lags behind it", async () => {
    const at = now();
    const f = serving({ a: { ...old, at } });
    await f.once();
    f.use.unread = unread;
    f.held.set("a", { ...theirs, tags: ["late"], at: now() });
    f.use.fault = "before";
    await binned("a", f);
    f.held.set("a", { ...old, at });
    await f.once();
    expect([...f.held]).toEqual([]);
    await restored("a", f);
    expect(f.held.get("a+")).toMatchObject({ ...theirs, tags: ["late"] });
  });

  it("is the item it moved under where that comes back in the same run", async () => {
    const f = serving({ top: {}, other: {}, a: { ...old, under: "top" } });
    await f.once();
    f.use.unread = unread;
    f.held.set("a", { ...old, under: "other" });
    await binned("a", f);
    await binned("other", f);
    harness.server.restore(row("a").id);
    harness.server.restore(row("other").id);
    await f.once();
    await f.once();
    await f.once();
    expect(f.held.get("a+")?.under).toBe("other+");
    expect(said()).toEqual([]);
  });

  it("waits a run at its restore for an item that Marfa doesn't hold, then comes back without it", async () => {
    const f = serving({ top: {}, a: { ...old, under: "top" } });
    await f.once();
    f.use.unread = unread;
    f.held.set("a", { ...old, under: "ghost" });
    await binned("a", f);
    expect([...f.held.keys()]).toEqual(["top"]);
    expect(said()).toEqual([]);
    const [a, top] = [row("a").id, row("top").id];
    harness.server.restore(a);
    await f.once();
    expect(harness.problems()).toEqual({
      [`restore-waits:${a}`]: `the restore of ${a} waits for the next run, since the vendor had connected it to ghost just before its trash, which Marfa doesn't hold yet`,
    });
    expect([...f.held.keys()]).toEqual(["top"]);
    await f.once();
    expect(harness.problems()).toEqual({
      [`restored-apart:${a}:child-of`]: `the vendor had changed the child-of connections of ${a} just before its trash, to ghost, which Marfa doesn't hold, so its restore leaves it connected to ${top} instead`,
    });
    await f.once();
    expect(f.held.get("a+")?.under).toBe("top");
    expect(said()).toEqual([]);
  });

  it("is an item that Marfa first holds after the trash", async () => {
    const f = serving({ top: {}, a: { ...old, under: "top" } });
    await f.once();
    f.use.unread = new Set([...unread, "new"]);
    f.held.set("new", {});
    f.held.set("a", { ...old, under: "new" });
    await binned("a", f);
    expect([...f.held.keys()]).toEqual(["top", "new"]);
    f.use.unread = known;
    harness.server.restore(row("a").id);
    await f.once();
    await f.once();
    await f.once();
    expect(f.held.get("a+")?.under).toBe("new");
    expect(said()).toEqual([]);
  });

  it("is dropped with a row purged from the bin", async () => {
    const f = await changed(theirs);
    const { id } = row("a");
    await binned("a", f);
    harness.server.purgeById(id);
    await f.once();
    expect([...f.held]).toEqual([]);
    expect(harness.agreement(id)).toBeUndefined();
    expect(said()).toEqual([]);
  });

  it("comes back with each item that a trash took along", async () => {
    const f = serving({ a: { ...old }, b: { ...old, under: "a" } });
    await f.once();
    f.use.unread = unread.size > 0 ? new Set(["a", "b"]) : known;
    f.held.set("a", theirs);
    f.held.set("b", { title: "Two", note: "Theirs", under: "a" });
    await binned("a", f);
    expect([...f.held]).toEqual([]);
    await restored("a", f);
    expect([...f.held]).toMatchObject([
      ["a+", theirs],
      ["b+", { title: "Two", note: "Theirs", under: "a+" }],
    ]);
    expect(row("b").properties).toMatchObject({ title: "Two", note: "Theirs" });
  });

  it.each(["limited", "down"] as const)(
    "waits with a restore that the vendor couldn't take: %s",
    async (remakes) => {
      const f = await changed(theirs);
      await binned("a", f);
      f.use.remakes = remakes;
      harness.server.restore(row("a").id);
      await f.run();
      harness.clock.advance(60_000);
      f.use.remakes = undefined;
      await f.once();
      await f.once();
      expect([...f.held.values()]).toMatchObject([theirs]);
      expect(row("a").properties["note"]).toBe("Theirs");
    },
  );
});

it("is what the vendor held after the run read it, and before the delete", async () => {
  const f = service({ a: old });
  await f.once();
  f.held.set("a", { title: "First", note: "Old" });
  f.use.unread = known;
  harness.server.trash(row("a").id);
  // Once the run has read the vendor, and before the trash is carried.
  harness.server.beforeAnswer = ({ path }) => {
    if (path.endsWith("/agreements") && f.held.has("a"))
      f.held.set("a", { title: "Second", note: "Theirs" });
  };
  await f.once();
  harness.server.beforeAnswer = undefined;
  await restored("a", f);
  expect(f.held.get("a+")).toMatchObject({ title: "Second", note: "Theirs" });
});

it("is there where the connector tells its own items by a field that didn't change", async () => {
  harness.server.grants.edge_permissions = {};
  const f = service({ a: old }, ({ properties }) => "vendor_id" in properties);
  await f.once();
  f.held.set("a", theirs);
  await binned("a", f);
  await restored("a", f);
  expect(f.held.get("a+")).toMatchObject(theirs);
  expect(row("a").properties["note"]).toBe("Theirs");
});

describe("on a type of the owner's", () => {
  const map = (fields: Record<string, { from: string }>): void => {
    harness.server.installType({
      id: "my.page",
      fields: { name: { type: "string" }, text: { type: "string" } },
    });
    harness.server.mapping.version += 1;
    harness.server.mapping.kinds["entry"] = {
      enabled: true,
      target_type: "my.page",
      fields,
    };
    harness.server.saveMapping();
  };
  const both = { name: { from: "title" }, text: { from: "note" } };

  it("reaches the field that it is mapped onto", async () => {
    map(both);
    const f = service({ a: old });
    await f.once();
    f.held.set("a", theirs);
    await binned("a", f);
    await restored("a", f);
    expect(f.held.get("a+")).toMatchObject(theirs);
    expect(row("a").properties).toMatchObject({ name: "One", text: "Theirs" });
  });

  it("is handed to the restore where a mapping saved in the bin leaves the field out", async () => {
    map(both);
    const f = service({ a: old });
    await f.once();
    f.held.set("a", theirs);
    await binned("a", f);
    map({ name: { from: "title" } });
    await f.once();
    await restored("a", f);
    expect(f.held.get("a+")?.note).toBe("Theirs");
  });
});

it("is made again as the vendor had it where Marfa refuses the value, which the row's own never replaces", async () => {
  const f = service({ a: old });
  await f.once();
  f.held.set("a", { title: "New", note: "Theirs" });
  const { id } = row("a");
  await binned("a", f);
  const refuses = (request: { body: unknown }): boolean =>
    JSON.stringify(request.body).includes("Theirs");
  for (let runs = 0; runs < 12; runs += 1)
    harness.server.refuseWhere(
      `PATCH /items/${id}`,
      refuses,
      400,
      "invalid_properties",
    );
  await restored("a", f);
  await f.once();
  expect(f.held.get("a+")).toMatchObject({ title: "New", note: "Theirs" });
  expect(row("a").properties["note"]).toBe("Old");
  harness.server.stopRefusing();
  await f.once();
  await f.once();
  expect(f.held.get("a+")).toMatchObject({ title: "New", note: "Theirs" });
  expect(row("a").properties).toMatchObject({ title: "New", note: "Theirs" });
});

it.each([
  ["", {}],
  [", journaled", { journals: true }],
  [", for a connector that reads nothing more", { blind: true }],
])(
  "is on both sides, with what is below it, wherever the run of the trash or the restore stops%s",
  async (_how, uses) => {
    for (const moves of ["trash", "restore"] as const)
      for (let left = 1; ; left += 1) {
        const f = service({ a: { ...old } });
        Object.assign(f.use, uses);
        const link = `${moves}-${String(left)}`;
        const page = f.held.get("a") ?? {};
        f.held.clear();
        f.held.set(link, page);
        f.held.set(`${link}-below`, { ...page, under: link });
        await f.once();
        const { id } = row(link);
        const below = row(`${link}-below`).id;
        f.held.set(link, theirs);
        f.held.set(`${link}-below`, { ...theirs, under: link });
        const stops = async (): Promise<boolean> => {
          let asked = 0;
          harness.server.beforeAnswer = ({ method, path }) => {
            asked += 1;
            if (asked > left && !path.endsWith("/hold"))
              harness.server.refuseWhere(
                `${method} ${path}`,
                () => true,
                503,
                "unavailable",
              );
          };
          await f.run();
          harness.server.beforeAnswer = undefined;
          harness.server.stopRefusing();
          harness.clock.advance(60_000);
          harness.server.advance(60_000);
          return asked > left;
        };
        harness.server.trash(id);
        let stopped = moves === "trash" && (await stops());
        await f.once();
        harness.server.restore(id);
        if (moves === "restore") stopped = await stops();
        await f.once();
        await f.once();
        const at = `${moves} after ${String(left)}`;
        expect([...f.held.values()], at).toMatchObject([theirs, theirs]);
        for (const one of [id, below])
          expect(harness.server.byId(one).properties["note"], at).toBe(
            "Theirs",
          );
        for (const one of [below, id]) harness.server.purgeById(one);
        f.held.clear();
        await f.once();
        if (!stopped) break;
      }
  },
  120_000,
);

it("isn't deleted where the row has no room for the refusal either", async () => {
  const f = service({});
  f.use.blind = true;
  const full = 16 * 1024;
  for (let left = 0; left <= 400; left += 20) {
    const link = `left-${String(left)}`;
    f.held.set(link, { ...old });
    await f.once();
    const agreement = harness.agreement(row(link).id) as {
      wrote?: Record<string, string>;
    };
    agreement.wrote = { pad: "" };
    const size = JSON.stringify(agreement).length;
    agreement.wrote = { pad: "p".repeat(full - left - size) };
    f.held.set(link, { title: "One", note: "n".repeat(9_000) });
    harness.server.trash(row(link).id);
    await f.run();
    expect(f.held.has(link), link).toBe(true);
    f.held.clear();
    harness.server.purgeById(row(link).id);
    await f.run();
  }
});

describe("an item that nobody changed at the vendor", () => {
  const goes = async (f: ReturnType<typeof service>, id = "a") => {
    await binned(id, f);
    expect(f.held.has(id)).toBe(false);
    expect(said()).toEqual([]);
  };

  it.each([true, false])(
    "goes though what it's connected to never reaches Marfa (read again: %s)",
    async (again) => {
      const f = service({ a: { ...old, under: "ghost", near: ["ghost"] } });
      f.use.blind = !again;
      await f.once();
      await f.once();
      await goes(f);
    },
  );

  it("goes though Marfa refuses to connect it, or what is below it, as the vendor does", async () => {
    const f = service({
      top: {},
      a: { ...old, near: ["top"] },
      b: { ...old, under: "a", near: ["top", "ghost"] },
    });
    // Set as the connection is written, since a start checks the edge type.
    harness.server.beforeAnswer = ({ path }) => {
      const type = harness.server.edgeTypes.get(nearTo.id);
      if (type !== undefined)
        type["to_type_constraints"] = [
          path.startsWith("/edges") ? "test.other" : linkedType.id,
        ];
    };
    await f.once();
    for (const id of ["a", "b"])
      expect(harness.agreement(row(id).id)).toHaveProperty("refusals");
    harness.server.trash(row("a").id);
    harness.server.restore(row("b").id);
    await f.once();
    expect(f.since).toEqual([[]]);
    expect(f.held.has("a")).toBe(false);
  });

  it("goes though what it was connected to was purged", async () => {
    const f = service({ top: {}, a: { ...old, under: "top", near: ["top"] } });
    await f.once();
    harness.server.trash(row("a").id);
    harness.server.purgeById(row("top").id);
    f.held.set("top", {});
    await f.once();
    expect(f.held.has("a")).toBe(false);
    expect(harness.agreement(row("a").id)).not.toHaveProperty("newer");
  });

  it("has nothing newer where the vendor names a connection on both its items, and it's agreed on the other", async () => {
    const f = service({
      a: { ...old, related: ["b"] },
      b: { ...old, related: ["a"] },
    });
    f.use.fault = "before";
    await f.once();
    const [a, b] = [row("a").id, row("b").id];
    const holds = harness.server.targetsOf(a, relatedTo.id).length > 0;
    const [holder, other] = holds ? [a, b] : [b, a];
    expect(harness.server.targetsOf(holder, relatedTo.id)).toEqual([other]);
    harness.server.trash(other);
    await f.once();
    expect(harness.agreement(other)).not.toHaveProperty("newer");
  });

  it("goes though its agreement has no room for a restore", async () => {
    const near = Array.from({ length: 330 }, (_, at) => `t${String(at)}`);
    const f = service({
      a: { ...old, near },
      ...Object.fromEntries(near.map((one) => [one, {}])),
    });
    await f.once();
    await f.once();
    expect(
      JSON.stringify(harness.agreement(row("a").id)).length,
    ).toBeGreaterThan(12 * 1024);
    await goes(f);
  });

  it.each([
    [2, "is named twice, at two places"],
    ...[2, 330].flatMap((count): [number, string][] => [
      [count, "is named twice"],
      [count, "was in the bin when it was first read"],
      [count, "was purged once the two were connected"],
    ]),
  ] as [number, string][])(
    "goes with %i connections, one of whose items %s, and its restore says nothing",
    async (count, how) => {
      const near = Array.from({ length: count }, (_, at) => `t${String(at)}`);
      const f = service(Object.fromEntries(near.map((one) => [one, {}])));
      f.use.keeps = "t0";
      await f.once();
      if (how.includes("in the bin")) await binned("t0", f);
      const named = how.includes("twice") ? [...near, "t0"] : near;
      f.held.set("a", {
        ...old,
        near: named,
        ...(how.includes("places") && { places: named.map((_, at) => at) }),
      });
      await f.once();
      if (how.includes("purged")) harness.server.purgeById(row("t0").id);
      await f.once();
      const { id } = row("a");
      const connected = () =>
        harness.server.targetsOf(id, nearTo.id).toSorted();
      const before = connected();
      expect(before).toHaveLength(how.includes("twice") ? count : count - 1);
      await goes(f);
      expect(harness.agreement(id)).not.toHaveProperty("newer");
      harness.server.restore(id);
      await f.once();
      expect(said()).toEqual([]);
      expect(connected()).toEqual(before);
    },
  );

  it("has a connection drawn at its restore where the item it waited for left the bin in the run of its trash", async () => {
    const f = service({ top: {} });
    f.use.keeps = "top";
    await f.once();
    await binned("top", f);
    f.held.set("a", { ...old, near: ["top"] });
    await f.once();
    harness.server.restore(row("top").id);
    await binned("a", f);
    await restored("a", f);
    expect(harness.server.targetsOf(row("a").id, nearTo.id)).toEqual([
      row("top").id,
    ]);
    expect(said()).toEqual([]);
  });

  const tagged = (count: number, size: number): string[] =>
    Array.from(
      { length: count },
      (_, at) => `${String(at)}-${"t".repeat(size)}`,
    );
  it.each([
    [300, 30],
    [500, 50],
    [750, 10],
  ])("goes with %i tags, more than Marfa holds", async (count, size) => {
    const f = service({ a: { ...old, tags: tagged(count, size) } });
    await f.once();
    await goes(f);
  });

  it("goes with more tags than Marfa holds, agreed by a kit that kept no mark of them", async () => {
    const f = service({ a: { ...old, tags: tagged(300, 30) } });
    await f.once();
    const { id } = row("a");
    const agreement = harness.agreement(id) as { tags: { over?: string } };
    expect(agreement.tags.over).toBeDefined();
    delete agreement.tags.over;
    await goes(f);
  });

  it("stays where one tag more was added past those that Marfa holds, until a run has said so", async () => {
    const tags = tagged(300, 30);
    const f = service({ a: { ...old, tags } });
    await f.once();
    const { id } = row("a");
    f.held.set("a", { ...old, tags: [...tags, "new"] });
    await binned("a", f);
    expect(f.held.has("a")).toBe(true);
    expect(harness.problems()[`change-refused:${id}`]).toContain(
      `the vendor changed tags of ${id}`,
    );
    harness.server.restore(id);
    await f.once();
    expect(said()).toEqual([`tags-cap:${id}`]);
    await goes(f);
  });
});

it("has the places that the vendor gave what it's connected to just before the trash", async () => {
  const f = service({
    x: {},
    y: {},
    a: { ...old, near: ["x", "y"], places: [1, 2] },
  });
  await f.once();
  const places = () =>
    harness.server.edges
      .filter(({ edge_type: type }) => type === nearTo.id)
      .map(({ to_id: to, properties }) => [to, properties["position"]])
      .sort();
  const [x, y] = [row("x").id, row("y").id];
  expect(places()).toEqual([
    [x, 1],
    [y, 2],
  ]);
  f.held.set("a", { ...old, near: ["x", "y"], places: [2, 1] });
  await binned("a", f);
  harness.server.restore(row("a").id);
  f.use.remakes = "down";
  await f.run();
  expect(places()).toEqual([
    [x, 2],
    [y, 1],
  ]);
});

it("is kept though the connector's own value has no room beside it", async () => {
  const f = service({ a: old });
  await f.once();
  const note = "n".repeat(8_050);
  f.use.unread = new Set(["a"]);
  f.use.value = "v".repeat(500);
  f.held.set("a", { title: "One", note });
  await binned("a", f);
  expect(f.kept).toEqual([false]);
  await restored("a", f);
  expect(f.held.get("a+")?.note).toBe(note);
  expect(row("a").properties["note"]).toBe(note);
});

it("isn't deleted where nothing is agreed on a row below it in the bin, until a run has read that one", async () => {
  const f = service({ a: old, b: { ...old, under: "a" } });
  await f.once();
  const [a, b] = [row("a").id, row("b").id];
  harness.server.agreements.delete(b);
  f.held.set("b", { ...theirs, under: "a" });
  await binned("a", f);
  expect([...f.held.keys()]).toEqual(["a", "b"]);
  expect(harness.problems()[`change-refused:${a}`]).toContain(
    `nothing is agreed on ${b} yet, so what the vendor changed of it isn't known, and the item stays at the vendor. To delete it, restore it, let a run bring it to Marfa, and delete it again`,
  );
  await restored("a", f);
  await binned("a", f);
  expect([...f.held]).toEqual([]);
  await restored("a", f);
  expect(f.held.get("b+")).toMatchObject(theirs);
});

it("names each part of an active row that the vendor changed below the item trashed", async () => {
  const f = service({
    a: old,
    b: { ...old, under: "a", tags: ["x"], near: ["a"] },
    c: { ...old, under: "a" },
  });
  await f.once();
  // The trash of the row above, with neither below it in the bin yet.
  harness.server.trash(row("a").id);
  for (const id of ["b", "c"]) harness.server.restore(row(id).id);
  f.use.unread = new Set(["b"]);
  f.held.set("b", {
    title: "One",
    note: "Theirs",
    under: "a",
    tags: ["x", "late"],
    favorite: true,
  });
  await f.once();
  expect(f.since).toEqual([["note", "tags", "favorite", nearTo.id], []]);
});

it.each([1, 2, 6])(
  "waits with the restore where the row changed as it was written, %i times",
  async (times) => {
    const f = service({ a: old });
    await f.once();
    const { id } = row("a");
    f.held.set("a", theirs);
    await binned("a", f);
    harness.server.restore(id);
    for (let at = 0; at < times; at += 1)
      harness.server.refuseWhere(
        `PATCH /items/${id}`,
        () => true,
        409,
        "version_conflict",
      );
    await f.once();
    expect([...f.held]).toEqual([]);
    expect(harness.problems()).toEqual({
      [`restore-waits:${id}`]: `the restore of ${id} waits for the next run, since what the vendor changed of it just before its trash, note, could not be written to it in this one`,
    });
    harness.server.stopRefusing();
    await f.once();
    await f.once();
    expect([...f.held.values()]).toMatchObject([theirs]);
    expect(row("a").properties["note"]).toBe("Theirs");
    expect(said()).toEqual([]);
  },
);

describe("in a backup that another Marfa was restored from", () => {
  const elsewhere = (): void => {
    harness.server.restoreElsewhere();
    harness.server.advance(1000);
  };
  const binnedThere = async (fault?: "before", dated = true) => {
    const at = () => (dated ? { at: now() } : {});
    const f = service({ a: { ...old, ...at() } });
    await f.once();
    f.held.set("a", { ...theirs, ...at() });
    f.use.fault = fault;
    await binned("a", f);
    expect(newer("a")).toBeDefined();
    elsewhere();
    return f;
  };

  it.each([true, false])(
    "is there again after the item's restore here (a run before it: %s)",
    async (between) => {
      const f = await binnedThere();
      if (between) await f.once();
      await restored("a", f);
      expect([...f.held]).toMatchObject([["a+", theirs]]);
      expect(row("a").properties["note"]).toBe("Theirs");
    },
  );

  it("keeps Marfa's where nothing shows that it left the bin here, and names what was kept", async () => {
    const f = await binnedThere();
    const { id } = row("a");
    harness.server.restore(id);
    harness.server.retired = harness.server.head;
    await f.once();
    expect([...f.held]).toEqual([]);
    expect(row("a").properties["note"]).toBe("Old");
    expect(harness.problems()[`restored-kept:${linkedType.id}`]).toMatch(
      new RegExp(`${id}: note\\)`),
    );
  });

  it("keeps what a person set here since, and takes the rest", async () => {
    const f = await binnedThere();
    const { id } = row("a");
    harness.server.restore(id);
    harness.server.advance(1000);
    harness.server.edit(id, { note: "Mine" });
    await f.once();
    await f.once();
    expect(row("a").properties).toMatchObject({ ...theirs, note: "Mine" });
    expect([...f.held.values()]).toMatchObject([{ ...theirs, note: "Mine" }]);
  });

  it.each(
    [true, false].flatMap((between) =>
      [true, false].map((dated) => ({ between, dated })),
    ),
  )(
    "never replaces what the vendor changed since, where the trash waited (a run before it: $between, dated: $dated)",
    async ({ between, dated }) => {
      const f = await binnedThere("before", dated);
      const newest = { title: "Later", note: "Newest" };
      f.held.set("a", { ...newest, ...(dated && { at: now() }) });
      if (between) await f.once();
      await restored("a", f);
      await f.once();
      expect([...f.held]).toMatchObject([["a", newest]]);
      expect(row("a").properties).toMatchObject(newest);
    },
  );

  it.each([true, false])(
    "doesn't bring an edit that waited there to the vendor (a run before it: %s)",
    async (between) => {
      const f = service({ a: { ...old, at: now() } });
      await f.once();
      harness.server.advance(1000);
      harness.server.edit(row("a").id, { note: "Mine" });
      f.held.set("a", { title: "Theirs", note: "Old", at: now() });
      f.use.fault = "before";
      await binned("a", f);
      elsewhere();
      if (between) await f.once();
      await restored("a", f);
      await f.once();
      expect(f.held.get("a")).toMatchObject({ title: "Theirs", note: "Old" });
      expect(row("a").properties["title"]).toBe("Theirs");
    },
  );
});
