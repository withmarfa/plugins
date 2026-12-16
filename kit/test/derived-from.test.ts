import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConnectionDefinition, Entry } from "../src/define.js";
import { shippedConnection } from "../src/shipped.js";
import { Harness, testType, vendor } from "./harness.js";

let harness: Harness;
const derivedFrom: ConnectionDefinition = {
  id: "derived-from",
  cardinality: "many-to-many",
  from_type_constraints: [testType.id],
  to_type_constraints: [testType.id],
};

beforeEach(async () => {
  harness = await Harness.create();
  harness.server.grants = {
    type_permissions: { [testType.id]: "write" },
    edge_permissions: { "derived-from": "write" },
  };
  harness.server.edgeTypes.set("derived-from", {
    ...derivedFrom,
    from_type_constraints: ["*"],
    to_type_constraints: ["*"],
    cascade_on_delete: "orphan",
    property_schema: {},
    written_from: "from",
    shipped: true,
  });
});
afterEach(async () => {
  await harness.close();
});

function entry(id: string, targets?: string[]): Entry {
  return {
    source_id: id,
    properties: { title: id },
    ...(targets !== undefined && {
      connections: {
        "derived-from": targets.map((id) => ({ type: testType.id, id })),
      },
    }),
  };
}

function deriving(entries: Entry[] = []) {
  const held = vendor(entries);
  held.connections = [derivedFrom];
  return held;
}

function targets(): string[] {
  return harness.server
    .targetsOf(harness.server.row("transcript").id, "derived-from")
    .map((id) => harness.server.byId(id).source_id ?? id)
    .sort();
}

describe("built-in derived-from", () => {
  it("is one of the instance's own connection types, so a plugin installs no edge type for it", () => {
    expect(shippedConnection("derived-from")).toEqual({
      edge: "derived-from",
      inbound: false,
    });
  });

  it("uses the served definition without registering it", async () => {
    const definition = structuredClone(
      harness.server.edgeTypes.get("derived-from"),
    );
    const held = deriving([
      entry("recording"),
      entry("transcript", ["recording"]),
    ]);
    expect(await harness.once(held), harness.lines.join("\n")).toBe(0);
    expect(targets()).toEqual(["recording"]);
    expect(harness.server.requestsTo("POST", "/edge-types")).toEqual([]);
    expect(harness.server.edgeTypes.get("derived-from")).toEqual(definition);
  });

  // Witness: the connector's own target is replaced, so the reconciliation runs; only the edges a person drew survive it.
  it("changes the agreed source and keeps what a person drew, including to another owned item", async () => {
    const held = deriving([
      entry("old"),
      entry("new"),
      entry("personal"),
      entry("transcript", ["old"]),
    ]);
    expect(await harness.once(held)).toBe(0);
    harness.server.drawEdge(
      harness.server.row("transcript").id,
      harness.server.row("personal").id,
      "derived-from",
    );
    held.entries = [entry("transcript", ["new"])];
    expect(await harness.once(held)).toBe(0);
    expect(targets()).toEqual(["new", "personal"]);
    harness.server.agreements.clear();
    expect(await harness.once(held)).toBe(0);
    expect(targets()).toEqual(["new", "personal"]);
  });
});
