import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry } from "../src/define.js";
import { keyHash, packed } from "../src/holds.js";
import { outboundToken, type OutboundRecord } from "../src/outbound.js";
import { PurgeProof } from "../src/purge-proof.js";
import {
  Harness,
  linkedType,
  noteType,
  testType,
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

// The state as a connector without the names of unagreed items left it.
function unnamedState(): void {
  const state = harness.server.connectorState ?? {};
  for (const key of ["instance", "unagreed", "agreedSince"])
    Reflect.deleteProperty(state, key);
}

// What each save of the state since the last call held.
const savedStates = (): Record<string, unknown>[] =>
  harness.server.requests
    .splice(0)
    .filter(({ method, path }) => method === "PUT" && path.endsWith("/state"))
    .map(({ body }) => (body as { state: Record<string, unknown> }).state);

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

  it("isn't sent for one the connector archived by the link it holds, nor is a restore of it", async () => {
    const held = holding("e1");
    const id = put("e0");
    held.archived = ["v-e0", "v-e1"];
    // With a `remake`, a restore goes there.
    const connector = twoWayConnector(held);
    Reflect.deleteProperty(connector, "remake");
    await run(held, 0, connector);
    held.entries = [];
    harness.server.transition(id, "active");
    harness.server.transition(idOf("e1"), "active");
    held.archived = [];
    expect(await run(held, 0, connector)).toEqual(["restored v-e1"]);
    binAndPurge(id);
    binAndPurge(idOf("e1"));
    expect(await run(held, 0, connector)).toEqual(["purged v-e1"]);
    expect(unvouched(id)).toContain("is not carried");
  });

  it("isn't sent for one whose agreement holds nothing of the vendor's, nor is an edit of it", async () => {
    const held = holding("e1");
    const id = put("e0");
    await run(held);
    harness.server.agreements.set(id, {
      record: { vendor: {}, marfa: {}, state: "active", link: "v-e0" },
      waiting: false,
      updated_at: harness.server.byId(id).updated_at,
    });
    harness.server.edit(id, { title: "Edited" });
    harness.server.edit(idOf("e1"), { title: "Edited" });
    expect(await run(held)).toEqual(["updated v-e1"]);
    binAndPurge(id);
    binAndPurge(idOf("e1"));
    held.entries = [];
    expect(await run(held)).toEqual(["purged v-e1"]);
  });

  it.each(["before", "after"])(
    "isn't sent for one whose agreement holds nothing of the vendor's, nor is an unanswered edit of it, purged %s the next run",
    async (when) => {
      const held = holding("e1");
      const id = put("e0");
      await run(held);
      harness.server.edit(idOf("e1"), { title: "Edited" });
      held.unreachable = new Set([idOf("e1")]);
      await run(held);
      held.unreachable = undefined;
      held.entries = [];
      const state = harness.server.connectorState ?? {};
      const [witness] = state["outbound"] as OutboundRecord[];
      if (witness === undefined) throw new Error("no write is journaled");
      const { acknowledged, change, ...rest } = witness;
      Reflect.deleteProperty(rest, "token");
      const { properties } = harness.server.byId(id);
      const typed = {
        ...rest,
        change: { ...change, item: { ...change.item, id, properties } },
        agreement: {
          vendor: {},
          marfa: {},
          state: "active" as const,
          link: "v-e0",
        },
      };
      state["outbound"] = [
        { ...typed, token: outboundToken(typed), acknowledged },
        witness,
      ];
      if (when === "before") binAndPurge(id);
      expect(await run(held)).toEqual(["updated v-e1"]);
      if (when === "after") {
        expect(harness.problems()[`unreachable:${id}`]).toContain(
          "the vendor didn't agree",
        );
        binAndPurge(id);
        expect(await run(held)).toEqual([]);
      }
      expect(unvouched(id)).toContain("is not carried");
      expect(harness.kept()["outbound"]).toBeUndefined();
    },
  );

  it("isn't sent for a conflicted copy given a link, nor is an edit or a trash of it", async () => {
    const held = holding("e0");
    held.conflictedCopy = { create: false };
    await run(held);
    const { id } = harness.server.conflictedCopy(idOf("e0"), { note: "Mine" });
    await run(held);
    harness.server.edit(id, { vendor_id: "v-another" });
    harness.server.edit(idOf("e0"), { title: "Edited" });
    expect(await run(held)).toEqual(["updated v-e0"]);
    harness.server.edit(id, { title: "Edited" });
    expect(await run(held)).toEqual([]);
    harness.server.trash(id);
    expect(await run(held)).toEqual([]);
    harness.server.purgeById(id);
    expect(await run(held)).toEqual([]);
    expect(unvouched(id)).toContain("is not carried");
  });

  it("isn't sent, nor are its tags or favorite, until the vendor sends it", async () => {
    const held = holding("e1");
    held.tagKind = { tags: true, favorite: true };
    held.carries = [];
    held.carriesFrom = "a";
    const id = put("e0");
    await run(held);
    held.carries = undefined;
    held.carriesFrom = "b";
    await run(held);
    for (const one of [id, idOf("e1")])
      harness.server.setTags(one, ["added", "favorite"]);
    expect(await run(held)).toEqual(["updated v-e1"]);
    expect(await run(held)).toEqual([]);
    held.entries = [{ ...entry("e0"), tags: [], favorite: false }];
    expect(await run(held)).toEqual(["updated v-e0"]);
  });

  it("isn't shown to preflight under a link typed on an item whose kind isn't carried", async () => {
    harness.server.grants = {
      type_permissions: { [linkedType.id]: "write", [noteType.id]: "write" },
      edge_permissions: {},
    };
    const held = holding("e0", "e1");
    held.notes = [];
    held.carries = [noteType.id];
    const shown: string[][] = [];
    held.preflight = ({ purges }) => {
      shown.push(
        purges.map(({ item }) => String(item.properties["vendor_id"])),
      );
    };
    await run(held);
    const id = idOf("e0");
    harness.server.edit(id, { vendor_id: "v-another" });
    // Taken, so the run can't put it back.
    harness.server.insert(
      "taker",
      { title: "Taker", vendor_id: "v-e0" },
      linkedType.id,
      "person",
    );
    held.entries = [];
    await run(held);
    binAndPurge(id);
    binAndPurge(idOf("e1"));
    await run(held);
    expect(shown.at(-1)).toEqual(["v-e1"]);
  });

  it.each([
    ["a run that stopped", true],
    ["a run that didn't carry its kind", false],
  ])("isn't sent or shown for a conflicted copy after %s", async (_, stops) => {
    const held = holding("e0", "e1");
    map();
    await run(held);
    const { id } = harness.server.conflictedCopy(idOf("e0"), { title: "Mine" });
    held.carries = stops ? undefined : [];
    const shown: unknown[] = [];
    let stop = false;
    held.preflight = ({ purges }) => {
      shown.push(...purges.map(({ item }) => item.properties["vendor_id"]));
      if (stop) throw new Error("held");
    };
    await run(held);
    binAndPurge(id);
    // With the item gone, nothing stands under the link that both held.
    harness.server.edit(idOf("e0"), { vendor_id: "v-another" });
    binAndPurge(idOf("e0"));
    held.entries = [];
    stop = stops;
    await run(held, stops ? 1 : 0);
    stop = false;
    held.carries = undefined;
    expect(await run(held)).toEqual([]);
    expect(shown).not.toContain("v-e0");
  });

  it("isn't sent, nor is a trash of it, under a link typed on an item that lost its own", async () => {
    const held = holding("e0", "e1");
    map();
    await run(held);
    const id = idOf("e0");
    put("e2", target);
    harness.server.edit(idOf("e2"), { vendor_id: "v-e0" });
    harness.server.edit(id, { vendor_id: "v-e1" });
    await run(held);
    harness.server.trash(id);
    harness.server.edit(idOf("e1"), { title: "Edited" });
    expect(await run(held)).toEqual(["updated v-e1"]);
    harness.server.purgeById(id);
    expect(await run(held)).toEqual([]);
  });

  it("isn't sent for one that holds the link of an item the vendor then changes", async () => {
    const held = holding("e1");
    map();
    await run(held);
    const id = put("e0", target);
    harness.server.edit(id, { vendor_id: "v-e1" });
    held.entries = [
      { ...entry("e1"), properties: { title: "New", vendor_id: "v-e1" } },
    ];
    await run(held);
    expect(harness.server.row("e1").properties["title"]).toBe("New");
    harness.server.trash(id);
    expect(await run(held)).toEqual([]);
    harness.server.purgeById(id);
    expect(await run(held)).toEqual([]);
  });

  it("isn't sent for one of the kind's own type that holds the link of a mapped item", async () => {
    const held = holding("e1");
    map();
    await run(held);
    const { id } = harness.server.insert(
      undefined,
      { title: "Typed", vendor_id: "v-e1" },
      linkedType.id,
      "test",
    );
    held.entries = [];
    await run(held);
    held.entries = [
      { ...entry("e1"), properties: { title: "New", vendor_id: "v-e1" } },
    ];
    await run(held);
    expect(harness.server.row("e1").properties["title"]).toBe("New");
    expect(harness.server.byId(id).properties["title"]).toBe("Typed");
    held.entries = [];
    expect(await run(held)).toEqual([]);
    binAndPurge(id);
    expect(await run(held)).toEqual([]);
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

  it("leaves the owner's links the room its names don't need, and the log its place", async () => {
    const held = holding("e1");
    await run(held);
    const state = harness.server.connectorState ?? {};
    state["ownerLinks"] = packed(
      Array.from({ length: 60_000 }, (_, at) => keyHash("owner", String(at))),
    );
    const id = put("e0");
    await run(held);
    expect(harness.kept()["cursor"]).toBeDefined();
    expect(harness.problems()).toHaveProperty("owner-links-given-up");
    binAndPurge(id);
    binAndPurge(idOf("e1"));
    held.entries = [];
    expect(await run(held)).toEqual(["purged v-e1"]);
    expect(unvouched(id)).toContain("is not carried");
  });

  it("names an item whose edit waits, for as long as it does", async () => {
    const held = holding("e1");
    held.carries = [];
    held.carriesFrom = "a";
    const ids = Array.from({ length: 7 }, (_, at) => put(`x${String(at)}`));
    await run(held);
    held.carries = undefined;
    held.carriesFrom = "b";
    await run(held);
    for (const id of ids) harness.server.edit(id, { title: "Edited" });
    const named = (): string => harness.problems()["unagreed"] ?? "";
    for (let at = 0; at < 2; at += 1) {
      await run(held);
      expect(named()).toMatch(/^7 rows/);
      expect(named()).toContain(`${ids.slice(0, 5).join(", ")} and 2 more`);
      expect(named()).toContain("until it is restored");
    }
    held.entries = ids.slice(1).map((_, at) => entry(`x${String(at + 1)}`));
    await run(held);
    expect(named()).toMatch(/^1 row /);
    expect(named()).toContain(String(ids[0]));
    held.entries = [entry("x0")];
    await run(held);
    expect(named()).toBe("");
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

  it("is sent where the run only wrote what the vendor changed", async () => {
    const held = holding("e0");
    await run(held);
    await run(held);
    held.entries = [
      { ...entry("e0"), properties: { title: "New", vendor_id: "v-e0" } },
    ];
    await run(held);
    binAndPurge(idOf("e0"));
    held.entries = [];
    expect(await run(held)).toEqual(["purged v-e0"]);
  });

  it("is sent where the run that agreed it couldn't save its state", async () => {
    const held = holding();
    const id = put("e0");
    await run(held);
    held.entries = [entry("e0")];
    harness.server.refuseNext(
      "PUT /connectors/connector-1/state",
      503,
      "unavailable",
    );
    await run(held, 1);
    held.entries = [];
    harness.server.edit(id, { title: "Edited" });
    expect(await run(held)).toEqual(["updated v-e0"]);
    harness.server.trash(id);
    expect(await run(held)).toEqual(["trashed v-e0"]);
    harness.server.purgeById(id);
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

describe("a purge among a run's other changes", () => {
  const names = ["e0", "e1", "e2", "e3"];

  it.each(["before", "after"])(
    "goes where its item went to the bin, as a trash does, purged %s the next change",
    async (when) => {
      const held = holding(...names);
      await run(held);
      const { server } = harness;
      const [e0, id] = [idOf("e0"), idOf("e1")];
      server.trash(e0);
      server.trash(id);
      if (when === "before") server.purgeById(id);
      server.edit(idOf("e2"), { title: "e1" });
      if (when === "after") server.purgeById(id);
      server.edit(e0, { title: "In the bin" });
      server.edit(idOf("e3"), { title: "Edited" });
      expect(await run(held)).toEqual([
        "trashed v-e0",
        "purged v-e1",
        "updated v-e2",
        "updated v-e3",
      ]);
      expect(harness.kept()["purges"]).toBeUndefined();
      // What was edited in the bin isn't settled by the trash.
      expect(await run(held)).toEqual([]);
      server.restore(e0);
      expect(await run(held)).toEqual(["restored v-e0"]);
    },
  );

  it("goes first where an earlier run kept it, or where its item was in the bin before", async () => {
    const held = holding(...names);
    held.journaled = false;
    await run(held);
    const { server } = harness;
    const [e0, e1, e2, e3] = names.map(idOf) as [
      string,
      string,
      string,
      string,
    ];
    binAndPurge(e0);
    server.trash(e1);
    server.edit(e2, { title: "e0" });
    held.unreachable = new Set([e0, e1, e2]);
    expect(await run(held)).toEqual([
      "purged v-e0",
      "trashed v-e1",
      "updated v-e2",
    ]);
    held.unreachable = undefined;
    server.edit(e3, { title: "e1" });
    server.purgeById(e1);
    expect(await run(held)).toEqual([
      "purged v-e0",
      "purged v-e1",
      "updated v-e3",
      "updated v-e2",
    ]);
    expect(await run(held)).toEqual([]);
  });

  it("is sent once where the run then stops, and what comes after it by the next run", async () => {
    const held = holding(...names);
    await run(held);
    const { server } = harness;
    const [e1, e2, e3] = [idOf("e1"), idOf("e2"), idOf("e3")];
    binAndPurge(e1);
    server.edit(e2, { title: "e1" });
    binAndPurge(e3);
    held.pushFail = { id: e2, error: new Error("stopped") };
    const shown: string[][] = [];
    held.preflight = ({ purges }) => {
      shown.push(purges.map(({ item }) => item.id));
    };
    expect(await run(held, 1)).toEqual(["purged v-e1", "updated v-e2"]);
    held.pushFail = undefined;
    held.entries = [entry("e0"), entry("e2")];
    expect((await run(held)).sort()).toEqual(["purged v-e3", "updated v-e2"]);
    expect(shown).toEqual([[e1, e3], [e3]]);
    expect(await run(held)).toEqual([]);
    expect(harness.problems()).toEqual({});
  });
});

describe("what the state keeps of it", () => {
  it("is nothing for a connector that carries nothing", async () => {
    const held = holding("e1");
    put("e0");
    const connector = twoWayConnector(held);
    for (const key of ["onChange", "remake", "carries"])
      Reflect.deleteProperty(connector, key);
    await run(held, 0, connector);
    expect(harness.kept()).not.toHaveProperty("unagreed");
    expect(harness.kept()).not.toHaveProperty("agreedSince");
  });

  it("goes out once a run, however often the run saves its state", async () => {
    const held = holding();
    held.twoWayRead = async (context) => {
      const scope = context.forScope("all");
      for (let page = 0; page < 5; page += 1) {
        await scope.upsert(
          testType.id,
          Array.from({ length: 20 }, (_, at) =>
            entry(`${String(page)}-${String(at)}`),
          ),
        );
        await scope.state.checkpoint("page", page);
      }
    };
    for (let at = 0; at < 2; at += 1) {
      savedStates();
      await run(held);
      const saves = savedStates();
      expect(saves.length).toBeGreaterThan(5);
      expect(saves.filter((state) => "agreedSince" in state)).toEqual([
        saves.at(-1),
      ]);
    }
  });

  it("is the newest it has room for, those that changed last to go", () => {
    const proof = new PurgeProof({}, true, () => "kind");
    proof.noteAgreed("changed", "link", true);
    for (let at = 0; at < 6_000; at += 1)
      proof.noteAgreed(String(at), "link", false);
    const { agreedSince = "" } = proof.agreed(0, "passed", true);
    expect(agreedSince.length).toBeLessThan(54_000);
    const next = new PurgeProof({ agreedSince }, true, () => "kind");
    expect(next.agreedSince("kind", "changed", "link")).toBe(true);
    expect(next.agreedSince("kind", "5999", "link")).toBe(true);
    expect(next.agreedSince("kind", "0", "link")).toBe(false);
    expect(next.agreedSince("other", "5999", "link")).toBe(false);
  });

  it("starts from a whole read of the items, kept though the run then stops", async () => {
    const held = holding("e1");
    await run(held);
    const id = put("e0");
    unnamedState();
    held.preflight = () => {
      throw new Error("held");
    };
    await run(held, 1);
    binAndPurge(id);
    binAndPurge(idOf("e1"));
    held.entries = [];
    held.preflight = undefined;
    expect(await run(held)).toEqual(["purged v-e1"]);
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
