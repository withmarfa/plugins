import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, ConnectionDefinition, Entry } from "../src/define.js";
import { outboundToken, type OutboundRecord } from "../src/outbound.js";
import { Harness, linkedType, vendor, type Vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.grants = {
    type_permissions: { [own]: "write" },
    edge_permissions: { [blocks]: "write" },
  };
});
afterEach(() => harness.close());

const own = linkedType.id;
const blocks = "test.blocks";
const definition: ConnectionDefinition = {
  id: blocks,
  cardinality: "many-to-many",
  from_type_constraints: [own],
  to_type_constraints: [own],
};
const most = 16 * 1024;
const total = 460;

// A service with a hub that connects to its other items, of which an agreement
// has room for about 415.
class Hub {
  title = "Hub";
  note = "";
  tags: string[] | undefined;
  readonly at = new Set<string>();
  readonly sent: string[] = [];
  readonly held: Vendor;
  // Reads a hub that changed once, and then says no more of it.
  position = 0;
  isThere = true;
  others = "first";

  constructor(
    connected: number,
    private readonly reads: "all" | "a position" | "a scope" = "all",
  ) {
    this.connect(1, connected);
    this.held = {
      ...vendor(),
      journaled: true,
      connections: [definition],
      vendorIdFor: ({ kind, item }) =>
        kind === "created"
          ? `made ${String(item.properties["title"])}`
          : undefined,
      answer: (change) => {
        this.take(change);
      },
    };
    this.held.twoWayRead = async (context) => {
      const scope =
        this.reads === "a scope" ? context.forScope("all") : context;
      const kept =
        this.reads === "a scope"
          ? context.forScope("all").state.get("position")
          : context.state.get("position");
      await scope.upsert(own, [
        ...(this.isThere &&
        (this.reads === "all" || Number(kept ?? -1) < this.position)
          ? [this.entry()]
          : []),
        ...Array.from({ length: total }, (_, one): Entry => {
          const name = String(one + 1);
          return {
            source_id: `a:${name}`,
            properties: {
              title: `${this.others} ${name}`,
              vendor_id: `v${name}`,
            },
          };
        }),
      ]);
      if (this.reads === "a position")
        context.state.set("position", this.position);
      if (this.reads === "a scope")
        await context
          .forScope("all")
          .state.checkpoint("position", this.position);
    };
  }

  connect(from: number, to: number): void {
    for (let one = from; one <= to; one += 1) this.at.add(`v${String(one)}`);
  }

  keepOnly(count: number): void {
    for (const id of [...this.at].slice(count)) this.at.delete(id);
  }

  private entry(): Entry {
    return {
      source_id: "a:0",
      properties: {
        title: this.title,
        vendor_id: "v0",
        ...(this.note !== "" && { note: this.note }),
      },
      ...(this.tags !== undefined && { tags: this.tags }),
      connections: { [blocks]: [...this.at].map((id) => ({ type: own, id })) },
    };
  }

  private take(change: Change): undefined {
    const { item, changed, kind } = change;
    const { added = [], removed = [] } = change.connections?.[blocks] ?? {};
    this.sent.push(
      `${kind} ${String(item.properties["title"])} [${[...changed].join()}] +${String(added.length)} -${String(removed.length)}`,
    );
    if (item.properties["vendor_id"] !== "v0") return;
    const idOf = (one: { properties: Record<string, unknown> }) =>
      String(one.properties["vendor_id"]);
    for (const one of added) this.at.add(idOf(one));
    for (const one of removed) this.at.delete(idOf(one));
    if (changed.has("title")) this.title = String(item.properties["title"]);
    if (kind === "trashed") this.isThere = false;
    if (kind === "restored") this.isThere = true;
  }

  async run(): Promise<string[]> {
    const from = this.sent.length;
    expect(
      await harness.twoWay(this.held),
      harness.lines.slice(-6).join("\n"),
    ).toBe(0);
    return this.sent.slice(from);
  }
}

