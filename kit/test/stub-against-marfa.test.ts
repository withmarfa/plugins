import { afterAll, beforeAll, expect, it } from "vitest";
import { connectorKey } from "../../scripts/dist/proof/host.js";
import { ProofServer } from "../../scripts/dist/proof/server.js";
import { canonicalType, ScriptedServer } from "./scripted-server.js";

type Body = Record<string, unknown>;
type Move = "archive" | "edit" | "restore" | "trash";

interface Side {
  readonly url: string;
  readonly key: string;
  readonly person: (move: Move, id: string) => unknown;
  readonly expire: (id: string) => unknown;
}

// `{name}` in an ask stands for the ID of the item an earlier step made `as` it.
type Ask = readonly [method: string, path: string, body?: Body | undefined];
interface Asked {
  ask: Ask;
  as?: string;
}
type Step = Asked | { person: Move; item: string } | { expire: string };

const string = { type: "string" };
const thing = {
  id: "probe.thing",
  label: "Thing",
  description: "A thing with a field of each kind the connectors declare.",
  link_field: "link",
  retention_policy: { feed_days: 2 },
  fields: {
    title: { ...string, required: true },
    link: string,
    note: { ...string, max_length: 5 },
    words: { type: "array", items_type: "string" },
    pages: { type: "array", items_type: "url" },
    people: {
      type: "array",
      items_type: "object",
      max_items: 2,
      items_fields: {
        name: { ...string, required: true },
        email: { type: "email" },
      },
    },
    extra: { type: "object" },
    done: { type: "boolean" },
    count: { type: "integer", minimum: 1 },
    ratio: { type: "number", maximum: 1 },
    size: { type: "enum", enum_values: ["small", "large"] },
    url: { type: "url" },
    day: { type: "date" },
    at: { type: "datetime" },
    cover: { type: "thumbnail" },
  },
};
const task = {
  id: "probe.task",
  label: "Task",
  description: "A task beneath Marfa's own.",
  parent: "core.task",
  fields: {},
};

const item = (source_id: string, properties: Body = {}, more: Body = {}) => ({
  type: thing.id,
  source_id,
  properties: { title: source_id, ...properties },
  ...more,
});
const bulk = (...sent: Parameters<typeof item>): Asked => ({
  ask: ["POST", "/items/bulk", { atomic: false, items: [item(...sent)] }],
  as: sent[0],
});
const create = (...sent: Parameters<typeof item>): Asked => ({
  ask: ["POST", "/items", item(...sent)],
  as: sent[0],
});
const read = (name: string): Step => ({
  ask: ["GET", `/items/{${name}}?state=any&include=writer`],
});
const versions = (name: string): Step => ({
  ask: ["GET", `/items/{${name}}/versions`],
});
const patch = (name: string, version: number, properties: Body, more = {}) => ({
  ask: ["PATCH", `/items/{${name}}`, { version, properties, ...more }] as const,
});
const transition = (name: string, state: string): Step => ({
  ask: ["POST", `/items/{${name}}/transition`, { state }],
});
const drop = (name: string): Step => ({ ask: ["DELETE", `/items/{${name}}`] });
const restore = (name: string): Step => ({
  ask: ["POST", `/items/{${name}}/restore`],
});
const purge = (name: string): Step => ({
  ask: ["POST", `/items/{${name}}/purge`],
});
const parent = (from: string, to: string): Step => ({
  ask: [
    "POST",
    "/edges",
    { from_id: `{${from}}`, to_id: `{${to}}`, edge_type: "parent-of" },
  ],
});
const find = (filter: string): Step => ({
  ask: ["GET", `/items?type=${thing.id}&filter=${encodeURIComponent(filter)}`],
});
const list = (length: number): string =>
  JSON.stringify(Array.from({ length }, (_, at) => String(at)));

