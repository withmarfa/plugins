import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defineConnector,
  type Entry,
  type SettingsDeclaration,
} from "../src/define.js";
import { Unreachable } from "../src/rows.js";
import { Harness, linkedType, vendor, type Vendor } from "./harness.js";
import { start } from "./installed.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(() => harness.close());

const letGo = "purges-let-go:returned";
const day = 24 * 3_600_000;
const early = "2001-01-01T00:00:00.000Z";
const late = "2030-01-01T00:00:00.000Z";

const entry = (
  name: string,
  changed_at = early,
  more: Record<string, unknown> = {},
): Entry => ({
  source_id: name,
  changed_at,
  properties: {
    ...more,
    title: changed_at === early ? name : `${name}, edited`,
    vendor_id: `v-${name}`,
  },
});
const names = (count: number): string[] =>
  Array.from({ length: count }, (_, at) => `e${String(at)}`);

const live = (name: string): string | undefined =>
  harness.server.rows.find((row) => row.source_id === name)?.id;
const binAndPurge = (name: string): string => {
  const { id } = harness.server.row(name);
  harness.server.trash(id);
  harness.server.purgeById(id);
  return id;
};
const sent = (held: Vendor): string[] =>
  held.changes.map(
    ({ kind, item }) => `${kind} ${String(item.properties["vendor_id"])}`,
  );

async function run(held: Vendor, exit = 0): Promise<string[]> {
  held.changes.length = 0;
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(exit);
  return sent(held);
}