const row = () => harness.server.row("a:0");
const targets = (): number => harness.server.targetsOf(row().id, blocks).length;
const size = (): number =>
  JSON.stringify(harness.agreement(row().id) ?? {}).length;
const said = (): string => harness.problems()[`oversized:${row().id}`] ?? "";
const draw = (from: number, to: number): void => {
  for (let one = from; one <= to; one += 1)
    harness.server.drawEdge(
      row().id,
      harness.server.row(`a:${String(one)}`).id,
      blocks,
    );
};
const undraw = (count: number): void => {
  for (const edge of harness.server.edges
    .filter((one) => one.from_id === row().id)
    .slice(0, count))
    harness.server.removeEdge(edge.id);
};
// Fills the agreement but for `left` bytes, as connections would.
const fill = (left: number): void => {
  const record = harness.agreement(row().id) ?? {};
  const pad = (length: number): void => {
    record["positions"] = { "test.near": { ["x".repeat(length)]: 1 } };
  };
  pad(1);
  const lasting = {
    ...record,
    waiting: undefined,
    edges: undefined,
    trashFields: undefined,
  };
  pad(1 + most - left - JSON.stringify(lasting).length);
};
const free = (): void => {
  Reflect.deleteProperty(harness.agreement(row().id) ?? {}, "positions");
};

// The journal holds what was agreed as it was sent.
const fillJournal = (positions: unknown): void => {
  const [record] = (harness.kept()["outbound"] ?? []) as OutboundRecord[];
  if (record?.agreement === undefined) throw new Error("no record");
  Object.assign(record.agreement, { positions });
  record.token = outboundToken(
    Object.fromEntries(
      Object.entries(record).filter(
        ([key]) =>
          ![
            "token",
            "acknowledged",
            "answer",
            "confirmationAgreement",
          ].includes(key),
      ),
    ) as Parameters<typeof outboundToken>[0],
  );
};
const isAnswered = (): boolean =>
  ((harness.kept()["outbound"] ?? []) as OutboundRecord[])[0]?.acknowledged ===
  true;