const person = { name: "A", email: "a@example.com" };
const png = Buffer.from("\x89PNG\r\n\x1a\n", "latin1").toString("base64");
const values: Record<string, unknown[]> = {
  title: ["", null, 1],
  note: ["five5", "👍👍👍👍👍", "", null, "sixsix", 1, "a\u0000"],
  words: [[], ["a"], null, "a", [1], [null]],
  pages: [["https://a.example", " https://a.example "], ["a"]],
  people: [
    [person, { name: "B" }],
    ["A"],
    [{}],
    [{ email: person.email }],
    [{ ...person, email: "a" }],
    [{ ...person, age: 1 }],
    [person, person, person],
  ],
  extra: [{}, { a: 1 }, "a", []],
  done: [true, false, null, "true", 1],
  count: [1, 0, 1.5, "1"],
  ratio: [1, 0.5, -3, 1.5, "1"],
  size: ["small", null, "", "medium", 1],
  url: [
    "https://a.example/x y",
    "mailto:a@example.com",
    " https://a.example ",
    "",
    "a.example",
    "/x",
    "https://",
    1,
  ],
  day: ["2026-02-28", "2026-02-30", "2026-02-28T00:00:00Z", ""],
  at: [
    "2026-02-28",
    "2026-02-28T10:00Z",
    "2026-02-28T10:00:00.123+02:00",
    "2026-02-28T10:00:00",
    "2026-02-30T10:00:00Z",
    "2026-02-28T24:00:00Z",
    "2026-02-28 10:00:00Z",
    "today",
    1,
  ],
  cover: [
    `data:image/png;base64,${png}`,
    `data:image/jpeg;base64,${png}`,
    "data:image/png;base64,AAAA",
    "https://a.example/a.png",
    null,
    1,
  ],
  undeclared: [{ any: 1 }, 1, null, "a\u0000"],
};

const steps: Step[] = [
  // Create, and the natural key.
  bulk("a"),
  read("a"),
  bulk("a"),
  bulk("a", { note: "new" }),
  read("a"),
  bulk("a", {}, { type: task.id }),
  bulk("none", {}, { type: "probe.none" }),
  create("b"),
  create("b"),
  create("b", { note: "new" }),
  create("b", {}, { type: task.id }),
  create("none", {}, { type: "probe.none" }),
  create("keyless", {}, { source_id: undefined }),
  bulk("b", {}, { version: 0 }),
  bulk("b", { title: 1 }, { version: 0 }),
  bulk("b", {}, { occurred_at: "2026-01-02T00:00:00.000Z" }),
  bulk("b", {}, { occurred_at: "2026-01-02T00:00:00.000Z" }),
  bulk("b", {}, { tags: ["x", "y"] }),
  bulk("b", {}, { tags: ["x", "y"] }),
  bulk("b", {}, { tags: ["y", "x"] }),
  bulk("b", {}, { tier: "library" }),
  bulk("b", {}, { read_only_reason: "mine" }),
  bulk("b", {}, { read_only_reason: "mine" }),
  read("b"),
  bulk("link", { link: "l" }),
  bulk("other", { link: "l" }),
  create("other", { link: "l" }),
  bulk("other"),
  bulk("other", { link: "l" }),

  // The connector's own moves.
  transition("a", "active"),
  transition("a", "archived"),
  read("a"),
  transition("a", "archived"),
  bulk("a", { note: "newer" }),
  transition("a", "active"),
  transition("a", "elsewhere"),
  drop("a"),
  read("a"),
  drop("a"),
  transition("a", "trashed"),
  transition("a", "archived"),
  bulk("a", { note: "back" }),
  create("a", { note: "back" }),
  patch("a", 3, { note: "back" }),
  restore("a"),
  read("a"),
  restore("a"),
  transition("a", "trashed"),
  read("a"),
  transition("a", "active"),
  purge("a"),
  drop("a"),
  purge("a"),
  purge("a"),
  drop("a"),
  restore("a"),
  transition("a", "active"),

  // A person's.
  bulk("p"),
  { person: "archive", item: "p" },
  read("p"),
  transition("p", "active"),
  read("p"),
  { person: "trash", item: "p" },
  read("p"),
  bulk("p"),
  create("p"),
  purge("p"),
  { person: "restore", item: "p" },
  read("p"),
  drop("p"),
  purge("p"),
  bulk("edited"),
  { person: "edit", item: "edited" },
  read("edited"),
  versions("edited"),
  drop("edited"),
  versions("edited"),
  purge("edited"),
  versions("edited"),

  // A cascade.
  ...["root", "child", "sibling", "leaf", "gone"].map((name) => bulk(name)),
  parent("root", "child"),
  parent("child", "leaf"),
  parent("root", "sibling"),
  parent("root", "gone"),
  drop("gone"),
  { person: "trash", item: "root" },
  ...["child", "leaf", "gone"].map(read),
  restore("root"),
  ...["child", "leaf", "gone"].map(read),
  transition("root", "trashed"),
  read("leaf"),
  transition("root", "active"),
  read("leaf"),

  // The feed's expiry, and what the source sends next.
  bulk("old", { link: "old" }),
  { expire: "old" },
  read("old"),
  { ...bulk("old", { link: "old" }), as: "new" },
  read("old"),
  read("new"),
  restore("old"),
  read("old"),
  bulk("older", { link: "older" }),
  { expire: "older" },
  { ...create("older", { link: "older" }), as: "newer" },
  read("older"),
  purge("older"),

  // Filters on a text.
  bulk("f1", { note: "One", words: ["One", "two"], count: 5 }),
  bulk("f2", { note: "one", words: [] }),
  bulk("f3", { note: "" }),
  bulk("f4", { words: ['a"b'] }),
  ...[
    'note eq "One"',
    'note eq "ONE"',
    'note eq ""',
    "note eq null",
    'note = "One"',
    'words eq "One"',
    'missing eq "One"',
    'note in ["One"]',
    'note in ["One" , "one"]',
    'note in ["ONE"]',
    'note in [""]',
    "note in []",
    "note in [null]",
    'note in ["One",]',
    'words in ["two"]',
    'words in ["a\\"b"]',
    "count in [5]",
    'count in ["5"]',
    `note in ${list(50)}`,
    `note in ${list(51)}`,
  ].map((filter) => find(`properties.${filter}`)),
  find('note eq "One"'),
  find(""),

  // What a field takes.
  { ask: ["GET", "/types/core.task"] },
  bulk("t", { status: "in_progress", priority: "high" }, { type: task.id }),
  bulk("t", { status: "done" }, { type: task.id }),
  bulk("t", { priority: "none" }, { type: task.id }),
  ...Object.entries(values).flatMap(([field, sent]) =>
    sent.map((value, at) =>
      create(`${field}-${String(at)}`, { [field]: value }),
    ),
  ),
  create("bare", { title: undefined }),
  bulk("url-2", { url: " https://a.example " }),
  bulk("n", { note: "n", loose: 1 }),
  patch("n", 1, { note: null }),
  patch("n", 1, { looser: null }),
  patch("n", 1, { loose: null }),
  bulk("n", { loose: null }),
  bulk("n", { looser: null }),
  read("n"),
  patch("n", 1, { title: null }),
  bulk("n", { title: null }),
  bulk("n", { note: null }),
  read("n"),
  bulk("m", { note: "m" }),
  patch("m", 1, { note: "new" }),
  patch("m", 1, { note: "late" }),
  patch("m", 1, { done: true, note: null }),
  patch("m", 1, { done: false }, { version_match: "exact" }),
  patch("m", 1, { done: "no" }),
  patch("m", 9, { done: true }),
  ...[3, 4].map((version) =>
    patch(
      "m",
      version,
      { title: "m", note: null, loose: null },
      { properties_mode: "replace" },
    ),
  ),
];

