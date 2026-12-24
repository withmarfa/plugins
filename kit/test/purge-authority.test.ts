import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry } from "../src/define.js";
import {
  Harness,
  linkedType,
  twoWayConnector,
  vendor,
  type Vendor,
} from "./harness.js";
import { start } from "./installed.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(() => harness.close());

const target = "common.probe";

const entry = (name: string): Entry => ({
  source_id: name,
  properties: { title: name, vendor_id: `v-${name}` },
});

const holding = (...names: string[]): Vendor => ({
  ...vendor(names.map(entry)),
  journaled: true,
});

const sent = (held: Vendor): string[] =>
  held.changes
    .splice(0)
    .map(({ kind, item }) => `${kind} ${String(item.properties["vendor_id"])}`);

async function run(
  held: Vendor,
  exit = 0,
  connector = twoWayConnector(held),
): Promise<string[]> {
  expect(
    await start(connector, harness.runtime(["--once"])),
    harness.lines.join("\n"),
  ).toBe(exit);
  return sent(held);
}

const idOf = (name: string): string => harness.server.row(name).id;

function binAndPurge(id: string): string {
  harness.server.trash(id);
  harness.server.purgeById(id);
  return id;
}

// An item with the connector's source that no run of it made.
const put = (name: string, type: string = linkedType.id): string =>
  harness.server.insert(
    name,
    { title: name, vendor_id: `v-${name}` },
    type,
    "test",
  ).id;

function map(): void {
  const { server } = harness;
  if (!server.types.has(target))
    server.installType({
      id: target,
      label: "Probe",
      fields: { title: { type: "string" }, vendor_id: { type: "string" } },
    });
  server.mapping.version += 1;
  server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: target,
    tier: "feed",
  };
}

const unvouched = (id: string): string | undefined =>
  harness.problems()[`purge-unvouched:${id}`];

const outcomes = {
  updated: (id: string) => harness.server.edit(id, { title: "Edited" }),
  archived: (id: string) => harness.server.transition(id, "archived"),
  restored: (id: string) => harness.server.transition(id, "active"),
};

describe("a purge of an item with an unanswered write", () => {
  // The witness is `e1`, whose write is answered.
  it.each(["updated", "archived", "restored"] as const)(
    "is sent once in place of the one %s, and the journal lets go of that",
    async (kind) => {
      const held = holding("e0", "e1");
      // With a `remake`, a restore goes there.
      const connector = twoWayConnector(held);
      Reflect.deleteProperty(connector, "remake");
      const once = () => run(held, 0, connector);
      await once();
      const ids = [idOf("e0"), idOf("e1")] as const;
      if (kind === "restored") {
        for (const id of ids) harness.server.transition(id, "archived");
        held.entries = [];
        await once();
      }
      for (const id of ids) outcomes[kind](id);
      held.unreachable = new Set([ids[0]]);
      expect(await once()).toEqual([`${kind} v-e0`, `${kind} v-e1`]);
      held.unreachable = undefined;
      ids.forEach(binAndPurge);
      held.entries = [];
      expect((await once()).sort()).toEqual(["purged v-e0", "purged v-e1"]);
      expect(harness.kept()["outbound"]).toBeUndefined();
      expect(await once()).toEqual([]);
      expect(harness.problems()).toEqual({});
    },
  );

  it("goes by the link the write was sent with", async () => {
    const held = holding("e0");
    await run(held);
    const id = idOf("e0");
    harness.server.edit(id, { title: "Edited" });
    held.unreachable = new Set([id]);
    await run(held);
    held.unreachable = undefined;
    harness.server.edit(id, { vendor_id: "v-another" });
    binAndPurge(id);
    held.entries = [];
    expect(await run(held)).toEqual(["purged v-e0"]);
    expect(harness.problems()).toEqual({});
  });

  it("is kept through a run that stops and a refusal", async () => {
    const held = holding("e0");
    await run(held);
    const id = idOf("e0");
    harness.server.edit(id, { title: "Edited" });
    held.unreachable = new Set([id]);
    await run(held);
    held.unreachable = undefined;
    binAndPurge(id);
    held.entries = [];
    held.preflight = () => {
      throw new Error("held");
    };
    expect(await run(held, 1)).toEqual([]);
    held.preflight = undefined;
    held.refused = new Map([[id, "not now"]]);
    expect(await run(held)).toEqual(["purged v-e0"]);
    held.refused = undefined;
    harness.clock.advance(24 * 3_600_000);
    expect(await run(held)).toEqual(["purged v-e0"]);
    expect(await run(held)).toEqual([]);
    expect(harness.kept()["outbound"]).toBeUndefined();
  });

  it("isn't sent where it was made while the kind was off, and the journal lets go of the write", async () => {
    const held = holding("e0", "e1");
    await run(held);
    const id = idOf("e0");
    harness.server.edit(id, { title: "Edited" });
    held.unreachable = new Set([id]);
    await run(held);
    held.unreachable = undefined;
    held.carries = [];
    await run(held);
    binAndPurge(id);
    held.entries = [entry("e1")];
    await run(held);
    held.carries = undefined;
    expect(await run(held)).toEqual([]);
    expect(harness.kept()["outbound"]).toBeUndefined();
    expect(harness.problems()).not.toHaveProperty(`outbound-pending:${id}`);
  });
});

