import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry } from "../src/define.js";
import {
  Harness,
  linkedType,
  noteType,
  vendor,
  type Vendor,
} from "./harness.js";

const other = "my.note";
let harness: Harness;
let held: Vendor;
beforeEach(async () => {
  harness = await Harness.create();
  const { server } = harness;
  server.types.set(linkedType.id, { ...linkedType });
  server.types.set(noteType.id, { ...noteType });
  server.installType({
    id: other,
    fields: { title: { type: "string" }, note: { type: "string" } },
  });
  server.grants.type_permissions = {
    [linkedType.id]: "write",
    [noteType.id]: "write",
  };
  held = vendor([entry("one"), entry("two")]);
  held.notes = [entry("note")];
});
afterEach(() => harness.close());

const entry = (id: string, title = `Thing ${id}`): Entry => ({
  source_id: id,
  properties: { title, vendor_id: `v-${id}` },
});

const id = (name: string): string => harness.server.row(name).id;

function map(kind: "entry" | "note", to: Record<string, unknown>): void {
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds[kind] = { ...to };
  harness.server.saveMapping();
}

async function run(): Promise<string[]> {
  held.changes.length = 0;
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  return held.changes.map(
    ({ kind, item, changed }) =>
      `${[kind, ...changed].join(" ")} of ${String(item.properties["vendor_id"])}`,
  );
}

function purge(name: string): void {
  harness.server.trash(id(name));
  harness.server.purge(name);
}

describe("a purge made just before another kind", () => {
  it("that isn't carried back was turned on is sent", async () => {
    held.carries = [linkedType.id];
    await run();
    map("note", { enabled: false });
    await run();
    held.notes = [entry("note", "Later")];
    held.entries = [];
    purge("one");
    map("note", { enabled: true });
    expect(await run()).toEqual(["purged of v-one"]);
    expect(harness.server.row("note").properties["title"]).toBe("Later");
    expect(harness.problems()).toEqual({});
  });

  it("was mapped onto another type is sent, and so is one of that kind", async () => {
    await run();
    purge("one");
    purge("note");
    held.entries = held.notes = [];
    map("note", { enabled: true, target_type: other });
    expect(await run()).toEqual(["purged of v-one", "purged of v-note"]);
  });

  it("was mapped back onto a type it left is said not to be sent, where only the log shows its link", async () => {
    map("note", { enabled: true, target_type: other });
    await run();
    map("note", { enabled: true, target_type: noteType.id });
    held.notes = [];
    await run();
    await run();
    const note = id("note");
    purge("note");
    map("note", { enabled: true, target_type: other });
    expect(await run()).toEqual([]);
    expect(harness.problems()[`purge-unvouched:${note}`]).toContain(
      "delete it there",
    );
    expect(await run()).toEqual([]);
    expect(harness.problems()).toEqual({});
  });

  it("was mapped back onto a type it left is sent, with an edit made there meanwhile", async () => {
    map("note", { enabled: true, target_type: other });
    await run();
    map("note", { enabled: true, target_type: noteType.id });
    held.notes = [];
    await run();
    await run();
    harness.server.edit(id("note"), { title: "Mine" });
    purge("one");
    held.entries = [];
    await run();
    purge("two");
    map("note", { enabled: true, target_type: other });
    expect(await run()).toEqual(["purged of v-two", "updated title of v-note"]);
  });
});