describe("what the vendor changed that Marfa has no room to agree", () => {
  it.each(["all", "a position", "a scope"] as const)(
    "isn't written, never comes back as a person's edit, and is there once it fits (reads %s)",
    async (reads) => {
      const hub = new Hub(3, reads);
      await hub.run();
      await hub.run();
      fill(10);
      // An empty note that is filled takes more than that.
      hub.note = "The vendor's";
      hub.title = "Second";
      hub.position = 1;
      hub.others = "second";
      for (let run = 0; run < 2; run += 1) {
        expect(await hub.run()).toEqual([]);
        expect(row().properties).toMatchObject({ title: "Hub" });
        expect(row().properties["note"]).toBeUndefined();
        expect(said()).toContain("at the vendor");
        expect(harness.kept()["state"]).toEqual(
          reads === "all" ? {} : { position: 0 },
        );
        // The rest of what the run read is there.
        expect(harness.server.row("a:7").properties["title"]).toBe("second 7");
        hub.title = "Third";
      }
      free();
      expect(await hub.run()).toEqual([]);
      expect(row().properties).toMatchObject({
        title: "Third",
        note: "The vendor's",
      });
      expect(harness.problems()).toEqual({});
      expect(harness.kept()).not.toHaveProperty("unkept");
      hub.title = "Fourth";
      hub.position = 2;
      expect(await hub.run()).toEqual([]);
      expect(row().properties).toMatchObject({ title: "Fourth" });
    },
  );

  it.each([
    [380, "all"],
    [414, "all"],
    [380, "a position"],
    [414, "a scope"],
  ] as const)(
    "draws none of more connections than fit, and all once the vendor has fewer (from %i, reads %s)",
    { timeout: 60_000 },
    async (start, reads) => {
      const hub = new Hub(start, reads);
      await hub.run();
      await hub.run();
      hub.connect(start + 1, total);
      hub.title = "Second";
      hub.position = 1;
      for (let run = 0; run < 2; run += 1) {
        expect(await hub.run()).toEqual([]);
        expect(targets()).toBe(start);
        expect(said()).toMatch(/fewer connections at the vendor/);
        expect(size()).toBeLessThanOrEqual(most);
      }
      hub.keepOnly(100);
      hub.title = "Third";
      hub.position = 2;
      for (let run = 0; run < 2; run += 1) expect(await hub.run()).toEqual([]);
      expect(targets()).toBe(100);
      expect(row().properties["title"]).toBe("Third");
      expect(hub.at.size).toBe(100);
      expect(harness.problems()).toEqual({});
    },
  );

  it("is an archive, which is written, and the condition says no more than that", async () => {
    const hub = new Hub(3);
    await hub.run();
    await hub.run();
    const { id } = row();
    fill(2);
    const read = hub.held.twoWayRead;
    hub.isThere = false;
    hub.held.twoWayRead = async (context) => {
      await read?.(context);
      await context.archive(own, ["v0"]);
    };
    for (let run = 0; run < 2; run += 1) {
      expect(await hub.run()).toEqual([]);
      expect(harness.server.byId(id).state).toBe("archived");
      expect(said()).toContain(
        `nothing that changes in Marfa of ${id} is sent`,
      );
    }
    free();
    expect(await hub.run()).toEqual([]);
    expect(harness.problems()).toEqual({});
    expect(harness.agreement(id)).toMatchObject({ state: "archived" });
  });

  it("is written where the text of its tags can make room for it", async () => {
    const hub = new Hub(3);
    hub.held.tagKind = { tags: true };
    hub.tags = Array.from(
      { length: 50 },
      (_, one) => `a tag of the vendor's, number ${String(one)}`,
    );
    await hub.run();
    await hub.run();
    fill(10);
    expect(harness.agreement(row().id)).toMatchObject({
      tags: { held: expect.anything() as unknown },
    });
    hub.note = "The vendor's";
    expect(await hub.run()).toEqual([]);
    expect(row().properties["note"]).toBe("The vendor's");
    expect(harness.problems()).toEqual({});
  });

  it.each([true, false])(
    "makes a new item without the connections that don't fit (their ends there: %s)",
    async (there) => {
      const hub = new Hub(total);
      // Their ends come first, so the create could connect to each.
      if (there) {
        hub.isThere = false;
        await hub.run();
        hub.isThere = true;
      }
      expect(await hub.run()).toEqual([]);
      expect(await hub.run()).toEqual([]);
      expect(row().properties["title"]).toBe("Hub");
      expect(targets()).toBe(0);
      expect(harness.agreement(row().id)).toMatchObject({ link: "v0" });
      hub.keepOnly(200);
      expect(await hub.run()).toEqual([]);
      expect(targets()).toBe(200);
      expect(harness.problems()).toEqual({});
    },
  );

  it("sends nothing that a person changed of it meanwhile, and keeps that", async () => {
    const hub = new Hub(380);
    await hub.run();
    await hub.run();
    hub.connect(381, total);
    await hub.run();
    harness.server.edit(row().id, { title: "Mine" });
    harness.server.edit(harness.server.row("a:7").id, { note: "Mine too" });
    expect(await hub.run()).toEqual(["updated first 7 [note] +0 -0"]);
    expect(row().properties["title"]).toBe("Mine");
    hub.keepOnly(100);
    expect(await hub.run()).toEqual(["updated Mine [title] +0 -0"]);
    expect(hub.title).toBe("Mine");
    expect(targets()).toBe(100);
    expect(await hub.run()).toEqual([]);
    expect(harness.problems()).toEqual({});
  });

  it("brings no item back from the bin that it can't then agree", async () => {
    const hub = new Hub(3);
    hub.held.revive = true;
    await hub.run();
    await hub.run();
    harness.server.trash(row().id);
    expect(await hub.run()).toEqual(["trashed Hub [] +0 -0"]);
    fill(10);
    hub.isThere = true;
    hub.note = "The vendor's";
    for (let run = 0; run < 2; run += 1) {
      expect(await hub.run()).toEqual([]);
      expect(row().state).toBe("trashed");
    }
    free();
    expect(await hub.run()).toEqual([]);
    expect(row()).toMatchObject({
      state: "active",
      properties: { note: "The vendor's" },
    });
    expect(await hub.run()).toEqual([]);
    expect(harness.problems()).toEqual({});
  });
});

