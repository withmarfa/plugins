import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defineConnector,
  type Change,
  type ConnectionDefinition,
  type Entry,
} from "../src/define.js";
import { Unreachable } from "../src/rows.js";
import { Harness, linkedType, testFields } from "./harness.js";
import { start } from "./installed.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.grants = {
    type_permissions: { [linkedType.id]: "write" },
    edge_permissions: { "parent-of": "write" },
  };
});
afterEach(() => harness.close());

const childOf: ConnectionDefinition = {
  id: "child-of",
  cardinality: "many-to-one",
  cascade_on_delete: "cascade",
  from_type_constraints: [linkedType.id],
  to_type_constraints: [linkedType.id],
};

interface Page {
  title?: string;
  note?: string;
  tags?: string[];
  favorite?: boolean;
  under?: string;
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
  } = {};
  const made: Change[] = [];
  const entry = (id: string, page: Page): Entry => ({
    source_id: id,
    properties: { title: page.title ?? id, note: page.note, vendor_id: id },
    ...(owns === undefined && {
      connections: {
        [childOf.id]:
          page.under === undefined
            ? []
            : [{ type: linkedType.id, id: page.under }],
      },
    }),
    tags: page.tags ?? [],
    favorite: page.favorite === true,
    ...(page.at !== undefined && { changed_at: page.at }),
  });
  const linkOf = ({ item }: Pick<Change, "item">) =>
    String(item.properties["vendor_id"]);
  const connector = defineConnector({
    name: "test",
    source: "test",
    ...(owns === undefined && { connections: [childOf] }),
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
        await journal(() => held.delete(id));
        return undefined;
      }
      if (kind !== "trashed") {
        for (const field of ["title", "note"] as const) {
          const value = item.properties[field];
          if (changed.has(field))
            page[field] = typeof value === "string" ? value : "";
        }
        return entry(id, page);
      }
      const under = [...held].filter(([, one]) => one.under === id);
      const { items } = await context.inspect(linkedType.id, {
        links: under.map(([one]) => one),
      });
      for (const row of [item, ...items]) {
        const one = held.get(linkOf({ item: row }));
        if (one !== undefined)
          await context.keepBeforeTrash(
            row,
            undefined,
            entry(linkOf({ item: row }), one),
          );
      }
      use.asRead?.();
      await journal(() => {
        const { fault } = use;
        use.fault = undefined;
        if (fault === "before") throw new Unreachable("not sent");
        for (const [one] of [[id] as const, ...under]) held.delete(one);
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
      await context.setLink(item, id);
      return true;
    },
  });
  const run = () => start(connector, harness.runtime(["--once"], {}));
  return {
    held,
    use,
    made,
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
const said = () => Object.keys(harness.problems());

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
  ["the run read", known],
  ["only the connector read, just before the delete", new Set(["a"])],
])("what the vendor changed before the trash, which %s", (_, unread) => {
  const changed = async (to: Page, from: Page = old) => {
    const f = service({ a: { ...from, at: now() } });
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

  it("holds for tags, the favorite and a connection, beside what a person tagged", async () => {
    const f = service({
      top: {},
      other: {},
      a: { ...old, tags: ["x", "y"], under: "top" },
    });
    await f.once();
    f.use.unread = unread;
    f.held.set("a", {
      ...old,
      tags: ["y", "z"],
      favorite: true,
      under: "other",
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
  });

  it.each([
    ["before it", "Theirs", "conflict-lost"],
    ["after it", "Mine", "conflict-kept"],
  ])(
    "meets an edit made in Marfa %s, not yet sent, as in a read",
    async (when, wins, says) => {
      const f = service({ a: { ...old, at: now() } });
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
      `the vendor changed note of ${id} just before it went to the bin, which is too long to keep for a restore, so the item stays at the vendor`,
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
    const f = service({ a: { ...old }, b: { ...old, under: "a" } });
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

it.each([false, true])(
  "is on both sides wherever the run of the trash or the restore stops (journaled: %s)",
  async (journals) => {
    for (const moves of ["trash", "restore"] as const)
      for (let left = 1; ; left += 1) {
        const f = service({ a: { ...old } });
        f.use.journals = journals;
        const link = `${moves}-${String(left)}`;
        const page = f.held.get("a") ?? {};
        f.held.clear();
        f.held.set(link, page);
        await f.once();
        const { id } = row(link);
        f.held.set(link, theirs);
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
        expect([...f.held.values()], at).toMatchObject([theirs]);
        expect(harness.server.byId(id).properties["note"], at).toBe("Theirs");
        harness.server.purgeById(id);
        f.held.clear();
        await f.once();
        if (!stopped) break;
      }
  },
  120_000,
);
