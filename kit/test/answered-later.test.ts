import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, Entry, Item, TypeDefinition } from "../src/define.js";
import type { OutboundRecord } from "../src/outbound.js";
import { replayOutcome } from "../src/replay.js";
import type { Spec } from "../src/rows.js";
import { Harness, linkedType, testFields, vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(() => harness.close());

const statusType: TypeDefinition = {
  ...linkedType,
  fields: {
    ...linkedType.fields,
    status: {
      type: "status",
      status_values: [
        { value: "open", group: "not_started" },
        { value: "doing", group: "in_progress" },
        { value: "done", group: "completed" },
      ],
    },
  },
};

// A service that answers each write with the whole item as it holds it.
async function service(journaled: boolean, mapped = false) {
  const { server } = harness;
  server.types.set(statusType.id, { ...statusType });
  if (mapped) {
    const target = "common.ticket.task";
    const { link_field, ...task } = { ...statusType, id: target };
    expect(link_field).toBe("vendor_id");
    server.types.set(target, task);
    server.mapping.kinds["entry"] = {
      enabled: true,
      target_type: target,
      fields: { title: { from: "title" }, status: { from: "status" } },
    };
  }
  const item = {
    properties: {
      title: "One",
      note: "first",
      status: "open",
      vendor_id: "v1",
    } as Record<string, unknown>,
    changed_at: "2026-09-01T00:00:00.000Z",
  };
  const entry = (): Entry => ({ source_id: "a:1", ...structuredClone(item) });
  const held = vendor();
  held.kindType = statusType;
  held.kindFields = [...testFields, "status"];
  held.journaled = journaled;
  held.twoWayRead = (context) => context.upsert(statusType.id, [entry()]);
  held.answer = ({ changed, item: row }) => {
    for (const field of changed) item.properties[field] = row.properties[field];
    return entry();
  };
  await harness.twoWay(held);
  const row = () => server.row("a:1");
  return {
    held,
    row,
    item,
    // A change at the service one second after the row last changed.
    change: (field: string, value: string | undefined): void => {
      item.properties[field] = value;
      item.changed_at = new Date(
        Date.parse(row().updated_at) + 1000,
      ).toISOString();
    },
    run: async () => {
      held.changes.length = 0;
      expect(await harness.twoWay(held)).toBe(0);
      return held.changes.map(({ changed }) => [...changed]);
    },
  };
}

describe("an edit sent again, whose answer states another field as the service holds it now", () => {
  const replayed = async (mapped = false) => {
    const one = await service(true, mapped);
    const { id } = one.row();
    harness.server.edit(id, { title: "Mine" });
    one.held.unreachable = new Set([id]);
    await one.run();
    one.held.unreachable = undefined;
    return { ...one, id };
  };

  it.each([
    ["note", "theirs"],
    ["status", "done"],
  ])("leaves the later %s to the read that follows", async (field, theirs) => {
    const { id, row, run, change, item } = await replayed();
    harness.server.edit(id, { [field]: field === "status" ? "doing" : "mine" });
    change(field, theirs);
    expect(await run()).toEqual([["title"]]);
    expect(Object.keys(harness.problems())).toEqual([`conflict-lost:${id}`]);
    expect(await run()).toEqual([]);
    expect(row().properties).toMatchObject({ title: "Mine", [field]: theirs });
    expect(item.properties).toMatchObject({ title: "Mine", [field]: theirs });
  });

  it("is sent again where the service took it, since only its answer says the rest", async () => {
    const { held, id, run, change } = await replayed();
    held.unreachable = new Set([id]);
    change("title", "Mine");
    await run();
    held.unreachable = undefined;
    expect(await run()).toEqual([["title"]]);
  });

  it("is not sent over what replaced it since, though another field of it was edited again", async () => {
    const one = await service(true);
    const { held, row, run, change, item } = one;
    const { id } = row();
    harness.server.edit(id, { title: "Mine", note: "sent" });
    held.unreachable = new Set([id]);
    await run();
    change("title", "theirs");
    await run();
    expect(row().properties["title"]).toBe("theirs");
    held.unreachable = undefined;
    harness.server.edit(id, { note: "mine" });
    expect(await run()).toEqual([["note"]]);
    expect(item.properties).toMatchObject({ title: "theirs", note: "mine" });
    expect(harness.problems()).toEqual({});
  });

  it("sends an edit made after the service's change of the same field", async () => {
    const { id, run, change, item } = await replayed();
    change("note", "theirs");
    harness.server.advance(60_000);
    harness.server.edit(id, { note: "mine" });
    expect(await run()).toEqual([["title"]]);
    expect(await run()).toEqual([["note"]]);
    expect(item.properties).toMatchObject({ title: "Mine", note: "mine" });
  });

  it("takes what the service set or cleared where Marfa changed nothing else", async () => {
    const { row, run, change } = await replayed();
    change("note", undefined);
    change("status", "done");
    expect(await run()).toEqual([["title"]]);
    expect(row().properties).toMatchObject({ title: "Mine", status: "done" });
    expect(row().properties["note"]).toBeUndefined();
    expect(harness.problems()).toEqual({});
    expect(await run()).toEqual([]);
  });

  it.each([
    ["the row", { link: "https://a.example/mine" }, "theirs"],
    ["it", { note: "mine, later" }, "mine, later"],
  ])(
    "goes by when a person last edited another field, where %s was edited as it was sent",
    async (_, since, wins) => {
      const { held, id, row, run, item, change } = await replayed();
      held.unreachable = new Set([id]);
      harness.server.edit(id, { note: "mine" });
      await run();
      change("note", "theirs");
      held.duringChange = () => {
        held.duringChange = undefined;
        harness.server.advance(60_000);
        harness.server.edit(id, since);
      };
      held.unreachable = undefined;
      await run();
      await run();
      expect(row().properties["note"]).toBe(wins);
      expect(item.properties["note"]).toBe(wins);
    },
  );

  it.each([false, true])(
    "sends a status that a person set back from one agreed since, mapped %s",
    async (mapped) => {
      const { held, id, run, change, item } = await replayed(mapped);
      held.unreachable = new Set([id]);
      change("status", "doing");
      await run();
      held.unreachable = undefined;
      held.answer = ({ changed, item: row }) => {
        for (const field of changed)
          item.properties[field] = row.properties[field];
        return undefined;
      };
      const { twoWayRead } = held;
      held.twoWayRead = () => Promise.resolve();
      expect(await run()).toEqual([["title"]]);
      harness.server.edit(id, { status: "open" });
      held.twoWayRead = (context) => twoWayRead?.(context) ?? Promise.resolve();
      expect(await run()).toEqual([["status"]]);
      expect(item.properties["status"]).toBe("open");
    },
  );

  it("keeps what was agreed since the edit was first sent", async () => {
    const { id, held, row, run, change } = await replayed();
    held.unreachable = new Set([id]);
    change("note", "theirs");
    change("status", "done");
    await run();
    const theirs = { note: "theirs", status: "done" };
    expect(row().properties).toMatchObject(theirs);
    held.unreachable = undefined;
    held.answer = () => undefined;
    expect(await run()).toEqual([["title"]]);
    expect(await run()).toEqual([]);
    expect(row().properties).toMatchObject(theirs);
  });
});

it("a create is sent again whatever the item holds since", () => {
  const item = {
    type: "test.entry",
    properties: { note: "sent" },
  } as unknown as Item;
  const change: Change = { kind: "created", item, changed: new Set(["note"]) };
  const record = {
    change,
    acknowledged: false,
  } as unknown as OutboundRecord;
  const known = {
    declared: { twoWay: true } as Spec,
    overtook: false,
    sharesLink: false,
    refused: false,
    purgeWaits: false,
    refusedAsIs: false,
    agreement: { vendor: {}, marfa: {}, state: "active" as const },
    edges: [],
  };
  const live = { ...item, properties: {} };
  expect(replayOutcome(record, change, live, known)).toEqual({ does: "sent" });
});

describe("the answer to an edit the service took after it changed another field", () => {
  it("is written where Marfa did not change that field", async () => {
    const { held, row, run, change } = await service(false);
    harness.server.edit(row().id, { title: "Mine" });
    held.duringChange = () => {
      change("note", "theirs");
    };
    expect(await run()).toEqual([["title"]]);
    expect(row().properties).toMatchObject({ title: "Mine", note: "theirs" });
  });

  it("leaves that field to the next read where a person edited it meanwhile", async () => {
    const { held, row, run, change, item } = await service(false);
    const { id } = row();
    harness.server.edit(id, { title: "Mine" });
    held.duringChange = () => {
      harness.server.edit(id, { note: "mine" });
      change("note", "theirs");
    };
    expect(await run()).toEqual([["title"]]);
    held.duringChange = undefined;
    expect(await run()).toEqual([]);
    expect(Object.keys(harness.problems())).toEqual([`conflict-lost:${id}`]);
    expect(row().properties["note"]).toBe("theirs");
    expect(item.properties["note"]).toBe("theirs");
  });

  it.each(["archived", "active"] as const)(
    "is written beside a move to %s",
    async (state) => {
      const { held, row, run, change } = await service(false);
      const { id } = row();
      if (state === "active") {
        harness.server.transition(id, "archived");
        await run();
      }
      harness.server.transition(id, state);
      held.duringChange = () => {
        change("note", "theirs");
      };
      await run();
      expect(row()).toMatchObject({ state, properties: { note: "theirs" } });
    },
  );

  it("agrees on the service's form of what the edit carried", async () => {
    const { held, row, run, item } = await service(false);
    harness.server.edit(row().id, { title: "Mine " });
    held.answer = () => {
      item.properties["title"] = "Mine";
      return { source_id: "a:1", ...structuredClone(item) };
    };
    expect(await run()).toEqual([["title"]]);
    expect(await run()).toEqual([]);
    expect(row().properties["title"]).toBe("Mine ");
  });
});

it.each([
  [
    "leaves out, which the service then holds no value of",
    "first",
    {},
    undefined,
  ],
  [
    "states as the row holds it, though the service holds another",
    "mine",
    { note: "mine" },
    "theirs, later",
  ],
])(
  "keeps a field only observed that an answer %s",
  async (_, mine, stated, later) => {
    const { held, row, run, item, change } = await service(false);
    held.policy = () => ({ fields: { note: "observe" } });
    harness.server.edit(row().id, { note: mine });
    await run();
    harness.server.edit(row().id, { title: "Mine" });
    held.answer = () => ({
      source_id: "a:1",
      properties: {
        title: (item.properties["title"] = "Mine"),
        vendor_id: "v1",
        ...stated,
      },
    });
    expect(await run()).toEqual([["title"]]);
    change("note", later);
    expect(await run()).toEqual([]);
    expect(row().properties["note"]).toBe(mine);
  },
);

it.each([
  ["leaves out", false, false],
  ["leaves out", true, true],
  ["keeps", false, true],
  ["keeps", true, false],
])(
  "sends the undo of a status that the answer to it %s (journaled: %s, mapped: %s)",
  async (how, journaled, mapped) => {
    const { held, row, run, item, change } = await service(journaled, mapped);
    held.answer = ({ changed, item: { properties } }) => {
      for (const field of changed) item.properties[field] = properties[field];
      const { status, ...others } = item.properties;
      expect(status).toBe(row().properties["status"]);
      return {
        source_id: "a:1",
        properties: others,
        ...(how === "keeps" && { keep: ["status"] }),
      };
    };
    harness.server.edit(row().id, { status: "done" });
    expect(await run()).toEqual([["status"]]);
    harness.server.edit(row().id, { status: "open" });
    change("title", "Theirs");
    expect(await run()).toEqual([["status"]]);
    expect(harness.problems()).toEqual({});
    expect(await run()).toEqual([]);
    expect(row().properties).toMatchObject({ title: "Theirs", status: "open" });
    expect(item.properties["status"]).toBe("open");
  },
);

describe("the answer to a change of tags alone", () => {
  const tagged = async () => {
    const one = await service(false);
    one.held.tagKind = { tags: true };
    let tags = ["a"];
    const entry = (): Entry => ({
      source_id: "a:1",
      ...structuredClone(one.item),
      tags: [...tags],
    });
    one.held.twoWayRead = (context) => context.upsert(statusType.id, [entry()]);
    await one.run();
    one.held.answer = ({ tags: changed }) => {
      tags = [...tags, ...(changed?.added ?? [])];
      one.change("note", "theirs");
      one.change("status", "done");
      return entry();
    };
    harness.server.setTags(one.row().id, ["a", "mine"]);
    return { ...one, entry };
  };
  const theirs = { note: "theirs", status: "done" };

  it("is written to the row, a status with it", async () => {
    const { row, run } = await tagged();
    await run();
    expect(row().properties).toMatchObject(theirs);
  });

  it("stands over a read from before it", async () => {
    const { held, row, run, entry } = await tagged();
    const before = entry();
    await run();
    held.twoWayRead = (context) => context.upsert(statusType.id, [before]);
    expect(await run()).toEqual([]);
    expect(row().properties).toMatchObject(theirs);
  });
});

it("a restore from the bin brings in what the service changed as it took the trash", async () => {
  const { held, row, run, change } = await service(false);
  const { id } = row();
  harness.server.trash(id);
  held.duringChange = () => {
    change("note", "theirs");
  };
  await run();
  held.duringChange = undefined;
  harness.server.restore(id);
  await run();
  await run();
  expect(row()).toMatchObject({
    state: "active",
    properties: { note: "theirs" },
  });
});

it.each([
  { later: "mine", said: "conflict-kept", sent: ["note"] },
  { later: "theirs", said: "conflict-lost", sent: [] },
])(
  "the later of two edits from just before a trash is on both sides after the restore, with a condition ($later)",
  async ({ later, said, sent }) => {
    const { row, run, change, item } = await service(false);
    const { id } = row();
    const mine = () => harness.server.edit(id, { note: "mine" });
    const theirs = () => {
      change("note", "theirs");
    };
    for (const edit of later === "mine" ? [theirs, mine] : [mine, theirs]) {
      edit();
      harness.server.advance(60_000);
    }
    harness.server.trash(id);
    expect(await run()).toEqual([[]]);
    harness.server.restore(id);
    expect(await run()).toEqual([sent]);
    expect(Object.keys(harness.problems())).toEqual([`${said}:${id}`]);
    expect([row().properties, item.properties]).toEqual([
      expect.objectContaining({ note: later, status: "open" }),
      expect.objectContaining({ note: later, status: "open" }),
    ]);
  },
);

it("a status set just before a trash is sent with the restore, over the service's close", async () => {
  const { held, row, run, item } = await service(false);
  const { id } = row();
  const { answer } = held;
  held.answer = (change) => {
    if (change.kind === "trashed") item.properties["status"] = "done";
    return answer?.(change);
  };
  harness.server.edit(id, { status: "doing" });
  harness.server.trash(id);
  await run();
  expect(item.properties["status"]).toBe("done");
  harness.server.restore(id);
  expect(await run()).toEqual([["status"]]);
  expect(harness.problems()).toEqual({});
  expect([row().properties["status"], item.properties["status"]]).toEqual([
    "doing",
    "doing",
  ]);
});

describe("a trash and then a restore, where the two sides were agreed to differ", () => {
  // A title of a person's from before the kind was carried back.
  const settled = async (revive = false) => {
    const { server } = harness;
    server.types.set(statusType.id, { ...statusType });
    const item = {
      title: "Theirs",
      note: "first",
      status: "open",
      vendor_id: "v1",
    } as Record<string, unknown>;
    let changed: string | undefined;
    const held = vendor();
    held.kindType = statusType;
    held.kindFields = [...testFields, "status"];
    held.revive = revive;
    held.carries = [];
    const entry = (): Entry => ({
      source_id: "a:1",
      properties: { ...item },
      ...(changed !== undefined && { changed_at: changed }),
    });
    held.twoWayRead = (context) => context.upsert(statusType.id, [entry()]);
    held.answer = ({ kind }) => {
      if (kind === "trashed")
        Object.assign(item, { status: "done", note: "as it took it" });
      if (kind === "restored") item["status"] = "open";
      return entry();
    };
    const run = async () => {
      expect(await harness.twoWay(held)).toBe(0);
    };
    await run();
    const { id } = server.row("a:1");
    server.edit(id, { title: "Mine" });
    held.carries = undefined;
    await run();
    await run();
    expect(server.row("a:1").properties["title"]).toBe("Mine");
    server.trash(id);
    await run();
    return {
      held,
      item,
      run,
      id,
      row: () => server.row("a:1"),
      touch: () => {
        changed = new Date(
          Date.parse(server.row("a:1").updated_at) + 1000,
        ).toISOString();
      },
    };
  };

  it("takes no value the service did not change for a new one", async () => {
    const { run, id, row } = await settled();
    harness.server.restore(id);
    await run();
    await run();
    expect(row().properties).toMatchObject({
      title: "Mine",
      note: "as it took it",
      status: "open",
    });
  });

  it("takes one that the service changes while the item is back", async () => {
    const { run, id, row, item, touch } = await settled();
    harness.server.restore(id);
    item["title"] = "Theirs, later";
    item["status"] = "doing";
    touch();
    await run();
    await run();
    expect(row().properties).toMatchObject({
      title: "Theirs, later",
      note: "as it took it",
      status: "doing",
    });
  });

  it("leaves both sides as they are where it was restored while the kind was off", async () => {
    const { held, run, id, row, item } = await settled();
    held.carries = [];
    await run();
    harness.server.restore(id);
    await run();
    held.carries = undefined;
    await run();
    const { note } = row().properties;
    expect(note).not.toBe(item["note"]);
    harness.server.edit(id, { link: "https://a.example/mine" });
    await run();
    await run();
    expect(row().properties["note"]).toBe(note);
  });

  it("takes a value the service then goes back to", async () => {
    const { held, run, id, row, item } = await settled();
    harness.server.restore(id);
    item["note"] = "later";
    held.answer = ({ kind }) => {
      if (kind === "restored") item["note"] = "first";
      return undefined;
    };
    await run();
    expect(row().properties["note"]).toBe("later");
    await run();
    expect(row().properties["note"]).toBe("first");
  });

  it("takes only what the service changed, its close with it, where that brings the item back", async () => {
    const { run, row, item } = await settled(true);
    item["note"] = "theirs";
    await run();
    expect(row()).toMatchObject({
      state: "active",
      properties: { title: "Mine", note: "theirs", status: "done" },
    });
  });
});

it("an edit sent again keeps the connections agreed since it was first sent", async () => {
  const { server } = harness;
  server.grants = {
    type_permissions: { "test.entry": "write" },
    edge_permissions: { "test.blocks": "write" },
  };
  const entry = (n: number, ...blocked: number[]): Entry => ({
    source_id: `a:${String(n)}`,
    properties: { title: `Entry ${String(n)}`, vendor_id: `v${String(n)}` },
    connections: {
      "test.blocks": blocked.map((one) => ({
        type: "test.entry",
        id: `v${String(one)}`,
      })),
    },
  });
  const held = vendor([entry(1, 2), entry(2), entry(3)]);
  held.connections = [
    {
      id: "test.blocks",
      cardinality: "many-to-many",
      from_type_constraints: ["test.entry"],
      to_type_constraints: ["test.entry"],
    },
  ];
  held.journaled = true;
  await harness.twoWay(held);
  const { id } = server.row("a:1");
  server.edit(id, { title: "Mine" });
  held.unreachable = new Set([id]);
  await harness.twoWay(held);
  held.entries = [entry(1, 3), entry(2), entry(3)];
  await harness.twoWay(held);
  held.unreachable = undefined;
  held.entries = [];
  held.changes.length = 0;
  await harness.twoWay(held);
  await harness.twoWay(held);
  expect(held.changes.map(({ connections }) => connections)).toEqual([
    undefined,
  ]);
  expect(
    server
      .targetsOf(id, "test.blocks")
      .map((one) => server.byId(one).source_id),
  ).toEqual(["a:3"]);
});
