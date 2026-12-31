import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry } from "../src/define.js";
import {
  Harness,
  linkedType,
  noteType,
  vendor,
  type Vendor,
} from "./harness.js";
import type { Request, Row } from "./scripted-server.js";

const pageOf = 500;
const rows = 2 * pageOf + 100;
const blocks = "test.blocks";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.types.set(linkedType.id, { ...linkedType });
});
afterEach(async () => {
  await harness.close();
});

// The first fill the room for rows that stand as agreed, so the rest are dropped.
const large = "x".repeat(60_000);
const entry = (n: number, more: Partial<Entry> = {}): Entry => ({
  source_id: `a:${String(n)}`,
  properties: {
    title: `Entry ${String(n)}`,
    vendor_id: `v${String(n)}`,
    ...(n >= 100 && n < 400 && { note: large }),
  },
  ...more,
});
const row = (n: number): Row => harness.server.row(`a:${String(n)}`);

async function run(held: Vendor): Promise<string[]> {
  held.changes.length = 0;
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  return held.changes.map(({ kind, item, changed, tags, connections }) =>
    [
      kind,
      item.source_id ?? item.properties["title"],
      ...changed,
      ...(tags === undefined
        ? []
        : [
            ...tags.added.map((tag) => `+${tag}`),
            ...tags.removed.map((tag) => `-${tag}`),
          ]),
      ...Object.values(connections ?? {}).flatMap(({ added, removed }) => [
        ...added.map(({ source_id: id }) => `to ${String(id)}`),
        ...removed.map(({ source_id: id }) => `from ${String(id)}`),
      ]),
    ].join(" "),
  );
}

// Every row agreed, with nothing left for the vendor to say of any.
async function synced(of: (n: number) => Entry = entry): Promise<Vendor> {
  const held = vendor(Array.from({ length: rows }, (_, n) => of(n)));
  held.tagKind = { tags: true };
  held.connections = [
    {
      id: blocks,
      cardinality: "many-to-many",
      from_type_constraints: [linkedType.id],
      to_type_constraints: [linkedType.id],
    },
  ];
  harness.server.installConnection(held.connections[0] ?? {});
  harness.server.grants = {
    type_permissions: { [linkedType.id]: "write" },
    edge_permissions: { [blocks]: "write" },
  };
  held.vendorIdFor = ({ kind, item }) =>
    kind === "created" ? `made-${item.id}` : undefined;
  await run(held);
  expect(harness.server.rows).toHaveLength(rows);
  held.entries = [];
  expect(await run(held)).toEqual([]);
  return held;
}

const listings = (): Request[] =>
  harness.server
    .requestsTo("GET", "/items")
    .filter(({ query }) => query.get("type") === linkedType.id);

const cursor = () => harness.kept()["cursor"];

// Runs as the listing asks for each page after the first, before its answer.
function betweenPages(act: (page: number) => void): void {
  let page = 0;
  harness.server.beforeAnswer = ({ method, path, query }) => {
    if (method === "GET" && path === "/items" && query.get("cursor") !== null)
      act((page += 1));
  };
}