describe("a change of the vendor's with no room, of an item that is then binned", () => {
  // Any item has no room for a text that long beside what a restore adds.
  const long = "long ".repeat(4000);

  it.each([
    ["a position", false, "a full item", "between runs"],
    ["a position", false, "a full item", "after a run"],
    ["a position", false, "a long text", "between runs"],
    ["a scope", false, "a long text", "between runs"],
    ["a position", true, "a full item", "between runs"],
    ["a scope", true, "a full item", "after a run"],
  ] as const)(
    "is there once the item is restored and has room (reads %s, revives: %s, %s, binned %s)",
    async (reads, revive, why, when) => {
      const hub = new Hub(3, reads);
      hub.held.revive = revive;
      await hub.run();
      await hub.run();
      const { id } = row();
      if (why === "a full item") fill(10);
      hub.note = why === "a long text" ? long : "The vendor's";
      hub.position = 1;
      if (when === "after a run") await hub.run();
      harness.server.trash(id);
      for (let run = 0; run < 2; run += 1) await hub.run();
      harness.server.restore(id);
      for (let run = 0; run < 2; run += 1) await hub.run();
      free();
      for (let run = 0; run < 2; run += 1) await hub.run();
      expect(row().state).toBe("active");
      expect(row().properties["note"] === hub.note).toBe(true);
      expect(harness.kept()["state"]).toEqual({ position: 1 });
      expect(harness.problems()).toEqual({});
      expect(await hub.run()).toEqual([]);
    },
  );
});

