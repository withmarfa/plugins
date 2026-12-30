import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defineConnector, type Change } from "../src/define.js";
import { start } from "./installed.js";
import { Declined, Refused, Unreachable } from "../src/rows.js";
import { Harness, linkedType, noteType } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(() => harness.close());

const request = { delete: "vendor-one" };

// A vendor whose connector journals each delete before it sends it.
function fixture(under: readonly string[] = []) {
  harness.server.grants = {
    type_permissions: { [linkedType.id]: "write", [noteType.id]: "write" },
  };
  const vendor = new Set(["vendor-one"]);
  const calls: [string, unknown][] = [];
  const sent: string[] = [];
  const trashes: string[][] = [];
  const purgedWith: unknown[] = [];
  let seed = true;
  let carried = [linkedType.id, noteType.id];
  const use: {
    answer?: ((change: Change) => void) | undefined;
    preflighted?: (() => void) | undefined;
  } = {};
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings: [],
    types: [
      {
        name: "entry",
        type: linkedType,
        fields: ["title", "vendor_id"],
        direction: "both",
      },
      { name: "note", type: noteType, fields: ["title", "vendor_id"] },
    ],
    carries: () => carried,
    async run(context) {
      if (seed)
        await context.upsert(
          linkedType.id,
          ["one", "root", ...under].map((name) => ({
            source_id: name,
            properties: { title: name, vendor_id: `vendor-${name}` },
          })),
        );
      seed = false;
    },
    preflight(inventory) {
      trashes.push(inventory.trashes.map(({ item }) => item.id));
      for (const change of [...inventory.purges, ...inventory.trashes])
        if (change.purgedWith !== undefined) purgedWith.push(change.purgedWith);
      use.preflighted?.();
      return Promise.resolve();
    },
    async onChange(change, context) {
      const { id, properties } = change.item;
      const intent =
        context.outbound.get(id) ??
        (await context.outbound.save(change, { request, baseline: null }));
      calls.push([change.kind, intent.request]);
      sent.push(`${change.kind} ${String(change.item.source_id)}`);
      if (change.kind !== "restored")
        vendor.delete(String(properties["vendor_id"]));
      use.answer?.(change);
      await context.outbound.acknowledge(id, intent.token);
    },
    async remake({ item }, context) {
      calls.push(["remake", context.outbound.get(item.id)?.request]);
      sent.push(`remake ${String(item.source_id)}`);
      if (vendor.has("vendor-one")) return false;
      vendor.add("again");
      await context.setLink(item, "again", "id");
      return true;
    },
  });
  return {
    vendor,
    trashes,
    purgedWith,
    use,
    sent: () => sent.splice(0),
    carry: (types: string[]) => {
      carried = types;
    },
    calls: () => calls.splice(0),
    once: () => start(connector, harness.runtime(["--once"])),
  };
}

// Maps the kind onto a type whose items an app also makes, and syncs those.
function ownersToo() {
  const { server } = harness;
  const target = "common.ticket.task";
  server.types.set(linkedType.id, { ...linkedType });
  server.installType({
    id: "common.ticket",
    label: "Ticket",
    fields: { title: { type: "string" } },
  });
  server.installType({
    id: target,
    label: "Task",
    parent: "common.ticket",
    fields: {},
  });
  const map = (enabled: boolean) => {
    server.mapping.version += 1;
    server.mapping.kinds["entry"] = {
      enabled,
      target_type: target,
      tier: "feed",
      owner_items: true,
    };
  };
  map(true);
  const take = (link = "vendor-one") =>
    server.insert(undefined, { title: "one", vendor_id: link }, target, "app");
  return { map, take };
}

// The row's trash is journaled and got no answer, whether or not it landed.
async function unanswered(
  landed = false,
  error: Error = new Unreachable("no answer"),
) {
  const f = fixture();
  expect(await f.once()).toBe(0);
  const { id } = harness.server.row("one");
  harness.server.trash(id);
  f.use.answer = () => {
    throw error;
  };
  expect(await f.once()).toBe(0);
  expect(f.calls()).toEqual([["trashed", request]]);
  expect(f.sent()).toEqual(["trashed one"]);
  if (error instanceof Refused)
    expect(harness.kept()["outbound"]).toBeUndefined();
  else expect(harness.kept()["outbound"]).toHaveLength(1);
  if (!landed) f.vendor.add("vendor-one");
  f.use.answer = undefined;
  f.trashes.length = 0;
  return { f, id };
}

