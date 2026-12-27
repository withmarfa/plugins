import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mark, type Agreement } from "../src/agreement.js";
import type { Entry, TypeDefinition } from "../src/define.js";
import { SettingsRefused } from "../src/environment.js";
import { Declined, Refused, Unreachable } from "../src/rows.js";
import {
  Harness,
  linkedType,
  testFields,
  vendor,
  type Vendor,
} from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(() => harness.close());

type TwoWayContext = Parameters<NonNullable<Vendor["twoWayRead"]>>[0];

const agreements = "POST /connectors/connector-1/agreements";
const row = (key = "a:1") => harness.server.row(key);
const note = () => row().properties["note"];
const marks = () => harness.agreement(row().id);
const entry = (
  properties: Record<string, unknown>,
  changedAt?: string,
  key = "1",
): Entry => ({
  source_id: `a:${key}`,
  properties: { title: "One", vendor_id: `v${key}`, ...properties },
  ...(changedAt !== undefined && { changed_at: changedAt }),
});
// A second after the row last changed.
const later = () => new Date(Date.parse(row().updated_at) + 1000).toISOString();
const sent = (held: Vendor) =>
  held.changes.map(({ item, changed }) =>
    Object.fromEntries(
      [...changed].map((field) => [field, item.properties[field]]),
    ),
  );
const conflicts = () =>
  Object.keys(harness.problems()).filter((key) =>
    /^(conflict-|put-back|replaced|edit-left|seeded)/.test(key),
  );
const asked = (method: string, path: RegExp, since = 0) =>
  harness.server.requests
    .slice(since)
    .filter((one) => one.method === method && path.test(one.path));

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

// The kind's settings where it holds a status, mapped onto another type or not.
function withStatus(mapped = false) {
  const { server } = harness;
  server.types.set(statusType.id, { ...statusType });
  if (mapped) {
    const id = "common.ticket.task";
    const { link_field, ...task } = { ...statusType, id };
    expect(link_field).toBe("vendor_id");
    server.types.set(id, task);
    server.mapping.kinds["entry"] = {
      enabled: true,
      target_type: id,
      fields: { title: { from: "title" }, status: { from: "status" } },
    };
  }
  return { kindType: statusType, kindFields: [...testFields, "status"] };
}

async function run(held: Vendor): Promise<Record<string, unknown>[]> {
  held.changes = [];
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  return sent(held);
}

async function cutOff(...given: Parameters<Harness["cutOff"]>): Promise<void> {
  expect(await harness.cutOff(...given)).not.toBe(0);
}

const saves = ({ method, path }: { method: string; path: string }) =>
  `${method} ${path}` === agreements;
// From the request after the save of an agreement that holds this.
const afterSaved = (what: string) => {
  let saved = false;
  return (one: { method: string; path: string; body: unknown }) => {
    const after = saved;
    saved ||= saves(one) && JSON.stringify(one.body).includes(what);
    return after;
  };
};
const patches = ({ method, path }: { method: string; path: string }) =>
  method === "PATCH" && path.startsWith("/items/");

describe("after a run that wrote the service's change and was cut off", () => {
  async function wrote(
    before: Record<string, unknown> = { note: "first" },
    after: Record<string, unknown> = { note: "second" },
    more: Partial<Vendor> = {},
  ): Promise<Vendor> {
    const held = Object.assign(vendor([entry(before)]), more);
    await run(held);
    held.entries = [entry(after)];
    const { version } = row();
    await cutOff(held, (one) => saves(one) && row().version > version);
    expect(row().properties).toMatchObject(after);
    return held;
  }

  it.each([
    ["with no time of change", false],
    ["from before the write", true],
  ])(
    "takes the service's next change %s, and sends nothing",
    async (_, timed) => {
      const held = await wrote();
      const before = new Date(
        Date.parse(row().updated_at) - 60_000,
      ).toISOString();
      held.entries = [entry({ note: "third" }, timed ? before : undefined)];
      expect(await run(held)).toEqual([]);
      expect(note()).toBe("third");
      expect(conflicts()).toEqual([]);
    },
  );

  it("takes the value from before, where the service went back to it", async () => {
    const held = await wrote();
    held.entries = [entry({ note: "first" })];
    expect(await run(held)).toEqual([]);
    expect(note()).toBe("first");
  });

  it("sends a person's later edit of the same field", async () => {
    const held = await wrote();
    harness.server.edit(row().id, { note: "mine" });
    expect(await run(held)).toEqual([{ note: "mine" }]);
    expect(conflicts()).toEqual([]);
  });

  it("settles a person's later edit of the same field as a conflict", async () => {
    const held = await wrote();
    harness.server.edit(row().id, { note: "mine" });
    held.entries = [entry({ note: "third" }, later())];
    expect(await run(held)).toEqual([]);
    expect(note()).toBe("third");
    expect(conflicts()).toEqual([`conflict-lost:${row().id}`]);
  });

  it("sends the value from before, where a person put it back", async () => {
    const held = await wrote();
    harness.server.edit(row().id, { note: "first" });
    expect(await run(held)).toEqual([{ note: "first" }]);
  });

  it("sends only what a person edited, before it or since", async () => {
    const held = vendor([entry({ note: "first" })]);
    await run(held);
    harness.server.edit(row().id, { title: "Mine" });
    held.entries = [entry({ note: "second" })];
    await cutOff(held, (one) => saves(one) && note() === "second");
    harness.server.edit(row().id, { link: "https://a.example/mine" });
    held.entries = [entry({ note: "third" })];
    expect(await run(held)).toEqual([
      { title: "Mine", link: "https://a.example/mine" },
    ]);
    expect(row().properties).toMatchObject({ title: "Mine", note: "third" });
    expect(conflicts()).toEqual([]);
  });

  it("takes the service's next change to a status", async () => {
    harness.server.types.set(statusType.id, { ...statusType });
    const held = await wrote(
      { status: "open" },
      { status: "doing" },
      { kindType: statusType, kindFields: [...testFields, "status"] },
    );
    held.entries = [entry({ status: "done" })];
    expect(await run(held)).toEqual([]);
    expect(row().properties["status"]).toBe("done");
    expect(conflicts()).toEqual([]);
  });

  it("takes the service's next change to a field that is only observed", async () => {
    const held = await wrote(undefined, undefined, {
      policy: () => ({ fields: { note: "observe" } }),
    });
    held.entries = [entry({ note: "third" })];
    await run(held);
    expect(note()).toBe("third");
  });

  it("puts no read-only field back", async () => {
    const held = await wrote(undefined, undefined, { readOnly: ["note"] });
    held.entries = [];
    await run(held);
    expect(note()).toBe("second");
    expect(conflicts()).toEqual([]);
  });

  // As a kind that has just started to be carried leaves a row.
  it("holds for a row whose agreement names no link", async () => {
    const held = vendor([entry({ note: "first" })]);
    await run(held);
    const unlinked = () => {
      const { link, ...rest } = marks() ?? {};
      expect(link).toBe("v1");
      harness.server.agreements.set(row().id, {
        ...harness.server.agreements.get(row().id),
        record: rest,
      } as never);
    };
    unlinked();
    held.entries = [entry({ note: "second" })];
    await cutOff(held, (one) => saves(one) && note() === "second");
    expect(marks()?.["link"]).toBeUndefined();
    held.entries = [entry({ note: "third" })];
    expect(await run(held)).toEqual([]);
    expect(note()).toBe("third");
    expect(conflicts()).toEqual([]);
  });

  it("holds for a row whose create got no answer", async () => {
    const { id } = harness.server.insert(
      undefined,
      { title: "One", note: "first" },
      linkedType.id,
      "person",
    );
    const held = vendor();
    held.vendorIdFor = () => "v1";
    held.answer = () => {
      throw new Unreachable("no answer");
    };
    await run(held);
    const now = () => harness.server.byId(id).properties["note"];
    const at = new Date(Date.parse("2027-01-01")).toISOString();
    held.vendorIdFor = undefined;
    held.answer = undefined;
    held.entries = [entry({ note: "second" }, at)];
    await cutOff(held, (one) => saves(one) && now() === "second");
    held.entries = [entry({ note: "third" })];
    expect(await run(held)).toEqual([]);
    expect(now()).toBe("third");
    expect(conflicts()).toEqual([]);
  });

  it.each([
    ["holds it still", undefined, []],
    ["was edited since", { note: "mine" }, [{ note: "mine" }]],
  ])(
    "goes by the row alone where the log is lost and the row %s",
    async (_, edit, sends) => {
      const held = await wrote();
      if (edit !== undefined) harness.server.edit(row().id, edit);
      else held.entries = [entry({ note: "third" })];
      harness.server.tooOld = true;
      expect(await run(held)).toEqual(sends);
      expect(note()).toBe(edit?.note ?? "third");
    },
  );

  it("agrees on it before a new mapping reads the field from another place", async () => {
    harness.server.mapping.kinds["entry"] = { enabled: true };
    const held = await wrote();
    const { mapping } = harness.server;
    mapping.version += 1;
    mapping.kinds["entry"] = {
      enabled: true,
      target_type: linkedType.id,
      fields: {
        title: { from: "title" },
        vendor_id: { from: "vendor_id" },
        link: { from: "link" },
        toString: { from: "note" },
      },
    };
    harness.server.saveMapping();
    held.entries = [entry({ note: "third" })];
    expect(await run(held)).toEqual([]);
    expect(conflicts()).toEqual([]);
  });

  it("sends nothing edited over it before its kind began to be carried anew", async () => {
    const held = await wrote();
    harness.server.edit(row().id, { note: "mine" });
    held.carriesFrom = "a later version";
    expect(await run(held)).toEqual([]);
  });

  it("agrees on it before its kind begins to be carried anew", async () => {
    const held = await wrote();
    held.carriesFrom = "a later version";
    held.entries = [entry({ note: "first" })];
    expect(await run(held)).toEqual([]);
    expect(note()).toBe("first");
  });
});

