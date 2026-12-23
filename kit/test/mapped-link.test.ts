import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry } from "../src/define.js";
import { previewOf } from "../src/mapping.js";
import { Harness, linkedType, vendor, type Vendor } from "./harness.js";

const own = linkedType.id;
const other = "common.entry";
const plain = "common.plain";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.types.set(own, { ...linkedType });
  harness.server.installType({ ...linkedType, id: other });
  harness.server.installType({
    id: plain,
    label: "Plain",
    fields: { title: { type: "string" }, vendor_id: { type: "string" } },
  });
});
afterEach(async () => {
  await harness.close();
});

type FieldSource = { from: string } | { fixed: unknown };

function mapOnto(
  target: string,
  fields: Record<string, FieldSource> | undefined,
  version = 1,
): void {
  harness.server.mapping.version = version;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: target,
    tier: "feed",
    ...(fields !== undefined && { fields }),
  };
}

const titleAlone = { title: { from: "title" } };

const one = (title: string, changed_at?: string): Entry => ({
  source_id: "a:1",
  properties: { title, vendor_id: "v1" },
  ...(changed_at !== undefined && { changed_at }),
});

async function runs(held: Vendor): Promise<void> {
  held.changes.length = 0;
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
}

const titles = () =>
  harness.server.rows.map(({ properties }) => properties["title"]);

describe.each([own, other])(
  "a mapping onto %s that names fields and not the kind's link",
  (target) => {
    it("brings the kind's items with their link, carries a title both ways and settles a conflict", async () => {
      mapOnto(target, titleAlone);
      const held = vendor([one("One")]);
      await runs(held);
      const row = harness.server.row("a:1");
      expect(row).toMatchObject({
        type: target,
        properties: { title: "One", vendor_id: "v1" },
      });
      expect(harness.problems()).toEqual({});

      held.entries = [one("Vendor's")];
      await runs(held);
      expect(titles()).toEqual(["Vendor's"]);

      harness.server.edit(row.id, { title: "Marfa's" });
      await runs(held);
      expect(held.changes.map(({ changed }) => [...changed])).toEqual([
        ["title"],
      ]);

      held.entries = [one("Theirs", "2000-01-01T00:00:00Z")];
      harness.server.edit(row.id, { title: "Mine" });
      await runs(held);
      expect(Object.keys(harness.problems())).toEqual([
        `conflict-kept:${row.id}`,
      ]);
      expect(titles()).toEqual(["Mine"]);
    });

    it("finds the rows that came in before it, one whose link was left out too, and reads the vendor's change before an edit", async () => {
      mapOnto(target, undefined);
      const two: Entry = {
        source_id: "a:2",
        properties: { title: "Two", vendor_id: "v2" },
      };
      const held = vendor([one("One"), two]);
      await runs(held);
      const { id } = harness.server.row("a:1");
      Reflect.deleteProperty(harness.server.row("a:2").properties, "vendor_id");

      mapOnto(target, titleAlone, 2);
      // As a run that left the link out saved it.
      Object.assign(harness.kept(), {
        mapping: structuredClone(harness.server.mapping),
        carrying: {
          [own]: [{ id: "2.0", target, fields: { title: ["title"] } }],
        },
      });
      held.entries = [one("Vendor's", "2000-01-01T00:00:00Z"), two];
      harness.server.edit(id, { title: "Marfa's" });
      await runs(held);
      expect(titles()).toEqual(["Marfa's", "Two"]);
      expect(harness.server.row("a:2").properties["vendor_id"]).toBe("v2");
      expect(Object.keys(harness.problems())).toContain(`conflict-kept:${id}`);
    });
  },
);

it.each([own, other, plain])(
  "a mapping that fills the kind's link on %s with something else loses to the link, and says so",
  async (target) => {
    mapOnto(target, { ...titleAlone, vendor_id: { fixed: "theirs" } });
    const held = vendor([one("One")]);
    await runs(held);
    const row = harness.server.row("a:1");
    expect(row.properties).toEqual({ title: "One", vendor_id: "v1" });
    expect(harness.problems()).toEqual({
      "mapping-link:entry": expect.stringContaining("vendor_id") as string,
    });
    const { version } = row;
    await runs(held);
    expect(harness.server.row("a:1").version).toBe(version);
    expect(harness.server.rows).toHaveLength(1);
  },
);

it("a preview shows the link that the mapping does not name", async () => {
  const type = {
    id: own,
    fields: new Set(Object.keys(linkedType.fields)),
    tables: new Set<string>(),
    link: "vendor_id",
    above: [],
    roles: new Set<string>(),
  };
  const { result } = await previewOf({
    kind: { name: "entry", type: linkedType, fields: ["title", "vendor_id"] },
    mapping: {
      enabled: true,
      target_type: own,
      tier: "feed",
      fields: titleAlone,
    },
    own: type,
    target: type,
    from: { entry: one("One") },
  });
  expect(result.properties).toEqual({ title: "One", vendor_id: "v1" });
});