async function until(holds: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error("the condition never held");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const linkLookups = (): string[][] =>
  harness.server.requestsTo("POST", "/items/lookup").flatMap(({ body }) => {
    const { links } = body as { links?: string[] };
    return links === undefined ? [] : [links];
  });

describe("a purge whose item was changed at the vendor before a run could send it", () => {
  it("is let go, and says which row the item is now", async () => {
    const held = vendor([entry("e0"), entry("e1")]);
    await run(held);
    binAndPurge("e0");
    binAndPurge("e1");
    held.entries = [entry("e0", late), entry("e1")];
    // `e1` is the witness: nobody changed it, so its purge is sent.
    expect(await run(held)).toEqual(["purged v-e1"]);
    expect(live("e1")).toBeUndefined();
    const back = live("e0");
    expect(back).toBeDefined();
    expect(harness.problems()[letGo]).toContain(String(back));

    held.entries = [entry("e0", late)];
    harness.clock.advance(day);
    expect(await run(held)).toEqual([]);
    expect(live("e0")).toBe(back);
    expect(harness.problems()[letGo]).toBeUndefined();
  });

  it("is let go beside a refused edit that the journal still holds", async () => {
    const held = vendor([entry("e0")]);
    held.journaled = true;
    await run(held);
    const { id } = harness.server.row("e0");
    harness.server.edit(id, { title: "Mine" });
    held.refused = new Map([[id, "read only"]]);
    expect(await run(held)).toEqual(["updated v-e0"]);
    held.refused = undefined;
    binAndPurge("e0");
    held.entries = [entry("e0", late)];
    expect(await run(held)).toEqual([]);
    expect(live("e0")).toBeDefined();
    expect(harness.kept()["outbound"]).toBeUndefined();
  });

  it("is sent where the row under its link is in the bin", async () => {
    const held = vendor([entry("e0")]);
    await run(held);
    binAndPurge("e0");
    const { id } = harness.server.insert(
      "e0",
      { title: "Again", vendor_id: "v-e0" },
      linkedType.id,
    );
    harness.server.trash(id);
    held.entries = [];
    expect(await run(held)).toEqual(["purged v-e0"]);
  });

  it("is let go where Marfa refuses the row it would come back as", async () => {
    const held = vendor([entry("e0")]);
    await run(held);
    binAndPurge("e0");
    harness.server.entryRefusals.set("e0", {
      status: 400,
      code: "invalid_properties",
      message: "no",
    });
    held.entries = [entry("e0", late)];
    expect(await run(held)).toEqual([]);
    expect(live("e0")).toBeUndefined();
    expect(harness.problems()[letGo]).toContain("e0");
  });

  it("is let go where the connector was upgraded while it waited", async () => {
    const held = vendor([entry("e0")]);
    await run(held);
    const id = binAndPurge("e0");
    held.refused = new Map([[id, "busy"]]);
    expect(await run(held)).toEqual(["purged v-e0"]);
    held.refused = undefined;
    const [purge] = harness.kept()["purges"] as Record<string, unknown>[];
    expect(purge?.["checked"]).toBe(true);
    Reflect.deleteProperty(purge ?? {}, "checked");
    held.entries = [entry("e0", late)];
    harness.clock.advance(day);
    expect(await run(held)).toEqual([]);
    expect(live("e0")).toBeDefined();
  });

  it("names five rows and then a count", async () => {
    const held = vendor(names(6).map((name) => entry(name)));
    await run(held);
    for (const name of names(6)) binAndPurge(name);
    held.entries = names(6).map((name) => entry(name, late));
    expect(await run(held)).toEqual([]);
    const said = harness.problems()[letGo] ?? "";
    const named = names(6).filter((name) => said.includes(String(live(name))));
    expect(named).toHaveLength(5);
    expect(said).toMatch(/^6 purges .* and 1 more/);
    expect(Object.keys(harness.problems())).toEqual([letGo]);
  });
});

// A vendor whose delete of `root` moves every other entry, as a delete of a
// Raindrop collection does to its bookmarks.
const confirm = "test_confirm_deletes";
const settings = [
  { name: confirm, label: "Confirm deletes", kind: "text" },
] as const satisfies SettingsDeclaration;

function collection(members: number) {
  const note = "n".repeat(3_000);
  const held = new Map(
    ["root", ...names(members)].map((name) => [
      name,
      entry(name, early, { note }),
    ]),
  );
  const deleted: string[] = [];
  const use = {
    hold: false,
    stopAfter: Infinity,
    unread: false,
    unreachable: new Set<string>(),
  };
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings,
    types: [{ type: linkedType, fields: ["title", "note", "vendor_id"] }],
    async run(context) {
      if (use.unread) context.unread(linkedType.id);
      else await context.upsert(linkedType.id, [...held.values()]);
    },
    preflight({ purges }, context) {
      if (use.hold)
        context.holdDeletes({
          vendor: "Test Vendor",
          things: "entries",
          from: [
            {
              where: "in the library",
              size: held.size,
              deletes: purges.map(({ item }) => ({
                id: item.id,
                trashed: false,
              })),
            },
          ],
        });
      return Promise.resolve();
    },
    onChange({ kind, item }) {
      if (kind !== "purged") return Promise.resolve(undefined);
      if (deleted.length >= use.stopAfter) throw new Error("stopped");
      const name = String(item.source_id);
      if (use.unreachable.has(name)) throw new Unreachable("no answer");
      deleted.push(name);
      held.delete(name);
      if (name === "root")
        for (const [other, { properties }] of held)
          held.set(other, {
            source_id: other,
            changed_at: late,
            properties: { ...properties },
          });
      return Promise.resolve(undefined);
    },
  });
  return {
    held,
    deleted,
    use,
    once: (value?: string) =>
      start(connector, harness.runtime(["--once"], { [confirm]: value })),
  };
}
const logged = (): { checked?: true }[] =>
  (harness.kept()["loggedPurges"] ?? []) as { checked?: true }[];

