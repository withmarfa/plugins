import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defineConnector,
  type Change,
  type Entry,
  type Item,
} from "../src/define.js";
import { start } from "./installed.js";
import { Harness, linkedType, vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

function connector(options: {
  entries: Entry[];
  changes: Change[];
  policy?: (
    item: Item | undefined,
    entry?: Entry,
  ) => {
    owned?: boolean;
    fields?: Readonly<Record<string, "mirror" | "sync" | "observe">>;
    firstAgreement?: "preserve";
    adopt?: true | readonly string[];
  };
}) {
  return defineConnector({
    name: "test",
    source: "test",
    settings: [],
    types: [
      {
        type: linkedType,
        fields: ["title", "note", "vendor_id"],
        policy: options.policy,
      },
    ],
    async run(context) {
      await context.upsert(linkedType.id, options.entries);
    },
    onChange(change) {
      options.changes.push(change);
      return Promise.resolve(undefined);
    },
  });
}
const entry = (title: string, note = ""): Entry => ({
  source_id: "one",
  properties: { vendor_id: "vendor:one", title, note },
});

it("preserves first-agreement divergence and carries only the local value", async () => {
  harness.server.insert(
    "one",
    { vendor_id: "vendor:one", title: "Local", note: "" },
    linkedType.id,
  );
  const changes: Change[] = [];
  const definition = connector({
    entries: [entry("Vendor")],
    changes,
    policy: () => ({ firstAgreement: "preserve" }),
  });
  expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  expect(harness.server.row("one").properties["title"]).toBe("Local");
  expect(changes).toHaveLength(1);
  expect([...(changes[0]?.changed ?? [])]).toEqual(["title"]);
});

it("observes vendor changes while retaining local divergence without outbound work", async () => {
  const options = {
    entries: [entry("Vendor")],
    changes: [] as Change[],
    policy: () => ({ fields: { title: "observe" as const } }),
  };
  const definition = connector(options);
  expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  options.entries = [entry("New vendor")];
  expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  expect(harness.server.row("one").properties["title"]).toBe("New vendor");
  harness.server.touch("one", { title: "Local" });
  options.entries = [entry("Latest vendor")];
  expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  expect(harness.server.row("one").properties["title"]).toBe("Local");
  expect(options.changes).toEqual([]);
  expect(
    [...harness.server.agreements.values()].every((value) => !value.waiting),
  ).toBe(true);
});

it("does not seed over a local value on an observer's first agreement", async () => {
  harness.server.insert(
    "one",
    { vendor_id: "vendor:one", title: "Local", note: "" },
    linkedType.id,
  );
  const changes: Change[] = [];
  const definition = connector({
    entries: [entry("Vendor")],
    changes,
    policy: () => ({ fields: { title: "observe" } }),
  });
  expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  expect(harness.server.row("one").properties["title"]).toBe("Local");
  expect(changes).toEqual([]);
});

it("recomputes observer policy when adoption races an inbound write", async () => {
  const options = {
    entries: [entry("Before")],
    changes: [] as Change[],
    policy: (item: Item | undefined) => ({
      fields: {
        title:
          item?.properties["note"] === "managed"
            ? ("observe" as const)
            : ("mirror" as const),
      },
    }),
  };
  const definition = connector(options);
  expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  const id = harness.server.row("one").id;
  let raced = false;
  harness.server.beforeAnswer = (request) => {
    if (
      !raced &&
      request.method === "PATCH" &&
      request.path === `/items/${id}`
    ) {
      raced = true;
      harness.server.touch("one", { title: "Local", note: "managed" });
    }
  };
  options.entries = [entry("Stale export", "managed")];
  expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  expect(raced).toBe(true);
  expect(harness.server.row("one").properties["title"]).toBe("Local");
  expect(options.changes).toEqual([]);
});

it("does not carry or put back rows outside its ownership", async () => {
  const options = {
    entries: [entry("Before")],
    changes: [] as Change[],
    policy: (item: Item | undefined) => ({
      owned: item?.properties["note"] !== "other",
    }),
  };
  const definition = connector(options);
  expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  harness.server.touch("one", { title: "Local", note: "other" });
  options.entries = [];
  expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  expect(harness.server.row("one").properties["title"]).toBe("Local");
  expect(options.changes).toEqual([]);
});

it("rechecks ownership and field policy when a mirrored put-back races adoption", async () => {
  const options = {
    entries: [entry("Before")],
    changes: [] as Change[],
    policy: (item: Item | undefined) => ({
      fields: {
        title:
          item?.properties["note"] === "managed"
            ? ("observe" as const)
            : ("mirror" as const),
      },
    }),
  };
  const definition = connector(options);
  expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  harness.server.touch("one", { title: "Local" });
  const id = harness.server.row("one").id;
  let raced = false;
  harness.server.beforeAnswer = (request) => {
    if (
      !raced &&
      request.method === "PATCH" &&
      request.path === `/items/${id}`
    ) {
      raced = true;
      harness.server.touch("one", { title: "New local", note: "managed" });
    }
  };
  options.entries = [];
  expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  expect(raced).toBe(true);
  expect(harness.server.row("one").properties["title"]).toBe("New local");
  expect(
    options.changes.flatMap((change) => [...change.changed]),
  ).not.toContain("title");
});

it("reads ownership again before carrying a cached watch change", async () => {
  const options = {
    entries: [entry("Before")],
    changes: [] as Change[],
    policy: (item: Item | undefined) => ({
      owned: item?.properties["note"] !== "other",
    }),
  };
  const definition = connector(options);
  expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  harness.server.touch("one", { title: "Local" });
  options.entries = [];
  const moved = {
    ...definition,
    run() {
      harness.server.touch("one", { note: "other" });
      return Promise.resolve(undefined);
    },
  };
  expect(await start(moved, harness.runtime(["--once"]))).toBe(0);
  expect(options.changes).toEqual([]);
});

it.each(["created", "trashed", "purged"])(
  "does not carry an unowned %s row",
  async (operation) => {
    const options = {
      entries: [entry("Before", "other")],
      changes: [] as Change[],
      policy: () => ({ owned: true }),
    };
    const definition = connector(options);
    expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
    options.entries = [];
    if (operation === "created")
      harness.server.insert(
        "manual",
        { title: "Manual", note: "other" },
        linkedType.id,
      );
    else if (operation === "trashed")
      harness.server.trash(harness.server.row("one").id);
    else harness.server.purge("one");
    const unowned = {
      ...definition,
      types: definition.types.map((kind) => ({
        ...kind,
        policy: (item: Item | undefined) => ({
          owned: item?.properties["note"] !== "other",
        }),
      })),
    };
    expect(await start(unowned, harness.runtime(["--once"]))).toBe(0);
    expect(options.changes).toEqual([]);
  },
);

it("refuses a stale inbound write when only the ownership marker changed", async () => {
  const options = {
    entries: [entry("Before")],
    changes: [] as Change[],
    policy: (item: Item | undefined) => ({
      owned: item?.properties["note"] !== "other",
    }),
  };
  const definition = connector(options);
  expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  const id = harness.server.row("one").id;
  let raced = false;
  harness.server.beforeAnswer = (request) => {
    if (
      !raced &&
      request.method === "PATCH" &&
      request.path === `/items/${id}`
    ) {
      raced = true;
      harness.server.touch("one", { note: "other" });
    }
  };
  options.entries = [entry("Stale title")];
  expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  expect(raced).toBe(true);
  expect(harness.server.row("one").properties["title"]).toBe("Before");
});

it("keeps a refused exact write pending on a server without the precondition", async () => {
  const options = {
    entries: [entry("Before")],
    changes: [] as Change[],
    policy: () => ({ owned: true }),
  };
  const definition = connector(options);
  expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  const id = harness.server.row("one").id;
  harness.server.refuseNext(
    `PATCH /items/${id}`,
    400,
    "validation_error",
    "version_match is not declared",
  );
  options.entries = [entry("After")];
  await start(definition, harness.runtime(["--once"]));
  expect(harness.server.row("one").properties["title"]).toBe("Before");
  expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  expect(harness.server.row("one").properties["title"]).toBe("After");
});

it.each<[true | undefined, unknown[], string]>([
  [true, [], "Local"],
  [undefined, [["archived", ["title"]]], "Vendor"],
])(
  "with adopt %s, carries what was done in Marfa while another rule held the row: %j",
  async (adopt, carried, title) => {
    const changes: Change[] = [];
    // The connector writes the row, but only while it writes it.
    const held = connector({
      entries: [entry("Vendor")],
      changes,
      policy: (_item, given) => (given === undefined ? { owned: false } : {}),
    });
    expect(await start(held, harness.runtime(["--once"]))).toBe(0);
    const id = harness.server.row("one").id;
    harness.server.transition(id, "archived");
    harness.server.edit(id, { title: "Local" });
    expect(await start(held, harness.runtime(["--once"]))).toBe(0);
    const adopting = connector({
      entries: [entry("Vendor")],
      changes,
      policy: (_item, given) =>
        given === undefined || adopt === undefined ? {} : { adopt },
    });
    expect(await start(adopting, harness.runtime(["--once"]))).toBe(0);
    expect(await start(adopting, harness.runtime(["--once"]))).toBe(0);
    expect(
      changes.map((change) => [change.kind, [...change.changed].sort()]),
    ).toEqual(carried);
    expect(harness.server.row("one").state).toBe("archived");
    expect(harness.server.row("one").properties["title"]).toBe(title);
  },
);

it.each<[string, true | string[], boolean, boolean]>([
  ["by name, where the row stands as agreed", ["title", "tags"], false, true],
  ["whole, where the row differs", true, true, true],
  ["by name, where the kind is never sent", ["title", "tags"], false, false],
])(
  "keeps the row's values and tags when adopting %s, until the vendor changes them again",
  async (_case, adopt, edited, carried) => {
    const given = (title: string, tags: string[], note: string): Entry => ({
      ...entry(title, note),
      tags,
    });
    const held = vendor([given("Old", ["a", "b"], "Old")]);
    held.tagKind = { tags: true };
    if (!carried) held.carries = [];
    expect(await harness.twoWay(held)).toBe(0);
    const { id } = harness.server.row("one");
    const shown = () => [
      harness.server.row("one").properties["title"],
      harness.server.row("one").properties["note"],
      [...(harness.server.tags.get(id) ?? [])].sort(),
    ];
    if (edited) {
      harness.server.edit(id, { title: "Mine" });
      harness.server.setTags(id, ["a", "mine"]);
    }
    // Whole, only what changed in Marfa stays, as the note shows for a field.
    const [title, , before] = shown();
    const tags = adopt === true ? ["c", "mine"] : before;

    held.entries = [given("Theirs", ["b", "c"], "Theirs")];
    held.policy = (_item, one) =>
      one?.properties["title"] === "Theirs" ? { adopt } : {};
    for (let run = 0; run < 3; run += 1) {
      expect(await harness.twoWay(held)).toBe(0);
      expect(shown()).toEqual([title, "Theirs", tags]);
    }
    expect(held.changes).toEqual([]);

    if (carried && adopt !== true) {
      harness.server.edit(id, { title: "Again" });
      harness.server.setTags(id, [...(tags as string[]), "again"]);
      expect(await harness.twoWay(held)).toBe(0);
      expect(
        held.changes.map((change) => [[...change.changed], change.tags?.added]),
      ).toEqual([
        [["title"], undefined],
        [[], ["again"]],
      ]);
    }
    held.changes = [];
    held.entries = [given("Later", ["b", "c", "later"], "Theirs")];
    expect(await harness.twoWay(held)).toBe(0);
    expect(shown()[0]).toBe("Later");
    expect(shown()[2]).toContain("later");
    expect((shown()[2] as string[]).includes("c")).toBe(adopt === true);
    expect(held.changes).toEqual([]);
  },
);

it("sends an edit not yet carried when the vendor puts back a part it names to adopt", async () => {
  const given = (title: string, tags: string[], favorite: boolean): Entry => ({
    ...entry(title),
    tags,
    favorite,
  });
  const held = vendor([given("Old", ["a", "b"], true)]);
  held.tagKind = { tags: true, favorite: true };
  expect(await harness.twoWay(held)).toBe(0);
  const { id } = harness.server.row("one");
  harness.server.edit(id, { title: "Mine" });
  harness.server.setTags(id, ["a", "mine"]);

  held.entries = [given("Theirs", ["b", "c"], true)];
  held.policy = (_item, one) =>
    one === undefined ? {} : { adopt: ["title", "tags", "favorite"] };
  for (let run = 0; run < 3; run += 1) {
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("one").properties["title"]).toBe("Mine");
    expect([...(harness.server.tags.get(id) ?? [])].sort()).toEqual([
      "a",
      "mine",
    ]);
  }
  expect(
    held.changes.flatMap(({ changed, tags, favorite }) => [
      ...changed,
      ...(tags === undefined ? [] : [tags]),
      ...(favorite === undefined ? [] : [favorite]),
    ]),
  ).toEqual(["title", { added: ["mine"], removed: ["b"] }, false]);
});

