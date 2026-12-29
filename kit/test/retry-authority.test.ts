import { afterEach, beforeEach, expect, it } from "vitest";
import {
  defineConnector,
  type Change,
  type Entry,
  type Item,
  type WatchContext,
} from "../src/define.js";
import { start } from "./installed.js";
import { Unreachable } from "../src/rows.js";
import { Harness, linkedType } from "./harness.js";
import { ScriptedServer } from "./scripted-server.js";

const otherType = { ...linkedType, id: "test.other" };
let harness: Harness;
beforeEach(async () => {
  harness = new Harness(
    await new ScriptedServer("test", {
      types: [linkedType.id, otherType.id],
    }).start(),
  );
  harness.server.grants = {
    type_permissions: { [linkedType.id]: "write", [otherType.id]: "write" },
    edge_permissions: { "test.blocks": "write" },
  };
});
afterEach(() => harness.close());

function fixture(journal?: "change" | "remake", ownership = false) {
  let carried = [linkedType.id, otherType.id];
  let first = true;
  let fail = true;
  let primaryTitle = "Original";
  const attempts: string[] = [];
  const healthy: string[] = [];
  const extra: string[] = [];
  let reads = 0;
  let connected: boolean | undefined;
  const entry = (id: string, title: string): Entry => ({
    source_id: id,
    properties: { title, vendor_id: `vendor-${id}` },
    ...(id === "one" && connected !== undefined
      ? {
          connections: {
            "test.blocks": connected
              ? [{ type: otherType.id, id: "vendor-two" }]
              : [],
          },
        }
      : {}),
  });
  const send = async (
    change: Change,
    context: WatchContext<readonly []>,
    operation: "change" | "remake",
  ): Promise<Entry | undefined> => {
    if (change.item.type === otherType.id) {
      healthy.push(String(change.item.properties["title"]));
      return entry("two", String(change.item.properties["title"]));
    }
    if (change.kind === "trashed") return;
    const intent =
      journal === operation
        ? (context.outbound.get(change.item.id) ??
          (await context.outbound.save(change, {
            request: {
              operation,
              title: String(change.item.properties["title"]),
            },
            baseline: null,
          })))
        : undefined;
    attempts.push(change.kind);
    if (fail) throw new Unreachable("vendor temporarily absent");
    primaryTitle = String(change.item.properties["title"]);
    const answer = entry("one", primaryTitle);
    if (intent !== undefined)
      await context.outbound.acknowledge(change.item.id, intent.token, answer);
    return answer;
  };
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings: [],
    types: [
      {
        type: linkedType,
        fields: ["title", "note", "vendor_id"],
        ...(ownership
          ? {
              policy: (item: Item | undefined) => ({
                owned: item?.properties["note"] !== "adopted",
              }),
            }
          : {}),
      },
      { type: otherType, fields: ["title", "vendor_id"] },
    ],
    connections: [
      {
        id: "test.blocks",
        cardinality: "many-to-many",
        from_type_constraints: [linkedType.id],
        to_type_constraints: [otherType.id],
      },
    ],
    carries: () => carried,
    async run(context) {
      reads += 1;
      await context.upsert(linkedType.id, [
        entry("one", primaryTitle),
        ...extra.map((id) => entry(id, "Extra")),
      ]);
      if (first) await context.upsert(otherType.id, [entry("two", "Healthy")]);
      first = false;
    },
    onChange(change, context) {
      return send(change, context, "change");
    },
    async remake(change, context) {
      await send(change, context, "remake");
      return true;
    },
  });
  return {
    once: () => start(connector, harness.runtime(["--once"])),
    allow: (types: string[]) => {
      carried = types;
    },
    recover: () => {
      fail = false;
    },
    connect: (value: boolean) => {
      connected = value;
    },
    sourceTitle: (title: string) => {
      primaryTitle = title;
    },
    adds: (id: string) => {
      extra.push(id);
    },
    attempts,
    healthy,
    reads: () => reads,
  };
}

it("lets a queued purge go once its kind is read only, and never sends it", async () => {
  const f = fixture();
  expect(await f.once()).toBe(0);
  harness.server.purge("one");
  expect(await f.once()).toBe(0);
  expect(f.attempts).toEqual(["purged"]);
  expect(harness.kept()["purges"]).toHaveLength(1);
  f.recover();
  f.allow([]);
  expect(await f.once()).toBe(0);
  expect(harness.kept()["purges"]).toBeUndefined();
  expect(harness.problems()["purges-let-go"]).toContain("still holds that row");
  f.allow([linkedType.id, otherType.id]);
  expect(await f.once()).toBe(0);
  expect(f.attempts).toEqual(["purged"]);
  harness.server.purge("two");
  expect(await f.once()).toBe(0);
  expect(f.healthy).toHaveLength(1);
});