describe.each([
  ["whole", 30],
  ["by their place in the log", 100],
] as const)("confirmed purges the state keeps %s", (_, members) => {
  it("still go after a run was cut short past the delete that moved their items", async () => {
    const f = collection(members);
    expect(await f.once(), harness.lines.join("\n")).toBe(0);
    for (const name of ["root", ...names(members)]) binAndPurge(name);
    f.use.stopAfter = 1;
    expect(await f.once()).toBe(1);
    expect(f.deleted).toEqual(["root"]);
    expect(logged().map(({ checked }) => checked)).toEqual(
      members > 30 ? [true] : [],
    );
    f.use.stopAfter = Infinity;
    expect(await f.once(), harness.lines.join("\n")).toBe(0);
    // The moved items came back, and are deleted all the same.
    expect(names(members).filter((name) => live(name))).toHaveLength(members);
    expect(new Set(f.deleted)).toEqual(new Set(["root", ...names(members)]));
    expect(harness.problems()[letGo]).toBeUndefined();
  });

  it("still go after a run that left the type unread was cut short past that delete", async () => {
    const f = collection(members);
    expect(await f.once(), harness.lines.join("\n")).toBe(0);
    for (const name of ["root", ...names(members)]) binAndPurge(name);
    Object.assign(f.use, { stopAfter: 1, unread: true });
    expect(await f.once()).toBe(1);
    expect(f.deleted).toEqual(["root"]);
    Object.assign(f.use, { stopAfter: Infinity, unread: false });
    expect(await f.once(), harness.lines.join("\n")).toBe(0);
    expect(names(members).filter((name) => live(name))).toHaveLength(members);
    expect(new Set(f.deleted)).toEqual(new Set(["root", ...names(members)]));
    expect(harness.problems()[letGo]).toBeUndefined();
  });

  it("go once confirmed, but for one changed at the vendor while they were held", async () => {
    const f = collection(members);
    expect(await f.once()).toBe(0);
    for (const name of names(members)) binAndPurge(name);
    f.use.hold = true;
    expect(await f.once()).toBe(1);
    expect(logged()).toHaveLength(members > 30 ? 1 : 0);
    const value = /test_confirm_deletes=(\S+) for one run/.exec(
      harness.problems()["deletes-held"] ?? "",
    )?.[1];
    f.held.set("e7", entry("e7", late));
    expect(await f.once(value), harness.lines.join("\n")).toBe(0);
    expect(new Set(f.deleted)).toEqual(
      new Set(names(members).filter((name) => name !== "e7")),
    );
    expect(harness.problems()[letGo]).toContain(String(live("e7")));
  });
});

it.each(["first", "last"])(
  "a purge that a run with the type unread couldn't send still goes once another delete of that run moved its item (tried %s)",
  async (which) => {
    const f = collection(2);
    expect(await f.once(), harness.lines.join("\n")).toBe(0);
    for (const name of which === "first" ? ["e0", "root"] : ["root", "e0"])
      binAndPurge(name);
    Object.assign(f.use, { unread: true, unreachable: new Set(["e0"]) });
    expect(await f.once()).toBe(0);
    expect(f.deleted).toEqual(["root"]);
    Object.assign(f.use, { unread: false, unreachable: new Set() });
    expect(await f.once(), harness.lines.join("\n")).toBe(0);
    expect(f.deleted).toEqual(["root", "e0"]);
    expect(harness.problems()[letGo]).toBeUndefined();
  },
);

describe("a purge the vendor may have been asked for", () => {
  it("still goes where its item came back, once it got no answer from the journal", async () => {
    const held = vendor([entry("e0")]);
    held.journaled = true;
    await run(held);
    const { id } = harness.server.row("e0");
    harness.server.trash(id);
    held.unreachable = new Set([id]);
    expect(await run(held)).toEqual(["trashed v-e0"]);
    harness.server.purgeById(id);
    held.unreachable = undefined;
    held.refused = new Map([[id, "busy"]]);
    held.entries = [entry("e0", late)];
    expect(await run(held)).toEqual(["purged v-e0"]);
    expect(live("e0")).toBeDefined();
    held.refused = undefined;
    harness.clock.advance(day);
    expect(await run(held)).toEqual(["purged v-e0"]);
  });

  it.each([false, true])(
    "doesn't go where its item came back after the run that only settled its answered trash (revives: %s)",
    async (revive) => {
      const held = vendor([entry("e0")]);
      held.revive = revive;
      held.journaled = true;
      await run(held);
      const { id } = harness.server.row("e0");
      harness.server.trash(id);
      harness.server.refuseWhere(
        "POST /connectors/connector-1/agreements",
        () => held.changes.length > 0,
        400,
        "invalid_request",
      );
      expect(await run(held, 1)).toEqual(["trashed v-e0"]);
      harness.server.stopRefusing();
      harness.server.purgeById(id);
      expect(await run(held)).toEqual([]);
      held.entries = [entry("e0", late)];
      expect(await run(held)).toEqual([]);
      expect(harness.problems()[letGo]).toContain(String(live("e0")));
    },
  );

  it.each([
    ["trash", false],
    ["trash", true],
    ["edit", false],
    ["edit", true],
  ] as const)(
    "goes where its row was purged while the vendor answered its %s (journaled: %s)",
    async (write, journaled) => {
      for (const answers of [true, false]) {
        const name = answers ? "e0" : "e1";
        const held = vendor([entry(name)]);
        held.journaled = journaled;
        await run(held);
        const { id } = harness.server.row(name);
        if (write === "trash") harness.server.trash(id);
        else harness.server.edit(id, { title: "Mine" });
        held.duringChange = () => {
          held.duringChange = undefined;
          if (write === "edit") harness.server.trash(id);
          harness.server.purgeById(id);
        };
        held.answer = () => (answers ? entry(name, late) : undefined);
        await harness.twoWay(held);
        expect(sent(held)).toHaveLength(1);
        held.answer = undefined;
        held.entries = [entry(name, late)];
        // Unanswered, the vendor's time is a change nobody accounts for.
        // The purge of a row whose edit the journal settles goes a run later.
        expect([...(await run(held)), ...(await run(held))]).toEqual(
          answers ? [`purged v-${name}`] : [],
        );
        expect(live(name) === undefined).toBe(answers);
      }
    },
  );
});