describe("a run cut off between saving what it is about to write and the write", () => {
  it("leaves the next run to write it, or a later value", async () => {
    const held = vendor([entry({ note: "first" })]);
    await run(held);
    held.entries = [entry({ note: "second" })];
    await cutOff(held, patches);
    expect(note()).toBe("first");
    expect(marks()?.["writing"]).toBeDefined();
    held.entries = [entry({ note: "third" })];
    expect(await run(held)).toEqual([]);
    expect(note()).toBe("third");
    expect(marks()?.["writing"]).toBeUndefined();
  });

  it("keeps what an entry that moved the link had the row keep", async () => {
    const held = vendor([entry({ note: "first" })]);
    held.policy = (_, given) =>
      given?.movedFrom === undefined ? {} : { adopt: ["note"] };
    await run(held);
    const moved = () => row().properties["vendor_id"] === "v2";
    held.twoWayRead = (context) =>
      context.upsert("test.entry", [
        {
          ...entry({ title: "Two", vendor_id: "v2" }),
          ...(!moved() && { movedFrom: "v1" }),
        },
      ]);
    await cutOff(held, (one) => saves(one) && moved());
    expect(await run(held)).toEqual([]);
    expect(moved()).toBe(true);
    expect(note()).toBe("first");
  });

  it("saves nothing of a field that the entry keeps", async () => {
    const held = vendor([entry({ note: "first" })]);
    await run(held);
    harness.server.edit(row().id, { note: "mine" });
    held.entries = [{ ...entry({ title: "Two" }), keep: ["note"] }];
    await cutOff(held, patches);
    expect(marks()?.["writing"]).toMatchObject({
      marks: { title: expect.any(String) as string },
    });
    expect(marks()?.["writing"]).not.toHaveProperty(["marks", "note"]);
    expect(await run(held)).toEqual([{ note: "mine" }]);
  });

  it.each([
    [
      "wrote it",
      (one: Parameters<typeof saves>[0]) => saves(one) && note() === "second",
      ["conflict-lost"],
    ],
    ["was to write it", patches, []],
  ])(
    "says what the service's change replaced where the run %s",
    async (_, from, says) => {
      const held = vendor([entry({ note: "first" })]);
      await run(held);
      harness.server.edit(row().id, { note: "mine" });
      held.entries = [entry({ note: "second" }, later())];
      await cutOff(held, from);
      held.entries = [];
      await run(held);
      expect(conflicts()).toEqual(says.map((one) => `${one}:${row().id}`));
      await run(held);
      expect(conflicts()).toEqual([]);
    },
  );

  it.each([
    [
      "wrote it",
      {},
      (one: Parameters<typeof saves>[0]) =>
        saves(one) && row().properties["status"] === "done",
      ["conflict-lost"],
    ],
    ["was to write it", { title: "Two" }, patches, []],
  ])(
    "says what status the service's change replaced where the run %s",
    async (_, beside, from, says) => {
      const held = Object.assign(
        vendor([entry({ status: "open" })]),
        withStatus(),
      );
      await run(held);
      harness.server.edit(row().id, { status: "doing" });
      held.entries = [entry({ ...beside, status: "done" }, later())];
      await cutOff(held, from);
      held.entries = [];
      await run(held);
      expect(conflicts()).toEqual(says.map((one) => `${one}:${row().id}`));
      await run(held);
      expect(conflicts()).toEqual([]);
    },
  );

  it("leaves nothing to go by once a run has read the log", async () => {
    const held = vendor([entry({ note: "first" })]);
    await run(held);
    held.entries = [entry({ note: "second" })];
    await cutOff(held, patches);
    held.entries = [];
    await run(held);
    expect(marks()?.["writing"]).toBeUndefined();
  });

  it("agrees on a value that a person then wrote as well", async () => {
    const held = vendor([entry({ note: "first" })]);
    await run(held);
    held.entries = [entry({ note: "second" })];
    await cutOff(held, patches);
    harness.server.edit(row().id, { note: "second" });
    held.entries = [entry({ note: "third" })];
    expect(await run(held)).toEqual([]);
    expect(note()).toBe("third");
    expect(conflicts()).toEqual([]);
  });

  it.each([
    ["on to another", true, "done", [{ status: "done" }], "done"],
    ["and back", true, "open", [], "doing"],
    ["on to another, unmapped", false, "done", [{ status: "done" }], "done"],
    ["and back, unmapped", false, "open", [], "doing"],
  ])(
    "tells a status it never wrote from one a person set to it, %s",
    async (_, mapped, next, goes, shown) => {
      const held = Object.assign(
        vendor([entry({ status: "open" })]),
        withStatus(mapped),
      );
      await run(held);
      held.entries = [entry({ status: "doing" })];
      await cutOff(held, patches);
      harness.server.edit(row().id, { status: "doing" });
      harness.server.edit(row().id, { status: next });
      expect(await run(held)).toEqual(goes);
      expect(row().properties["status"]).toBe(shown);
    },
  );

  it("takes no value the item held before for the write", async () => {
    const held = vendor([entry({ note: "first" })]);
    await run(held);
    harness.server.edit(row().id, { note: "second" });
    harness.server.edit(row().id, { note: "mine" });
    held.entries = [entry({ note: "second" }, later())];
    await cutOff(held, patches);
    expect(note()).toBe("mine");
    expect(await run(held)).toEqual([]);
    expect(note()).toBe("second");
    expect(conflicts()).toEqual([`conflict-lost:${row().id}`]);
  });
});

