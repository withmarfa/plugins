import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, Entry, Kind, TypeDefinition } from "../src/define.js";
import { Declined, Refused, Unreachable } from "../src/rows.js";
import {
  Harness,
  linkedType,
  noteType,
  testFields,
  vendor,
  type Vendor,
} from "./harness.js";

let harness: Harness;
const open = async () => {
  harness = await Harness.create();
  harness.server.types.set(linkedType.id, { ...kindType });
  harness.server.types.set(noteType.id, { ...noteType });
  harness.server.installConnection(near);
  harness.server.grants = {
    type_permissions: { [linkedType.id]: "write", [noteType.id]: "write" },
    edge_permissions: { [near.id]: "write" },
  };
};
beforeEach(open);
afterEach(() => harness.close());

const near = {
  id: "test.near",
  cardinality: "many-to-many" as const,
  from_type_constraints: [linkedType.id],
  to_type_constraints: [noteType.id],
};

const kindType: TypeDefinition = {
  ...linkedType,
  fields: {
    ...linkedType.fields,
    status: {
      type: "status",
      status_values: [
        { value: "open", group: "not_started" },
        { value: "done", group: "completed" },
      ],
    } as never,
  },
};

interface Page {
  title: string;
  status?: string;
  tags?: string[];
  near?: string[];
}

// Its connector reads only what changed, or everything once `written` changes. It
// answers nothing to a restore.
function service(revive?: Kind["revive"]) {
  const pages = new Map<string, { page: Page; at: number }>();
  let changes = 0;
  const held = vendor();
  const reads: string[][] = [];
  const use: { says?: Error | undefined; stopsShort?: boolean } = {};
  if (revive !== undefined) held.revive = revive;
  held.kindType = kindType;
  held.kindFields = [...testFields, "status"];
  held.tagKind = { tags: true };
  held.connections = [near];
  held.notes = [];
  const entry = (id: string, page: Page): Entry => ({
    source_id: id,
    properties: {
      title: page.title,
      status: page.status ?? "open",
      vendor_id: id,
    },
    tags: page.tags ?? [],
    connections: {
      [near.id]: (page.near ?? []).map((one) => ({
        type: noteType.id,
        id: one,
      })),
    },
  });
  held.twoWayRead = async (context) => {
    await context.upsert(
      noteType.id,
      ["P1", "P2"].map((id) => ({
        source_id: id,
        properties: { title: id, vendor_id: id },
      })),
    );
    const shape = JSON.stringify(context.written(linkedType.id));
    const last = context.state.get("last") as
      { shape: string; changes: number } | undefined;
    const isWhole = last?.shape !== shape;
    const read = [...pages].filter(
      ([, { at }]) => isWhole || at > last.changes,
    );
    if (use.stopsShort === true && isWhole) {
      context.unread(linkedType.id);
      reads.push([]);
      return;
    }
    reads.push(read.map(([id]) => id));
    await context.upsert(
      linkedType.id,
      read.map(([id, { page }]) => entry(id, page)),
    );
    context.state.set("last", { shape, changes });
  };
  held.duringChange = ({ kind }) => {
    if (kind === "trashed" && use.says !== undefined) throw use.says;
  };
  const change = (id: string, page: Page) => {
    pages.set(id, { page, at: (changes += 1) });
  };
  const once = async () => {
    held.changes = [];
    harness.server.advance(1000);
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    return held.changes;
  };
  return { held, reads, use, change, once };
}

const sent = (changes: readonly Change[]) =>
  changes.map(({ kind, changed, item }) => [
    kind,
    ...[...changed].map((field) => item.properties[field]),
  ]);
const nearOf = (id: string) =>
  harness.server.edges
    .filter(({ from_id: from }) => from === id)
    .map(
      ({ to_id: to }) =>
        harness.server.rows.find((row) => row.id === to)?.source_id,
    );