describe("a run that can't show whether a purge's item came back", () => {
  it.each(["a look's", "a scheduled one that left the type unread"])(
    "sends it, and %s leaves it to be checked",
    async (which) => {
      const held = vendor([entry("e0")]);
      let unread = false;
      held.twoWayRead = async (context) => {
        if (context.hints !== undefined) return;
        if (unread) context.unread(linkedType.id);
        else await context.upsert(linkedType.id, held.entries);
      };
      const refuse = (): void => {
        held.refused = new Map([[binAndPurge("e0"), "busy"]]);
      };
      if (which === "a look's") {
        const exit = harness.twoWayRunning(held, ["--every", "15m"]);
        await harness.clock.sleeping(10_000);
        refuse();
        await harness.clock.wake(10_000);
        await until(() => held.changes.length === 1);
        await harness.clock.sleeping(10_000);
        harness.stop();
        expect(await exit).toBe(0);
        expect(sent(held)).toEqual(["purged v-e0"]);
      } else {
        await run(held);
        refuse();
        unread = true;
        expect(await run(held)).toEqual(["purged v-e0"]);
        // The vendor refused it just now, so it waits here.
        harness.server.requests.length = 0;
        expect(await run(held)).toEqual([]);
        expect(linkLookups()).toEqual([]);
        unread = false;
      }
      held.refused = undefined;
      held.entries = [entry("e0", late)];
      harness.clock.advance(day);
      expect(await run(held)).toEqual([]);
      expect(harness.problems()[letGo]).toContain(String(live("e0")));
    },
  );
});

describe("an item restored from a backup while its purge waits", () => {
  const waiting = async (
    journaled: boolean,
    binned = false,
  ): Promise<{ held: Vendor; id: string; restore: () => void }> => {
    const held = vendor([entry("e0")]);
    held.journaled = journaled;
    held.remakes = [];
    await run(held);
    const { id } = harness.server.row("e0");
    if (binned) {
      harness.server.trash(id);
      expect(await run(held)).toEqual(["trashed v-e0"]);
    }
    const restore = harness.server.backup(id);
    if (binned) harness.server.purgeById(id);
    else binAndPurge("e0");
    if (journaled) held.unreachable = new Set([id]);
    else held.refused = new Map([[id, "busy"]]);
    expect(await run(held)).toEqual(["purged v-e0"]);
    held.unreachable = undefined;
    held.refused = undefined;
    harness.clock.advance(day);
    return { held, id, restore };
  };

  describe.each([false, true])("(journaled: %s)", (journaled) => {
    it.each([false, true])(
      "is not deleted (in the bin: %s)",
      async (binned) => {
        const { held, id, restore } = await waiting(journaled, binned);
        restore();
        // Only a journaled delete may have landed.
        const mayBeGone = journaled && !binned;
        expect(await run(held)).toEqual(mayBeGone ? ["restored v-e0"] : []);
        expect(harness.server.byId(id).state).toBe(
          binned ? "trashed" : "active",
        );
        expect(harness.problems()[letGo]).toContain(id);
        expect(harness.kept()["purges"]).toBeUndefined();
        expect(harness.kept()["outbound"]).toBeUndefined();
        expect(held.remakes).toHaveLength(mayBeGone ? 1 : 0);
        expect(await run(held)).toEqual([]);
      },
    );

    it("is deleted where nothing was restored", async () => {
      const { held } = await waiting(journaled);
      expect(await run(held)).toEqual(["purged v-e0"]);
    });
  });

  it("is not deleted where it is restored just before the journaled purge is sent again", async () => {
    const { held, id, restore } = await waiting(true);
    held.preflight = () => {
      held.preflight = undefined;
      restore();
    };
    expect(await run(held)).toEqual([]);
    expect(await run(held)).toEqual(["restored v-e0"]);
    expect(harness.server.byId(id).state).toBe("active");
    expect(harness.problems()[letGo]).toContain(id);
  });
});