it("gives way to a purge, handed the trash's request until it is acknowledged", async () => {
  const { f, id } = await unanswered();
  // A link a person typed is not the one the purge goes by.
  harness.server.edit(id, { vendor_id: "typed" });
  harness.server.purgeById(id);
  f.use.answer = () => {
    throw new Refused("not now");
  };
  expect(await f.once()).toBe(0);
  expect(f.calls()).toEqual([["purged", request]]);
  expect(harness.kept()["outbound"]).toMatchObject([
    { request, purged: { refused: { count: 1 } } },
  ]);

  f.use.answer = undefined;
  harness.clock.advance(25 * 3_600_000);
  expect(await f.once()).toBe(0);
  expect(f.calls()).toEqual([["purged", request]]);
  expect(f.vendor.size).toBe(0);
  expect(harness.kept()["outbound"]).toBeUndefined();
  expect(harness.kept()["purges"]).toBeUndefined();
  expect(harness.problems()).toEqual({});
  expect(await f.once()).toBe(0);
  expect(f.calls()).toEqual([]);
});

it.each([
  ["before the run", false],
  ["once preflight was shown its trash", true],
])("is let go where its row is restored %s", async (_, during) => {
  const { f, id } = await unanswered();
  const restore = () => {
    f.use.preflighted = undefined;
    harness.server.restore(id);
  };
  if (during) f.use.preflighted = restore;
  else restore();
  expect(await f.once()).toBe(0);
  expect(f.trashes).toEqual([during ? [id] : []]);
  expect(f.calls()[0]).toEqual(["remake", undefined]);
  expect(await f.once()).toBe(0);
  expect(f.calls()).not.toContainEqual(["trashed", request]);
  expect([...f.vendor]).toEqual(["vendor-one"]);
  expect(harness.kept()["outbound"]).toBeUndefined();
  expect(harness.agreement(id)?.["state"]).toBe("active");
  expect(harness.problems()).toEqual({});
});

it.each(["trashed", "archived"] as const)(
  "is carried for a row %s after an edit without an answer, whose replay leaves the edit",
  async (state) => {
    const f = fixture();
    expect(await f.once()).toBe(0);
    const { id } = harness.server.row("one");
    harness.server.edit(id, { title: "Mine" });
    f.use.answer = () => {
      throw new Unreachable("no answer");
    };
    expect(await f.once()).toBe(0);
    harness.server.transition(id, state);
    f.use.answer = ({ kind }) => {
      if (kind === "updated") throw new Declined("later", { leave: true });
    };
    f.sent();
    for (let at = 0; at < 3; at++) expect(await f.once()).toBe(0);
    const sent = f.sent();
    expect(sent[0]).toBe("updated one");
    expect(sent.filter((one) => one === `${state} one`)).toHaveLength(1);
    expect(harness.kept()["outbound"]).toBeUndefined();
  },
);

it.each([
  ["with the item above it", false],
  ["by Marfa's own clean-up", true],
])(
  "is asked to be made again where an edit's replay is left while Marfa has the row in the bin %s, and it is restored",
  async (_, isMarfas) => {
    const f = fixture();
    expect(await f.once()).toBe(0);
    const [{ id }, root] = [
      harness.server.row("one"),
      harness.server.row("root"),
    ];
    harness.server.edit(id, { title: "Mine" });
    f.use.answer = () => {
      throw new Unreachable("no answer");
    };
    expect(await f.once()).toBe(0);
    if (isMarfas) harness.server.cascadeTrash(id, id, null);
    else {
      harness.server.trash(root.id);
      harness.server.cascadeTrash(id, root.id);
    }
    f.use.answer = ({ kind }) => {
      if (kind === "updated") throw new Declined("later", { leave: true });
    };
    f.sent();
    expect(await f.once()).toBe(0);
    expect(f.sent()).not.toContain("trashed one");
    harness.server.restore(isMarfas ? id : root.id);
    expect(await f.once()).toBe(0);
    expect(f.sent()).toContain("remake one");
  },
);

