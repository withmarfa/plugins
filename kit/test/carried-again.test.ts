import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Entry } from "../src/define.js";
import type { Row } from "./scripted-server.js";
import { Harness, linkedType, vendor, type Vendor } from "./harness.js";

const titleOnly = "my.title";
const day = 86_400_000;

const entry = (note: string, changed_at: string): Entry => ({
  source_id: "a:1",
  properties: { title: "One", note, vendor_id: "v1" },
  changed_at,
});

interface Carried {
  harness: Harness;
  held: Vendor;
  row: Row;
}

async function begin(): Promise<Carried> {
  const harness = await Harness.create();
  harness.server.types.set(linkedType.id, { ...linkedType });
  harness.server.installType({
    id: titleOnly,
    fields: { title: { type: "string" } },
  });
  const held = vendor([entry("first", "2026-09-24T00:00:00.000Z")]);
  carry(harness, ["title", "vendor_id", "note"]);
  await ran(harness, held);
  return { harness, held, row: harness.server.row("a:1") };
}

function carry(harness: Harness, fields: readonly string[]): void {
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds["entry"] = {
    enabled: true,
    target_type: linkedType.id,
    fields: Object.fromEntries(fields.map((name) => [name, { from: name }])),
  };
  harness.server.saveMapping();
}

function rewriteOnto({ server }: Harness, type: string): void {
  server.mapping.version += 1;
  server.mapping.kinds["entry"] = { enabled: true, target_type: type };
  server.saveMapping();
  server.mapping.rewrites = [
    {
      number: server.mapping.version,
      version: server.mapping.version,
      kinds: ["entry"],
      requested_at: "2026-09-25T09:00:00.000Z",
    },
  ];
}

async function ran(harness: Harness, held: Vendor): Promise<void> {
  const code = await harness.twoWay(held);
  if (code !== 0) throw new Error(harness.lines.join("\n"));
}

async function changeAtTheVendor({ harness, held }: Carried): Promise<void> {
  harness.server.advance(day);
  harness.clock.advance(day);
  held.entries = [entry("changed at the vendor", "2026-09-25T12:00:00.000Z")];
  await ran(harness, held);
}

async function editInMarfa(
  { harness, held, row }: Carried,
  properties: Record<string, unknown>,
): Promise<void> {
  harness.server.advance(day);
  harness.clock.advance(day);
  harness.server.edit(row.id, properties);
  await ran(harness, held);
}

// Each scenario runs in `beforeAll`, whose failure an `it.fails` cannot hide.
describe.each([
  {
    name: "a field left out of the mapping and put back",
    again: async (carried: Carried) => {
      const { harness, held } = carried;
      carry(harness, ["title", "vendor_id"]);
      await ran(harness, held);
      await changeAtTheVendor(carried);
      carry(harness, ["title", "vendor_id", "note"]);
      await ran(harness, held);
    },
  },
  {
    name: "a field left out of the mapping and put back, with another edited between",
    again: async (carried: Carried) => {
      const { harness, held } = carried;
      carry(harness, ["title", "vendor_id"]);
      await ran(harness, held);
      await changeAtTheVendor(carried);
      await editInMarfa(carried, { link: "https://vendor.test/mine" });
      carry(harness, ["title", "vendor_id", "note"]);
      await ran(harness, held);
    },
  },
  {
    name: "a field that a rewrite left behind and a rewrite brings back",
    again: async (carried: Carried) => {
      const { harness, held } = carried;
      rewriteOnto(harness, titleOnly);
      await ran(harness, held);
      await changeAtTheVendor(carried);
      rewriteOnto(harness, linkedType.id);
      await ran(harness, held);
    },
  },
])("$name", ({ again }) => {
  let carried: Carried;
  beforeAll(async () => {
    carried = await begin();
    await again(carried);
  });
  afterAll(async () => {
    await carried.harness.close();
  });

  it.fails(
    "takes the vendor's value, sends the vendor nothing and raises no conflict",
    () => {
      const { harness, held, row } = carried;
      expect({
        note: harness.server.byId(row.id).properties["note"],
        sent: held.changes.map(({ changed }) => [...changed]),
        raised: harness.problems(),
      }).toEqual({ note: "changed at the vendor", sent: [], raised: {} });
    },
  );
});

it("still sends a change made in Marfa to a field that every mapping carried", async () => {
  const carried = await begin();
  const { harness, held, row } = carried;
  try {
    rewriteOnto(harness, titleOnly);
    await ran(harness, held);
    harness.server.advance(day);
    harness.clock.advance(day);
    harness.server.edit(row.id, { title: "Mine" });
    rewriteOnto(harness, linkedType.id);
    await ran(harness, held);
    expect(held.changes.map(({ changed }) => [...changed])).toEqual([
      ["title"],
    ]);
  } finally {
    await harness.close();
  }
});
