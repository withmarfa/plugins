import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConnectionDefinition, Entry } from "../src/define.js";
import {
  Harness,
  labelledType,
  testType,
  vendor,
  type Vendor,
} from "./harness.js";
import type { Request } from "./scripted-server.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

const kind = (
  id: string,
  cardinality: ConnectionDefinition["cardinality"] = "many-to-many",
): ConnectionDefinition => ({
  id,
  cardinality,
  from_type_constraints: [testType.id],
  to_type_constraints: [testType.id],
});

function row(
  id: string,
  connections?: Record<string, (string | { id: string; position: number })[]>,
  more: Partial<Entry> = {},
): Entry {
  return {
    source_id: id,
    properties: { title: id, vendor_id: id },
    ...(connections !== undefined && {
      connections: Object.fromEntries(
        Object.entries(connections).map(([type, targets]) => [
          type,
          targets.map((target) => ({
            type: testType.id,
            ...(typeof target === "string" ? { id: target } : target),
          })),
        ]),
      ),
    }),
    ...more,
  };
}

/** Each list of entries is upserted by itself, in order, so a later one knows the rows of the earlier. */
function reads(
  kinds: ConnectionDefinition[],
  ...upserts: Entry[][]
): Vendor & { upserts: Entry[][] } {
  const held = Object.assign(vendor(), { upserts });
  held.connections = kinds;
  held.tagKind = { tags: true, favorite: true };
  // A row a policy may refuse is connected by a write of its own.
  held.policy = () => ({});
  held.twoWayRead = async (context) => {
    for (const entries of held.upserts)
      await context.upsert(testType.id, entries);
  };
  harness.server.grants = {
    type_permissions: { [testType.id]: "write" },
    edge_permissions: Object.fromEntries(kinds.map(({ id }) => [id, "write"])),
  };
  const served = harness.server.edgeTypes.get("in-collection");
  if (served !== undefined) served["to_type_constraints"] = ["*"];
  return held;
}

interface Sent {
  source_id: string;
  tags?: string[];
  edges?: Record<string, string[]>;
}
const pages = (): Sent[][] =>
  harness.server
    .requestsTo("POST", "/items/bulk")
    .map(({ body }) => (body as { items: Sent[] }).items);
const carries = ({ body }: Request) =>
  (body as { items: Sent[] }).items.some(({ tags, edges }) => tags ?? edges);
const idOf = (id: string) => harness.server.row(id).id;
const targets = (id: string, type = "test.about") =>
  harness.server.targetsOf(idOf(id), type);
const tagsOf = (id: string) => harness.server.tags.get(idOf(id)) ?? [];
const drawn = () => harness.server.requestsTo("POST", "/edges").length;
const run = async (held: Vendor) => {
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
};