it.each(["change", "remake"] as const)(
  "retains a pending %s and newer local values while its kind is read only without blocking another kind",
  async (operation) => {
    const f = fixture(operation);
    expect(await f.once()).toBe(0);
    const row = harness.server.row("one");
    if (operation === "remake") {
      harness.server.trash(row.id);
      expect(await f.once()).toBe(0);
      harness.server.restore(row.id);
    }
    harness.server.edit(row.id, { title: "Captured" });
    expect(await f.once()).toBe(0);
    expect(f.attempts).toHaveLength(1);
    const intent = structuredClone(harness.kept()["outbound"]);
    expect(
      intent,
      `${f.attempts.join(", ")}\n${harness.lines.join("\n")}`,
    ).toHaveLength(1);
    harness.server.edit(row.id, { title: "Newer local value" });
    harness.server.edit(harness.server.row("two").id, {
      title: "Healthy edit",
    });
    f.allow([otherType.id]);
    const before = f.reads();
    expect(await f.once()).toBe(0);
    expect(f.reads()).toBe(before + 1);
    expect(f.attempts).toHaveLength(1);
    expect(f.healthy).toEqual(["Healthy edit"]);
    expect(harness.kept()["outbound"]).toEqual(intent);
    expect(harness.server.row("one").properties["title"]).toBe(
      "Newer local value",
    );
    f.allow([linkedType.id, otherType.id]);
    f.recover();
    expect(await f.once()).toBe(0);
    expect(f.attempts).toHaveLength(2);
    expect(harness.kept()["outbound"]).toBeUndefined();
    expect(harness.server.row("one").properties["title"]).toBe(
      "Newer local value",
    );
  },
);

it("retains a pending write after its row is adopted, then rechecks current ownership before replay", async () => {
  const f = fixture("change", true);
  await f.once();
  const row = harness.server.row("one");
  harness.server.edit(row.id, { title: "Captured" });
  await f.once();
  const intent = structuredClone(harness.kept()["outbound"]);
  harness.server.edit(row.id, { title: "Newer", note: "adopted" });
  harness.server.edit(harness.server.row("two").id, { title: "Healthy edit" });
  f.recover();
  expect(await f.once()).toBe(0);
  expect(f.attempts).toHaveLength(1);
  expect(f.healthy).toEqual(["Healthy edit"]);
  expect(harness.kept()["outbound"]).toEqual(intent);
  expect(harness.server.row("one").properties["title"]).toBe("Newer");
  harness.server.edit(row.id, { note: "owned" });
  expect(await f.once()).toBe(0);
  expect(f.attempts).toHaveLength(2);
  expect(harness.kept()["outbound"]).toBeUndefined();
});

it.each(["change", "remake"] as const)(
  "keeps a pending %s whose row's purge the log no longer holds for 30 days, without recreating the row",
  async (operation) => {
    const f = fixture(operation);
    await f.once();
    const { id } = harness.server.row("one");
    if (operation === "remake") {
      harness.server.trash(id);
      await f.once();
      harness.server.restore(id);
    }
    harness.server.edit(id, { title: "Captured" });
    await f.once();
    const intents = structuredClone(harness.kept()["outbound"]);
    harness.server.purge("one");
    harness.server.tooOld = true;
    harness.server.edit(harness.server.row("two").id, {
      title: "Healthy edit",
    });
    f.recover();
    expect(await f.once()).toBe(0);
    expect(f.attempts).toHaveLength(1);
    expect(f.healthy).toEqual(["Healthy edit"]);
    expect(harness.kept()["outbound"]).toEqual(intents);
    expect(
      harness.server.rows.filter((row) => row.type === linkedType.id),
    ).toEqual([]);
    const said = harness.problems()[`outbound-pending:${id}`] ?? "";
    expect(said).toContain("this ends 30 days after");
    expect(said.includes("comes in as another item")).toBe(
      operation === "remake",
    );
    harness.server.tooOld = false;
    harness.clock.advance(30 * 24 * 3_600_000);
    expect(await f.once()).toBe(0);
    expect(f.attempts).toHaveLength(1);
    expect(harness.kept()["outbound"]).toBeUndefined();
    expect(harness.problems()).not.toHaveProperty(`outbound-pending:${id}`);
  },
);

it("withholds a kind's new inbound rows when an uncertain create has no vendor identity, and none agreed before", async () => {
  const f = fixture("change");
  await f.once();
  const manual = harness.server.insert(
    "manual",
    { title: "Create" },
    linkedType.id,
  );
  await f.once();
  const intent = structuredClone(harness.kept()["outbound"]);
  expect(intent).toHaveLength(1);
  harness.server.edit(manual.id, { title: "Newer local value" });
  harness.server.edit(harness.server.row("two").id, { title: "Healthy edit" });
  f.sourceTitle("Remote value");
  f.adds("three");
  f.allow([otherType.id]);
  expect(await f.once()).toBe(0);
  expect(f.attempts).toHaveLength(1);
  expect(f.healthy).toEqual(["Healthy edit"]);
  expect(harness.kept()["outbound"]).toEqual(intent);
  expect(harness.server.row("manual").properties["title"]).toBe(
    "Newer local value",
  );
  expect(harness.server.row("one").properties["title"]).toBe("Remote value");
  expect(harness.server.rows.map(({ source_id }) => source_id)).not.toContain(
    "three",
  );
});

it.each([false, true])(
  "retains connections while a durable write is suspended; connected=%s",
  async (connected) => {
    const f = fixture("change");
    f.connect(connected);
    expect(await f.once()).toBe(0);
    const row = harness.server.row("one");
    const targets = () => harness.server.targetsOf(row.id, "test.blocks");
    const before = targets();
    expect(before).toHaveLength(connected ? 1 : 0);
    harness.server.edit(row.id, { title: "Captured" });
    expect(await f.once()).toBe(0);
    const pending = structuredClone(harness.kept()["outbound"]);
    f.allow([otherType.id]);
    f.connect(!connected);
    expect(await f.once()).toBe(0);
    expect(targets()).toEqual(before);
    expect(harness.kept()["outbound"]).toEqual(pending);
    expect(f.attempts).toHaveLength(1);
  },
);
