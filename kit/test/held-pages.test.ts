import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defineConnector,
  type Item,
  type RunContext,
  type TypeDefinition,
} from "../src/define.js";
import { Harness, linkedType, vendor } from "./harness.js";
import { start } from "./installed.js";

const own: TypeDefinition = {
  id: "test.entry",
  label: "Entry",
  description: "An entry from the test vendor.",
  fields: {
    title: { type: "string", required: true },
    note: { type: "string" },
    origin: { type: "string" },
  },
};
const target = "my.entry";
const pageOf = 500;

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

async function run(
  read: (context: RunContext<[]>) => Promise<void>,
  readsBack = ["origin"],
  type = own,
): Promise<void> {
  const connector = defineConnector({
    name: "test",
    description: "Reads its own rows in pages.",
    source: "test",
    types: [
      {
        name: "entry",
        type,
        fields: ["title", "note", "origin"],
        readOnly: ["origin"],
        derived: ["origin"],
        readsBack,
      },
    ],
    connections: [
      {
        id: "in-collection",
        cardinality: "many-to-many",
        from_type_constraints: [own.id],
        to_type_constraints: [own.id],
      },
    ],
    settings: [],
    run: read,
  });
  expect(
    await start(connector, harness.runtime(["--once"])),
    harness.lines.join("\n"),
  ).toBe(0);
}

// Onto a type with no place for `origin`, which the agreement alone then keeps.
function mapOnto(type: string, more: Record<string, unknown> = {}): void {
  harness.server.installType({
    id: type,
    label: "Mine",
    fields: { title: { type: "string" }, note: { type: "string" } },
    ...more,
  });
  harness.server.mapping.version += 1;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: type,
    tier: "feed",
  };
}

const entry = (id: string) => ({
  source_id: id,
  properties: { title: id, note: `About ${id}`, origin: `https://${id}.test` },
});

const filled = (count: number): void => {
  for (let at = 0; at < count; at += 1)
    harness.server.insert(`a:${String(at)}`, { title: String(at) }, own.id);
};

async function walked(
  pages: AsyncIterable<Item[]>,
): Promise<{ rows: Item[]; sizes: number[] }> {
  const rows: Item[] = [];
  const sizes: number[] = [];
  for await (const page of pages) {
    rows.push(...page);
    sizes.push(page.length);
  }
  return { rows, sizes };
}

const listings = () =>
  harness.server
    .requestsTo("GET", "/items")
    .filter(({ query }) => query.get("type") === own.id);