describe("a purge of an item the connector never agreed", () => {
  // Each time the witness is `e1`, an item the connector agreed.
  it.each(["its own type", "a mapped type"])(
    "isn't sent for one there before the first run on %s, and says so once",
    async (where) => {
      const mapped = where === "a mapped type";
      const held = holding("e1");
      if (mapped) map();
      const id = put("e0", mapped ? target : linkedType.id);
      await run(held);
      binAndPurge(id);
      binAndPurge(idOf("e1"));
      held.entries = [];
      expect(await run(held)).toEqual(["purged v-e1"]);
      expect(unvouched(id)).toContain("is not carried");
      expect(await run(held)).toEqual([]);
      expect(harness.problems()).toEqual({});
    },
  );

  it("isn't sent for one there before its kind was mapped, nor is an edit, an archive or a trash of it", async () => {
    const held = holding("e1");
    await run(held);
    map();
    harness.server.types.delete(linkedType.id);
    harness.server.rows.splice(0);
    const ids = ["e0", "e2", "e3"].map((name) => put(name, target));
    await run(held);
    const [e0 = "", e2 = "", e3 = ""] = ids;
    harness.server.edit(e0, { title: "Edited" });
    harness.server.transition(e2, "archived");
    harness.server.trash(e3);
    harness.server.edit(idOf("e1"), { title: "Edited" });
    expect(await run(held)).toEqual(["updated v-e1"]);
    harness.server.purgeById(e3);
    binAndPurge(e0);
    binAndPurge(e2);
    binAndPurge(idOf("e1"));
    held.entries = [];
    expect(await run(held)).toEqual(["purged v-e1"]);
  });

  it("isn't sent for one there before its kind was turned on", async () => {
    const held = holding("e1");
    held.carries = [];
    held.carriesFrom = "a";
    const id = put("e0");
    await run(held);
    held.carries = undefined;
    held.carriesFrom = "b";
    await run(held);
    harness.server.edit(id, { title: "Edited" });
    expect(await run(held)).toEqual([]);
    binAndPurge(id);
    binAndPurge(idOf("e1"));
    held.entries = [];
    expect(await run(held)).toEqual(["purged v-e1"]);
  });

  it("isn't sent for one made and purged between two runs", async () => {
    const held = holding("e1");
    await run(held);
    const id = binAndPurge(put("e0"));
    binAndPurge(idOf("e1"));
    held.entries = [];
    expect(await run(held)).toEqual(["purged v-e1"]);
    expect(unvouched(id)).toContain("is not carried");
  });

  it("isn't sent or shown to preflight by a later run where the first stopped", async () => {
    const held = holding("e1");
    const id = put("e0");
    await run(held);
    binAndPurge(id);
    binAndPurge(idOf("e1"));
    held.entries = [];
    const shown: string[][] = [];
    held.preflight = ({ purges }) => {
      shown.push(purges.map(({ item }) => String(item.source_id)));
      if (shown.length < 3) throw new Error("held");
    };
    expect(await run(held, 1)).toEqual([]);
    expect(await run(held, 1)).toEqual([]);
    expect(await run(held)).toEqual(["purged v-e1"]);
    expect(shown).toEqual([["e1"], ["e1"], ["e1"]]);
  });

  it("is sent once the vendor sent the item", async () => {
    const held = holding("e1");
    const id = put("e0");
    await run(held);
    held.entries = [entry("e0"), entry("e1")];
    await run(held);
    binAndPurge(id);
    held.entries = [entry("e1")];
    expect(await run(held)).toEqual(["purged v-e0"]);
  });

  it("isn't sent for one given a link before the vendor was told of it, nor is an edit or a trash of it", async () => {
    const held = holding("e1");
    await run(held);
    const { id } = harness.server.insert(
      undefined,
      { title: "Made by hand" },
      linkedType.id,
      "person",
    );
    held.preflight = () => {
      throw new Error("held");
    };
    await run(held, 1);
    held.preflight = undefined;
    harness.server.edit(id, { vendor_id: "v-another" });
    expect(await run(held)).toEqual([]);
    harness.server.edit(id, { title: "Edited" });
    expect(await run(held)).toEqual([]);
    harness.server.trash(id);
    expect(await run(held)).toEqual([]);
    harness.server.purgeById(id);
    binAndPurge(idOf("e1"));
    held.entries = [];
    expect(await run(held)).toEqual(["purged v-e1"]);
    expect(unvouched(id)).toContain("is not carried");
  });

  it("isn't sent by a later run under a link typed on an item whose create got none", async () => {
    const held = holding();
    held.journaled = false;
    await run(held);
    const { id } = harness.server.insert(
      undefined,
      { title: "Made by hand" },
      linkedType.id,
      "person",
    );
    held.pushFail = { id, error: new Error("the vendor is down") };
    await run(held, 1);
    harness.server.edit(id, { vendor_id: "v-another" });
    harness.server.trash(id);
    await run(held);
    harness.server.purgeById(id);
    held.preflight = () => {
      throw new Error("held");
    };
    expect(await run(held, 1)).toEqual([]);
    held.preflight = undefined;
    expect(await run(held)).toEqual([]);
    expect(unvouched(id)).toContain("is not carried");
  });

  it("isn't sent where the state has no room to name it, and the run says so", async () => {
    const held = holding("e1");
    held.token = "x".repeat(511 * 1024);
    const ids = Array.from({ length: 200 }, (_, at) => put(`x${String(at)}`));
    await run(held);
    expect(harness.problems()).toHaveProperty("unagreed-unkept");
    expect(harness.kept()["cursor"]).toBeUndefined();
    ids.forEach(binAndPurge);
    held.token = undefined;
    expect(await run(held)).toEqual([]);
    expect(harness.problems()).not.toHaveProperty("unagreed-unkept");
    binAndPurge(idOf("e1"));
    held.entries = [];
    expect(await run(held)).toEqual(["purged v-e1"]);
  });

  it("shares one condition past five", async () => {
    const held = holding("e1");
    const ids = Array.from({ length: 300 }, (_, at) => put(`x${String(at)}`));
    await run(held);
    ids.forEach(binAndPurge);
    binAndPurge(idOf("e1"));
    held.entries = [];
    expect(await run(held)).toEqual(["purged v-e1"]);
    expect(Object.keys(harness.problems())).toEqual(["purges-unvouched"]);
    expect(harness.problems()["purges-unvouched"]).toContain("300 purges");
  });
});