describe("saving what is about to be written", () => {
  const keys = Array.from({ length: 150 }, (_, at) => String(at + 1));
  const all = (properties: Record<string, unknown>) =>
    keys.map((key) => entry(properties, undefined, key));

  it("takes one request for all the rows, and a cut-off none for each", async () => {
    harness.server.types.set(statusType.id, { ...statusType });
    const held = vendor(all({ note: "first", status: "open" }));
    held.kindType = statusType;
    held.kindFields = [...testFields, "status"];
    await run(held);
    await run(held);
    let since = harness.server.requests.length;
    await run(held);
    const quiet = asked("POST", /agreements$/, since).length;
    held.entries = all({ note: "second", status: "doing" });
    since = harness.server.requests.length;
    await run(held);
    expect(asked("POST", /agreements$/, since)).toHaveLength(quiet + 1);
    held.entries = all({ note: "third", status: "done" });
    await cutOff(
      held,
      (one) => patches(one) && row("a:75").properties["note"] === "third",
    );
    held.entries = all({ note: "fourth", status: "open" });
    since = harness.server.requests.length;
    expect(await run(held)).toEqual([]);
    expect(asked("GET", /^\/items\//, since)).toEqual([]);
    expect(row("a:7").properties).toMatchObject({
      note: "fourth",
      status: "open",
    });
    expect(conflicts()).toEqual([]);
  });

  it("writes nothing where the save fails", async () => {
    const held = vendor([entry({ note: "first" })]);
    await run(held);
    held.entries = [entry({ note: "second" })];
    const since = harness.server.requests.length;
    await cutOff(held, saves);
    expect(asked("PATCH", /./, since)).toEqual([]);
    expect(note()).toBe("first");
  });

  it.each<[string, (held: Vendor) => void]>([
    ["entries", (held) => (held.entries = all({ note: "second" }))],
    [
      "derived values",
      (held) => {
        const values = { link: "https://a.example/1" };
        held.derive = { keys: keys.map((key) => `v${key}`), values };
      },
    ],
    [
      "answers",
      (held) => {
        for (const key of keys)
          harness.server.edit(row(`a:${key}`).id, { title: "Mine" });
        held.answer = ({ item }) => ({
          source_id: item.source_id ?? "",
          properties: { ...item.properties, note: "second" },
        });
      },
    ],
  ])(
    "writes the other %s where a row was purged meanwhile",
    async (_, change) => {
      const held = vendor(all({ note: "first" }));
      held.derived = ["link"];
      held.readOnly = ["link"];
      await run(held);
      change(held);
      harness.server.beforeAnswer = (request) => {
        if (!JSON.stringify(request.body ?? "").includes('"writing"')) return;
        harness.server.beforeAnswer = undefined;
        harness.server.purge("a:3");
      };
      const since = harness.server.requests.length;
      await run(held);
      expect(asked("PATCH", /./, since)).toHaveLength(149);
    },
  );

  it("writes a row whose agreement has no room to say so", async () => {
    const names = Array.from({ length: 200 }, (_, at) => `field_${String(at)}`);
    const wide: TypeDefinition = {
      ...linkedType,
      fields: {
        ...linkedType.fields,
        ...Object.fromEntries(
          names.map((name) => [name, { type: "string" as const }]),
        ),
      },
    };
    harness.server.types.set(wide.id, { ...wide });
    const held = vendor();
    held.kindType = wide;
    held.kindFields = [...testFields, ...names];
    const filled = (value: string) =>
      entry(Object.fromEntries(names.map((name) => [name, value])));
    held.entries = [filled("first")];
    await run(held);
    held.entries = [filled("second")];
    await run(held);
    expect(row().properties["field_199"]).toBe("second");
    harness.server.edit(row().id, { field_3: "mine" });
    expect(await run(held)).toEqual([{ field_3: "mine" }]);
  });

  it.each<[string, Partial<Vendor>, (held: Vendor) => void]>([
    [
      "an entry",
      {},
      (held) => {
        held.entries = [entry({ note: "second" })];
      },
    ],
    [
      "a derived value",
      { derived: ["link"], readOnly: ["link"] },
      (held) => {
        const values = { link: "https://a.example/1" };
        held.derive = { keys: ["v1"], values };
      },
    ],
    [
      "an answer that met an edit",
      { policy: () => ({ owned: true }) },
      (held) => {
        harness.server.edit(row().id, { title: "Mine" });
        held.answer = () => entry({ title: "Mine", note: "second" });
        harness.server.beforeAnswer = (request) => {
          if (!patches(request)) return;
          harness.server.beforeAnswer = undefined;
          harness.server.edit(row().id, { link: "https://a.example/mine" });
        };
      },
    ],
    [
      "a decline",
      {},
      (held) => {
        harness.server.edit(row().id, { note: "mine" });
        const before = new Date(Date.parse(row().updated_at) - 1000);
        held.entries = [entry({ note: "second" }, before.toISOString())];
        held.declined = new Set([row().id]);
      },
    ],
  ])("leaves nothing of %s once it is written", async (_, more, change) => {
    const held = Object.assign(vendor([entry({ note: "first" })]), more);
    await run(held);
    const { version } = row();
    change(held);
    await run(held);
    expect(row().version).toBeGreaterThan(version);
    if (held.derive === undefined) expect(note()).toBe("second");
    expect(marks()?.["writing"]).toBeUndefined();
  });

  it("writes the last of two entries that name one row", async () => {
    const held = vendor([entry({ note: "first" })]);
    await run(held);
    const twice = (one: string, other: string) => [
      { ...entry({ note: one }), source_id: "b:1" },
      entry({ note: other }),
    ];
    for (const [one, other] of [
      ["second", "third"],
      ["fourth", "third"],
    ] as const) {
      held.entries = twice(one, other);
      expect(await run(held)).toEqual([]);
      expect(note()).toBe(other);
      held.entries = [];
      expect(await run(held)).toEqual([]);
    }
  });
});

describe("another write that a run was cut off after", () => {
  it("puts no derived value back", async () => {
    const held = vendor([entry({ note: "first" }), entry({}, undefined, "2")]);
    held.derived = ["link"];
    held.readOnly = ["link"];
    await run(held);
    const link = "https://a.example/1";
    held.derive = { keys: ["v1", "v2"], values: { link } };
    const since = harness.server.requests.length;
    await cutOff(
      held,
      (one) => saves(one) && row("a:2").properties["link"] === link,
    );
    expect(asked("POST", /agreements$/, since)).toHaveLength(3);
    delete held.derive;
    held.entries = [];
    await run(held);
    expect(row().properties["link"]).toBe(link);
    expect(conflicts()).toEqual([]);
  });

  it("sends back nothing that an answer brought in", async () => {
    const held = vendor([entry({ note: "first" }), entry({}, undefined, "2")]);
    await run(held);
    harness.server.edit(row().id, { title: "Mine" });
    harness.server.edit(row("a:2").id, { title: "Mine" });
    held.answer = ({ item }) => ({
      source_id: item.source_id ?? "",
      properties: { ...item.properties, note: "second" },
    });
    await cutOff(
      held,
      (one) => saves(one) && row("a:2").properties["note"] === "second",
    );
    held.answer = undefined;
    held.entries = [
      entry({ title: "Mine", note: "third" }),
      entry({ title: "Mine", note: "third" }, undefined, "2"),
    ];
    expect(await run(held)).toEqual([]);
    expect(note()).toBe("third");
    expect(conflicts()).toEqual([]);
  });

  it("puts no derived value back that it wrote once the row met its condition", async () => {
    const held = vendor([entry({ note: "first" })]);
    held.derived = ["link"];
    held.readOnly = ["link"];
    await run(held);
    const link = "https://a.example/1";
    held.derive = { keys: ["v1"], values: { link }, when: { note: "mine" } };
    held.beforeDerive = () => harness.server.edit(row().id, { note: "mine" });
    await cutOff(
      held,
      (one) => saves(one) && row().properties["link"] === link,
    );
    delete held.derive;
    held.entries = [];
    await run(held);
    expect(row().properties["link"]).toBe(link);
    expect(conflicts()).toEqual([]);
  });

  it.each([
    [
      "an entry's",
      (held: Vendor) => (held.entries = [entry({ status: "doing" })]),
    ],
    [
      "an answer's",
      (held: Vendor) => {
        harness.server.edit(row().id, { note: "mine" });
        held.answer = () => entry({ note: "mine", status: "doing" });
      },
    ],
  ])(
    "sends only a person's status set over %s, though the row changed as it was written",
    async (_, change) => {
      const held = Object.assign(
        vendor([entry({ status: "open" })]),
        withStatus(),
      );
      await run(held);
      change(held);
      let edited = false;
      await cutOff(held, (one) => {
        if (patches(one) && !edited) {
          edited = true;
          harness.server.edit(row().id, { title: "Mine" });
        }
        return saves(one) && row().properties["status"] === "doing";
      });
      harness.server.edit(row().id, { status: "done" });
      held.entries = [entry({ status: "doing" })];
      held.answer = undefined;
      const sends = await run(held);
      expect(sends.at(-1)).toMatchObject({ status: "done", title: "Mine" });
      expect(conflicts()).toEqual([]);
    },
  );

  it("sends back nothing that a decline put on the row", async () => {
    const held = vendor([entry({ note: "first" })]);
    await run(held);
    harness.server.edit(row().id, { note: "mine" });
    const before = new Date(Date.parse(row().updated_at) - 1000).toISOString();
    held.entries = [entry({ note: "second" }, before)];
    held.declined = new Set([row().id]);
    await cutOff(held, (one) => saves(one) && note() === "second");
    held.declined = undefined;
    held.entries = [entry({ note: "third" })];
    expect(await run(held)).toEqual([]);
    expect(note()).toBe("third");
    // The one from before the decline, which no run has said.
    expect(conflicts()).toEqual([`conflict-kept:${row().id}`]);
  });

  it.each(["preserve", "hold", undefined] as const)(
    "takes the service's next change to a row it made and then wrote, where the kind is to %s",
    async (firstAgreement) => {
      const held = vendor();
      if (firstAgreement !== undefined)
        held.policy = () => ({ firstAgreement });
      await run(held);
      held.entries = [entry({ note: "first" })];
      await cutOff(held, (one) => saves(one) && harness.server.rows.length > 0);
      held.entries = [entry({ note: "second" })];
      await cutOff(held, (one) => saves(one) && note() === "second");
      held.entries = [entry({ note: "third" })];
      expect(await run(held)).toEqual([]);
      expect(note()).toBe("third");
      expect(conflicts()).toEqual([]);
    },
  );
});

it.each([false, true])(
  "takes the service's next status of a row it made, mapped %s, and sends a person's",
  async (mapped) => {
    const held = Object.assign(
      vendor([entry({ status: "open" })]),
      withStatus(mapped),
    );
    await cutOff(held, (one) => saves(one) && harness.server.rows.length > 0);
    held.entries = [entry({ status: "done" })];
    expect(await run(held)).toEqual([]);
    expect(row().properties["status"]).toBe("done");
    harness.server.edit(row().id, { status: "doing" });
    expect(await run(held)).toEqual([{ status: "doing" }]);
    expect(conflicts()).toEqual([]);
  },
);

it("sends no status that nobody set once a kind is mapped back, where the service changed one that got no answer to another that reads alike", async () => {
  const waiting = { value: "waiting", group: "in_progress" } as const;
  const own: TypeDefinition = {
    ...statusType,
    fields: {
      ...statusType.fields,
      status: {
        type: "status",
        status_values: [
          ...(statusType.fields["status"]?.status_values ?? []),
          waiting,
        ],
      },
    },
  };
  const held = Object.assign(vendor([entry({ status: "open" })]), {
    ...withStatus(true),
    kindType: own,
  });
  harness.server.types.set(own.id, own);
  await run(held);
  harness.server.edit(row().id, { status: "doing" });
  held.answer = () => {
    throw new Unreachable("no answer");
  };
  await run(held);
  held.answer = undefined;
  held.entries = [entry({ status: "waiting" })];
  expect(await run(held)).toEqual([]);
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds["entry"] = { enabled: true, target_type: own.id };
  mapping.rewrites = [
    {
      number: 1,
      version: mapping.version,
      kinds: ["entry"],
      requested_at: "2026-11-22T00:00:00.000Z",
    },
  ];
  expect(await run(held)).toEqual([]);
});

it("keeps what Marfa holds in a row of the connector's source that another made", async () => {
  const held = vendor();
  held.policy = () => ({ firstAgreement: "preserve" });
  await run(held);
  harness.server.insert(
    "a:1",
    { title: "One", note: "mine", vendor_id: "v1" },
    linkedType.id,
    "test",
  );
  held.entries = [entry({ note: "theirs" })];
  expect(await run(held)).toEqual([{ note: "mine" }]);
  expect(note()).toBe("mine");
});

it("saves an agreed link with its own mark on the service's side, before a row is made, written or sent", async () => {
  const held = vendor([entry({ note: "first" })]);
  held.vendorIdFor = () => "v2";
  const saved = () =>
    harness.server.requests.flatMap(({ method, path, body }) =>
      `${method} ${path}` === agreements
        ? (body as { set: { record: Agreement }[] }).set
        : [],
    );
  await cutOff(held, saves);
  harness.server.insert(undefined, { title: "Two" }, linkedType.id, "person");
  await run(held);
  held.vendorIdFor = undefined;
  held.entries = [entry({ note: "second" })];
  harness.server.edit(row().id, { title: "Mine" });
  await run(held);
  const linked = saved().filter(({ record }) => record.link !== undefined);
  for (const key of ["writing", "sent"] as const)
    expect(linked.some(({ record }) => record[key] !== undefined)).toBe(true);
  expect(linked.map(({ record }) => record.vendor["vendor_id"])).toEqual(
    linked.map(({ record }) => mark(record.link)),
  );
});

describe("an edit whose answer was lost", () => {
  // The service, which takes each edit it is sent.
  function service(more: Partial<Vendor> = {}) {
    const item = { note: "first", title: "One" } as Record<string, unknown>;
    let changed: string | undefined;
    const held = Object.assign(vendor(), more);
    held.twoWayRead = (context) =>
      context.upsert("test.entry", [entry(item, changed)]);
    const taken = (change: Vendor["changes"][number]) => {
      for (const field of change.changed)
        item[field] = change.item.properties[field];
      if (timed) changed = later();
    };
    let timed = false;
    let lost = false;
    held.answer = (change) => {
      taken(change);
      if (lost) throw new Unreachable("no answer");
      return undefined;
    };
    return {
      held,
      item,
      time: () => (timed = true),
      lose: () => (lost = true),
      find: () => (lost = false),
    };
  }

  // Every read from here says nothing of the note.
  const keepsNote = (held: Vendor) => {
    held.twoWayRead = (context) =>
      context.upsert("test.entry", [{ ...entry({}), keep: ["note"] }]);
  };

  const ways = [
    ["sent directly", {}],
    ["journaled", { journaled: true }],
  ] as const;

  describe.each(ways)("and was %s", (_, more) => {
    it.each([
      ["another edit", "later"],
      ["an undo", "first"],
    ])("gives way to %s", async (_what, next) => {
      const { held, item, lose, find, time } = service(more);
      await run(held);
      harness.server.edit(row().id, { note: "sent" });
      lose();
      time();
      await run(held);
      expect(item["note"]).toBe("sent");
      harness.server.edit(row().id, { note: next });
      // Read while it is still not answered.
      held.unreachable = new Set([row().id]);
      await run(held);
      expect(note()).toBe(next);
      expect(conflicts()).toEqual([]);
      held.unreachable = undefined;
      find();
      await run(held);
      await run(held);
      expect([item["note"], note()]).toEqual([next, next]);
      expect(conflicts()).toEqual([]);
    });
  });

  it("gives way to another edit where a retry of it landed after a read that did not show it", async () => {
    const { held, item, lose, find } = service({ journaled: true });
    await run(held);
    const { id } = row();
    harness.server.edit(id, { note: "sent" });
    held.unreachable = new Set([id]);
    await run(held);
    harness.server.edit(id, { note: "later" });
    await run(held);
    expect(item["note"]).toBe("first");
    held.unreachable = undefined;
    lose();
    await run(held);
    expect(item["note"]).toBe("sent");
    expect(conflicts()).toEqual([]);
    find();
    await run(held);
    await run(held);
    expect([item["note"], note()]).toEqual(["later", "later"]);
  });

  it.each([
    ["another edit", "later"],
    ["an undo", "first"],
  ])(
    "gives way to %s where the run ended before it could save",
    async (_, next) => {
      const { held, item } = service();
      await run(held);
      harness.server.edit(row().id, { note: "sent" });
      await cutOff(held, () => item["note"] === "sent");
      harness.server.edit(row().id, { note: next });
      expect(await run(held)).toEqual([{ note: next }]);
      expect(item["note"]).toBe(next);
      expect(conflicts()).toEqual([]);
    },
  );

  describe("and that no entry since has stated", () => {
    // The person undid it, and only the last run reads what the service holds.
    const undone = async (
      before: Entry[],
      between: NonNullable<Vendor["twoWayRead"]>,
      kind: Partial<Vendor> = {},
    ) => {
      const { held, item, lose, find } = service(kind);
      const { twoWayRead } = held;
      const reads = (entries: Entry[]) => {
        held.twoWayRead = (context) => context.upsert("test.entry", entries);
      };
      await run(held);
      reads(before);
      harness.server.beforeAnswer = ({ method, path, body }) => {
        const said = (body as Partial<Entry> | undefined)?.properties;
        if (method === "PATCH" && said?.["title"] === "Refused")
          harness.server.refuseNext(`PATCH ${path}`, 400, "invalid_properties");
      };
      await run(held);
      reads([]);
      harness.server.edit(row().id, { note: "sent" });
      lose();
      await run(held);
      expect(item["note"]).toBe("sent");
      find();
      harness.server.edit(row().id, { note: "first" });
      harness.server.beforeAnswer = undefined;
      held.twoWayRead = between;
      expect(await run(held)).toEqual([]);
      held.twoWayRead = (context) => twoWayRead?.(context) ?? Promise.resolve();
      expect(await run(held)).toEqual([{ note: "first" }]);
      expect([item["note"], note()]).toEqual(["first", "first"]);
    };

    it("gives way to an undo where they keep the field", () =>
      undone([], (context) =>
        context.upsert("test.entry", [{ ...entry({}), keep: ["note"] }]),
      ));

    it("gives way to an undo where the run left the row unread, on a kind whose edits it still sends", () =>
      undone(
        [],
        (context) => {
          context.unread("test.entry", () => true);
          return Promise.resolve();
        },
        { comparesBeforeWrite: true },
      ));

    it("gives way to an undo where one from before it was written again", () =>
      undone([entry({ title: "Refused", note: "first" })], (context) => {
        context.unread("test.entry", ["v1"]);
        return Promise.resolve();
      }));

    it("is sent again where it cleared a field that they keep", async () => {
      const { held, item } = service();
      await run(held);
      harness.server.edit(row().id, { note: null });
      held.unreachable = new Set([row().id]);
      await run(held);
      expect(item["note"]).toBe("first");
      held.unreachable = undefined;
      keepsNote(held);
      expect(await run(held)).toEqual([{ note: undefined }]);
      expect(item["note"]).toBeUndefined();
    });

    it("is not taken for the answer to a change of another field", async () => {
      const { held } = service();
      await run(held);
      harness.server.edit(row().id, { note: null });
      held.unreachable = new Set([row().id]);
      await run(held);
      held.unreachable = undefined;
      held.twoWayRead = () => Promise.resolve();
      harness.server.edit(row().id, { note: "first", title: "Mine" });
      held.answer = () => ({
        source_id: "a:1",
        properties: { title: "Mine", vendor_id: "v1" },
      });
      expect(await run(held)).toEqual([{ title: "Mine" }]);
      expect(await run(held)).toEqual([]);
    });
  });

  describe.each<[string, () => Error]>([
    ["refused", () => new Refused("no")],
    ["declined", () => new Declined("not now", { leave: true })],
    [
      "held back by the connector",
      () =>
        new Unreachable("not yet", {
          retryAt: "2026-01-01T00:00:00.000Z",
          requestNotApplied: true,
        }),
    ],
  ])("is told from one that was %s", (_, error) => {
    const refused = async (before?: string) => {
      const one = service();
      const { held, lose, find } = one;
      await run(held);
      if (before !== undefined) {
        harness.server.edit(row().id, { note: before });
        lose();
        await run(held);
        find();
        keepsNote(held);
      }
      const { answer } = held;
      harness.server.edit(row().id, { note: "sent" });
      held.answer = () => {
        throw error();
      };
      await run(held);
      held.answer = answer;
      return one;
    };

    it("and what the service's user then sets is the service's change", async () => {
      const { held, item } = await refused();
      expect(marks()?.["sent"]).toBeUndefined();
      harness.server.edit(row().id, { note: "mine" });
      item["note"] = "sent";
      await run(held);
      expect(conflicts()).toEqual([`conflict-kept:${row().id}`]);
    });

    it("and one sent before it can still have been taken", async () => {
      await refused("before");
      expect(marks()?.["sent"]).toEqual({ note: [mark("before")] });
    });
  });

  it("is no change of the service's to the check before the next write", async () => {
    const { held, item, lose, find } = service();
    await run(held);
    harness.server.edit(row().id, { note: "sent" });
    lose();
    await run(held);
    find();
    keepsNote(held);
    held.now = () => entry(item, later());
    harness.server.edit(row().id, { note: "mine" });
    expect(await run(held)).toEqual([{ note: "mine" }]);
    expect(item["note"]).toBe("mine");
    expect(conflicts()).toEqual([]);
  });

  describe("is told from one that the check before the write held", () => {
    it("where the service changed the item again before the rest was sent", async () => {
      const { held, item, lose, find } = service();
      await run(held);
      harness.server.edit(row().id, { note: "before" });
      lose();
      await run(held);
      find();
      keepsNote(held);
      harness.server.edit(row().id, { note: "sent" });
      let looks = 0;
      held.now = () => {
        looks += 1;
        item["note"] = `look ${String(looks)}`;
        return entry(item);
      };
      await run(held);
      expect(looks).toBe(2);
      expect(item["note"]).toBe("look 2");
      expect(marks()?.["sent"]).toBeUndefined();
    });

    it("but where what is left goes without an answer, that can have been taken", async () => {
      const { held, item, lose } = service();
      await run(held);
      held.twoWayRead = () => Promise.resolve();
      harness.server.edit(row().id, { note: "sent", title: "Mine" });
      Object.assign(item, { note: "theirs" });
      held.now = () => entry(item, later());
      lose();
      expect(await run(held)).toEqual([
        { note: "sent", title: "Mine" },
        { title: "Mine" },
      ]);
      expect(marks()?.["sent"]).toEqual({ title: [mark("Mine")] });
    });

    it("and a row purged meanwhile is asked for nothing", async () => {
      const { held, item } = service();
      await run(held);
      held.twoWayRead = () => Promise.resolve();
      harness.server.edit(row().id, { note: "sent" });
      item["note"] = "theirs";
      const now = entry(item, later());
      held.now = () => {
        harness.server.purge("a:1");
        return now;
      };
      const since = harness.server.requests.length;
      expect(await run(held)).toHaveLength(1);
      expect(asked("PATCH", /^\/items\//, since)).toEqual([]);
    });

    it("in a run cut off once the service's value was written", async () => {
      const { held, item } = service();
      await run(held);
      const { twoWayRead } = held;
      held.twoWayRead = () => Promise.resolve();
      harness.server.edit(row().id, { note: "sent" });
      item["note"] = "theirs";
      held.now = () => entry(item, later());
      const { version } = row();
      await cutOff(held, (one) => saves(one) && row().version > version);
      expect(note()).toBe("theirs");
      if (twoWayRead !== undefined) held.twoWayRead = twoWayRead;
      held.now = undefined;
      item["note"] = "third";
      expect(await run(held)).toEqual([]);
      expect(note()).toBe("third");
      expect(conflicts()).toEqual([`conflict-lost:${row().id}`]);
    });
  });

  it.each([
    ["holding", "sent", "theirs"],
    ["without", "first", "sent"],
  ])(
    "is agreed or let go by a read that finds the service %s it while the item is in the bin",
    async (_, holds, next) => {
      const { held, item, lose, find } = service();
      await run(held);
      const { id } = row();
      harness.server.edit(id, { note: "sent" });
      lose();
      await run(held);
      find();
      harness.server.trash(id);
      item["note"] = holds;
      await run(held);
      expect(marks()?.["sent"]).toBeUndefined();
      item["note"] = next;
      await run(held);
      harness.server.restore(id);
      await run(held);
      await run(held);
      expect([item["note"], note()]).toEqual([next, next]);
      expect(conflicts()).toEqual([]);
    },
  );

  it("can still have been taken after a read in the bin that says nothing of the field", async () => {
    const { held, lose, find } = service();
    await run(held);
    const { id } = row();
    harness.server.edit(id, { note: "sent" });
    lose();
    await run(held);
    find();
    harness.server.trash(id);
    held.unreachable = new Set([id]);
    keepsNote(held);
    await run(held);
    expect(marks()?.["sent"]).toEqual({ note: [mark("sent")] });
  });

  it("is agreed once the answer to a trash states it", async () => {
    const { held, item, lose, find } = service();
    const { answer } = held;
    held.answer = (change) =>
      answer?.(change) ??
      (change.kind === "trashed" ? entry({ ...item }) : undefined);
    await run(held);
    const { id } = row();
    harness.server.edit(id, { note: "sent" });
    lose();
    await run(held);
    find();
    harness.server.trash(id);
    await run(held);
    item["note"] = "theirs";
    harness.server.restore(id);
    expect(await run(held)).toEqual([{}]);
    expect(note()).toBe("theirs");
    expect(conflicts()).toEqual([]);
  });

  it("says once what a run cut off before its report had kept over the service's change", async () => {
    const { held, item } = service();
    await run(held);
    harness.server.edit(row().id, { note: "mine" });
    item["note"] = "theirs";
    await cutOff(held, afterSaved('"sent"'));
    expect(item["note"]).toBe("mine");
    // Neither of these settles the row.
    held.twoWayRead = () => Promise.resolve();
    held.unreachable = new Set([row().id]);
    await run(held);
    expect(conflicts()).toEqual([`conflict-kept:${row().id}`]);
    await run(held);
    expect(conflicts()).toEqual([]);
  });

  it("says once what it had replaced with the service's change, and what it had not", async () => {
    const { held, item } = service();
    await run(held);
    harness.server.edit(row().id, { note: "mine" });
    const theirs = entry({ note: "theirs", title: "Theirs" }, later());
    Object.assign(item, theirs.properties);
    harness.server.advance(60_000);
    harness.server.edit(row().id, { title: "Mine" });
    held.twoWayRead = (context) => context.upsert("test.entry", [theirs]);
    await cutOff(held, afterSaved('"sent"'));
    expect([item["note"], item["title"]]).toEqual(["theirs", "Mine"]);
    held.twoWayRead = () => Promise.resolve();
    await run(held);
    expect(conflicts().sort()).toEqual([
      `conflict-kept:${row().id}`,
      `conflict-lost:${row().id}`,
    ]);
    await run(held);
    expect(conflicts()).toEqual([]);
  });

  it("says it though the run saved more of the row since, and one that said it was cut off", async () => {
    const { held } = service();
    held.tagKind = { tags: true };
    const read = (note: string, changedAt?: string) => {
      held.twoWayRead = (context) =>
        context.upsert("test.entry", [
          { ...entry({ note }, changedAt), tags: ["a"] },
        ]);
    };
    read("first");
    await run(held);
    const { id } = row();
    harness.server.edit(id, { note: "mine" });
    harness.server.setTags(id, ["a", "b"]);
    read("theirs", later());
    await cutOff(held, (one) => saves(one) && held.changes.length > 0);
    expect(note()).toBe("theirs");
    await cutOff(held, ({ path }) => path === "/items/lookup");
    await run(held);
    expect(conflicts()).toEqual([`conflict-lost:${id}`]);
  });

  it("says it though nothing of the row waits, once an answer was written on it", async () => {
    const { held } = service();
    await run(held);
    const { id } = row();
    harness.server.edit(id, { note: "mine" });
    held.twoWayRead = (context) =>
      context.upsert("test.entry", [entry({ note: "theirs" }, later())]);
    held.answer = () => entry({ note: "stamped", title: "Mine" });
    harness.server.edit(id, { title: "Mine" });
    await cutOff(held, (one) => saves(one) && note() === "stamped");
    held.twoWayRead = () => Promise.resolve();
    await run(held);
    expect(conflicts()).toEqual([`conflict-lost:${id}`]);
  });

  it("names every field kept, whether at the read or just before the write", async () => {
    const { held, item } = service();
    await run(held);
    const { id } = row();
    harness.server.edit(id, { note: "mine", title: "Mine" });
    item["note"] = "theirs";
    held.now = () => entry(item);
    held.duringChange = () => {
      held.duringChange = undefined;
      item["title"] = "Theirs";
    };
    await run(held);
    expect(harness.problems()[`conflict-kept:${id}`]).toMatch(
      /to note, title on|to title, note on/,
    );
  });

  it("says a conflict in no later run than the one that reports it", async () => {
    const { held, item } = service();
    await run(held);
    harness.server.edit(row().id, { note: "mine" });
    item["note"] = "theirs";
    held.unreachable = new Set([row().id]);
    await run(held);
    expect(conflicts()).toEqual([`conflict-kept:${row().id}`]);
    expect(marks()).not.toHaveProperty("unsaid");
  });

  it("is saved with what is agreed of a row made in the same run", async () => {
    const held = vendor([entry({})]);
    await run(held);
    harness.server.edit(row().id, { note: "sent" });
    held.entries = [entry({}), entry({ note: "first" }, undefined, "2")];
    await cutOff(held, afterSaved('"sent"'));
    harness.server.edit(row("a:2").id, { note: "mine" });
    held.entries = [
      entry({ note: "sent" }),
      entry({ note: "first" }, undefined, "2"),
    ];
    expect(await run(held)).toEqual([{ note: "mine" }]);
  });

  it("is no word against what the service changed since", async () => {
    const { held, item, lose, find } = service();
    await run(held);
    harness.server.edit(row().id, { note: "sent" });
    lose();
    await run(held);
    find();
    item["note"] = "theirs";
    await run(held);
    expect(conflicts()).toEqual([`conflict-kept:${row().id}`]);
  });

  it.each([false, true])(
    "gives way to another status, mapped %s",
    async (mapped) => {
      const { held, item, lose, find } = service(withStatus(mapped));
      const set = (status: string) => harness.server.edit(row().id, { status });
      item["status"] = "open";
      await run(held);
      for (const next of ["done", "open"]) {
        set("doing");
        lose();
        await run(held);
        set(next);
        find();
        expect(await run(held)).toEqual([{ status: next }]);
        expect([item["status"], row().properties["status"]]).toEqual([
          next,
          next,
        ]);
        expect(conflicts()).toEqual([]);
        set("open");
        await run(held);
      }
    },
  );

  it("gives way to a status set as a retry of another went out", async () => {
    const { held, item, lose, find } = service({
      ...withStatus(),
      journaled: true,
      policy: () => ({ owned: true }),
    });
    item["status"] = "open";
    await run(held);
    const { id } = row();
    harness.server.edit(id, { status: "doing" });
    held.unreachable = new Set([id]);
    await run(held);
    harness.server.edit(id, { status: "done" });
    held.unreachable = undefined;
    lose();
    held.duringChange = () => {
      held.duringChange = undefined;
      harness.server.edit(id, { status: "open" });
      // Its write meets the edit, so the item is read again.
      item["title"] = "Theirs";
    };
    expect(await run(held)).toEqual([{ status: "done" }]);
    find();
    await run(held);
    await run(held);
    expect([item["status"], row().properties["status"]]).toEqual([
      "open",
      "open",
    ]);
  });

  it("gives way to an undo that went by as another field was sent", async () => {
    const { held, item, lose, find } = service();
    const { twoWayRead: read } = held;
    await run(held);
    harness.server.edit(row().id, { note: "sent" });
    lose();
    await run(held);
    find();
    keepsNote(held);
    harness.server.edit(row().id, { note: "first", title: "Mine" });
    expect(await run(held)).toEqual([{ title: "Mine" }]);
    held.twoWayRead = (context) => read?.(context) ?? Promise.resolve();
    expect(await run(held)).toEqual([{ note: "first" }]);
    expect(item["note"]).toBe("first");
  });

  it("gives way to an undo that the answer to another edit meets", async () => {
    const { held, item, lose, find } = service();
    await run(held);
    harness.server.edit(row().id, { note: "sent" });
    lose();
    await run(held);
    find();
    keepsNote(held);
    const { answer } = held;
    held.answer = (change) => {
      answer?.(change);
      return entry(item);
    };
    harness.server.edit(row().id, { note: "first", title: "Mine" });
    expect(await run(held)).toEqual([{ title: "Mine" }]);
    expect(note()).toBe("first");
    expect(await run(held)).toEqual([{ note: "first" }]);
    expect(item["note"]).toBe("first");
  });
});

describe("what was sent of an edit that the service didn't take", () => {
  const limited = () =>
    new Unreachable("limited", {
      requestNotApplied: true,
      retryAt: new Date(harness.clock.now().getTime() + 1000).toISOString(),
    });
  const two = (note: string) =>
    ["1", "2"].map((key) => entry({ note }, undefined, key));
  const editBoth = (note: string) => {
    for (const key of ["a:1", "a:2"])
      harness.server.edit(row(key).id, { note });
  };
  const notes = () => ["a:1", "a:2"].map((key) => row(key).properties["note"]);

  it.each([
    ["was limited at another item", limited, 0],
    ["ended at another item", () => new Error("no such change"), 1],
  ])(
    "is told from the service's own change where the run %s before it was sent",
    async (_, error, code) => {
      const held = vendor(two("off"));
      await run(held);
      editBoth("on");
      held.answer = () => {
        throw error();
      };
      held.changes = [];
      expect(await harness.twoWay(held)).toBe(code);
      expect(held.changes).toHaveLength(1);
      expect(harness.agreement(row("a:2").id)?.["sent"]).toBeUndefined();
      held.answer = undefined;
      harness.clock.advance(60_000);
      editBoth("off");
      held.entries = [entry({ note: "on" }, undefined, "2")];
      expect(await run(held)).toEqual([]);
      expect(notes()).toEqual(["off", "on"]);
      expect(conflicts()).toEqual([]);
    },
  );

  it.each([
    ["was limited", false, false],
    ["was limited again when it was sent again", true, false],
    ["was limited in a run that stopped before its last save", false, true],
  ])(
    "is told from the service's own change where a journaled edit %s",
    async (_, twice, stopped) => {
      const held = vendor([entry({ note: "off" })]);
      held.journaled = true;
      await run(held);
      harness.server.edit(row().id, { note: "on" });
      held.answer = () => {
        if (stopped)
          harness.server.beforeAnswer = ({ method, path }) => {
            if (path.endsWith("/agreements"))
              harness.server.refuseNext(
                `${method} ${path}`,
                503,
                "unavailable",
              );
          };
        throw limited();
      };
      expect(await harness.twoWay(held)).toBe(stopped ? 1 : 0);
      harness.server.beforeAnswer = undefined;
      harness.server.stopRefusing();
      harness.clock.advance(60_000);
      // Nothing more is asked of the service, a read among it.
      if (twice) expect(await harness.twoWay(held)).toBe(1);
      harness.clock.advance(60_000);
      held.answer = undefined;
      harness.server.edit(row().id, { note: "off" });
      held.entries = [entry({ note: "on" })];
      expect(await run(held)).toEqual([]);
      expect(note()).toBe("on");
    },
  );

  it("isn't one made while an earlier edit of the item still waits in the journal", async () => {
    const held = vendor([entry({ note: "off" })]);
    held.journaled = true;
    await run(held);
    const { id } = row();
    harness.server.edit(id, { note: "on" });
    held.unreachable = new Set([id]);
    await run(held);
    harness.server.edit(id, { title: "Mine" });
    const before = harness.server.requests.length;
    await run(held);
    const saved = harness.server.requests.slice(before).flatMap(({ body }) => {
      const { set = [] } = (body ?? {}) as { set?: { record: Agreement }[] };
      return set.map(({ record }) => Object.keys(record.sent ?? {}));
    });
    expect(saved).toContainEqual(["note"]);
    expect(saved.flat()).not.toContain("title");
  });

  it("isn't what a journaled edit had landed before its next step was limited", async () => {
    const held = vendor([entry({ note: "off" })]);
    held.journaled = true;
    held.steps = true;
    await run(held);
    harness.server.edit(row().id, { note: "on" });
    held.answer = () => {
      throw limited();
    };
    await run(held);
    harness.clock.advance(60_000);
    held.answer = undefined;
    harness.server.edit(row().id, { note: "off" });
    held.entries = [entry({ note: "on" })];
    expect(await run(held)).toEqual([{ note: "off" }]);
    expect(note()).toBe("off");
    expect(conflicts()).toEqual([]);
  });

  it("is told from the service's own change where another of the item's was sent in the run", async () => {
    const held = vendor([entry({}), entry({}, undefined, "2")]);
    held.journaled = true;
    await run(held);
    const { id } = row("a:2");
    harness.server.edit(id, { note: "on" });
    held.unreachable = new Set([id]);
    await run(held);
    held.unreachable = undefined;
    held.answer = ({ item }) => {
      if (item.id !== id) throw limited();
      return undefined;
    };
    harness.server.edit(row().id, { note: "on" });
    harness.server.edit(id, { title: "Mine" });
    expect(await run(held)).toEqual([{ note: "on" }, { note: "on" }]);
    expect(harness.agreement(id)?.["sent"]).toBeUndefined();
  });

  it("is told from the service's own change once a read settled a journaled edit that was undone", async () => {
    const held = vendor([entry({ note: "off" })]);
    held.journaled = true;
    await run(held);
    harness.server.edit(row().id, { note: "on" });
    held.unreachable = new Set([row().id]);
    await run(held);
    held.unreachable = undefined;
    harness.server.edit(row().id, { note: "off" });
    expect(await run(held)).toEqual([]);
    expect(marks()?.["sent"]).toBeUndefined();
    held.entries = [entry({ note: "on" })];
    expect(await run(held)).toEqual([]);
    expect(note()).toBe("on");
  });

  // The service took nothing, and a read of what changed there says so by
  // saying nothing.
  const unanswered = async () => {
    const held = vendor([entry({ note: "off" })]);
    await run(held);
    harness.server.edit(row().id, { note: "on" });
    held.answer = () => {
      throw new Unreachable("no answer");
    };
    await run(held);
    held.answer = undefined;
    harness.server.edit(row().id, { note: "off" });
    held.entries = [];
    return held;
  };

  const leavesUnread = (held: Vendor) => {
    held.twoWayRead = (context) => {
      context.unread("test.entry", ["v1"]);
      return Promise.resolve();
    };
  };

  it.each([
    ["the next read", false],
    ["the first read to reach it", true],
  ])(
    "is told from the service's own change after %s says nothing of the item",
    async (_, late) => {
      const held = await unanswered();
      if (late) {
        leavesUnread(held);
        await run(held);
        await run(held);
        delete held.twoWayRead;
      }
      expect(await run(held)).toEqual([]);
      expect(marks()?.["sent"]).toBeUndefined();
      held.entries = [entry({ note: "on" })];
      expect(await run(held)).toEqual([]);
      expect(note()).toBe("on");
      expect(conflicts()).toEqual([]);
    },
  );

  it("is told from the service's own change once its kind was turned off and on", async () => {
    const held = await unanswered();
    const { mapping } = harness.server;
    const turn = (enabled: boolean) => {
      mapping.version += 1;
      mapping.kinds["entry"] = { enabled, target_type: linkedType.id };
    };
    turn(false);
    expect(await run(held)).toEqual([]);
    turn(true);
    held.entries = [entry({ note: "on" })];
    expect(await run(held)).toEqual([]);
    expect(note()).toBe("on");
  });

  it("can still have been taken after a read that didn't reach the item", async () => {
    const held = await unanswered();
    leavesUnread(held);
    expect(await run(held)).toEqual([]);
    expect(await run(held)).toEqual([]);
    expect(marks()?.["sent"]).toEqual({ note: [mark("on")] });
    delete held.twoWayRead;
    held.entries = [entry({ note: "on" })];
    expect(await run(held)).toEqual([{ note: "off" }]);
    expect(note()).toBe("off");
  });

  it.each<[string, (context: TwoWayContext) => unknown]>([
    [
      "found the item and held it back",
      (context) => {
        context.stillThere("test.entry", ["v1"]);
      },
    ],
    [
      "left unread what waits to be sent",
      async (context) => {
        const waits = await context.unsent();
        context.unread("test.entry", waits.get("test.entry") ?? []);
      },
    ],
  ])("can still have been taken after a read that %s", async (_, read) => {
    const held = await unanswered();
    held.twoWayRead = async (context) => {
      await read(context);
    };
    expect(await run(held)).toEqual([]);
    expect(await run(held)).toEqual([]);
    delete held.twoWayRead;
    held.entries = [entry({ note: "on" })];
    expect(await run(held)).toEqual([{ note: "off" }]);
    expect(note()).toBe("off");
  });

  // A connector can read nothing until it knows what the create made.
  it("can still have been taken while a create got no answer", async () => {
    const held = vendor([entry({ note: "off" })]);
    await run(held);
    const { id } = harness.server.insert(
      undefined,
      { title: "Two" },
      linkedType.id,
      "person",
    );
    held.unreachable = new Set([id]);
    held.journaled = true;
    await run(held);
    held.journaled = false;
    held.entries = [];
    harness.server.edit(row().id, { note: "on" });
    held.answer = () => {
      throw new Unreachable("no answer");
    };
    await run(held);
    harness.server.edit(row().id, { note: "off" });
    await run(held);
    held.answer = undefined;
    held.entries = [entry({ note: "on" })];
    expect(await run(held)).toContainEqual({ note: "off" });
    expect(note()).toBe("off");
  });

  it("is told from the service's own change though a tag of the item went once a limit had passed", async () => {
    const held = vendor(two("off").map((one) => ({ ...one, tags: [] })));
    held.tagKind = { tags: true };
    await run(held);
    editBoth("on");
    const { id } = row("a:2");
    harness.server.setTags(id, ["mine"]);
    held.answer = ({ changed }) => {
      if (changed.size > 0) throw limited();
      return undefined;
    };
    harness.server.beforeAnswer = ({ path }) => {
      if (held.changes.length > 0 && path === "/items/bulk-get")
        harness.clock.advance(1000);
    };
    expect(await run(held)).toEqual([{ note: "on" }, {}]);
    expect(harness.agreement(id)?.["sent"]).toBeUndefined();
  });

  it("is told from the service's own change where the service refused the credential", async () => {
    const held = vendor([entry({ note: "off" })]);
    await run(held);
    harness.server.edit(row().id, { note: "on" });
    held.answer = () => {
      throw new SettingsRefused("mend the token");
    };
    expect(await harness.twoWay(held)).toBe(4);
    expect(marks()?.["sent"]).toBeUndefined();
  });

  it("is told from the service's own change though a create stands refused", async () => {
    const held = await unanswered();
    held.journaled = true;
    const { id } = harness.server.insert(
      undefined,
      { title: "Two" },
      linkedType.id,
      "person",
    );
    held.refused = new Map([[id, "no"]]);
    await run(held);
    harness.server.edit(row().id, { note: "on" });
    held.unreachable = new Set([row().id]);
    held.journaled = false;
    await run(held);
    harness.server.edit(row().id, { note: "off" });
    await run(held);
    held.entries = [entry({ note: "on" })];
    expect(await run(held)).toEqual([]);
    expect(note()).toBe("on");
  });
});

describe("saving what is about to be sent", () => {
  const keys = Array.from({ length: 150 }, (_, at) => String(at + 1));
  async function edited(more: Partial<Vendor> = {}): Promise<Vendor> {
    const held = Object.assign(
      vendor(keys.map((key) => entry({ note: "first" }, undefined, key))),
      more,
    );
    await run(held);
    await run(held);
    return held;
  }

  it("takes one request for all the edits", async () => {
    const held = await edited();
    for (const key of keys)
      harness.server.edit(row(`a:${key}`).id, { title: "Mine" });
    const since = harness.server.requests.length;
    expect(await run(held)).toHaveLength(150);
    expect(
      asked("POST", /agreements$/, since).filter(({ body }) =>
        JSON.stringify(body).includes('"sent"'),
      ),
    ).toHaveLength(1);
    held.entries = [];
    await run(held);
    expect(marks()?.["sent"]).toBeUndefined();
  });

  it("sends nothing where the save fails", async () => {
    const held = await edited();
    harness.server.edit(row().id, { title: "Mine" });
    held.changes = [];
    await cutOff(
      held,
      (one) => saves(one) && JSON.stringify(one.body).includes('"sent"'),
    );
    expect(held.changes).toEqual([]);
  });

  it("sends the others where a row was purged meanwhile", async () => {
    const held = await edited();
    for (const key of keys)
      harness.server.edit(row(`a:${key}`).id, { title: "Mine" });
    harness.server.beforeAnswer = (request) => {
      if (!JSON.stringify(request.body ?? "").includes('"sent"')) return;
      harness.server.beforeAnswer = undefined;
      harness.server.purge("a:3");
    };
    expect(await run(held)).toHaveLength(149);
  });

  it("saves a value that a row took after the others were saved", async () => {
    const held = await edited({ policy: () => ({ owned: true }) });
    held.entries = [entry({ note: "first" })];
    harness.server.edit(row().id, { note: "sent" });
    harness.server.edit(row("a:2").id, { note: "sent" });
    held.duringChange = ({ item }) => {
      if (item.source_id === "a:1")
        harness.server.edit(row("a:2").id, { note: "newer" });
      else throw new Unreachable("no answer");
    };
    await run(held);
    held.duringChange = undefined;
    harness.server.edit(row("a:2").id, { note: "first" });
    held.entries = [entry({ note: "newer" }, undefined, "2")];
    expect(await run(held)).toEqual([{ note: "first" }]);
  });

  it("sends nothing of a row that was purged as it was saved", async () => {
    const held = await edited({ policy: () => ({ owned: true }) });
    held.entries = [entry({ note: "first" })];
    harness.server.edit(row().id, { note: "mine" });
    harness.server.edit(row("a:2").id, { note: "mine" });
    const { id } = row("a:2");
    held.duringChange = () => {
      held.duringChange = undefined;
      harness.server.edit(id, { note: "newer" });
      harness.server.beforeAnswer = (request) => {
        if (!JSON.stringify(request.body ?? "").includes('"sent"')) return;
        harness.server.beforeAnswer = undefined;
        harness.server.purgeById(id);
      };
    };
    expect(await run(held)).toEqual([{ note: "mine" }]);
    expect(harness.problems()).toEqual({});
  });

  it.each<[string, (held: Vendor) => void]>([
    [
      "that the service refused",
      (held) => (held.refused = new Map([[row().id, "no"]])),
    ],
    [
      "that the service refused in the journal",
      (held) => {
        held.journaled = true;
        held.refused = new Map([[row().id, "no"]]);
      },
    ],
    [
      "of an item it has not read",
      (held) => {
        held.twoWayRead = (context) => {
          context.unread("test.entry", ["v1"]);
          return Promise.resolve();
        };
      },
    ],
  ])("takes no request for an edit %s", async (_, stops) => {
    const held = vendor([entry({ note: "first" })]);
    await run(held);
    harness.server.edit(row().id, { note: "mine" });
    stops(held);
    await run(held);
    await run(held);
    const since = harness.server.requests.length;
    expect(await run(held)).toEqual([]);
    expect(
      asked("POST", /agreements$/, since).filter(({ body }) =>
        JSON.stringify(body).includes('"sent"'),
      ),
    ).toEqual([]);
    expect(marks()?.["sent"]).toBeUndefined();
  });

  it("keeps none of the values it had yet to send of an item, once the service refuses the last", async () => {
    const held = await edited({ policy: () => ({ owned: true }) });
    const { id } = row("a:2");
    harness.server.edit(row().id, { note: "sent" });
    harness.server.edit(id, { note: "sent" });
    held.duringChange = ({ item }) => {
      if (item.id !== id) harness.server.edit(id, { note: "newer" });
    };
    held.refused = new Map([[id, "no"]]);
    expect(await run(held)).toEqual([{ note: "sent" }, { note: "newer" }]);
    expect(harness.agreement(id)?.["sent"]).toBeUndefined();
  });
});

describe("an item in the bin", () => {
  it("brings in what the service changed as it took the trash, though the run was cut off as it brought the item back", async () => {
    const held = vendor([entry({ note: "first" })]);
    held.revive = true;
    await run(held);
    harness.server.trash(row().id);
    held.answer = () => entry({ note: "theirs" });
    await run(held);
    held.entries = [entry({ note: "theirs", title: "Later" })];
    await cutOff(
      held,
      ({ path }) => path.endsWith("/agreements") && row().state === "active",
    );
    await run(held);
    expect(row()).toMatchObject({
      state: "active",
      properties: { note: "theirs", title: "Later" },
    });
  });

  it("sends its trash, though it was edited twice before", async () => {
    const held = vendor([entry({ note: "first" })]);
    await run(held);
    const { id } = row();
    harness.server.edit(id, { title: "Mine" });
    harness.server.edit(id, { note: "mine" });
    harness.server.trash(id);
    await run(held);
    expect(held.changes.map(({ kind }) => kind)).toEqual(["trashed"]);
  });

  it("ends no run where the service declines an edit of it", async () => {
    const held = vendor([entry({ note: "first" })]);
    await run(held);
    const { id } = row();
    harness.server.edit(id, { note: "mine" });
    held.declined = new Set([id]);
    held.duringChange = () => {
      held.duringChange = undefined;
      harness.server.trash(id);
    };
    await run(held);
  });

  it("takes a status that the service changed as it took the trash, though the answer to the restore says none", async () => {
    const held = Object.assign(
      vendor([entry({ status: "open" })]),
      withStatus(),
    );
    await run(held);
    const { id } = row();
    held.entries = [];
    harness.server.trash(id);
    held.answer = () => entry({ status: "done" });
    await run(held);
    harness.server.restore(id);
    held.answer = () => entry({});
    await run(held);
    held.entries = [entry({ status: "done" })];
    expect(await run(held)).toEqual([]);
    expect(row().properties["status"]).toBe("done");
  });

  it("lands a read-only field of the answer to a remake sent again", async () => {
    const held = Object.assign(vendor([entry({ note: "first" })]), {
      journaled: true,
      readOnly: ["link"],
    });
    await run(held);
    const { id } = row();
    harness.server.trash(id);
    await run(held);
    held.entries = [];
    harness.server.restore(id);
    held.unreachable = new Set([id]);
    await run(held);
    held.unreachable = undefined;
    held.gone = new Map([[id, "v2"]]);
    const link = "https://a.example/2";
    held.remakeAnswer = entry({ note: "first", vendor_id: "v2", link });
    await run(held);
    expect(row().properties).toMatchObject({ vendor_id: "v2", link });
    expect(conflicts()).toEqual([]);
  });

  it("ends no run where a status it took was not agreed", async () => {
    const held = Object.assign(
      vendor([entry({ status: "open" })]),
      withStatus(),
    );
    await run(held);
    held.entries = [entry({ status: "doing" })];
    await cutOff(
      held,
      (one) => saves(one) && row().properties["status"] === "doing",
    );
    const { id } = row();
    harness.server.edit(id, { title: "Mine" });
    harness.server.trash(id);
    await run(held);
    expect(held.changes.map(({ kind }) => kind)).toEqual(["trashed"]);
  });
});

describe("a journaled edit that lands after a read brought other changes", () => {
  let held: Vendor;
  let service: Entry;
  const setTags = (tags: string[]) => {
    harness.server.setTags(row().id, tags);
  };
  const tags = () => [...(harness.server.tags.get(row().id) ?? [])].sort();
  beforeEach(async () => {
    service = {
      ...entry({ status: "open" }, "2026-01-01T00:00:00Z"),
      tags: ["a"],
      favorite: false,
    };
    held = Object.assign(vendor(), withStatus(), {
      journaled: true,
      tagKind: { tags: true, favorite: true },
    });
    held.twoWayRead = (context) =>
      context.upsert(statusType.id, [structuredClone(service)]);
    await run(held);
    await run(held);
    const lost = new Unreachable("no answer");
    harness.server.edit(row().id, { title: "Mine" });
    held.pushFail = { id: row().id, error: lost };
    await run(held);
    service = {
      ...service,
      properties: { ...service.properties, note: "theirs", status: "doing" },
      tags: ["b"],
      favorite: true,
      changed_at: "2026-01-03T00:00:00Z",
    };
    held.pushFail = { id: row().id, error: lost };
    await run(held);
    expect(row().properties).toMatchObject({ note: "theirs", status: "doing" });
    expect(tags()).toEqual(["b", "favorite"]);
    held.answer = ({ item, changed, tags, favorite }) => {
      service = {
        ...service,
        properties: {
          ...service.properties,
          ...Object.fromEntries(
            [...changed].map((field) => [field, item.properties[field]]),
          ),
        },
        ...(tags && {
          tags: [
            ...(service.tags ?? []).filter(
              (one) => !tags.removed.includes(one),
            ),
            ...tags.added,
          ],
        }),
        ...(favorite !== undefined && { favorite }),
      };
      return undefined;
    };
  });
  const both = (properties: object, tagged: string[]) => {
    expect(service.properties).toMatchObject(properties);
    expect(row().properties).toMatchObject(properties);
    expect([
      ...(service.tags ?? []),
      ...(service.favorite ? ["favorite"] : []),
    ]).toEqual(tagged);
    expect(tags()).toEqual(tagged);
    expect(conflicts()).toEqual([]);
  };

  it("sends nothing of those", async () => {
    expect(await run(held)).toEqual([{ title: "Mine" }]);
    expect(await run(held)).toEqual([]);
    both({ title: "Mine", note: "theirs", status: "doing" }, ["b", "favorite"]);
  });

  it("sends what a person changed of them since", async () => {
    harness.server.edit(row().id, { note: null, status: "open" });
    setTags(["a"]);
    await run(held);
    await run(held);
    expect(await run(held)).toEqual([]);
    expect(service.properties["note"] ?? null).toBeNull();
    expect(row().properties["note"] ?? null).toBeNull();
    both({ title: "Mine", status: "open" }, ["a"]);
  });

  it("takes nothing from a read older than those", async () => {
    held.answer = undefined;
    service = {
      ...service,
      properties: { ...service.properties, note: "older" },
      changed_at: "2026-01-02T00:00:00Z",
    };
    await run(held);
    expect(note()).toBe("theirs");
  });
});