describe("the rows a connector holds, read in pages", () => {
  beforeEach(() => {
    harness.server.types.set(own.id, { ...own });
    harness.server.grants = {
      type_permissions: { [own.id]: "write" },
      edge_permissions: { "in-collection": "write" },
    };
    const served = harness.server.edgeTypes.get("in-collection");
    if (served !== undefined) served["to_type_constraints"] = ["*"];
  });

  for (const readsBack of [["origin"], []])
    for (const mapped of [false, true])
      for (const state of ["any", "active"] as const)
        it(`are the ones held answers, with the fields named: ${state}, ${mapped ? "mapped" : "on their own type"}, ${readsBack.length > 0 ? "read back" : "as they stand"}`, async () => {
          if (mapped) mapOnto(target);
          await run(
            (context) =>
              context.upsert(own.id, [
                entry("shelf"),
                {
                  ...entry("book"),
                  connections: {
                    "in-collection": [{ type: own.id, id: "shelf" }],
                  },
                },
                entry("archived"),
                entry("binned"),
              ]),
            readsBack,
          );
          await run(
            (context) => context.archive(own.id, ["archived"]),
            readsBack,
          );
          harness.server.trash(harness.server.row("binned").id);
          harness.server.insert("b:1", { title: "Theirs" }, own.id, "other");

          const fields = ["title", "origin", "missing"];
          let whole: Item[] = [];
          let paged: Item[] = [];
          await run(async (context) => {
            paged = (
              await walked(
                context.heldPages(own.id, { state, edges: true, fields }),
              )
            ).rows;
            whole = (await context.held(own.id, { state, edges: true })).rows;
          }, readsBack);
          expect(paged.map((row) => row.source_id).sort()).toEqual(
            state === "any"
              ? ["archived", "binned", "book", "shelf"]
              : ["book", "shelf"],
          );
          expect(paged).toEqual(
            whole.map((row) => ({
              ...row,
              properties: Object.fromEntries(
                Object.entries(row.properties).filter(([field]) =>
                  fields.includes(field),
                ),
              ),
            })),
          );
          expect(paged.map(({ properties }) => properties["origin"])).toEqual(
            paged.map(({ source_id: id }) =>
              mapped && readsBack.length === 0
                ? undefined
                : `https://${String(id)}.test`,
            ),
          );
          expect(
            paged.find((row) => row.source_id === "book")?.edges?.[
              "in-collection"
            ]?.data,
          ).toHaveLength(1);
        });

  it("come once each where the kind's own type is below its target", async () => {
    harness.server.installType({
      id: "my.above",
      label: "Above",
      fields: { title: { type: "string" } },
    });
    const below = { ...own, parent: "my.above" };
    harness.server.types.set(own.id, below);
    await run(
      (context) => context.upsert(own.id, [entry("one")]),
      ["origin"],
      below,
    );
    mapOnto("my.above");
    let rows: Item[] = [];
    await run(
      async (context) => {
        await context.upsert(own.id, [entry("two")]);
        ({ rows } = await walked(
          context.heldPages(own.id, { fields: ["title"] }),
        ));
      },
      ["origin"],
      below,
    );
    expect(rows.map((row) => row.source_id).sort()).toEqual(["one", "two"]);
  });

  it("are not kept by the kit, so a write looks each up again", async () => {
    await run((context) => context.upsert(own.id, [entry("one")]));
    const looked = async (
      read: (context: RunContext<[]>) => Promise<unknown>,
    ): Promise<{ rows: number; agreements: number }> => {
      let from = 0;
      // The run after a write reads what was written from the log.
      await run(() => Promise.resolve());
      await run(async (context) => {
        await read(context);
        from = harness.server.requests.length;
        await context.upsert(own.id, [
          { ...entry("one"), properties: { title: "Again" } },
        ]);
      });
      const paths = harness.server.requests.slice(from).map(({ path }) => path);
      return {
        rows: paths.filter((path) => path === "/items/lookup").length,
        agreements: paths.filter((path) => path.endsWith("/agreements/lookup"))
          .length,
      };
    };
    expect(await looked((context) => context.held(own.id))).toEqual({
      rows: 0,
      agreements: 0,
    });
    expect(
      await looked((context) =>
        walked(context.heldPages(own.id, { fields: ["origin"] })),
      ),
    ).toEqual({ rows: 1, agreements: 1 });
  });

  it("answer what the run has yet to save of a row, which is saved all the same", async () => {
    mapOnto(target);
    await run((context) => context.upsert(own.id, [entry("one")]));
    const origins: unknown[] = [];
    const read = async (context: RunContext<[]>): Promise<void> => {
      const { rows } = await walked(
        context.heldPages(own.id, { fields: ["origin"] }),
      );
      origins.push(...rows.map(({ properties }) => properties["origin"]));
    };
    await run(async (context) => {
      await context.derive(own.id, ["one"], { origin: "https://new.test" });
      const { id } = harness.server.row("one");
      expect(harness.agreement(id)).toMatchObject({
        beside: { origin: "https://one.test" },
      });
      await read(context);
      await read(context);
    });
    await run(read);
    expect(origins).toEqual([
      "https://new.test",
      "https://new.test",
      "https://new.test",
    ]);
  });

  it("take the run's writes between two pages, and miss no row for them", async () => {
    filled(pageOf + 2);
    const [first, last] = ["a:0", `a:${String(pageOf + 1)}`];
    const seen: Item[] = [];
    await run(async (context) => {
      const pages = context.heldPages(own.id, {
        state: "any",
        fields: ["title"],
      });
      let written = false;
      for await (const page of pages) {
        if (!written) {
          await context.upsert(own.id, [
            { source_id: first, properties: { title: "Changed" } },
          ]);
          await context.archive(own.id, [last]);
        }
        written = true;
        seen.push(...page);
      }
    });
    expect(harness.server.row(first).properties["title"]).toBe("Changed");
    expect(new Set(seen.map(({ id }) => id)).size).toBe(pageOf + 2);
    expect(seen).toHaveLength(pageOf + 2);
    expect(seen.at(-1)).toMatchObject({ source_id: last, state: "archived" });
  });

  it("ask for no page after the one a caller stops at, and leave the run free to go on", async () => {
    filled(pageOf + 1);
    await run(async (context) => {
      harness.server.requests = [];
      const pages = context.heldPages(own.id, { fields: ["title"] });
      for await (const page of pages) {
        expect(page).toHaveLength(pageOf);
        break;
      }
      expect(listings()).toHaveLength(1);
      expect((await walked(pages)).sizes).toEqual([pageOf, 1]);
    });
  });

  it("are asked for in turn with a scope's other calls", async () => {
    filled(1);
    await run(async (context) => {
      const scope = context.forScope("a");
      const writing = scope.upsert(own.id, [entry("one")]);
      const pages = scope.heldPages(own.id, { fields: ["title"] });
      await expect(walked(pages)).rejects.toThrow("awaited serially");
      await writing;
      expect((await walked(pages)).sizes).toEqual([2]);
    });
  });

  it("throw where a later page fails, and start again from the first when walked again", async () => {
    filled(pageOf + 1);
    await run(async (context) => {
      const pages = context.heldPages(own.id, { fields: ["title"] });
      harness.server.refuseWhere(
        "GET /items",
        ({ query }) => query.get("cursor") !== null,
        403,
        "type_not_permitted",
      );
      let read = 0;
      await expect(
        (async () => {
          for await (const page of pages) read += page.length;
        })(),
      ).rejects.toThrow(/type_not_permitted/);
      expect(read).toBe(pageOf);
      harness.server.stopRefusing();
      expect((await walked(pages)).sizes).toEqual([pageOf, 1]);
    });
  });

  it("have no page while the kind is off", async () => {
    filled(1);
    harness.server.mapping.version += 1;
    harness.server.mapping.kinds["entry"] = { enabled: false };
    await run(async (context) => {
      expect(
        (await walked(context.heldPages(own.id, { fields: [] }))).sizes,
      ).toEqual([]);
    });
    expect(listings()).toEqual([]);
  });
});