it("keeps tags edited where the kind is never sent when adopting them by name", async () => {
  const held = vendor([{ ...entry("Old"), tags: ["a", "b"] }]);
  held.tagKind = { tags: true };
  held.carries = [];
  expect(await harness.twoWay(held)).toBe(0);
  const { id } = harness.server.row("one");
  harness.server.setTags(id, ["a", "mine"]);
  held.entries = [{ ...entry("Old"), tags: ["b", "c"] }];
  held.policy = () => ({ adopt: ["tags"] });
  for (let run = 0; run < 3; run += 1) {
    expect(await harness.twoWay(held)).toBe(0);
    expect([...(harness.server.tags.get(id) ?? [])].sort()).toEqual([
      "a",
      "mine",
    ]);
  }
  expect(held.changes).toEqual([]);
});

it("sends an edit to a part it names to adopt while the vendor says what was agreed", async () => {
  const held = vendor([{ ...entry("Old"), tags: ["a"], favorite: false }]);
  held.tagKind = { tags: true, favorite: true };
  held.policy = () => ({ adopt: ["title", "tags", "favorite"] });
  expect(await harness.twoWay(held)).toBe(0);
  const { id } = harness.server.row("one");
  harness.server.edit(id, { title: "Mine" });
  harness.server.setTags(id, ["a", "mine", "favorite"]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(await harness.twoWay(held)).toBe(0);
  expect(
    held.changes.map((change) => [
      [...change.changed],
      change.tags?.added,
      change.favorite,
    ]),
  ).toEqual([
    [["title"], undefined, undefined],
    [[], ["mine"], true],
  ]);
});

it("refuses to adopt a field the kind does not declare", async () => {
  const held = vendor([entry("Old")]);
  held.policy = () => ({ adopt: ["tittle"] });
  expect(await harness.twoWay(held)).not.toBe(0);
  expect(harness.lines.join("\n")).toContain("undeclared policy field tittle");
});

describe("a read-only field whose agreement a run could not save", () => {
  const cutOff = async () => {
    const held = vendor([entry("Old", "First")]);
    held.readOnly = ["note"];
    expect(await harness.twoWay(held)).toBe(0);
    held.entries = [entry("Old", "Second")];
    harness.server.refuseWhere(
      "POST /connectors/connector-1/agreements",
      () => harness.server.row("one").properties["note"] === "Second",
      400,
      "refused",
    );
    expect(await harness.twoWay(held)).not.toBe(0);
    harness.server.stopRefusing();
    expect(harness.server.row("one").properties["note"]).toBe("Second");
    return held;
  };
  const putBack = () => {
    const { id } = harness.server.row("one");
    return harness.server.problems.get("test")?.[`put-back:${id}`];
  };

  it.each(["Second", "First", "Third"])(
    "is the connector's own write, not a change made in Marfa, where the vendor then says %s",
    async (now) => {
      const held = await cutOff();
      const { version } = harness.server.row("one");
      held.entries = [entry("Old", now)];
      expect(await harness.twoWay(held)).toBe(0);
      expect(putBack()).toBeUndefined();
      const row = harness.server.row("one");
      expect(row.properties["note"]).toBe(now);
      expect(row.version).toBe(now === "Second" ? version : version + 1);
    },
  );

  it("is put back where a person changed it, before or after the run was cut off", async () => {
    const held = await cutOff();
    const { id } = harness.server.row("one");
    harness.server.edit(id, { note: "Mine" });
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("one").properties["note"]).toBe("Second");
    expect(putBack()).toContain("was changed in Marfa and put back");

    harness.server.edit(id, { note: "Mine" });
    harness.server.refuseWhere(
      "POST /connectors/connector-1/agreements",
      () => harness.server.row("one").properties["title"] === "New",
      400,
      "refused",
    );
    held.entries = [entry("New", "Second")];
    expect(await harness.twoWay(held)).not.toBe(0);
    harness.server.stopRefusing();
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("one").properties).toMatchObject({
      title: "New",
      note: "Second",
    });
  });
});