async function send(
  { url, key }: Pick<Side, "url" | "key">,
  [method, path, body]: Ask,
) {
  const response = await fetch(url + path, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body !== undefined && { "Content-Type": "application/json" }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as Body };
}

async function eventsAfter(
  { url, key }: Side,
  cursor: string | undefined,
): Promise<{ events: Body[]; cursor: string }> {
  const stop = new AbortController();
  const { body } = await fetch(`${url}/events`, {
    headers: {
      Authorization: `Bearer ${key}`,
      ...(cursor !== undefined && { "Last-Event-ID": cursor }),
    },
    signal: stop.signal,
  });
  let text = "";
  try {
    for await (const chunk of body?.pipeThrough(new TextDecoderStream()) ??
      []) {
      text += chunk;
      const events = [...text.matchAll(/^data: (.*)\n\n/gm)].map(
        ([, data]) => JSON.parse(data ?? "") as Body,
      );
      const live = events.at(-1);
      if (live?.["event_type"] === "stream_live")
        return { events: events.slice(1, -1), cursor: String(live["cursor"]) };
    }
  } finally {
    stop.abort();
  }
  throw new Error(`the stream ended early: ${text}`);
}

function shape(type: Body): unknown {
  const told = (key: string, value: unknown): unknown =>
    ["label", "description"].includes(key) && typeof value === "string"
      ? undefined
      : value;
  return JSON.parse(JSON.stringify(canonicalType(type)["fields"], told));
}