describe.each([
  ["declined", undefined, new Declined("not yours")],
  ["declined", "delivered", new Declined("not yours")],
  ["refused", true, new Refused("not allowed")],
  ["refused", "delivered", new Refused("not allowed")],
] as const)(
  "what the vendor changed under a %s trash, on a kind that revives: %s",
  (_, revive, says) => {
    const binned = async () => {
      const one = service(revive);
      one.change("a", { title: "Agreed", tags: ["x"], near: ["P1"] });
      one.change("b", { title: "Beside" });
      await one.once();
      const { id } = harness.server.row("a");
      one.use.says = says;
      harness.server.trash(id);
      await one.once();
      one.reads.length = 0;
      return { ...one, id };
    };

    it.each<[string, Page]>([
      ["a field", { title: "Theirs", tags: ["x"], near: ["P1"] }],
      ["a tag", { title: "Agreed", tags: ["y"], near: ["P1"] }],
      ["a connection", { title: "Agreed", tags: ["x"], near: ["P2"] }],
    ])("comes with the restore: %s", async (_, page) => {
      const { id, change, once, reads } = await binned();
      change("a", page);
      await once();
      await once();
      expect(harness.server.byId(id).properties["title"]).toBe("Agreed");
      harness.server.restore(id);
      await once();
      expect(harness.server.byId(id)).toMatchObject({
        state: "active",
        properties: { title: page.title },
      });
      expect(harness.server.tags.get(id)).toEqual(page.tags);
      expect(nearOf(id)).toEqual(page.near);
      await once();
      expect(reads).toEqual([["a"], [], ["a", "b"], []]);
    });

    it("isn't there where the vendor has undone it", async () => {
      const { id, change, once } = await binned();
      change("a", { title: "Theirs", tags: ["y"], near: ["P2"] });
      await once();
      change("a", { title: "Agreed", tags: ["x"], near: ["P1"] });
      await once();
      harness.server.restore(id);
      await once();
      expect(harness.server.byId(id).properties["title"]).toBe("Agreed");
      expect(harness.server.tags.get(id)).toEqual(["x"]);
      expect(nearOf(id)).toEqual(["P1"]);
    });

    it("gives way to a later edit of a person's, which waits for the read", async () => {
      const { id, change, once, use } = await binned();
      change("a", { title: "Theirs", tags: ["y"], near: ["P1"] });
      await once();
      harness.server.restore(id);
      harness.server.edit(id, { title: "Mine" });
      use.stopsShort = true;
      expect(sent(await once()).flat()).not.toContain("Mine");
      expect(sent(await once()).flat()).not.toContain("Mine");
      use.stopsShort = false;
      expect(sent(await once()).flat()).toContain("Mine");
      expect(harness.server.byId(id).properties["title"]).toBe("Mine");
      expect(harness.server.tags.get(id)).toEqual(["y"]);
      expect(harness.problems()).toHaveProperty(`conflict-kept:${id}`);
    });

    it("comes with the restore wherever a run is cut off before it was read", async () => {
      const { id, change, once, held, use } = await binned();
      let cuts = 0;
      for (let at = 0, code = 1; code !== 0; at += 1) {
        const page = { title: `Theirs ${String(at)}`, tags: [], near: [] };
        change("a", page);
        await once();
        harness.server.restore(id);
        let left = at;
        use.stopsShort = true;
        code = await harness.cutOff(held, () => (left -= 1) < 0);
        use.stopsShort = false;
        await once();
        expect(harness.server.byId(id).properties["title"]).toBe(page.title);
        harness.server.trash(id);
        await once();
        cuts += 1;
      }
      expect(cuts).toBeGreaterThan(10);
    });

    it("costs no read where the vendor changed nothing", async () => {
      const { id, change, once, reads } = await binned();
      change("a", { title: "Agreed", tags: ["x"], near: ["P1"] });
      await once();
      harness.server.restore(id);
      await once();
      expect(reads).toEqual([["a"], []]);
    });
  },
);

