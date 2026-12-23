import { afterEach, beforeEach, expect, it } from "vitest";
import { Harness, vendor, type Vendor } from "./harness.js";

let harness: Harness;
let held: Vendor;
const names = ["window", "person", "app", "key"];

beforeEach(async () => {
  harness = await Harness.create();
  held = vendor(
    names.map((name) => ({
      source_id: name,
      properties: { title: name, vendor_id: `v-${name}` },
    })),
  );
  await run();
});
afterEach(() => harness.close());

async function run(): Promise<string[]> {
  held.changes.length = 0;
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  return held.changes.map(
    ({ kind, item }) => `${kind} ${String(item.source_id)}`,
  );
}

const id = (name: string): string => harness.server.row(name).id;
const agreed = (name = "window") => harness.agreement(id(name));

function binAll(): void {
  harness.server.trash(id("window"), null);
  harness.server.trash(id("person"));
  for (const kind of ["app", "key"] as const)
    harness.server.trash(id(kind), { kind, id: `other-${kind}`, name: kind });
}

it("sends no trash and no purge of a row the feed window took, and those of a person, an app and a key", async () => {
  binAll();
  expect(await run()).toEqual(["trashed person", "trashed app", "trashed key"]);
  for (const name of names) harness.server.purge(name);
  expect(await run()).toEqual(["purged person", "purged app", "purged key"]);
});

it("sends neither where both came while the connector was off", async () => {
  binAll();
  for (const name of names) harness.server.purge(name);
  expect(await run()).toEqual(["purged person", "purged app", "purged key"]);
  expect(await run()).toEqual([]);
});

it("sends nothing for what goes to the bin with a row the feed window took", async () => {
  harness.server.trash(id("window"), null);
  harness.server.cascadeTrash(id("person"), id("window"), null);
  expect(await run()).toEqual([]);
  harness.server.purge("person");
  harness.server.purge("window");
  expect(await run()).toEqual([]);
});

it("keeps an edit made before the window waiting until a restore, and then syncs both ways", async () => {
  harness.server.edit(id("window"), { title: "Edited in time" });
  harness.server.trash(id("window"), null);
  expect(await run()).toEqual([]);
  harness.server.restore(id("window"));
  expect(await run()).toEqual(["updated window"]);
  expect([...(held.changes[0]?.changed ?? [])]).toEqual(["title"]);

  harness.server.edit(id("window"), { note: "By a person" });
  expect(await run()).toEqual(["updated window"]);
  const [entry] = held.entries;
  if (entry === undefined) throw new Error("no entry");
  entry.properties = { ...entry.properties, title: "By the service" };
  entry.changed_at = "2027-01-01T00:00:00.000Z";
  await run();
  expect(harness.server.row("window").properties["title"]).toBe(
    "By the service",
  );
});

it("sends a person's own trash of a row they first restored, though the log lost the restore", async () => {
  harness.server.trash(id("window"), null);
  harness.server.trash(id("key"), null);
  expect(await run()).toEqual([]);
  harness.server.restore(id("window"));
  harness.server.trash(id("window"));
  harness.server.tooOld = true;
  expect(await run()).toEqual(["trashed window"]);
  harness.server.tooOld = false;
  harness.server.restore(id("key"));
  harness.server.trash(id("key"));
  expect(await run()).toEqual(["trashed key"]);
});

it("reads the row again where an older Marfa logged its trash without the mark, and takes such a purge as a person's", async () => {
  harness.server.trashedByServerField = false;
  harness.server.trash(id("window"), null);
  harness.server.trash(id("key"), null);
  harness.server.purge("key");
  harness.server.trashedByServerField = true;
  expect(await run()).toEqual(["purged key"]);
  expect(agreed()).toMatchObject({ state: "trashed", stateBy: "cascade" });
  expect(agreed()).not.toHaveProperty("waiting");
  harness.server.restore(id("window"));
  harness.server.edit(id("window"), { note: "By a person" });
  expect(await run()).toEqual(["updated window"]);
});
