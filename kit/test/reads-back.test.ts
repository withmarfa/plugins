import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defineConnector,
  type ConnectionDefinition,
  type Connector,
  type Entry,
  type Item,
  type Kind,
  type RunContext,
  type TypeDefinition,
} from "../src/define.js";
import { Harness } from "./harness.js";
import { start } from "./installed.js";

const own: TypeDefinition = {
  id: "test.entry",
  label: "Entry",
  description: "An entry from the test vendor.",
  fields: {
    title: { type: "string", required: true },
    file_url: { type: "string" },
    origin: { type: "string" },
    record: { type: "object" },
  },
};
const linked: TypeDefinition = {
  ...own,
  link_field: "key",
  fields: { ...own.fields, key: { type: "string" } },
};
const hosts: ConnectionDefinition = {
  id: "in-collection",
  cardinality: "many-to-many",
  from_type_constraints: [own.id],
  to_type_constraints: [own.id],
};
const target = "my.entry";
const readsBack = ["origin", "file_url", "record"];

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.types.set(own.id, { ...own });
  harness.server.grants = {
    type_permissions: { [own.id]: "write" },
    edge_permissions: { "in-collection": "write" },
  };
  // The instance's own constraint asks a container role of the target.
  const served = harness.server.edgeTypes.get("in-collection");
  if (served !== undefined) served["to_type_constraints"] = ["*"];
  harness.server.installType({
    id: target,
    label: "Mine",
    fields: { title: { type: "string" } },
  });
});
afterEach(async () => {
  await harness.close();
});

const entry = (properties: Record<string, unknown>): Entry => ({
  source_id: "a:1",
  properties: { title: "One", ...properties },
});

async function ran(
  run: (context: RunContext<[]>) => Promise<void>,
  fields = readsBack,
  onChange?: Connector<[]>["onChange"],
  policy?: Kind["policy"],
): Promise<number> {
  const connector = defineConnector({
    name: "test",
    description: "Reads its own rows back.",
    source: "test",
    types: [
      {
        name: "entry",
        type: onChange ? linked : own,
        fields: [
          "title",
          "file_url",
          "origin",
          "record",
          ...(onChange ? ["key"] : []),
        ],
        readOnly: ["record"],
        derived: ["record"],
        readsBack: fields,
        ...(onChange && { direction: "both" as const }),
        ...(policy && { policy }),
      },
    ],
    connections: [hosts],
    settings: [],
    run,
    ...(onChange && { onChange }),
  });
  return start(connector, harness.runtime(["--once"]));
}

const succeeds = async (
  run: (context: RunContext<[]>) => Promise<void>,
): Promise<void> => {
  expect(await ran(run), harness.lines.join("\n")).toBe(0);
};

const sends =
  (properties: Record<string, unknown>) => (context: RunContext<[]>) =>
    context.upsert(own.id, [entry(properties)]);

async function answered(): Promise<Record<string, unknown>[]> {
  let found: Item[] = [];
  await succeeds(async (context) => {
    found = [
      ...(await context.held(own.id)).rows,
      ...(await context.inspect(own.id, { source_ids: ["a:1"] })).items,
    ];
  });
  return found.map(({ properties }) =>
    Object.fromEntries(
      Object.entries(properties).filter(([field]) => readsBack.includes(field)),
    ),
  );
}

function mapped(
  fields?: Record<string, { from: string }>,
  type = target,
): void {
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds["entry"] = {
    enabled: true,
    target_type: type,
    tier: "feed",
    ...(fields !== undefined && { fields }),
  };
}

it("answers the fields the row's type has no place for in every later run, and writes none of them on the row", async () => {
  mapped();
  await succeeds(
    sends({ origin: "https://a.test", file_url: "https://a.test/1" }),
  );
  const both = { origin: "https://a.test", file_url: "https://a.test/1" };
  expect(await answered()).toEqual([both, both]);
  expect(harness.server.row("a:1").properties).toEqual({ title: "One" });

  await succeeds(sends({ origin: "https://a.test" }));
  const less = { origin: "https://a.test" };
  expect(await answered()).toEqual([less, less]);
});

it("answers what it answered for a field the entry keeps, on a type with no place for it", async () => {
  mapped();
  const both = { origin: "https://a.test", file_url: "https://a.test/1" };
  await succeeds(sends(both));
  await succeeds((context) =>
    context.upsert(own.id, [
      { ...entry({ origin: "https://a.test" }), keep: ["file_url"] },
    ]),
  );
  expect(await answered()).toEqual([both, both]);
});