it("has its restored row made again where the delete landed and the run died before it saved that", async () => {
  const { f, id } = await unanswered();
  f.use.answer = () => {
    harness.server.refuseNext(
      "PUT /connectors/connector-1/state",
      503,
      "unavailable",
    );
  };
  expect(await f.once()).toBe(1);
  expect(f.calls()).toEqual([["trashed", request]]);
  expect(f.vendor.size).toBe(0);
  f.use.answer = undefined;
  harness.server.restore(id);
  expect(await f.once()).toBe(0);
  expect(f.calls()).toEqual([["remake", undefined]]);
  expect(harness.server.byId(id).properties["vendor_id"]).toBe("again");
  expect(harness.kept()["outbound"]).toBeUndefined();
});

it("waits where Marfa does not say how its row stands", async () => {
  const { f, id } = await unanswered();
  f.use.preflighted = () => {
    f.use.preflighted = undefined;
    harness.server.refuseWhere(
      "POST /items/lookup",
      () => true,
      503,
      "unavailable",
    );
  };
  expect(await f.once()).toBe(1);
  expect(f.calls()).toEqual([]);
  expect(harness.kept()["outbound"]).toHaveLength(1);
  harness.server.stopRefusing();
  expect(await f.once()).toBe(0);
  expect(f.calls()).toEqual([["trashed", request]]);
  expect(harness.agreement(id)?.["state"]).toBe("trashed");
});

it.each<[string, Error | undefined]>([
  ["got no answer", new Unreachable("no answer")],
  ["was refused", new Refused("not now")],
  ["was never sent", undefined],
])(
  "sends no purge of a restored row another row's trash took, where its own trash %s",
  async (_, error) => {
    const { server } = harness;
    let f: ReturnType<typeof fixture>;
    if (error !== undefined) ({ f } = await unanswered(false, error));
    else {
      f = fixture();
      expect(await f.once()).toBe(0);
      server.trash(server.row("one").id);
    }
    const [one, root] = [server.row("one").id, server.row("root").id];
    server.restore(one);
    server.trash(root);
    server.cascadeTrash(one, root);
    server.purgeById(one);
    server.purgeById(root);
    expect(await f.once()).toBe(0);
    expect(f.sent()).toEqual(["purged root"]);
    expect(f.purgedWith).toContainEqual(["vendor-one"]);
    expect([...f.vendor]).toEqual(["vendor-one"]);
    expect(harness.kept()["outbound"]).toBeUndefined();
    expect(harness.problems()).toEqual({});
    expect(await f.once()).toBe(0);
    expect(f.sent()).toEqual([]);
  },
);

it.each([
  ["on", false],
  ["off", true],
])(
  "is let go where its row is purged while its kind is %s and an owner's item names its link",
  async (_, off) => {
    const { map, take } = ownersToo();
    const { f, id } = await unanswered();
    const copy = take();
    if (off) map(false);
    harness.server.purgeById(id);
    expect(await f.once()).toBe(0);
    if (off) {
      map(true);
      expect(await f.once()).toBe(0);
    }
    expect(harness.problems()[`purge-owner-link:${id}`]).toContain(copy.id);
    expect(harness.problems()).not.toHaveProperty(`outbound-pending:${id}`);
    expect(await f.once()).toBe(0);
    expect(f.sent()).not.toContain("purged one");
    expect([...f.vendor]).toEqual(["vendor-one"]);
    expect(harness.kept()["outbound"]).toBeUndefined();
  },
);

it.each([
  ["got no answer", true],
  ["was never sent", false],
])(
  "sends no purge where an owner's item takes the link once preflight was shown it, where the trash %s",
  async (_, sent) => {
    const { take } = ownersToo();
    let f: ReturnType<typeof fixture>;
    if (sent) ({ f } = await unanswered());
    else {
      f = fixture();
      expect(await f.once()).toBe(0);
      harness.server.trash(harness.server.row("one").id);
    }
    const { id } = harness.server.row("one");
    harness.server.purgeById(id);
    let copy = "";
    f.use.preflighted = () => {
      f.use.preflighted = undefined;
      copy = take().id;
    };
    expect(await f.once()).toBe(0);
    expect(f.sent()).toEqual([]);
    expect(harness.problems()[`purge-owner-link:${id}`]).toContain(copy);
    expect(harness.kept()["outbound"]).toBeUndefined();
    expect(await f.once()).toBe(0);
    expect(f.sent()).not.toContain("purged one");
    expect([...f.vendor]).toEqual(["vendor-one"]);
  },
);