it("comes with the restore: a status that the vendor changed under a declined trash", async () => {
  const { use, change, once } = service();
  change("a", { title: "Agreed" });
  await once();
  const { id } = harness.server.row("a");
  use.says = new Declined("not yours");
  harness.server.trash(id);
  await once();
  change("a", { title: "Agreed", status: "done" });
  await once();
  harness.server.restore(id);
  await once();
  expect(harness.server.byId(id).properties["status"]).toBe("done");
});

it.each(["before the trash", "before the kind is carried again", "after it"])(
  "comes with the restore: a change under a trash never sent as its kind wasn't carried, made %s",
  async (when) => {
    const { held, change, once } = service();
    const changesIf = (now: string) => {
      if (when === now) change("a", { title: "Theirs" });
    };
    change("a", { title: "Agreed" });
    await once();
    const { id } = harness.server.row("a");
    held.carries = [];
    await once();
    changesIf("before the trash");
    harness.server.trash(id);
    await once();
    changesIf("before the kind is carried again");
    held.carries = [linkedType.id];
    await once();
    changesIf("after it");
    await once();
    harness.server.restore(id);
    await once();
    await once();
    expect(harness.server.byId(id).properties["title"]).toBe("Theirs");
  },
);

it("isn't there where the vendor undid, under a declined trash, what a run read just before", async () => {
  const { use, change, once } = service();
  change("a", { title: "Agreed" });
  await once();
  const { id } = harness.server.row("a");
  use.says = new Declined("not yours");
  change("a", { title: "Theirs" });
  harness.server.trash(id);
  await once();
  change("a", { title: "Agreed" });
  await once();
  harness.server.restore(id);
  await once();
  expect(harness.server.byId(id).properties["title"]).toBe("Agreed");
});

it("costs no read once the vendor has taken the trash", async () => {
  const { use, change, once, reads, held } = service("delivered");
  change("a", { title: "Agreed" });
  await once();
  const { id } = harness.server.row("a");
  use.says = new Unreachable("busy");
  change("a", { title: "Theirs" });
  harness.server.trash(id);
  await once();
  expect(harness.agreement(id)).toMatchObject({ missed: 1 });
  use.says = undefined;
  held.answer = () => ({
    source_id: "a",
    properties: { title: "Theirs", status: "open", vendor_id: "a" },
  });
  await once();
  reads.length = 0;
  harness.server.restore(id);
  await once();
  await once();
  expect(harness.server.byId(id).properties["title"]).toBe("Theirs");
  expect(reads).toEqual([[], []]);
});

describe.each<[string, (held: Vendor) => Promise<void> | void]>([
  [
    "Marfa was restored",
    () => {
      harness.server.restoreElsewhere();
    },
  ],
  [
    "the version it carries from changed",
    (held) => {
      held.carriesFrom = "later";
    },
  ],
  [
    "sending was turned off and on",
    async (held) => {
      held.carries = [];
      await harness.twoWay(held);
      held.carries = [linkedType.id];
    },
  ],
])("in the run that is first to see the restore, once %s", (_, beginAgain) => {
  const missed = async () => {
    const one = service();
    one.held.carries = [linkedType.id];
    one.change("a", { title: "Agreed" });
    await one.once();
    const { id } = harness.server.row("a");
    one.use.says = new Declined("not yours");
    harness.server.trash(id);
    await one.once();
    one.change("a", { title: "Theirs" });
    await one.once();
    await beginAgain(one.held);
    harness.server.restore(id);
    return { ...one, id };
  };

  it("comes with it", async () => {
    const { id, once } = await missed();
    await once();
    expect(harness.server.byId(id).properties["title"]).toBe("Theirs");
  });

  it("comes with it wherever that run is cut off", async () => {
    let cuts = 0;
    for (let at = 0, code = 1; code !== 0; at += 1) {
      await harness.close();
      await open();
      const { id, held, once } = await missed();
      let left = at;
      code = await harness.cutOff(held, () => (left -= 1) < 0);
      await once();
      expect(harness.server.byId(id).properties["title"]).toBe("Theirs");
      cuts += 1;
    }
    expect(cuts).toBeGreaterThan(10);
  });
});