describe("a two-way connector whose place in the log is gone, over many pages", () => {
  it("carries what changed on any page, and neither keeps nor writes what stands as agreed", async () => {
    const connects = (n: number): Entry =>
      entry(n, {
        tags: n === 1040 ? ["kept", "gone"] : ["kept"],
        connections: {
          [blocks]:
            n === 1070 || n === 70 ? [{ type: linkedType.id, id: "v1" }] : [],
        },
      });
    const held = await synced(connects);
    const { server } = harness;
    server.trash(row(20).id);
    server.trash(row(1020).id);
    expect(await run(held)).toEqual(["trashed a:20", "trashed a:1020"]);

    server.edit(row(3).id, { title: "Mine" });
    server.edit(row(1050).id, { note: "Mine too" });
    server.trash(row(10).id);
    server.trash(row(1060).id);
    server.restore(row(1020).id);
    server.transition(row(530).id, "archived");
    server.setTags(row(40).id, ["kept", "new"]);
    server.setTags(row(1040).id, ["kept"]);
    server.drawEdge(row(550).id, row(2).id, blocks);
    const [drawn] = server.edges.filter(
      ({ from_id: from }) => from === row(1070).id,
    );
    server.removeEdge(drawn?.id ?? "");
    server.insert(undefined, { title: "By hand" }, linkedType.id, "person");
    const purged = row(560).id;
    server.trash(purged);
    server.purgeById(purged);

    server.tooOld = true;
    const before = server.requests.length;
    const carried = await run(held);
    const asked = server.requests.slice(before);
    server.tooOld = false;
    expect(carried.sort()).toEqual(
      [
        "updated a:3 title",
        "updated a:1050 note",
        "trashed a:10",
        "trashed a:1060",
        "restored a:1020",
        "archived a:530",
        "updated a:40 +new",
        "updated a:1040 -gone",
        "updated a:550 to a:2",
        "updated a:1070 from a:1",
        "created By hand title",
      ].sort(),
    );
    expect(harness.problems()["resync"]).toContain("the vendor keeps it");
    const written = asked
      .filter(
        ({ path, method }) => path.endsWith("/agreements") && method !== "GET",
      )
      .flatMap(({ body }) => (body as { set: { item_id: string }[] }).set);
    expect(new Set(written.map(({ item_id: id }) => id)).size).toBe(11);

    expect(await run(held)).toEqual([]);
  });

  it("carries once what changes as the pages are read", async () => {
    const held = await synced();
    const { server } = harness;
    const late = row(1090).id;
    server.tooOld = true;
    betweenPages((page) => {
      if (page !== 1) return;
      server.edit(row(5).id, { title: "On a page already read" });
      server.edit(row(1005).id, { title: "On a page to come" });
      server.trash(row(6).id);
      server.trash(row(1006).id);
      server.insert(undefined, { title: "Made" }, linkedType.id, "person");
      server.trash(late);
      server.purgeById(late);
    });
    const carried = await run(held);
    server.beforeAnswer = undefined;
    server.tooOld = false;
    carried.push(...(await run(held)));
    expect(carried.sort()).toEqual(
      [
        "updated a:5 title",
        "updated a:1005 title",
        "trashed a:6",
        "trashed a:1006",
        "created Made title",
        "purged a:1090",
      ].sort(),
    );
    expect(await run(held)).toEqual([]);
  });

  it.each([
    ["listing the rows", (one: Request) => one.query.get("cursor") !== null],
    [
      "reading what was agreed",
      (one: Request) =>
        (one.body as { item_ids?: string[] }).item_ids?.includes(
          row(1050).id,
        ) === true,
    ],
  ])(
    "takes nothing as read or purged where it stops %s, and reads all again",
    async (step, matches) => {
      const held = await synced();
      const { server } = harness;
      // In the bin under another link, so only the state holds the agreed one.
      const moved = row(1080).id;
      server.edit(moved, { vendor_id: "typed" });
      server.trash(moved);
      held.declined = new Set([moved]);
      await run(held);
      const relinked = harness.kept()["relinked"];
      expect(relinked).toMatchObject({ rows: { [moved]: { link: "v1080" } } });
      const place = cursor();

      server.edit(row(7).id, { title: "On the first page" });
      server.edit(row(1050).id, { title: "On the last" });
      server.tooOld = true;
      const route =
        step === "listing the rows"
          ? "GET /items"
          : "POST /connectors/connector-1/agreements/lookup";
      server.refuseWhere(route, matches, 503, "unavailable");
      held.changes.length = 0;
      expect(await harness.twoWay(held)).not.toBe(0);
      expect(held.changes).toEqual([]);
      expect(cursor()).toBe(place);
      expect(harness.kept()["relinked"]).toEqual(relinked);

      server.stopRefusing();
      const carried = await run(held);
      expect(carried).toContain("updated a:7 title");
      expect(carried).toContain("updated a:1050 title");
      expect(harness.kept()["relinked"]).toEqual(relinked);
      expect(cursor()).toBe(String(server.head));
    },
  );

  it("sends nothing of two rows under one link, one on the first page and one on the last", async () => {
    const held = await synced();
    const { server } = harness;
    const { id } = row(4);
    server.edit(id, { vendor_id: undefined });
    const other = server.insert(
      undefined,
      { title: "Theirs", vendor_id: "v4" },
      linkedType.id,
      "person",
    ).id;
    server.tooOld = true;
    expect(await run(held)).toEqual([]);
    expect(harness.problems()[`link-taken:${id}`]).toContain(other);
  });

  it("asks again only for a row handed over with another long text than it was dropped with", async () => {
    const held = await synced();
    const other = { ...entry(396).properties, note: "y".repeat(60_000) };
    held.entries = [
      entry(5),
      entry(395),
      entry(396, { properties: other }),
      entry(1000),
    ];
    harness.server.tooOld = true;
    const before = harness.server.requests.length;
    expect(await run(held)).toEqual([]);
    const asked = harness.server.requests.slice(before);
    const links = asked
      .filter(({ path }) => path === "/items/lookup")
      .flatMap(({ body }) => (body as { links?: string[] }).links ?? []);
    expect(links).toEqual(["v396"]);
    expect(row(396).properties["note"]).toBe(other.note);
    expect(row(395).properties["note"]).toBe(large);
    const agreed = asked
      .filter(({ path }) => path.endsWith("/agreements/lookup"))
      .flatMap(({ body }) => (body as { item_ids: string[] }).item_ids);
    expect(
      [5, 395, 396, 1000].map(
        (n) => agreed.filter((id) => id === row(n).id).length,
      ),
    ).toEqual([1, 1, 2, 1]);
  });

  it("connects a new row, as it creates it, to one that it had no room to keep", async () => {
    const held = await synced();
    held.entries = [
      entry(rows, {
        connections: { [blocks]: [{ type: linkedType.id, id: "v1000" }] },
      }),
    ];
    harness.server.tooOld = true;
    await run(held);
    expect(
      harness.server.requestsTo("POST", "/items/bulk").at(-1)?.body,
    ).toMatchObject({ items: [{ edges: { [blocks]: [row(1000).id] } }] });
  });

  it("doesn't take a row that is purged since it was read for one that is there", async () => {
    const held = await synced();
    const { server } = harness;
    const { id } = row(395);
    const { properties } = entry(395);
    held.twoWayRead = async (context) => {
      server.purgeById(id);
      const upsert = (note: string) =>
        context.upsert(linkedType.id, [
          entry(395, { properties: { ...properties, note } }),
        ]);
      await upsert("Other");
      await upsert(large);
    };
    server.tooOld = true;
    await run(held);
    expect(server.rows.map((one) => one.source_id)).not.toContain("a:395");
    expect(harness.problems()["remembered"]).toContain("2 entries name rows");
  });

  it("doesn't put a row back under a link that it left since it was read", async () => {
    const held = await synced();
    const { server } = harness;
    const { id } = row(1000);
    held.twoWayRead = async (context) => {
      server.edit(id, { vendor_id: "typed" });
      const { properties } = entry(1000);
      await context.upsert(linkedType.id, [
        entry(1000, { properties: { ...properties, vendor_id: "typed" } }),
      ]);
      server.requests.length = 0;
      await context.upsert(linkedType.id, [entry(1000)]);
    };
    server.tooOld = true;
    await run(held);
    expect(server.requestsTo("POST", "/items/lookup")[0]?.body).toMatchObject({
      links: ["v1000"],
    });
  });

  it("sends a change that waits before a later one, as they were made", async () => {
    const held = await synced();
    const { server } = harness;
    server.edit(row(1010).id, { title: "First" });
    held.unreachable = new Set([row(1010).id]);
    await run(held);
    held.unreachable = undefined;
    server.edit(row(1020).id, { title: "Second" });
    server.tooOld = true;
    expect(await run(held)).toEqual([
      "updated a:1010 title",
      "updated a:1020 title",
    ]);
  });

  it("lets go of a purge whose item a restore from a backup brought back as it was agreed", async () => {
    const held = await synced();
    const { server } = harness;
    const { id } = row(1010);
    const restore = server.backup(id);
    server.trash(id);
    server.purgeById(id);
    held.unreachable = new Set([id]);
    await run(held);
    restore();
    held.unreachable = undefined;
    const offered: unknown[] = [];
    held.preflight = ({ purges }) => offered.push(...purges);
    server.tooOld = true;
    expect(await run(held)).toEqual([]);
    expect(offered).toEqual([]);
    expect(JSON.stringify(harness.problems())).toContain(
      `1 purge is not sent, since its item is live in Marfa after the purge`,
    );
    expect(harness.kept()["purges"]).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>, (id: string) => unknown]>([
    [
      "what a run was about to write and never did",
      { writing: { version: 1, marks: { title: "0123456789abcdef" } } },
      (id) => harness.agreement(id)?.["writing"],
    ],
    [
      "a tag that the vendor didn't take and that is gone since",
      { tags: "untaken" },
      (id) =>
        (harness.agreement(id)?.["tags"] as Record<string, unknown>)["untaken"],
    ],
  ])("settles %s", async (_, more, left) => {
    const held = await synced();
    const { id } = row(1010);
    const agreed = harness.server.agreements.get(id);
    if (agreed === undefined) throw new Error("nothing agreed");
    Object.assign(
      agreed.record,
      "tags" in more
        ? {
            tags: {
              ...(agreed.record["tags"] as object),
              untaken: ["0123456789abcdef"],
            },
          }
        : more,
    );
    const before = left(id);
    expect(before).toBeDefined();
    harness.server.tooOld = true;
    expect(await run(held)).toEqual([]);
    expect(left(id)).not.toEqual(before);
  });

  it("settles a row that no run has settled since its kind began", async () => {
    const held = await synced();
    held.carries = [];
    await run(held);
    held.carries = undefined;
    await run(held);
    const { id } = row(1010);
    const record = harness.server.agreements.get(id)?.record ?? {};
    const since = String(record["settled"]);
    expect(since).toMatch(/^2026/);
    record["settled"] = `fields:${since}`;
    harness.server.tooOld = true;
    expect(await run(held)).toEqual([]);
    expect(harness.agreement(id)?.["settled"]).toBe(since);
  });

  it("keeps the link agreed of a row that stands under another", async () => {
    const held = await synced();
    const { id } = row(1010);
    const agreed = harness.server.agreements.get(id);
    Object.assign(agreed?.record ?? {}, { link: "v-agreed" });
    harness.server.tooOld = true;
    await run(held);
    expect(harness.kept()["relinked"]).toMatchObject({
      rows: { [id]: { link: "v-agreed" } },
    });
  });

  it("says of a row on the last page with nothing agreed that it waits for the vendor", async () => {
    const held = await synced();
    const { id } = row(1080);
    harness.server.agreements.delete(id);
    harness.server.tooOld = true;
    expect(await run(held)).toEqual([]);
    expect(harness.problems()["unagreed"]).toContain(id);
  });
});

describe("a kind mapped onto another type, whose rows are read whole", () => {
  const target = "my.entry";
  beforeEach(() => {
    harness.server.types.set(noteType.id, { ...noteType });
    harness.server.installType({
      id: target,
      label: "Mine",
      fields: { title: { type: "string" }, note: { type: "string" } },
    });
    harness.server.mapping.version += 1;
  });

  it("leaves alone an owner's item that names the link of a row on an earlier page", async () => {
    harness.server.mapping.kinds["entry"] = {
      enabled: true,
      target_type: target,
      tier: "feed",
      owner_items: true,
    };
    const held = vendor(Array.from({ length: pageOf }, (_, n) => entry(n)));
    held.direction = "both";
    await run(held);
    held.entries = [];
    await run(held);
    const { id } = harness.server.insert(
      undefined,
      { title: "Mine", vendor_id: "v5" },
      target,
      "app",
    );
    harness.server.tooOld = true;
    expect(await run(held)).toEqual([]);
    expect(harness.problems()[`owner-item-link-held:${id}`]).toContain(
      row(5).id,
    );
  });

  it("asks for a row whose link another also holds, though it kept the other", async () => {
    harness.server.mapping.kinds["entry"] = {
      enabled: true,
      target_type: target,
      tier: "feed",
    };
    const held = vendor(Array.from({ length: pageOf }, (_, n) => entry(n)));
    await run(held);
    harness.server.insert(
      "a:other",
      { title: "Other", vendor_id: "v450" },
      target,
    );
    held.entries = [entry(449), entry(450)];
    harness.server.tooOld = true;
    const before = harness.server.requests.length;
    await run(held);
    const links = harness.server.requests
      .slice(before)
      .filter(({ path }) => path === "/items/lookup")
      .flatMap(({ body }) => (body as { links?: string[] }).links ?? []);
    expect(links).toContain("v450");
    expect(links).not.toContain("v449");
  });

  it("notes the link of an owner's item that syncs, so what the vendor keeps of it is never the connector's", async () => {
    harness.server.mapping.kinds["entry"] = {
      enabled: true,
      target_type: target,
      tier: "feed",
      owner_items: true,
    };
    const held = vendor(Array.from({ length: pageOf }, (_, n) => entry(n)));
    held.direction = "both";
    held.vendorIdFor = ({ item }) => `made-${item.id}`;
    await run(held);
    held.entries = [];
    harness.server.insert(undefined, { title: "Mine" }, target, "app");
    expect(await run(held)).toHaveLength(1);
    expect(await run(held)).toEqual([]);
    const noted = harness.kept()["ownerLinks"];
    expect(noted).toBeDefined();
    delete harness.kept()["ownerLinks"];
    harness.server.tooOld = true;
    expect(await run(held)).toEqual([]);
    expect(harness.kept()["ownerLinks"]).toEqual(noted);
  });

  it("counts once each row that the log named too, where the kind and its owner's items start together", async () => {
    const kind = { enabled: true, target_type: target, tier: "feed" as const };
    harness.server.mapping.kinds["entry"] = kind;
    const held = vendor([entry(0), entry(1), entry(2)]);
    held.direction = "both";
    held.carries = [];
    await run(held);
    held.entries = [];
    held.carries = undefined;
    harness.server.mapping.version += 1;
    harness.server.mapping.kinds["entry"] = { ...kind, owner_items: true };
    await run(held);
    expect(harness.lastRun().summary).toContain("its own writes 3,");
  });

  it("names an item that a person moved there from another kind's type", async () => {
    harness.server.mapping.kinds["note"] = {
      enabled: true,
      target_type: target,
      tier: "feed",
    };
    harness.server.grants = {
      type_permissions: {
        [linkedType.id]: "write",
        [noteType.id]: "write",
      },
    };
    const held = vendor();
    held.notes = Array.from({ length: pageOf }, (_, n) => entry(n));
    await run(held);
    held.notes = [];
    held.entries = [entry(rows)];
    await run(held);
    held.entries = [];
    await run(held);
    const { id } = row(rows);
    harness.server.retype(id, target);
    harness.server.tooOld = true;
    expect(await run(held)).toEqual([]);
    expect(harness.problems()[`other-kind:${id}`]).toContain("the kind entry");
  });
});

it("lists a type's inbound connections once, not once for each page", async () => {
  const held = vendor([
    entry(0),
    ...Array.from({ length: rows }, (_, at) =>
      entry(at + 1, {
        connections: {
          "child-of": at % 2 === 0 ? [{ type: linkedType.id, id: "v0" }] : [],
        },
      }),
    ),
  ]);
  held.connections = [
    {
      id: "child-of",
      cardinality: "many-to-one",
      cascade_on_delete: "cascade",
      from_type_constraints: [linkedType.id],
      to_type_constraints: [linkedType.id],
    },
  ];
  harness.server.grants = {
    type_permissions: { [linkedType.id]: "write" },
    edge_permissions: { "parent-of": "write" },
  };
  await run(held);
  held.entries = [];
  await run(held);
  const last = row(rows - 1).id;
  const edge = harness.server.edges.find(({ to_id: to }) => to === last);
  harness.server.removeEdge(edge?.id ?? "");
  harness.server.tooOld = true;
  const before = harness.server.requestsTo("GET", "/edges").length;
  expect(await run(held)).toEqual([`updated a:${String(rows - 1)} from a:0`]);
  expect(harness.server.edges.length).toBeGreaterThan(pageOf);
  expect(harness.server.requestsTo("GET", "/edges").length - before).toBe(2);
});

it("lists no row in a look between runs, only in the run that it finds due", async () => {
  const held = vendor([entry(1)]);
  const { server, clock } = harness;
  const exit = harness.twoWayRunning(held, ["--every", "15m"]);
  await clock.sleeping(10_000);
  const before = listings().length;
  server.tooOld = true;
  await clock.wake(10_000);
  await clock.sleeping(10_000);
  expect(held.runs).toBe(2);
  expect(listings().length - before).toBe(1);
  harness.stop();
  expect(await exit).toBe(0);
});