it.each([
  ["before the run", false],
  ["once preflight was shown it", true],
])(
  "names no row purged with the one above it where an owner's item takes its link %s",
  async (_, during) => {
    const { server } = harness;
    const { take } = ownersToo();
    const { f, id } = await unanswered();
    const root = server.row("root").id;
    server.restore(id);
    server.trash(root);
    server.cascadeTrash(id, root);
    server.purgeById(id);
    server.purgeById(root);
    const taken = () => {
      f.use.preflighted = undefined;
      take();
    };
    if (during) f.use.preflighted = taken;
    else taken();
    expect(await f.once()).toBe(0);
    expect(f.sent()).toEqual(during ? [] : ["purged root"]);
    f.purgedWith.length = during ? 0 : f.purgedWith.length;
    expect(await f.once()).toBe(0);
    expect(f.sent()).toEqual(during ? ["purged root"] : []);
    expect(f.purgedWith).not.toContainEqual(["vendor-one"]);
  },
);

it.each([
  ["still in the bin", false],
  ["purged", true],
])(
  "names only what went with the newest trash of its row, now %s",
  async (_, purged) => {
    const { server } = harness;
    const f = fixture();
    expect(await f.once()).toBe(0);
    const [one, root] = [server.row("one").id, server.row("root").id];
    server.trash(one);
    server.cascadeTrash(root, one);
    f.use.answer = () => {
      throw new Unreachable("no answer");
    };
    expect(await f.once()).toBe(0);
    server.purgeById(root);
    f.purgedWith.length = 0;
    expect(await f.once()).toBe(0);
    expect(f.purgedWith).toEqual([["vendor-root"]]);

    f.use.answer = undefined;
    server.restore(one);
    server.trash(one);
    if (purged) server.purgeById(one);
    f.calls();
    expect(await f.once()).toBe(0);
    expect(f.calls()).toEqual([[purged ? "purged" : "trashed", request]]);
    expect(f.purgedWith).toHaveLength(1);
    expect(harness.kept()["outbound"]).toBeUndefined();
  },
);

it.each([
  ["restored", "got no answer", false, true],
  ["restored", "was never sent", false, false],
  ["restored and trashed again", "got no answer", true, true],
  ["restored and trashed again", "was never sent", true, false],
])(
  "is not sent where its row is %s once preflight was shown it, where it %s",
  async (_, __, again, sent) => {
    let f: ReturnType<typeof fixture>;
    if (sent) ({ f } = await unanswered());
    else {
      f = fixture();
      expect(await f.once()).toBe(0);
      harness.server.trash(harness.server.row("one").id);
    }
    const { id } = harness.server.row("one");
    f.use.preflighted = () => {
      f.use.preflighted = undefined;
      harness.server.restore(id);
      if (again) harness.server.trash(id);
    };
    expect(await f.once()).toBe(0);
    expect(f.sent()).not.toContain("trashed one");
    expect(await f.once()).toBe(0);
    expect(f.sent()).toEqual(again ? ["trashed one"] : []);
    expect([...f.vendor].includes("vendor-one")).toBe(!again);
    expect(harness.kept()["outbound"]).toBeUndefined();
  },
);

