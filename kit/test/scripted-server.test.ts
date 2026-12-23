import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ScriptedRefusal, ScriptedServer } from "./scripted-server.js";

// The scripted server stands in for the pinned server in every other test, so
// each answer here is held to what the pinned server (`vendor/marfa-server`) gives.

let server: ScriptedServer;
beforeEach(async () => {
  server = await new ScriptedServer("test", { types: ["test.entry"] }).start();
});
afterEach(async () => {
  await server.stop();
});

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

async function call(
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> {
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${server.key}`,
      ...(body !== undefined && { "Content-Type": "application/json" }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

function typed(
  id: string,
  extra: Record<string, unknown> = {},
): [string, Record<string, unknown>] {
  return [id, { id, version: 0, fields: {}, ...extra }];
}

describe("a move between states", () => {
  async function versions(id: string): Promise<number[]> {
    const { body } = await call("GET", `/items/${id}/versions`);
    return (body["data"] as { version: number }[]).map((v) => v.version);
  }

  it("writes no snapshot on a restore or a transition, and one on a write", async () => {
    const row = server.insert("a:1", { title: "One" }, "test.entry");
    server.touch("a:1", { title: "Two" });
    expect(await versions(row.id)).toEqual([1]);

    server.trash(row.id);
    expect((await call("POST", `/items/${row.id}/restore`)).status).toBe(200);
    expect(await versions(row.id)).toEqual([1]);

    for (const state of ["archived", "active"]) {
      const moved = await call("POST", `/items/${row.id}/transition`, {
        state,
      });
      expect(moved.status).toBe(200);
    }
    expect(await versions(row.id)).toEqual([1]);
    expect(row.version).toBe(2);

    // The witness: a write that moves the version does leave one.
    const written = await call("PATCH", `/items/${row.id}`, {
      version: 2,
      properties: { title: "Three" },
    });
    expect(written.status).toBe(200);
    expect(await versions(row.id)).toEqual([1, 2]);
  });
});

describe("a type filter", () => {
  beforeEach(() => {
    for (const [id, type] of [
      typed("test.base"),
      typed("test.base.child"),
      typed("acme.mid", { parent: "test.base" }),
      typed("acme.leaf", { parent: "acme.mid" }),
      typed("test.other"),
    ]) {
      server.types.set(id, type);
      server.insert(`${id}:1`, {}, id);
    }
    server.grants.type_permissions = { "*": "read" };
  });

  const names = (rows: unknown): string[] =>
    (rows as { type: string }[]).map((row) => row.type).sort();

  it("lists a type, every type whose identifier begins with it and a dot, and every type whose chain of parents reaches it", async () => {
    const { body } = await call("GET", "/items?type=test.base");
    expect(names(body["data"])).toEqual([
      "acme.leaf",
      "acme.mid",
      "test.base",
      "test.base.child",
    ]);
  });

  it("leaves out of a page every row of a type the key cannot read, as though it were not there", async () => {
    server.grants.type_permissions = { "test.*": "read" };
    const { body } = await call("GET", "/items?type=test.base");
    expect(names(body["data"])).toEqual(["test.base", "test.base.child"]);
  });

  // `search-and-filters/type-unreadable` and `type-unreadable-grant`.
  it("refuses a type 403 type_not_permitted, naming it and read, where the key reads nothing under it", async () => {
    server.grants.type_permissions = { "test.*": "read" };
    const refused = await call("GET", "/items?type=acme.mid");
    expect(refused.status).toBe(403);
    expect(refused.body["error"]).toMatchObject({
      code: "type_not_permitted",
      details: { grant: { kind: "type", name: "acme.mid", level: "read" } },
    });
    // The witness: a type under it the key reads makes it a listing again.
    server.grants.type_permissions = { "test.*": "read", "acme.leaf": "read" };
    const listed = await call("GET", "/items?type=acme.mid");
    expect(listed.status).toBe(200);
    expect(names(listed.body["data"])).toEqual(["acme.leaf"]);
  });

  it("lists a type with nothing under it alone", async () => {
    const { body } = await call("GET", "/items?type=test.other");
    expect(names(body["data"])).toEqual(["test.other"]);
  });

  it("does not take a name that only begins with another's characters for its subtree", async () => {
    server.types.set(...typed("test.basement"));
    server.insert("test.basement:1", {}, "test.basement");
    const { body } = await call("GET", "/items?type=test.base");
    expect(names(body["data"])).not.toContain("test.basement");
  });

  it("streams the same subtree it lists", async () => {
    const abort = new AbortController();
    const response = await fetch(`${server.url}/events?type=test.base`, {
      headers: {
        Authorization: `Bearer ${server.key}`,
        "Last-Event-ID": "0",
      },
      signal: abort.signal,
    });
    const decoder = new TextDecoder();
    let text = "";
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      text += decoder.decode(chunk, { stream: true });
      if (text.includes("event: stream_live")) break;
    }
    abort.abort();
    const streamed = [...text.matchAll(/"type":"([^"]+)"/g)]
      .map((match) => match[1])
      .sort();
    expect(streamed).toEqual([
      "acme.leaf",
      "acme.mid",
      "test.base",
      "test.base.child",
    ]);
  });
});

describe("a stale update to a link", () => {
  beforeEach(() => {
    server.types.set(...typed("test.entry", { link_field: "vendor_id" }));
  });

  const stale = (id: string, properties: Record<string, unknown>) =>
    call("PATCH", `/items/${id}`, { version: 1, properties });

  it("is judged on the properties it leaves, not on the ones it sent", async () => {
    const mine = server.insert(
      "a:1",
      { vendor_id: "u1", title: "t0" },
      "test.entry",
    );
    // Someone else moves the row's link on, and another row takes the one it
    // left; the stale write only repeats the link it started from.
    server.touch("a:1", { vendor_id: "u9" });
    server.insert("b:1", { vendor_id: "u1" }, "test.entry");

    const answer = await stale(mine.id, { vendor_id: "u1", title: "x" });
    expect(answer.status).toBe(200);
    expect(mine.properties).toEqual({ vendor_id: "u9", title: "x" });
  });

  it("is refused where the properties it leaves take a link another row holds, and lands where none does", async () => {
    const mine = server.insert(
      "c:1",
      { vendor_id: "c1", title: "t0" },
      "test.entry",
    );
    server.touch("c:1", { title: "t1" });
    server.insert("d:1", { vendor_id: "c2" }, "test.entry");

    const refused = await stale(mine.id, { vendor_id: "c2" });
    expect(refused.status).toBe(409);
    expect((refused.body["error"] as { code: string }).code).toBe("link_taken");
    expect(mine.properties["vendor_id"]).toBe("c1");

    const landed = await stale(mine.id, { vendor_id: "c3" });
    expect(landed.status).toBe(200);
    expect(mine.properties).toEqual({ vendor_id: "c3", title: "t1" });
  });
});

describe("a move of an edge's end", () => {
  function kind(id: string, cardinality: string, targets = ["*"]) {
    server.edgeTypes.set(id, {
      id,
      cardinality,
      from_type_constraints: ["*"],
      to_type_constraints: targets,
      cascade_on_delete: "orphan",
      property_schema: {},
    });
  }

  function refusal(move: () => unknown): Record<string, unknown> {
    try {
      move();
    } catch (error) {
      if (!(error instanceof ScriptedRefusal)) throw error;
      return { status: error.status, code: error.code, ...error.details };
    }
    throw new Error("the move was not refused");
  }

  const rows = () =>
    ["a", "b", "c", "d"].map(
      (name) => server.insert(`${name}:1`, {}, "test.entry").id,
    );

  it("refuses an end whose other end may hold many of the type, or both ends at once, and moves nothing", () => {
    const [a = "", b = "", c = "", d = ""] = rows();
    kind("test.many", "many-to-many");
    const many = server.drawEdge(a, b, "test.many");
    for (const end of ["from_id", "to_id"] as const) {
      expect(refusal(() => server.updateEdge(many.id, { [end]: c }))).toEqual({
        status: 400,
        code: "validation_error",
        errors: [{ path: `/${end}` }],
      });
    }
    const parent = server.drawEdge(a, c, "parent-of");
    expect(
      refusal(() => server.updateEdge(parent.id, { to_id: d })),
    ).toMatchObject({ code: "validation_error" });
    expect(
      refusal(() => server.updateEdge(parent.id, { from_id: b, to_id: d })),
    ).toMatchObject({ code: "validation_error" });
    kind("test.in", "many-to-one");
    const placed = server.drawEdge(a, b, "test.in");
    expect(
      refusal(() => server.updateEdge(placed.id, { from_id: c })),
    ).toMatchObject({ code: "validation_error" });
    expect(server.edges.map((edge) => [edge.from_id, edge.to_id])).toEqual([
      [a, b],
      [a, c],
      [a, b],
    ]);

    // The witness: the end each type lets move does.
    expect(server.updateEdge(parent.id, { from_id: b }).from_id).toBe(b);
    expect(server.updateEdge(placed.id, { to_id: d }).to_id).toBe(d);
  });

  it("refuses a one-to-one end onto a row that holds one, a target its constraint refuses, a missing row and a self-loop", () => {
    const [a = "", b = "", c = "", d = ""] = rows();
    kind("test.one", "one-to-one");
    const one = server.drawEdge(a, b, "test.one");
    server.drawEdge(c, d, "test.one");
    expect(refusal(() => server.updateEdge(one.id, { to_id: d }))).toEqual({
      status: 400,
      code: "edge_constraint_violation",
      constraint: "cardinality",
      edge_type: "test.one",
      to_id: d,
    });
    expect(
      refusal(() => server.updateEdge(one.id, { from_id: "missing" })),
    ).toMatchObject({ status: 404, code: "item_not_found" });
    expect(
      refusal(() => server.updateEdge(one.id, { from_id: b })),
    ).toMatchObject({ code: "edge_cycle" });
    kind("test.narrow", "many-to-one", ["test.other"]);
    const other = server.insert("e:1", {}, "test.other").id;
    const narrow = server.drawEdge(a, other, "test.narrow");
    expect(
      refusal(() => server.updateEdge(narrow.id, { to_id: b })),
    ).toMatchObject({
      code: "edge_constraint_violation",
      target_type: "test.entry",
    });
    expect(server.updateEdge(one.id, { properties: {} }).to_id).toBe(b);
  });
});

describe("the bulk door", () => {
  const entry = {
    type: "test.entry",
    source_id: "a:1",
    properties: { title: "One" },
  };

  it("refuses an entry of a type the key may not write, and creates it where the key may", async () => {
    server.types.set(...typed("test.entry"));
    server.grants = { type_permissions: { "test.entry": "read" } };
    const refused = await call("POST", "/items/bulk", {
      items: [entry],
      atomic: false,
    });
    expect(refused.body["results"]).toMatchObject([
      { outcome: "errored", error: { code: "type_not_permitted" } },
    ]);
    expect(server.rows).toEqual([]);

    server.grants = { type_permissions: { "test.entry": "write" } };
    const created = await call("POST", "/items/bulk", {
      items: [entry],
      atomic: false,
    });
    expect(created.body["results"]).toMatchObject([{ outcome: "created" }]);
    expect(server.rows).toHaveLength(1);
  });

  const items = (...entries: Record<string, unknown>[]) =>
    call("POST", "/items/bulk", {
      items: entries.map((more, at) => ({
        ...entry,
        source_id: `new:${String(at)}`,
        version: 0,
        ...more,
      })),
      atomic: false,
    });

  it("creates an item with its tags and edges, and refuses the whole entry for one bad edge", async () => {
    server.types.set(...typed("test.entry"));
    server.edgeTypes.set("test.one", {
      id: "test.one",
      cardinality: "many-to-one",
      from_type_constraints: ["test.entry"],
      to_type_constraints: ["test.entry"],
    });
    server.grants = {
      type_permissions: { "test.entry": "write" },
      edge_permissions: { "test.one": "write", "test.none": "write" },
    };
    const { id } = server.insert("a:1", {}, "test.entry");
    const other = server.insert("a:2", {}, "test.entry").id;
    const outside = server.insert("a:3", {}, "test.other").id;
    const binned = server.insert("a:4", {}, "test.entry").id;
    server.trash(binned);
    const { body } = await items(
      { edges: { "test.one": [id] }, tags: ["b", "a", "b"] },
      { edges: { "test.one": [binned] } },
      { edges: { "test.one": [id, other] } },
      { edges: { "test.one": [outside] } },
      { edges: { "test.none": [id] } },
      { edges: { "test.kept-from-it": [id] } },
      { source_id: "a:1", edges: { "test.one": [id] } },
    );
    expect(body["results"]).toMatchObject([
      { outcome: "created" },
      { outcome: "errored", error: { code: "item_not_found" } },
      { outcome: "errored", error: { code: "edge_constraint_violation" } },
      { outcome: "errored", error: { code: "edge_constraint_violation" } },
      { outcome: "errored", error: { code: "edge_type_not_found" } },
      { outcome: "errored", error: { code: "edge_type_not_permitted" } },
      { outcome: "errored", error: { code: "ancestor_unavailable" } },
    ]);
    const made = server.row("new:0");
    expect(server.targetsOf(made.id, "test.one")).toEqual([id]);
    expect(server.tags.get(made.id)).toEqual(["b", "a"]);
    expect(made.version).toBe(1);
    expect(server.rows).toHaveLength(5);
  });

  it.each([
    ["blank to Marfa alone", ["ok", "\u0085"], "/items/1/tags/1"],
    ["with half a surrogate pair", ["\ud800"], "/items/1/tags/0"],
    ["too long", ["x".repeat(129)], "/items/1/tags/0"],
    ["dots", [".."], "/items/1/tags/0"],
    [
      "one too many",
      Array.from({ length: 101 }, (_, at) => `t${String(at)}`),
      "/items/1/tags",
    ],
  ])("refuses the whole page for a tag that is %s", async (_, tags, path) => {
    server.types.set(...typed("test.entry"));
    expect(await items({}, { tags })).toMatchObject({
      status: 400,
      body: {
        error: { code: "validation_error", details: { errors: [{ path }] } },
      },
    });
    expect(server.rows).toEqual([]);
  });
});

// `edges/read-hydrated-withheld`, `edges/read-item-withheld` and
// `edges/read-list-withheld`: a read leaves out an edge whose edge type the key
// may not read, or whose source item's type it may not read. Each read is
// shown beside the same read with the grant, so a read that leaves an edge
// out cannot be one that never returned it.
describe("an edge the key may not read", () => {
  let source: string;
  let target: string;

  beforeEach(() => {
    server.types.set(...typed("test.entry"));
    source = server.insert("a:1", {}, "test.entry").id;
    target = server.insert("a:2", {}, "test.entry").id;
    server.drawEdge(source, target, "test.blocks");
    server.drawEdge(source, target, "test.secret");
  });

  const kinds = (edges: unknown): string[] =>
    (edges as { edge_type: string }[]).map((edge) => edge.edge_type).sort();

  const blocks = (item: unknown): string[] =>
    Object.keys((item as { edges: Record<string, unknown> }).edges).sort();

  async function stream(): Promise<string[]> {
    const abort = new AbortController();
    const response = await fetch(`${server.url}/events`, {
      headers: {
        Authorization: `Bearer ${server.key}`,
        "Last-Event-ID": "0",
      },
      signal: abort.signal,
    });
    const decoder = new TextDecoder();
    let text = "";
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      text += decoder.decode(chunk, { stream: true });
      if (text.includes("event: stream_live")) break;
    }
    abort.abort();
    return [...text.matchAll(/"edge_type":"(test\.[a-z]+)"/g)]
      .map((match) => match[1] ?? "")
      .sort();
  }

  const reads: {
    name: string;
    read: () => Promise<string[]>;
  }[] = [
    {
      name: "POST /items/lookup",
      read: async () =>
        blocks(
          (
            (
              await call("POST", "/items/lookup", {
                type: "test.entry",
                ids: [source],
                include: ["edges"],
              })
            ).body["data"] as unknown[]
          )[0],
        ),
    },
    {
      name: "GET /items/{id}",
      read: async () =>
        blocks((await call("GET", `/items/${source}`)).body["item"]),
    },
    {
      name: "GET /items with the edges included",
      read: async () =>
        blocks(
          (
            (await call("GET", "/items?include=edges")).body[
              "data"
            ] as unknown[]
          ).find((row) => (row as { id: string }).id === source),
        ),
    },
    {
      name: "GET /items/{id}/edges",
      read: async () =>
        kinds((await call("GET", `/items/${source}/edges`)).body["data"]),
    },
    {
      name: "GET /items/{id}/backrefs",
      read: async () =>
        kinds((await call("GET", `/items/${target}/backrefs`)).body["data"]),
    },
    {
      name: "GET /edges",
      read: async () => kinds((await call("GET", "/edges")).body["data"]),
    },
    { name: "GET /events", read: stream },
  ];

  for (const { name, read } of reads) {
    it(`is left out of ${name}, and carried once the key holds the grant`, async () => {
      server.grants = { edge_permissions: { "test.blocks": "read" } };
      expect(await read()).toEqual(["test.blocks"]);

      server.grants = {
        edge_permissions: { "test.blocks": "read", "test.secret": "read" },
      };
      expect(await read()).toEqual(["test.blocks", "test.secret"]);
    });
  }

  it("is read by a write grant, a namespace wildcard and the global wildcard, and by nothing else", async () => {
    const held = async (edge_permissions: Record<string, string>) => {
      server.grants = { edge_permissions };
      return blocks(
        (
          (
            await call("POST", "/items/lookup", {
              type: "test.entry",
              ids: [source],
              include: ["edges"],
            })
          ).body["data"] as unknown[]
        )[0],
      );
    };
    expect(await held({ "test.blocks": "write" })).toEqual(["test.blocks"]);
    expect(await held({ "test.*": "read" })).toEqual([
      "test.blocks",
      "test.secret",
    ]);
    expect(await held({ "*": "read" })).toEqual(["test.blocks", "test.secret"]);
    expect(await held({ "tes.*": "read", "test.blocksmith": "read" })).toEqual(
      [],
    );
    expect(await held({})).toEqual([]);
  });

  it("leaves no empty block behind where every edge of a type is withheld", async () => {
    server.grants = { edge_permissions: { "test.blocks": "read" } };
    const { body } = await call("GET", `/items/${source}`);
    expect(body["item"]).toHaveProperty("edges", {
      "test.blocks": {
        data: [expect.objectContaining({ edge_type: "test.blocks" })],
        next_cursor: null,
      },
    });
  });

  it("is left out where the key may not read the type of its source, and carried where it may", async () => {
    server.types.set(...typed("test.other"));
    const foreign = server.insert("b:1", {}, "test.other").id;
    server.drawEdge(foreign, target, "test.refers");
    const backrefs = async () =>
      kinds((await call("GET", `/items/${target}/backrefs`)).body["data"]);

    // The anchor's type is read, the source's is not.
    server.grants = {
      edge_permissions: { "test.refers": "read" },
      type_permissions: { "test.entry": "read" },
    };
    expect(await backrefs()).toEqual([]);

    server.grants = {
      edge_permissions: { "test.refers": "read" },
      type_permissions: { "test.entry": "read", "test.other": "read" },
    };
    expect(await backrefs()).toEqual(["test.refers"]);
  });

  it("is read as one with no type to refuse where its source row cannot be found", async () => {
    server.grants = { edge_permissions: { "test.blocks": "read" } };
    server.edges = server.edges.map((edge) => ({
      ...edge,
      source_id: "gone",
    }));
    expect(kinds((await call("GET", "/edges")).body["data"])).toEqual([
      "test.blocks",
    ]);
  });

  it("is not read where an exact none shadows a broader read", async () => {
    server.grants = {
      edge_permissions: { "test.blocks": "none", "test.*": "read" },
    };
    expect(kinds((await call("GET", "/edges")).body["data"])).toEqual([
      "test.secret",
    ]);
    server.grants = { edge_permissions: { "test.*": "read" } };
    expect(kinds((await call("GET", "/edges")).body["data"])).toEqual([
      "test.blocks",
      "test.secret",
    ]);
  });

  for (const door of ["edges", "backrefs"]) {
    it(`is not listed by GET /items/{id}/${door} for an anchor the key may not read, which answers as a missing item`, async () => {
      server.types.set(...typed("test.other"));
      const anchor = server.insert("b:1", {}, "test.other").id;
      server.drawEdge(anchor, anchor, "test.blocks");
      server.grants = {
        edge_permissions: { "*": "read" },
        type_permissions: { "test.entry": "read" },
      };
      const refused = await call("GET", `/items/${anchor}/${door}`);
      expect(refused.status).toBe(404);
      expect(refused.body["error"]).toMatchObject({ code: "item_not_found" });
      const absent = await call(
        "GET",
        `/items/0190a000-0000-7000-8000-ffffffffffff/${door}`,
      );
      expect(absent.status).toBe(404);
      expect(absent.body["error"]).toMatchObject({ code: "item_not_found" });

      server.grants = {
        edge_permissions: { "*": "read" },
        type_permissions: { "test.entry": "read", "test.other": "read" },
      };
      const read = await call("GET", `/items/${anchor}/${door}`);
      expect(read.status).toBe(200);
      expect(kinds(read.body["data"])).toEqual(["test.blocks"]);
    });

    it(`refuses GET /items/{id}/${door} 403 for a key that reaches no type, before the anchor is looked at`, async () => {
      const anchor = server.insert("b:1", {}, "test.entry").id;
      server.grants = {
        edge_permissions: { "*": "read" },
        type_permissions: { "test.entry": "none" },
      };
      for (const id of [anchor, "0190a000-0000-7000-8000-ffffffffffff"]) {
        const refused = await call("GET", `/items/${id}/${door}`);
        expect(refused.status).toBe(403);
        expect(refused.body["error"]).toMatchObject({
          code: "type_not_permitted",
        });
      }

      server.grants = {
        edge_permissions: { "*": "read" },
        type_permissions: { "test.entry": "read" },
      };
      expect((await call("GET", `/items/${anchor}/${door}`)).status).toBe(200);
    });
  }

  it("is left out of a GET /edges page after the page is cut, so the page is short and its cursor goes on", async () => {
    // Newest first: test.secret (withheld) heads the listing, test.blocks
    // follows. Filtering before the cut would put test.blocks on the first
    // page and end the listing there.
    server.grants = { edge_permissions: { "test.blocks": "read" } };
    const first = await call("GET", "/edges?limit=1");
    expect(first.body["data"]).toEqual([]);
    expect(first.body["next_cursor"]).toBe("1");
    const second = await call("GET", "/edges?limit=1&cursor=1");
    expect(kinds(second.body["data"])).toEqual(["test.blocks"]);
    expect(second.body["next_cursor"]).toBeNull();
  });

  it("is carried by a write, as a read carries it, and by no move between states", async () => {
    server.grants = { edge_permissions: { "test.blocks": "read" } };
    const answers = [
      await call("DELETE", `/items/${source}`),
      await call("POST", `/items/${source}/restore`),
      await call("POST", `/items/${source}/transition`, { state: "archived" }),
    ];
    expect(answers[0]?.status).toBe(200);
    for (const answer of answers.slice(1)) {
      expect(answer.status).toBe(200);
      expect(answer.body["item"]).not.toHaveProperty("edges");
    }
    const written = await call("PATCH", `/items/${source}`, {
      version: (answers[2]?.body["item"] as { version: number }).version,
      properties: {},
    });
    expect(written.status).toBe(200);
    expect(blocks(written.body["item"])).toEqual(["test.blocks"]);
  });

  it("is left out of a page cut before it, which keeps the cursor of the whole listing", async () => {
    const [readable] = server.edges.filter(
      (edge) => edge.edge_type === "test.blocks",
    );
    if (readable === undefined) throw new Error("no readable edge");
    server.removeEdge(readable.id);
    server.drawEdge(source, target, "test.blocks");
    server.grants = { edge_permissions: { "test.blocks": "read" } };
    const first = await call("GET", `/items/${source}/edges?limit=1`);
    expect(first.body["data"]).toEqual([]);
    expect(first.body["next_cursor"]).toBe("1");
    const second = await call("GET", `/items/${source}/edges?limit=1&cursor=1`);
    expect(kinds(second.body["data"])).toEqual(["test.blocks"]);
    expect(second.body["next_cursor"]).toBeNull();
  });

  it("keeps the cursor of a hydrated block cut at its cap", async () => {
    server.edgePageCap = 1;
    server.grants = { edge_permissions: { "test.blocks": "read" } };
    const third = server.insert("a:3", {}, "test.entry").id;
    server.drawEdge(source, third, "test.blocks");
    const { body } = await call("GET", `/items/${source}`);
    const block = (
      body["item"] as {
        edges: Record<string, { data: unknown[]; next_cursor: string | null }>;
      }
    ).edges["test.blocks"];
    expect(block?.data).toHaveLength(1);
    expect(block?.next_cursor).toBe("1");
  });

  it("is still announced as removed on the stream where its source was purged, for a key that reads its kind and type", async () => {
    server.grants = { edge_permissions: { "test.blocks": "read" } };
    server.purge("a:1");
    expect(await stream()).toEqual(["test.blocks", "test.blocks"]);
  });
});

describe("the owner's items of a mapped type", () => {
  const type = "common.task";
  let mine: string;
  let own: string;

  beforeEach(() => {
    server.types.set(...typed(type, { link_field: "ref" }));
    server.mapping.kinds["entry"] = { enabled: true, target_type: type };
    mine = server.insert(undefined, { ref: "r1" }, type, "app").id;
    own = server.insert("a:1", { ref: "r2" }, type).id;
  });

  const choose = (on: boolean): void => {
    const kind = server.mapping.kinds["entry"];
    if (kind !== undefined) kind.owner_items = on;
  };

  async function found(...links: string[]): Promise<string[]> {
    const { body } = await call("POST", "/items/lookup", { type, links });
    return (body["data"] as { id: string }[]).map((row) => row.id).sort();
  }

  async function streamedFrom(): Promise<string[]> {
    const abort = new AbortController();
    const response = await fetch(`${server.url}/events`, {
      headers: { Authorization: `Bearer ${server.key}`, "Last-Event-ID": "0" },
      signal: abort.signal,
    });
    const decoder = new TextDecoder();
    let text = "";
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      text += decoder.decode(chunk, { stream: true });
      if (text.includes("event: stream_live")) break;
    }
    abort.abort();
    return [...text.matchAll(/"from_id":"([^"]+)"/g)]
      .map((match) => match[1] ?? "")
      .sort();
  }

  it("are answered to a lookup by link only while owner_items is on", async () => {
    expect(await found("r1", "r2")).toEqual([own]);
    choose(true);
    expect(await found("r1", "r2")).toEqual([mine, own].sort());
  });

  it("are never opened on a former target, where a rewrite reads the connector's own", async () => {
    choose(true);
    server.saveMapping();
    server.types.set(...typed("common.other"));
    server.mapping.kinds["entry"] = {
      enabled: true,
      target_type: "common.other",
      owner_items: true,
    };
    server.mapping.rewrites = [
      { number: 1, version: 2, kinds: ["entry"], requested_at: "2026-09-25" },
    ];
    server.saveMapping();
    const { body } = await call("GET", `/items?type=${type}`);
    expect((body["data"] as { id: string }[]).map((row) => row.id)).toEqual([
      own,
    ]);
  });

  it("are opened by owner_items only on a two-way kind, which alone answers it", async () => {
    choose(true);
    server.kindDirections["entry"] = "in";
    const { body } = await call("GET", "/plugins/test/connector/mapping");
    const kinds = body["kinds"] as Record<string, Record<string, unknown>>;
    expect(kinds["entry"]).not.toHaveProperty("owner_items");
    expect(await found("r1")).toEqual([]);
    server.kindDirections["entry"] = "both";
    expect(await found("r1")).toEqual([mine]);
  });

  it("never take in an item another connector holds, by its source, a claim or what it keeps", async () => {
    choose(true);
    const kept = server.insert(undefined, { ref: "r3" }, type, "kept").id;
    const claimed = server.insert(undefined, { ref: "r4" }, type, "claimed").id;
    expect(await found("r3", "r4")).toEqual([kept, claimed].sort());
    server.states.set("kept", {});
    server.connectorSources.add("claimed");
    expect(await found("r1", "r3", "r4")).toEqual([mine]);
  });

  it("withhold the edges from the owner's item on the stream and the edge doors until the choice is on", async () => {
    server.grants = { edge_permissions: { "test.blocks": "read" } };
    server.drawEdge(mine, own, "test.blocks");
    server.drawEdge(own, mine, "test.blocks");
    const listed = async (): Promise<string[]> =>
      (
        (await call("GET", "/edges?edge_type=test.blocks")).body["data"] as {
          from_id: string;
        }[]
      )
        .map((edge) => edge.from_id)
        .sort();
    expect(await listed()).toEqual([own]);
    expect(await streamedFrom()).toEqual([own]);
    choose(true);
    expect(await listed()).toEqual([mine, own].sort());
    expect(await streamedFrom()).toEqual([mine, own].sort());
  });
});

describe("a conflicted copy a client asks for", () => {
  const copyId = "0190b000-0000-7000-8000-000000000001";

  it("answers a malformed request 400 before it looks for the original", async () => {
    const asked = {
      conflicted_copy_of: "0190a000-0000-7000-8000-00000000ffff",
      type: "test.entry",
      properties: { title: "Mine" },
    };

    const named = await call("POST", "/items", {
      ...asked,
      id: copyId,
      source: "test",
    });
    expect(named.status).toBe(400);
    expect(named.body["error"]).toMatchObject({
      code: "validation_error",
      details: { field: "source" },
    });

    const unnamed = await call("POST", "/items", asked);
    expect(unnamed.status).toBe(400);
    expect(unnamed.body["error"]).toMatchObject({
      code: "missing_required_field",
      details: { field: "id" },
    });

    const missing = await call("POST", "/items", { ...asked, id: copyId });
    expect(missing.status).toBe(404);
    expect(missing.body["error"]).toMatchObject({ code: "item_not_found" });
  });

  it("gives the copy the original's edges a second copy may hold and its key could write, and none in the bin", async () => {
    server.grants = {
      type_permissions: { "test.entry": "write" },
      edge_permissions: {
        references: "write",
        "parent-of": "write",
        "derived-from": "write",
        "excerpt-of": "write",
      },
    };
    const original = server.insert("a:1", { title: "One" }, "test.entry");
    const about = server.insert("a:2", { title: "About" }, "test.entry");
    const parent = server.insert("a:3", { title: "Parent" }, "test.entry");
    const child = server.insert("a:4", { title: "Child" }, "test.entry");
    const binned = server.insert("a:5", { title: "Binned" }, "test.entry");
    const source = server.insert("a:6", { title: "Source" }, "test.entry");
    server.drawEdge(original.id, about.id, "references", { at: 3 });
    server.drawEdge(parent.id, original.id, "parent-of");
    server.drawEdge(original.id, child.id, "parent-of");
    server.drawEdge(original.id, binned.id, "about");
    server.drawEdge(original.id, source.id, "derived-from");
    server.drawEdge(original.id, about.id, "about");
    server.drawEdge(original.id, binned.id, "excerpt-of");
    server.trash(binned.id);

    const made = await call("POST", "/items", {
      id: copyId,
      conflicted_copy_of: original.id,
      type: "test.entry",
      properties: { title: "Mine" },
    });
    expect(made.status).toBe(201);

    const held = server.edges
      .filter((edge) => edge.from_id === copyId || edge.to_id === copyId)
      .map((edge) => [
        edge.from_id,
        edge.edge_type,
        edge.to_id,
        edge.properties,
      ]);
    expect(held).toEqual([
      [copyId, "references", about.id, { at: 3 }],
      [parent.id, "parent-of", copyId, {}],
      [copyId, "derived-from", original.id, {}],
    ]);
  });
});