it("keeps what a derive sets, and answers it on a row a connection finds", async () => {
  mapped();
  await succeeds((context) =>
    context.upsert(own.id, [
      {
        ...entry({ origin: "https://a.test" }),
        connections: { "in-collection": [{ type: own.id, id: "a:1" }] },
      },
    ]),
  );
  await succeeds((context) =>
    context.derive(own.id, ["a:1"], { record: { refused: ["b"] } }),
  );
  let found: Item[] | undefined;
  await succeeds(async (context) => {
    found = (
      await context.linked(
        own.id,
        "in-collection",
        { type: own.id, id: "a:1" },
        { rows: "all" },
      )
    )?.rows;
  });
  expect(found?.[0]?.properties).toMatchObject({
    origin: "https://a.test",
    record: { refused: ["b"] },
  });
});

it.each([target, own.id])(
  "keeps what an answer to an edit gives on %s, and nothing the answer repeats from the row",
  async (type) => {
    harness.server.types.set(own.id, { ...linked });
    if (type === target) mapped();
    const sent = sends({
      key: "a:1",
      origin: "https://a.test",
      file_url: "https://a.test/1",
    });
    const answers: Connector<[]>["onChange"] = ({ item }) =>
      Promise.resolve({
        source_id: "a:1",
        properties: { ...item.properties, record: { replaced: ["One"] } },
      });
    const twoWay = (run: typeof sent) => ran(run, readsBack, answers);
    expect(await twoWay(sent), harness.lines.join("\n")).toBe(0);
    harness.server.edit(harness.server.row("a:1").id, {
      title: "Mine",
      origin: "http://localhost",
    });
    expect(await twoWay(() => Promise.resolve())).toBe(0);
    expect(harness.server.row("a:1").properties["title"]).toBe("Mine");
    let found: Item[] = [];
    await twoWay(async (context) => {
      found = (await context.held(own.id)).rows;
    });
    expect(found.map(({ properties }) => properties)).toMatchObject([
      {
        origin: "https://a.test",
        file_url: "https://a.test/1",
        record: { replaced: ["One"] },
      },
    ]);
  },
);

it("keeps what was kept of a field that an answer to an edit keeps", async () => {
  harness.server.types.set(own.id, { ...linked });
  const all = { key: "a:1", ...both };
  const answers: Connector<[]>["onChange"] = ({ item }) =>
    Promise.resolve({
      source_id: "a:1",
      properties: { ...item.properties, file_url: null },
      keep: ["file_url"],
    });
  const twoWay = (run: ReturnType<typeof sends>) =>
    ran(run, readsBack, answers);
  expect(await twoWay(sends(all)), harness.lines.join("\n")).toBe(0);
  harness.server.edit(harness.server.row("a:1").id, { title: "Mine" });
  expect(await twoWay(() => Promise.resolve())).toBe(0);
  expect(harness.server.row("a:1").properties["title"]).toBe("Mine");
  let found: Item[] = [];
  await twoWay(async (context) => {
    found = (await context.held(own.id)).rows;
  });
  expect(found.map(({ properties }) => properties)).toMatchObject([both]);
});

it("shows a policy the values the row's type has no place for", async () => {
  harness.server.types.set(own.id, { ...linked });
  mapped();
  const origins: unknown[] = [];
  const seen: Kind["policy"] = (item, given) => {
    origins.push((given ?? item)?.properties["origin"]);
    return {};
  };
  const twoWay = async (run: ReturnType<typeof sends>) => {
    origins.length = 0;
    expect(
      await ran(run, readsBack, () => Promise.resolve(undefined), seen),
      harness.lines.join("\n"),
    ).toBe(0);
    expect(new Set(origins)).toEqual(new Set(["https://a.test"]));
  };
  await twoWay(sends({ key: "a:1", origin: "https://a.test" }));
  await twoWay((context) =>
    context.upsert(own.id, [
      { ...entry({ key: "a:1", title: "Two" }), keep: ["origin"] },
    ]),
  );
  harness.server.edit(harness.server.row("a:1").id, { title: "Mine" });
  await twoWay(() => Promise.resolve());
});

it("leaves out only the value there is no room for", async () => {
  mapped();
  await succeeds(
    sends({ origin: "https://a.test", file_url: "x".repeat(9_000) }),
  );
  const [held] = await answered();
  expect(held).toEqual({ origin: "https://a.test" });
});