// The row `root` is deleted with `count` rows under it, which are purged since.
async function emptied(count: number, purged: boolean) {
  const { server } = harness;
  const { take } = ownersToo();
  const under = Array.from({ length: count }, (_, at) => `under-${String(at)}`);
  const f = fixture(under);
  expect(await f.once()).toBe(0);
  const root = server.row("root").id;
  server.trash(root);
  for (const name of under) {
    const { id } = server.row(name);
    server.cascadeTrash(id, root);
    server.purgeById(id);
  }
  if (purged) server.purgeById(root);
  const asks = () =>
    server.requests.filter(
      ({ method, path }) =>
        path === "/items/lookup" || (method === "GET" && path === "/items"),
    ).length;
  // What happens while the rows under it are first asked about after preflight.
  const meanwhile = (act: () => void) => {
    f.use.preflighted = () => {
      f.use.preflighted = undefined;
      server.beforeAnswer = ({ method, path, query }) => {
        if (method !== "GET" || path !== "/items") return;
        if (query.get("filter")?.includes("vendor-root") === true) return;
        server.beforeAnswer = undefined;
        act();
      };
    };
  };
  return { f, root, take, asks, meanwhile };
}

it.each([
  ["in the bin", false],
  ["purged", true],
])(
  "asks about hundreds of rows purged with one %s in a few requests",
  async (_, purged) => {
    const { f, asks } = await emptied(300, purged);
    let before = 0;
    f.use.preflighted = () => {
      before = asks();
    };
    const start = asks();
    expect(await f.once()).toBe(0);
    expect(f.sent()).toEqual([purged ? "purged root" : "trashed root"]);
    expect(f.purgedWith.flat()).toHaveLength(300);
    expect(before - start).toBeLessThan(10);
    expect(asks() - before).toBeLessThan(5);
  },
);

it.each([1, 300])(
  "is not sent where its row is restored while the %i purged with it are asked about",
  async (count) => {
    const { f, root, meanwhile } = await emptied(count, false);
    meanwhile(() => harness.server.restore(root));
    expect(await f.once()).toBe(0);
    expect(f.sent()).toEqual([]);
    expect(await f.once()).toBe(0);
    expect(f.sent()).not.toContain("trashed root");
  },
);

it.each([1, 300])(
  "sends no purge where an owner's item takes its link while the %i purged with it are asked about",
  async (count) => {
    const { f, root, take, meanwhile } = await emptied(count, true);
    meanwhile(() => take("vendor-root"));
    expect(await f.once()).toBe(0);
    expect(f.sent()).toEqual([]);
    expect(harness.problems()).toHaveProperty(`purge-owner-link:${root}`);
    expect(await f.once()).toBe(0);
    expect(f.sent()).not.toContain("purged root");
  },
);

describe("whose row is purged while its kind is off", () => {
  const ways: [string, (f: ReturnType<typeof fixture>, on: boolean) => void][] =
    [
      [
        "left out by carries",
        (f, on) => {
          f.carry(on ? [linkedType.id, noteType.id] : [noteType.id]);
        },
      ],
      [
        "turned off by the owner",
        (_, enabled) => {
          harness.server.mapping.version += 1;
          harness.server.mapping.kinds["entry"] = { enabled, tier: "feed" };
        },
      ],
    ];

  it.each(ways)(
    "%s, gives way to the purge once it is on again",
    async (_, put) => {
      const { f, id } = await unanswered();
      put(f, false);
      expect(await f.once()).toBe(0);
      harness.server.purgeById(id);
      expect(await f.once()).toBe(0);
      expect(await f.once()).toBe(0);
      expect(f.calls()).toEqual([]);
      expect(harness.kept()["outbound"]).toMatchObject([
        { request, purged: {} },
      ]);

      put(f, true);
      expect(await f.once(), harness.lines.join("\n")).toBe(0);
      expect(f.calls()).toEqual([["purged", request]]);
      expect(f.vendor.size).toBe(0);
      expect(harness.kept()["outbound"]).toBeUndefined();
      expect(harness.problems()).toEqual({});
      expect(await f.once()).toBe(0);
      expect(f.calls()).toEqual([]);
    },
  );

  it.each(ways)(
    "%s, is let go where another row's trash took it",
    async (_, put) => {
      const { f, id } = await unanswered();
      put(f, false);
      harness.server.restore(id);
      harness.server.cascadeTrash(id, harness.server.row("root").id);
      harness.server.purgeById(id);
      expect(await f.once()).toBe(0);
      expect(harness.kept()["outbound"]).toBeUndefined();
      expect(harness.problems()).toEqual({});
      put(f, true);
      expect(await f.once()).toBe(0);
      expect(f.calls()).toEqual([]);
    },
  );
});