describe("the rows of a kind with a link, read in pages", () => {
  beforeEach(() => {
    harness.server.types.set(linkedType.id, { ...linkedType });
    mapOnto(target);
  });

  async function links(ownerItems: boolean): Promise<Record<string, string[]>> {
    const { entry: kind } = harness.server.mapping.kinds;
    if (kind !== undefined && ownerItems) kind.owner_items = true;
    const held = vendor([
      { source_id: "a:1", properties: { title: "Theirs", vendor_id: "v1" } },
    ]);
    held.direction = ownerItems ? "both" : "in";
    if (ownerItems) held.vendorIdFor = (change) => `made-${change.item.id}`;
    const once = async (): Promise<void> => {
      expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    };
    await once();
    if (ownerItems) {
      harness.server.insert(undefined, { title: "Mine" }, target, "app");
      await once();
    } else {
      for (let at = 0; at < pageOf; at += 1)
        harness.server.insert(`b:${String(at)}`, {}, target);
      const copy = harness.server.conflictedCopy(harness.server.row("a:1").id, {
        note: "Lost",
      });
      harness.server.setTags(copy.id, []);
      const { log } = harness.server;
      for (const event of [...log])
        if ("item" in event && event.item.id === copy.id)
          log.splice(log.indexOf(event), 1);
    }
    const answered: Record<string, string[]> = {};
    held.twoWayRead = async (context) => {
      const { rows } = await walked(
        context.heldPages(own.id, { fields: ["vendor_id"] }),
      );
      answered["paged"] = rows.map(({ id }) => id);
      answered["whole"] = (await context.held(own.id)).rows.map(({ id }) => id);
    };
    await once();
    return answered;
  }

  it("leave out an owner's item, which held answers where they sync", async () => {
    const { paged, whole } = await links(true);
    expect(paged).toEqual([harness.server.row("a:1").id]);
    expect(whole).toHaveLength(2);
  });

  it("leave out a copy of a row on another page, as held does", async () => {
    const { paged, whole } = await links(false);
    expect(paged).toEqual([harness.server.row("a:1").id]);
    expect(whole).toEqual(paged);
  });
});