it("never answers a value someone else gave the target's field of the same name", async () => {
  harness.server.installType({
    id: target,
    label: "Mine",
    fields: { title: { type: "string" }, origin: { type: "string" } },
  });
  mapped({ title: { from: "title" } });
  await succeeds(sends({ file_url: "https://a.test/1" }));
  harness.server.edit(harness.server.row("a:1").id, {
    origin: "https://internal.test",
  });
  const own = { file_url: "https://a.test/1" };
  expect(await answered()).toEqual([own, own]);
});

it("keeps the values of a row on its own type, then through each rewrite that moves it", async () => {
  const both = { origin: "https://a.test", file_url: "https://a.test/1" };
  await succeeds(sends(both));
  mapped();
  expect(await answered()).toEqual([both, both]);
  harness.server.installType({
    id: "my.link",
    label: "Link",
    fields: { title: { type: "string" }, link: { type: "string" } },
  });
  for (const [fields, type, properties] of [
    [
      { title: { from: "title" }, link: { from: "file_url" } },
      "my.link",
      { title: "One", link: both.file_url },
    ],
    [undefined, target, { title: "One" }],
  ] as const) {
    mapped(fields, type);
    const { mapping } = harness.server;
    mapping.rewrites = [
      {
        number: mapping.version,
        version: mapping.version,
        kinds: ["entry"],
        requested_at: "2026-09-25T09:00:00.000Z",
      },
    ];
    expect(await answered(), harness.lines.join("\n")).toEqual([both, both]);
    const row = harness.server.row("a:1");
    expect([row.type, row.properties]).toEqual([type, properties]);
  }
});

it("does not answer a value the vendor cleared, though the row still holds it", async () => {
  await succeeds(
    sends({ origin: "https://a.test", file_url: "https://a.test/1" }),
  );
  mapped();
  await succeeds(sends({ origin: "https://a.test" }));
  expect(harness.server.row("a:1").properties["file_url"]).toBeDefined();
  const less = { origin: "https://a.test" };
  expect(await answered()).toEqual([less, less]);
  await succeeds(sends({}));
  expect(await answered()).toEqual([{}, {}]);
});

const withPlaces = (): void => {
  harness.server.installType({
    id: "my.link",
    label: "Link",
    fields: {
      title: { type: "string" },
      link: { type: "string" },
      home: { type: "string" },
    },
  });
};
const both = { origin: "https://a.test", file_url: "https://a.test/1" };
const title = { from: "title" };
const places = { link: { from: "file_url" }, home: { from: "origin" } };

it("answers what it last wrote on its own type, whoever changed the row since and wherever a mapping then puts it", async () => {
  await succeeds(sends(both));
  harness.server.edit(harness.server.row("a:1").id, {
    origin: "http://localhost",
  });
  // An edit is put back at the start of a run, but not once a mapping leaves
  // its field out.
  mapped();
  expect(await answered()).toEqual([both, both]);
  expect(harness.server.row("a:1").properties["origin"]).toBe(
    "http://localhost",
  );
});

it("answers what it last wrote when a mapping gives the fields a place, then takes it away, whoever filled the place", async () => {
  withPlaces();
  mapped({ title }, "my.link");
  await succeeds(sends(both));
  mapped({ title, link: places.link }, "my.link");
  expect(await answered()).toEqual([both, both]);
  harness.server.edit(harness.server.row("a:1").id, {
    home: "http://localhost",
  });
  mapped({ title, ...places }, "my.link");
  expect(await answered()).toEqual([both, both]);
  mapped({ title }, "my.link");
  expect(await answered()).toEqual([both, both]);
});

function forget(): void {
  const { record } = harness.server.agreements.get(
    harness.server.row("a:1").id,
  ) as unknown as { record: Record<string, unknown> };
  expect(record["beside"]).toBeDefined();
  delete record["beside"];
}

it("answers the row where the agreement keeps no values, but only what the connector wrote there and until a mapping changes", async () => {
  await succeeds(sends(both));
  forget();
  expect(await answered()).toEqual([both, both]);
  let found: Item[] = [];
  await succeeds(async (context) => {
    // During the run, since its start puts an earlier edit back.
    harness.server.edit(harness.server.row("a:1").id, {
      origin: "http://localhost",
    });
    found = (await context.held(own.id)).rows;
  });
  expect(found[0]?.properties["origin"]).toBeUndefined();
  expect(found[0]?.properties["file_url"]).toBe(both.file_url);
  mapped({ title });
  expect(await answered()).toEqual([{}, {}]);
});