async function told(side: Side): Promise<unknown[]> {
  const ids = new Map<string, string>();
  const names = new Map<unknown, string>();
  const nameOf = (id: unknown) =>
    id === undefined || id === null ? null : (names.get(id) ?? "unnamed");
  const idOf = (name: string): string => {
    const id = ids.get(name);
    if (id === undefined) throw new Error(`no item is named ${name}`);
    return id;
  };
  const me = (await send(side, ["GET", "/keys/current"])).body;
  const writer = (held: unknown): unknown => {
    if (held === undefined || held === null) return held;
    const { kind, id, name } = held as Body;
    return id === me["id"] && name === me["label"]
      ? `the connector's ${String(kind)}`
      : "another's";
  };
  const itemOf = (held: Body) => ({
    ...Object.fromEntries(
      ["state", "tier", "version", "properties", "trashed_by_server"].map(
        (name) => [name, held[name]],
      ),
    ),
    item: nameOf(held["id"]),
    source_id: held["source_id"] ?? null,
    trashed_with: nameOf(held["trashed_with"]),
    writer: writer(held["writer"]),
    state_writer: writer(held["state_writer"]),
  });
  const answerTo = async (step: Step): Promise<Body> => {
    if ("person" in step) {
      await side.person(step.person, idOf(step.item));
      return {};
    }
    if ("expire" in step) {
      await side.expire(idOf(step.expire));
      return {};
    }
    const asked = JSON.stringify(step.ask).replace(
      /\{(\w+)\}/g,
      (_, name: string) => idOf(name),
    );
    const { status, body } = await send(side, JSON.parse(asked) as Ask);
    const { item, results, data, error } = body as {
      item?: Body;
      results?: (Body & { error?: Body })[];
      data?: Body[];
      error?: Body;
    };
    const made = item?.["id"] ?? results?.[0]?.["id"];
    if (step.as !== undefined && typeof made === "string" && !names.has(made)) {
      names.set(made, step.as);
      ids.set(step.as, made);
    }
    return {
      status,
      code: error?.["code"],
      acknowledged: body["acknowledged"],
      item: item && itemOf(item),
      results: results?.map(({ id, outcome, reason, error }) => ({
        item: nameOf(id),
        outcome,
        reason,
        code: error?.["code"],
      })),
      listed: data?.map(({ id }) => nameOf(id)).sort(),
      fields: body["fields"] === undefined ? undefined : shape(body),
    };
  };

  const answers: unknown[] = [];
  let { cursor } = await eventsAfter(side, undefined);
  for (const step of steps) {
    const answer = await answerTo(step);
    const after = await eventsAfter(side, cursor);
    cursor = after.cursor;
    const events = after.events.map(({ event_type, item }) => [
      event_type,
      nameOf((item as Body | undefined)?.["id"]),
    ]);
    answers.push({ step: JSON.stringify(step), ...answer, events });
  }
  return answers;
}

const real = new ProofServer();
const stub = new ScriptedServer("rss", { types: [thing.id, task.id] });
let marfa: Side;
let scripted: Side;

beforeAll(async () => {
  const wide = {
    type_permissions: { "*": "write" },
    edge_permissions: { "*": "write" },
  };
  const { url, key } = await real.boot();
  const owner = { url, key };
  for (const type of [thing, task]) {
    const made = await send(owner, ["POST", "/types", { version: 0, ...type }]);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
  }
  const connector = await connectorKey(url, "rss");
  await real.updateKey(connector.id, wide);
  const doors: Record<Move, [method: string, path: string, body?: Body]> = {
    archive: ["POST", "/transition", { state: "archived" }],
    edit: ["PATCH", "", { version: 1, properties: { note: "mine" } }],
    restore: ["POST", "/restore"],
    trash: ["DELETE", ""],
  };
  marfa = {
    url,
    key: connector.key,
    person: (move, id) => {
      const [method, path, body] = doors[move];
      return send(owner, [method, `/items/${id}${path}`, body]);
    },
    expire: (id) => real.expire([id], 3),
  };

  await stub.start();
  stub.grants = wide;
  for (const type of [thing, task]) stub.installType(type);
  scripted = {
    url: stub.url,
    key: stub.key,
    person: (move, id) =>
      ({
        archive: () => stub.transition(id, "archived"),
        edit: () => stub.edit(id, { note: "mine" }),
        restore: () => stub.restore(id),
        trash: () => stub.trash(id),
      })[move](),
    expire: (id) => stub.trash(id, null),
  };
}, 60_000);

afterAll(async () => {
  await Promise.all([real.stop(), stub.stop()]);
});

it("answers and announces what the pinned Marfa does", async () => {
  expect(await told(scripted)).toEqual(await told(marfa));
});