describe("a create", () => {
  it("carries the connections, tags and favorites of a first sync, so its requests do not grow with its rows", async () => {
    const first = async (count: number) => {
      await harness.close();
      harness = await Harness.create();
      const ids = Array.from({ length: count }, (_, at) => `r${String(at)}`);
      await run(
        reads(
          [kind("test.about")],
          [row("hub")],
          ids.map((id, at) =>
            row(
              id,
              { "test.about": ["hub"] },
              { tags: ["read"], favorite: at % 2 === 0 },
            ),
          ),
        ),
      );
      for (const id of ids) expect(targets(id)).toEqual([idOf("hub")]);
      expect(ids.map(tagsOf)).toEqual(
        ids.map((_, at) => (at % 2 === 0 ? ["read", "favorite"] : ["read"])),
      );
      return harness.server.requests.length;
    };
    const few = await first(20);
    expect((await first(420)) - few).toBeLessThan(400 / 10);
  });

  it("leaves the rows, agreements and conditions that the connection and tag steps leave", async () => {
    const left = async (apart: boolean) => {
      await harness.close();
      harness = await Harness.create();
      const many = Array.from({ length: 103 }, (_, at) => `t${String(at)}`);
      const held = reads(
        [
          kind("test.about"),
          kind("test.under", "many-to-one"),
          kind("test.holds", "one-to-many"),
          kind("in-collection"),
          kind("references"),
        ],
        [row("hub"), row("other"), row("binned")],
        [],
      );
      await run(held);
      harness.server.trash(idOf("binned"));
      if (apart)
        harness.server.refuseWhere(
          "POST /items/bulk",
          carries,
          400,
          "validation_error",
        );
      held.upserts = [
        [row("hub"), row("other"), row("binned")],
        [
          row("one", { "test.about": ["hub", "other", "hub"] }),
          row(
            "two",
            { "test.about": ["never", "hub", "binned"], "test.under": ["hub"] },
            { tags: ["b", "a", "b"], favorite: true },
          ),
          row(
            "three",
            {
              "test.under": ["hub", "other"],
              "test.holds": ["hub"],
              "in-collection": [{ id: "hub", position: 3 }, "other"],
            },
            { tags: many, favorite: true },
          ),
          row("four", { "test.holds": ["hub"], "test.about": ["four"] }),
          row(
            "five",
            { "test.about": [] },
            { tags: ["favorite", "..", "x".repeat(129)], favorite: false },
          ),
          row("six", undefined, { tags: [] }),
          row(
            "seven",
            { references: ["hub"], "test.about": ["hub"] },
            { tags: ["x", "y"], favorite: true },
          ),
        ],
        // The vendor's last word on a row in the run is the one that stands.
        [
          row(
            "seven",
            { references: ["other"], "test.about": [] },
            { tags: ["y"], favorite: false },
          ),
        ],
      ];
      const { server } = harness;
      const now = () => ({
        problems: harness.problems(),
        summary: harness.lastRun().summary,
        sent: held.changes.map(({ item, tags, favorite }) => [
          item.source_id,
          tags,
          favorite,
        ]),
        rows: server.rows.map(({ id, source_id, properties, version }) => ({
          source_id,
          properties,
          version,
          tags: server.tags.get(id) ?? [],
          edges: server.edges
            .filter((edge) => edge.from_id === id)
            .map(
              ({ edge_type: type, to_id: to, properties: on }) =>
                `${type} ${String(server.byId(to).source_id)} ${JSON.stringify(on)}`,
            )
            .sort(),
          agreement: server.agreements.get(id)?.record,
        })),
      });
      await run(held);
      const first = now();
      await run(held);
      const said = JSON.stringify([first, now()]);
      const carried = pages().some((page) =>
        page.some(({ tags, edges }) => tags ?? edges),
      );
      // The IDs and times of one run are its own.
      return {
        carried,
        said: JSON.parse(
          said
            .replace(/0190a000-[\d-]+/g, (id) => {
              const { source_id: name } = server.byId(id);
              return `<${String(name)}>`;
            })
            .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>"),
        ) as unknown,
      };
    };
    const whole = await left(false);
    expect(whole.carried).toBe(true);
    expect(whole.said).toEqual((await left(true)).said);
  });

  it("is sent again without its connections where Marfa refuses one, and only that row is", async () => {
    const held = reads(
      [kind("test.about")],
      [row("hub"), row("binned")],
      [
        row("a", { "test.about": ["hub"] }, { tags: ["kept"] }),
        row("b", { "test.about": ["hub", "binned"] }, { tags: ["kept"] }),
        row("c", { "test.about": ["hub"] }),
      ],
    );
    harness.server.beforeAnswer = (request) => {
      if (request.path !== "/items/bulk" || !carries(request)) return;
      harness.server.beforeAnswer = undefined;
      harness.server.trash(idOf("binned"));
    };
    await run(held);
    expect(
      pages().map((page) =>
        page.map(({ source_id: id, tags, edges }) => [
          id,
          tags,
          edges?.["test.about"]?.length,
        ]),
      ),
    ).toEqual([
      [
        ["hub", undefined, undefined],
        ["binned", undefined, undefined],
      ],
      [
        ["a", ["kept"], 1],
        ["b", ["kept"], 2],
        ["c", undefined, 1],
      ],
      [["b", ["kept"], undefined]],
    ]);
    for (const id of ["a", "b", "c"])
      expect(targets(id)).toEqual([idOf("hub")]);
    expect(harness.lastRun().summary).toMatch(/created 5,.* skipped 0,/);
  });

  it("is judged by the refusal it has without its connections", async () => {
    const held = reads(
      [kind("test.about")],
      [row("hub")],
      [
        row("a", { "test.about": ["hub"] }),
        row("b", { "test.about": ["hub"] }),
      ],
    );
    harness.server.entryRefusals.set("b", {
      status: 400,
      code: "invalid_properties",
      message: "a title is too long",
    });
    await run(held);
    expect(pages().map((page) => page.map(({ source_id: id }) => id))).toEqual([
      ["hub"],
      ["a", "b"],
      ["b"],
    ]);
    expect(targets("a")).toHaveLength(1);
    expect(harness.problems()["refused:b"]).toContain("a title is too long");
    expect(harness.lastRun().summary).toMatch(/created 2,.* skipped 1,/);
  });

  it("loses only its own tags where Marfa refuses one, which refuses the whole page", async () => {
    // Blank to Marfa and not to JavaScript.
    const odd = "\u0085";
    const entries = Array.from({ length: 16 }, (_, at) =>
      row(
        `r${String(at)}`,
        { "test.about": ["hub"] },
        { tags: at === 5 ? ["fine", odd] : ["fine"] },
      ),
    );
    await run(reads([kind("test.about")], [row("hub")], entries));
    for (const { source_id: id } of entries) {
      expect(targets(id)).toHaveLength(1);
      expect(tagsOf(id)).toEqual(id === "r5" ? [] : ["fine"]);
    }
    expect(harness.problems()[`tags-refused:${idOf("r5")}`]).toContain(
      "Marfa refused the tags",
    );
    expect(drawn()).toBe(1);
    expect(harness.server.tagWrites).toBe(1);
  });

  it("does not divide a page for an answer that is not Marfa's", async () => {
    const held = reads([], [row("a"), row("b")]);
    harness.server.refuseWhere("POST /items/bulk", () => true, 400, "unknown");
    expect(await harness.twoWay(held)).not.toBe(0);
    expect(pages()).toHaveLength(1);
  });

  it("connects a row made again after its purge as any new one, though its owner had removed the connection", async () => {
    const held = reads(
      [kind("test.about")],
      [row("hub")],
      [row("a", { "test.about": ["hub"] })],
    );
    held.readOnly = [];
    await run(held);
    const before = idOf("a");
    harness.server.edges = harness.server.edges.filter(
      ({ from_id: from }) => from !== before,
    );
    harness.server.trash(before);
    harness.server.purgeById(before);
    held.upserts = [
      [row("hub")],
      [
        row(
          "a",
          { "test.about": ["hub"] },
          { changed_at: new Date(Date.now() + 60_000).toISOString() },
        ),
      ],
    ];
    await run(held);
    expect(idOf("a")).not.toBe(before);
    expect(targets("a")).toEqual([idOf("hub")]);
    expect(drawn()).toBe(0);
  });

  it.each([
    ["none", ["favorite"], undefined],
    [{ field: "labels" }, ["favorite"], ["a", "b"]],
  ] as const)(
    "keeps the owner's choice of where tags go: %j",
    async (tags, sent, labels) => {
      harness.server.installType({ ...labelledType });
      harness.server.mapping = {
        version: 1,
        kinds: { entry: { tags } },
        rewrites: [],
      };
      const held = reads(
        [],
        [row("a", undefined, { tags: ["a", "b"], favorite: true })],
        [row("b", undefined, { tags: ["a"], favorite: true })],
        [row("b", undefined, { tags: ["a"], favorite: false })],
      );
      await run(held);
      expect(pages()[0]?.[0]?.tags).toEqual(sent);
      expect(tagsOf("a")).toEqual(sent);
      expect(harness.server.row("a").properties["labels"]).toEqual(labels);
      expect(tagsOf("b")).toEqual([]);
      expect(held.changes).toEqual([]);
    },
  );

  it("carries no connection the owner's mapping drops", async () => {
    harness.server.mapping = {
      version: 1,
      kinds: { entry: { target_type: "test.target" } },
      rewrites: [],
    };
    harness.server.types.set("test.target", { ...testType, id: "test.target" });
    const held = reads(
      [kind("test.about")],
      [row("hub")],
      [row("a", { "test.about": ["hub"] })],
    );
    await run(held);
    expect(pages().at(-1)?.[0]).not.toHaveProperty("edges");
    expect(harness.server.edges).toEqual([]);
  });
});