it("answers no value written for another field, or by someone else, where the agreement keeps none", async () => {
  withPlaces();
  mapped({ title, link: places.link }, "my.link");
  await succeeds(sends({ file_url: "http://localhost/1" }));
  forget();
  harness.server.edit(harness.server.row("a:1").id, {
    home: "http://localhost",
  });
  mapped(
    { title, link: { from: "origin" }, home: { from: "file_url" } },
    "my.link",
  );
  expect(await answered()).toEqual([{}, {}]);
});

it("answers no value written for another field once an entry comes that keeps the field", async () => {
  withPlaces();
  mapped({ title, home: { from: "file_url" } }, "my.link");
  await succeeds(sends({ file_url: "http://localhost/1" }));
  forget();
  mapped({ title, home: places.home }, "my.link");
  await succeeds((context) =>
    context.upsert(own.id, [{ ...entry({}), keep: ["origin"] }]),
  );
  expect(harness.server.row("a:1").properties["home"]).toBe(
    "http://localhost/1",
  );
  expect(await answered()).toEqual([{}, {}]);
});

it("answers no value of the field a place held before, however many mapping changes followed", async () => {
  withPlaces();
  mapped({ title, home: { from: "file_url" } }, "my.link");
  await succeeds(sends({ file_url: "http://localhost/1" }));
  forget();
  mapped({ title, home: places.home }, "my.link");
  expect(await answered()).toEqual([{}, {}]);
  mapped({ title, home: places.home, link: { from: "title" } }, "my.link");
  expect(await answered()).toEqual([{}, {}]);
});

describe("a value there is no room to keep, on a row that another type held and gave back", () => {
  const long = { ...both, file_url: "x".repeat(9_000) };
  const moved = async () => {
    await succeeds(sends(long));
    for (const type of [target, own.id]) {
      mapped(undefined, type);
      const { mapping } = harness.server;
      const { version } = mapping;
      mapping.rewrites = [
        {
          number: version,
          version,
          kinds: ["entry"],
          requested_at: "2026-09-25T09:00:00.000Z",
        },
      ];
      await succeeds(() => Promise.resolve());
    }
    expect(harness.server.row("a:1").type).toBe(own.id);
  };

  it("is answered again once an entry has said it, and never a value typed there before that", async () => {
    await moved();
    const kept = { origin: both.origin };
    harness.server.edit(harness.server.row("a:1").id, {
      file_url: "http://localhost",
    });
    expect(await answered()).toEqual([kept, kept]);
    await succeeds(sends(long));
    expect(await answered()).toEqual([long, long]);
  });

  it("is answered where the agreement is from before it said whether an entry came since", async () => {
    await moved();
    await succeeds(sends(long));
    forget();
    const { record } = harness.server.agreements.get(
      harness.server.row("a:1").id,
    ) as unknown as { record: { carriedAs: Record<string, unknown> } };
    expect(record.carriedAs).toHaveProperty("entered");
    delete record.carriedAs["entered"];
    expect(await answered()).toEqual([long, long]);
  });
});

it("answers no value another field left in its place on the kind's own type, until an entry gives its own", async () => {
  mapped({ title, origin: { from: "file_url" } }, own.id);
  await succeeds(sends(both));
  forget();
  mapped(undefined, own.id);
  expect(await answered()).toEqual([{}, {}]);
  expect(harness.server.row("a:1").properties["origin"]).toBe(both.file_url);
  await succeeds(sends(both));
  forget();
  expect(await answered()).toEqual([both, both]);
});

it("answers a value there is no room to keep where the row holds it", async () => {
  const long = { ...both, file_url: "x".repeat(9_000) };
  await succeeds(sends(long));
  expect(await answered()).toEqual([long, long]);
});

it("guards a derive on the value it answers, where the row holds someone else's", async () => {
  withPlaces();
  mapped({ title }, "my.link");
  await succeeds(sends(both));
  harness.server.edit(harness.server.row("a:1").id, {
    home: "http://localhost",
  });
  mapped({ title, home: places.home }, "my.link");
  const derives = (origin: string) => (context: RunContext<[]>) =>
    context.derive(
      own.id,
      ["a:1"],
      { record: { of: origin } },
      { when: { origin } },
    );
  await succeeds(derives("http://localhost"));
  expect(await answered()).toEqual([both, both]);
  await succeeds(derives(both.origin));
  const derived = { ...both, record: { of: both.origin } };
  expect(await answered()).toEqual([derived, derived]);
});

it("refuses to start on a field to read back that the kind does not declare", async () => {
  expect(await ran(() => Promise.resolve(), ["title", "gone"])).not.toBe(0);
  expect(harness.lines.join("\n")).toContain("gone");
});
