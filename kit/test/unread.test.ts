import { afterEach, beforeEach, expect, it } from "vitest";
import { start } from "./installed.js";
import { defineConnector, type Entry, type RunContext } from "../src/define.js";
import { Harness, linkedType, twoWayConnector, vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

const type = "test.entry";
const entry = (id: number, title: string, at?: string): Entry => ({
  source_id: `a:${String(id)}`,
  properties: { title, vendor_id: `v${String(id)}` },
  ...(at !== undefined && { changed_at: at }),
});
type Read = NonNullable<ReturnType<typeof vendor>["twoWayRead"]>;

it.each<[string, Read]>([
  ["hands the kit nothing of the type", () => Promise.resolve()],
  [
    "says it read the type in part",
    async ({ upsert, unread }) => {
      unread(type);
      await upsert(type, [entry(2, "Two")]);
    },
  ],
])(
  "an edit waits for a run that reads its row, after one that %s",
  async (_, stopsEarly) => {
    const held = vendor([entry(1, "One"), entry(2, "Two")]);
    await harness.twoWay(held);
    const mine = harness.server.row("a:1").id;
    const edited = harness.server.edit(mine, { title: "Mine" }).updated_at;
    harness.server.edit(harness.server.row("a:2").id, { title: "Also mine" });
    const later = new Date(Date.parse(edited) + 5_000).toISOString();
    held.entries = [entry(1, "Newer", later), entry(2, "Two")];
    held.twoWayRead = stopsEarly;
    await harness.twoWay(held);
    expect(held.changes.map(({ item }) => item.id)).not.toContain(mine);
    expect(harness.server.byId(mine).properties["title"]).toBe("Mine");
    expect(harness.lines.join("\n")).toMatch(/changes? waits? in Marfa, since/);

    held.twoWayRead = ({ upsert }) => upsert(type, held.entries);
    await harness.twoWay(held);
    expect(harness.server.byId(mine).properties["title"]).toBe("Newer");
    expect(held.changes.map(({ item }) => item.properties["title"])).toEqual([
      "Also mine",
    ]);
  },
);

it("an edit goes over a type the run read and found nothing new in", async () => {
  const held = vendor([entry(1, "One")]);
  await harness.twoWay(held);
  harness.server.edit(harness.server.row("a:1").id, { title: "Mine" });
  held.twoWayRead = ({ upsert }) => upsert(type, []);
  await harness.twoWay(held);
  expect(held.changes).toHaveLength(1);
});

it("a run that can't read a type whole is told the rows with a change to send, and sends those it reads", async () => {
  const held = vendor([entry(1, "One"), entry(2, "Two")]);
  await harness.twoWay(held);
  harness.server.edit(harness.server.row("a:1").id, { title: "Mine" });
  let waiting: unknown;
  held.twoWayRead = async (context) => {
    waiting = await context.waiting();
    context.unread(type);
    await context.upsert(type, [entry(1, "One")]);
  };
  await harness.twoWay(held);
  expect(waiting).toEqual(new Map([[type, new Set(["v1"])]]));
  expect(held.changes).toHaveLength(1);
});

it("a run a change in Marfa started is told apart from the scheduled one, and sends nothing over what it didn't read", async () => {
  const held = vendor([entry(1, "One")]);
  held.readsOnCarry = true;
  const runs: Pick<RunContext<readonly []>, "hints" | "scheduled">[] = [];
  held.twoWayRead = async ({ hints, scheduled, upsert }) => {
    runs.push({ hints, scheduled });
    if (scheduled) await upsert(type, held.entries);
  };
  const exit = start(
    twoWayConnector(held),
    harness.runtime(["--every", "15m"]),
  );
  await harness.clock.sleeping(10_000);
  harness.server.edit(harness.server.row("a:1").id, { title: "Mine" });
  await harness.clock.wake(10_000);
  await harness.clock.sleeping(10_000);
  expect(runs).toEqual([
    { hints: undefined, scheduled: true },
    { hints: undefined, scheduled: false },
  ]);
  expect(held.changes).toEqual([]);
  harness.stop();
  expect(await exit).toBe(0);
});

it("a create kept unsent holds back what it may have made, and no row the two sides agree on", async () => {
  let entries = [entry(1, "One")];
  const sent: unknown[] = [];
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings: [],
    types: [{ type: linkedType, fields: ["title", "vendor_id"] }],
    run: ({ unread, upsert }) => {
      unread(linkedType.id);
      return upsert(linkedType.id, entries);
    },
    async onChange(change, { outbound }) {
      sent.push([change.kind, change.item.properties["title"]]);
      if (change.kind !== "created") return undefined;
      await outbound.save(change, { request: {}, baseline: null });
      throw new Error("no answer");
    },
  });
  const once = () => start(connector, harness.runtime(["--once"]));
  expect(await once()).toBe(0);
  const made = harness.server.insert(
    undefined,
    { title: "Made" },
    linkedType.id,
    "person",
  );
  expect(await once()).toBe(1);
  harness.server.trash(made.id);
  harness.server.edit(harness.server.row("a:1").id, { title: "Mine" });
  entries = [entry(1, "One"), entry(2, "Made")];
  expect(await once(), harness.lines.join("\n")).toBe(0);
  expect(harness.problems()).toHaveProperty(`outbound-pending:${made.id}`);
  expect(sent).toEqual([
    ["created", "Made"],
    ["trashed", "Made"],
    ["updated", "Mine"],
  ]);
  expect(harness.server.rows).toHaveLength(2);
});

it("an edit a scheduled run left waiting goes at the next look, which names its row", async () => {
  const held = vendor([entry(1, "One")]);
  await harness.twoWay(held);
  harness.server.edit(harness.server.row("a:1").id, { title: "Mine" });
  held.twoWayRead = async ({ hints, unread, upsert }) => {
    if (hints === undefined) unread(type);
    else if (hints.get(type)?.has("v1")) await upsert(type, held.entries);
  };
  const exit = harness.twoWayRunning(held, ["--every", "15m"]);
  await harness.clock.sleeping(10_000);
  expect(held.changes).toEqual([]);
  for (let look = 0; look < 3; look += 1) {
    await harness.clock.wake(10_000);
    await harness.clock.sleeping(10_000);
  }
  expect(held.changes).toHaveLength(1);
  expect(held.runs).toBe(3);
  harness.stop();
  expect(await exit).toBe(0);
});