describe("a purge of an item the connector made and no run has read since", () => {
  it("is sent, also where the run that made it failed", async () => {
    const held = holding("e0", "e1");
    held.failAfter = new Error("cut off");
    await run(held, 1);
    held.failAfter = undefined;
    binAndPurge(idOf("e0"));
    held.entries = [entry("e1")];
    expect(await run(held)).toEqual(["purged v-e0"]);
  });

  it("is sent where it was purged before the run kept what was agreed", async () => {
    const held = holding();
    await run(held);
    held.entries = [entry("e0"), entry("e1")];
    held.twoWayRead = async (context) => {
      await context.upsert(linkedType.id, held.entries);
      if (held.entries.length === 2) binAndPurge(idOf("e0"));
    };
    await harness.twoWay(held);
    held.changes.length = 0;
    held.entries = [entry("e1")];
    expect(await run(held)).toEqual(["purged v-e0"]);
  });

  it("is sent long after a run whose agreements Marfa refused", async () => {
    const held = holding();
    await run(held);
    held.entries = [entry("e0"), entry("e1")];
    harness.server.refuseNext(
      "POST /connectors/connector-1/agreements",
      503,
      "unavailable",
    );
    await run(held, 1);
    const id = idOf("e0");
    harness.server.trash(id);
    await run(held);
    await run(held);
    harness.server.purgeById(id);
    held.entries = [entry("e1")];
    expect(await run(held)).toEqual(["purged v-e0"]);
  });

  it("isn't sent where the item's link is another since", async () => {
    const held = holding("e0", "e1");
    await run(held);
    const id = idOf("e0");
    harness.server.edit(id, { vendor_id: "v-another" });
    binAndPurge(id);
    held.entries = [entry("e1")];
    expect(await run(held)).toEqual([]);
    expect(unvouched(id)).toContain("is not carried");
  });
});

describe("a Marfa restored from a backup", () => {
  it("sends no purge of an item whose agreement didn't come back, and says so", async () => {
    const held = holding("e0", "e1");
    await run(held);
    await run(held);
    harness.server.instanceId = "another-instance";
    harness.server.agreements.delete(idOf("e0"));
    held.entries = [];
    expect(await run(held)).toEqual([]);
    expect(harness.problems()["unagreed"]).toContain("1 row");
    const id = binAndPurge(idOf("e0"));
    binAndPurge(idOf("e1"));
    expect(await run(held)).toEqual(["purged v-e1"]);
    expect(unvouched(id)).toContain("is not carried");
  });
});