describe("what a person changed that Marfa has no room to agree", () => {
  it.each([true, false])(
    "isn't sent until it fits, and then once (journaled: %s)",
    { timeout: 60_000 },
    async (journaled) => {
      const hub = new Hub(370);
      hub.held.journaled = journaled;
      await hub.run();
      await hub.run();
      draw(371, total);
      harness.server.edit(harness.server.row("a:7").id, { note: "Mine too" });
      expect(await hub.run()).toEqual(["updated first 7 [note] +0 -0"]);
      expect(said()).toMatch(/fewer connections in Marfa/);
      // The vendor's own change still comes in, and is no edit of a person's.
      for (const title of ["Second", "Third"]) {
        hub.title = title;
        expect(await hub.run()).toEqual([]);
        expect(row().properties["title"]).toBe(title);
      }
      expect(hub.at.size).toBe(370);
      undraw(200);
      expect(await hub.run()).toHaveLength(1);
      expect(targets()).toBe(260);
      expect(hub.at.size).toBe(260);
      expect(await hub.run()).toEqual([]);
      expect(harness.problems()).toEqual({});
      expect(harness.kept()["outbound"] ?? []).toEqual([]);
    },
  );

  it("waits for fewer connections at the vendor where not even its time fits", async () => {
    const hub = new Hub(414);
    await hub.run();
    await hub.run();
    harness.server.edit(row().id, { title: "Mine" });
    for (let run = 0; run < 2; run += 1) {
      expect(await hub.run()).toEqual([]);
      expect(said()).toMatch(/is sent.*fewer connections at the vendor/);
      expect(row().properties["title"]).toBe("Mine");
    }
    hub.keepOnly(100);
    expect(await hub.run()).toEqual(["updated Mine [title] +0 -0"]);
    expect(targets()).toBe(100);
    expect(await hub.run()).toEqual([]);
    expect(harness.problems()).toEqual({});
  });

  it("isn't made at the vendor until it fits, and then once", async () => {
    const hub = new Hub(1);
    await hub.run();
    const { id } = harness.server.insert(
      undefined,
      { title: "mine" },
      own,
      "person",
    );
    for (let one = 1; one <= total; one += 1)
      harness.server.drawEdge(
        id,
        harness.server.row(`a:${String(one)}`).id,
        blocks,
      );
    for (let run = 0; run < 2; run += 1) {
      expect(await hub.run()).toEqual([]);
      expect(harness.problems()[`oversized:${id}`]).toMatch(
        /fewer connections in Marfa/,
      );
    }
    for (const edge of harness.server.edges
      .filter((one) => one.from_id === id)
      .slice(0, 300))
      harness.server.removeEdge(edge.id);
    expect(await hub.run()).toEqual(["created mine [title] +160 -0"]);
    expect(await hub.run()).toEqual([]);
    expect(harness.agreement(id)).toMatchObject({ link: "made mine" });
    expect(harness.problems()).toEqual({});
  });

  // As a connector of 0.0.61 left it, which sent before it knew.
  it.each(["answered", "without an answer"])(
    "and was sent all the same, %s, is let go of and syncs again once it fits",
    { timeout: 60_000 },
    async (how) => {
      const hub = new Hub(300);
      await hub.run();
      await hub.run();
      draw(301, 330);
      let isDown = false;
      const { answer } = hub.held;
      if (how === "answered") await harness.cutOff(hub.held, isAnswered);
      else {
        hub.held.answer = (change) => {
          isDown = true;
          return answer?.(change);
        };
        await harness.cutOff(hub.held, () => isDown);
        hub.held.answer = answer;
      }
      expect(harness.kept()["outbound"]).toMatchObject([
        { acknowledged: how === "answered" },
      ]);
      expect(hub.at.size).toBe(330);
      fill(100);
      fillJournal(harness.agreement(row().id)?.["positions"]);
      hub.title = "Second";
      await hub.run();
      await hub.run();
      expect(said()).not.toBe("");
      expect(row().properties["title"]).toBe("Second");
      free();
      await hub.run();
      await hub.run();
      expect(harness.problems()).toEqual({});
      expect(harness.kept()["outbound"] ?? []).toEqual([]);
      expect([hub.at.size, targets()]).toEqual([330, 330]);
      expect(hub.title).toBe("Second");
    },
  );

  it("and was made all the same is made once, and syncs again once it fits", async () => {
    const hub = new Hub(1);
    await hub.run();
    const { id } = harness.server.insert(
      undefined,
      { title: "mine" },
      own,
      "person",
    );
    for (let one = 1; one <= 30; one += 1)
      harness.server.drawEdge(
        id,
        harness.server.row(`a:${String(one)}`).id,
        blocks,
      );
    await harness.cutOff(hub.held, isAnswered);
    const positions = { "test.near": { ["x".repeat(most - 1000)]: 1 } };
    Object.assign(harness.agreement(id) ?? {}, { positions });
    fillJournal(positions);
    for (let run = 0; run < 4; run += 1) await hub.run();
    expect(hub.sent.filter((one) => one.startsWith("created"))).toHaveLength(1);
    expect(harness.agreement(id)).toMatchObject({ link: "made mine" });
    expect(harness.kept()["outbound"] ?? []).toEqual([]);
    harness.server.edit(id, { title: "Mine" });
    expect(await hub.run()).toEqual([]);
    expect(harness.problems()[`oversized:${id}`]).toMatch(/isn't sent/);
    Reflect.deleteProperty(harness.agreement(id) ?? {}, "positions");
    expect(await hub.run()).toEqual(["updated Mine [title] +30 -0"]);
    expect(await hub.run()).toEqual([]);
    expect(harness.problems()).toEqual({});
  });
});