describe("the look for what came back", () => {
  const purged = async (
    count: number,
  ): Promise<{ held: Vendor; last: string }> => {
    const held = vendor(names(count).map((name) => entry(name)));
    await run(held);
    const ids = names(count).map(binAndPurge);
    held.entries = [];
    harness.server.requests.length = 0;
    return { held, last: ids.at(-1) ?? "" };
  };

  it("asks in batches, and never again for a purge it checked", async () => {
    const { held, last } = await purged(600);
    held.refused = new Map([[last, "no"]]);
    expect(await run(held)).toHaveLength(600);
    expect(linkLookups().map(({ length }) => length)).toEqual([500, 100]);
    harness.server.requests.length = 0;
    expect(await run(held)).toEqual([]);
    expect(harness.kept()["purges"]).toHaveLength(1);
    expect(linkLookups()).toEqual([]);
  });

  it.each([
    ["fails", 1],
    ["answers in part", 501],
  ])("sends nothing where it %s", async (_, count) => {
    const { held } = await purged(count);
    harness.server.refuseWhere(
      "POST /items/lookup",
      ({ body }) => (body as { links?: unknown[] }).links?.length === 1,
      400,
      "invalid_request",
    );
    expect(await run(held, 1)).toEqual([]);
    harness.server.stopRefusing();
    held.entries = [entry("e0", late)];
    expect(await run(held)).toHaveLength(count - 1);
    expect(live("e0")).toBeDefined();
  });
});

describe.each([
  ["that carries the link", undefined],
  ["that leaves the link out", { title: { from: "title" } }],
])("a mapping onto another type %s", (_, fields) => {
  const target = "common.plain";
  beforeEach(() => {
    harness.server.types.set(linkedType.id, { ...linkedType });
    harness.server.installType({
      id: target,
      label: "Plain",
      fields: { title: { type: "string" } },
    });
    harness.server.mapping.version = 1;
    harness.server.mapping.kinds["entry"] = {
      enabled: true,
      target_type: target,
      tier: "feed",
      ...(fields !== undefined && { fields }),
    };
  });
  const asked = (): (string[] | undefined)[] =>
    harness.server
      .requestsTo("POST", "/items/tombstones")
      .map(({ body }) => (body as { source_ids?: string[] }).source_ids);

  it("asks for the tombstones only of entries with no row, in batches", async () => {
    const held = vendor(names(600).map((name) => entry(name)));
    await run(held);
    harness.server.requests.length = 0;
    await run(held);
    expect(asked()).toEqual([]);
    for (const name of names(600)) harness.server.purge(name);
    held.entries.push(entry("new"));
    expect(await run(held)).toHaveLength(600);
    expect(asked().flat()).toHaveLength(601);
    expect(Math.max(...asked().map((keys) => keys?.length ?? 0))).toBe(500);
    expect(harness.server.rows.map((row) => row.source_id)).toEqual(["new"]);
  });

  it("lets go of the purge whose item came back, and sends that of one with a copy", async () => {
    const held = vendor([entry("e0"), entry("e1")]);
    await run(held);
    expect(harness.server.row("e0").type).toBe(target);
    harness.server.conflictedCopy(harness.server.row("e1").id, {
      title: "Lost",
    });
    binAndPurge("e0");
    binAndPurge("e1");
    held.entries = [entry("e0", late), entry("e1")];
    expect(await run(held)).toEqual(["purged v-e1"]);
    expect(harness.problems()[letGo]).toContain(String(live("e0")));
    expect(live("e1")).toBeUndefined();
  });
});