describe("a create whose run ends before anything is agreed", () => {
  const hour = 3_600_000;
  const full = (id: string) =>
    row(id, undefined, { tags: ["x", "y"], favorite: true });
  const less = (id: string, more: Partial<Entry> = {}) =>
    row(id, undefined, { tags: ["y"], favorite: false, ...more });
  const said = (held: Vendor) =>
    held.changes.map(({ item, tags, favorite }) => [
      item.source_id,
      tags,
      favorite,
    ]);

  // Each leaves the rows in Marfa and no agreement on them.
  const ends = {
    "its answer lost": () => {
      harness.server.cutAnswer = { route: "POST /items/bulk", applied: true };
    },
    "its process killed": (held: Vendor) => {
      after(held, () => {
        harness.server.revoked = true;
      });
    },
    "its hold lost": (held: Vendor) => {
      after(held, () => {
        harness.clock.advance(hour);
        harness.server.advance(hour);
        harness.server.holder = {
          process: "another-process",
          until: Number.MAX_SAFE_INTEGER,
        };
      });
    },
  };
  function after(held: Vendor, act: () => void): void {
    const read = held.twoWayRead;
    if (read === undefined) throw new Error("the vendor reads nothing");
    held.twoWayRead = async (context) => {
      await read(context);
      held.twoWayRead = read;
      act();
    };
  }
  const cutOff = async (
    how: keyof typeof ends,
    ...entries: Entry[]
  ): Promise<ReturnType<typeof reads>> => {
    const held = reads([], entries);
    ends[how](held);
    expect(await harness.twoWay(held)).not.toBe(0);
    const { server } = harness;
    server.revoked = false;
    server.holder = undefined;
    expect(server.agreements.size).toBe(0);
    for (const { source_id: id } of entries)
      expect(tagsOf(id)).toEqual(["x", "y", "favorite"]);
    return held;
  };

  describe.each(Object.keys(ends) as (keyof typeof ends)[])("%s", (how) => {
    it("follows a tag and the favorite removed at the vendor since", async () => {
      const held = await cutOff(how, full("a"), full("b"));
      held.upserts = [
        [
          less("a"),
          // The run's own write of the row comes before its tags are settled.
          less("b", { properties: { title: "renamed", vendor_id: "b" } }),
        ],
      ];
      await run(held);
      await run(held);
      expect(said(held)).toEqual([]);
      expect(tagsOf("a")).toEqual(["y"]);
      expect(tagsOf("b")).toEqual(["y"]);
      expect(harness.server.row("b").properties["title"]).toBe("renamed");
    });

    it("keeps and sends a tag a person added since", async () => {
      const held = await cutOff(how, full("a"));
      harness.server.setTags(idOf("a"), [...tagsOf("a"), "mine"]);
      await run(held);
      expect(said(held)).toEqual([
        ["a", { added: ["mine"], removed: [] }, undefined],
      ]);
      expect(tagsOf("a")).toEqual(["x", "y", "favorite", "mine"]);
    });
  });

  it("keeps the tags of a row another sign-in made under the connector's source", async () => {
    const { server } = harness;
    const { id } = server.insert(
      "a",
      { title: "a", vendor_id: "a" },
      testType.id,
    );
    server.tags.set(id, ["mine", "favorite"]);
    const held = reads([], [less("a")]);
    await run(held);
    expect(said(held)).toEqual([["a", { added: ["mine"], removed: [] }, true]]);
    expect([...tagsOf("a")].sort()).toEqual(["favorite", "mine", "y"]);
  });
});
