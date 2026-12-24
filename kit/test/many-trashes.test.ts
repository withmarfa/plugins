import { afterEach, beforeEach, expect, it } from "vitest";
import { Harness, vendor, type Vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(() => harness.close());

const note = "n".repeat(4_000);
const names = (count: number): string[] =>
  Array.from({ length: count }, (_, at) => `e${String(at)}`);
const idOf = (name: string): string => harness.server.row(name).id;

async function library(count: number): Promise<Vendor> {
  const held = vendor(
    names(count).map((name) => ({
      source_id: name,
      properties: { title: name, note, vendor_id: `v-${name}` },
    })),
  );
  held.journaled = true;
  await run(held);
  return held;
}

async function run(held: Vendor): Promise<string[]> {
  held.changes.length = 0;
  expect(await harness.twoWay(held), harness.lines.slice(-5).join("\n")).toBe(
    0,
  );
  return held.changes.map(({ kind, item }) => `${kind} ${item.id}`);
}

it("keeps no record of a refused trash, so any number of them leaves room for the rest", async () => {
  const held = await library(131);
  const binned = names(130).map(idOf);
  for (const id of binned) harness.server.trash(id);
  held.refused = new Map(binned.map((id) => [id, "archived"]));
  expect(await run(held)).toHaveLength(130);
  expect(harness.kept()["outbound"]).toBeUndefined();
  const other = idOf("e130");
  harness.server.edit(other, { title: "Mine" });
  expect(await run(held)).toEqual([`updated ${other}`]);
  expect(await run(held)).toEqual([]);
  const [first = ""] = binned;
  expect(harness.problems()[`change-refused:${first}`]).toContain("archived");

  held.refused = undefined;
  harness.server.restore(first);
  expect(await run(held)).toEqual([]);
  harness.server.trash(first);
  expect(await run(held)).toEqual([`trashed ${first}`]);
});

it("keeps no record of a trash refused after one that got no answer", async () => {
  const held = await library(1);
  const id = idOf("e0");
  harness.server.trash(id);
  held.unreachable = new Set([id]);
  await run(held);
  expect(harness.kept()["outbound"]).toHaveLength(1);
  held.unreachable = undefined;
  held.refused = new Map([[id, "archived"]]);
  expect(await run(held)).toEqual([`trashed ${id}`]);
  expect(harness.kept()["outbound"]).toBeUndefined();
  expect(await run(held)).toEqual([]);
  expect(Object.keys(harness.problems())).toEqual([`change-refused:${id}`]);
});

it.each(["trash", "purge"] as const)(
  "leaves a %s waiting, and fails no run, where the connector's own state leaves it no room",
  async (act) => {
    const held = await library(1);
    const id = idOf("e0");
    held.token = "t".repeat(512 * 1024 - 500);
    let sent = 0;
    held.answer = ({ kind }) => {
      if (kind === "trashed" || kind === "purged") sent += 1;
      return undefined;
    };
    await run(held);
    harness.server.trash(id);
    if (act === "purge") harness.server.purgeById(id);
    for (let at = 0; at < 3; at += 1) await run(held);
    expect(sent).toBe(0);
    expect(
      harness.problems()[`${act === "trash" ? "trashes" : "purges"}-unsent`],
    ).toMatch(/^1 /);
    expect(harness.kept()["outbound"]).toBeUndefined();
    held.token = "";
    await run(held);
    await run(held);
    expect(sent).toBe(1);
  },
);

it("sends every trash in the end where the vendor answered none of them for a while", async () => {
  const held = await library(130);
  const binned = names(130).map(idOf);
  for (const id of binned) harness.server.trash(id);
  held.unreachable = new Set(binned);
  for (let at = 0; at < 3; at += 1) await run(held);
  expect(harness.problems()["trashes-unsent"]).toContain(
    "wait for a later run",
  );
  held.unreachable = undefined;
  await run(held);
  await run(held);
  expect(harness.kept()["outbound"]).toBeUndefined();
  expect(harness.problems()).toEqual({});
});
