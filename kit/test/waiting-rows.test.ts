import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClient } from "@withmarfa/client";
import type {
  ConnectionDefinition,
  Entry,
  RunContext,
  SettingsDeclaration,
  TypeDefinition,
} from "../src/define.js";
import {
  fitsJournal,
  readJournal,
  type WaitingRow,
} from "../src/inbound-retry.js";
import {
  Harness,
  linkedType,
  testType,
  vendor,
  type Vendor,
} from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

type Context = RunContext<SettingsDeclaration>;

const good: Entry = { source_id: "good", properties: { title: "Good" } };
const bad: Entry = { source_id: "bad", properties: { title: "Too long" } };

const waiting = (): WaitingRow[] | undefined =>
  harness.kept()["waitingRows"] as WaitingRow[] | undefined;
const state = () => harness.kept()["state"];
const titleOf = (id: string): unknown =>
  harness.server.rows.find((row) => row.source_id === id)?.properties["title"];

function refuse(id = "bad", code = "invalid_properties"): void {
  harness.server.entryRefusals.set(id, {
    status: 400,
    code,
    message: "title is too long",
  });
}

// Refuses every write that would give a row this title.
function refuseTitle(title: string): void {
  harness.server.beforeAnswer = ({ method, path, body }) => {
    const { properties } = (body ?? {}) as Partial<Entry>;
    if (method === "PATCH" && properties?.["title"] === title)
      harness.server.refuseNext(`PATCH ${path}`, 400, "invalid_properties");
  };
}

async function run(
  read: (context: Context) => Promise<void>,
  code = 0,
  over: Partial<Vendor> = {},
): Promise<void> {
  const held = { ...vendor(), ...over };
  held.read = read;
  expect(await harness.once(held), harness.lines.join("\n")).toBe(code);
}

const sends =
  (entries: readonly Entry[], page?: number) =>
  async (context: Context): Promise<void> => {
    await context.upsert(testType.id, entries);
    if (page !== undefined) context.state.set("page", page);
  };

describe("a row Marfa refuses for its values", () => {
  it("waits outside a scope while the progress moves, and lands once Marfa takes it", async () => {
    refuse();
    await run(sends([good, bad], 1));
    expect(state()).toEqual({ page: 1 });
    expect(titleOf("good")).toBe("Good");
    expect(harness.problems()).toEqual({
      "refused:bad": expect.stringContaining("title is too long") as string,
    });

    await run(sends([], 2));
    expect(state()).toEqual({ page: 2 });
    expect(waiting()).toHaveLength(1);
    expect(harness.problems()).toHaveProperty(["refused:bad"]);

    harness.server.entryRefusals.clear();
    await run(sends([], 3));
    expect(titleOf("bad")).toBe("Too long");
    expect(waiting()).toBeUndefined();
    expect(harness.problems()).toEqual({});
  });

  it("waits in a scope while its checkpoints commit", async () => {
    refuse();
    await run(async (context) => {
      const scope = context.forScope("A");
      await scope.upsert(testType.id, [good, bad]);
      expect(await scope.state.checkpoint("page", 1)).toEqual({
        committed: true,
      });
      expect(scope.waiting(testType.id).map(({ key }) => key)).toEqual(["bad"]);
      throw new Error("the vendor stopped");
    }, 1);
    expect(state()).toEqual({ page: 1 });
    expect(waiting()).toHaveLength(1);

    harness.server.entryRefusals.clear();
    await run(sends([]));
    expect(titleOf("bad")).toBe("Too long");
  });

  it("is kept as it was sent, whatever the connector does with its entry", async () => {
    refuse();
    const entry = { source_id: "bad", properties: { title: "Too long" } };
    harness.server.beforeAnswer = ({ path }) => {
      if (path !== "/items/bulk") return;
      entry.source_id = "mutated";
      entry.properties.title = "Mutated";
    };
    await run(sends([entry]));
    expect(waiting()?.[0]?.entry).toEqual({
      source_id: "bad",
      properties: { title: "Too long" },
    });
  });

  it("is one of a page where all are refused, and the run goes on", async () => {
    refuse();
    refuse("other");
    await run(sends([bad, { ...good, source_id: "other" }], 1));
    expect(state()).toEqual({ page: 1 });
    expect(waiting()).toHaveLength(2);
  });

  it("does not stop the page it is on where Marfa refuses the page whole", async () => {
    harness.server.refuseWhere(
      "POST /items/bulk",
      ({ body }) => JSON.stringify(body).includes('"bad"'),
      400,
      "invalid_properties",
    );
    await run(sends([bad, good], 1));
    expect(state()).toEqual({ page: 1 });
    expect(titleOf("good")).toBe("Good");
    expect(waiting()).toHaveLength(1);
  });

  it("gives way to a later entry of its row, and not to an earlier one", async () => {
    refuse();
    const at = (day: number): string => `2026-09-0${String(day)}T00:00:00.000Z`;
    await run(sends([{ ...bad, changed_at: at(3) }]));
    harness.server.entryRefusals.clear();
    for (let day = 0; day < 2; day += 1)
      await run(
        sends([
          { ...bad, properties: { title: "Earlier" }, changed_at: at(2) },
        ]),
      );
    expect(waiting()).toBeUndefined();
    expect(titleOf("bad")).toBe("Too long");

    refuseTitle("Too long again");
    await run(
      sends([
        { ...bad, properties: { title: "Too long again" }, changed_at: at(4) },
      ]),
    );
    expect(waiting()).toHaveLength(1);
    await run(
      sends([{ ...bad, properties: { title: "Later" }, changed_at: at(5) }]),
    );
    expect(waiting()).toBeUndefined();
    expect(titleOf("bad")).toBe("Later");
  });

  it("keeps waiting where its retry meets another refusal, which holds nothing", async () => {
    refuse();
    await run(sends([bad, { ...bad, source_id: "more" }]));
    for (const code of ["unknown", "type_mismatch"]) {
      refuse("bad", code);
      await run(sends([], 1));
      expect(state()).toEqual({ page: 1 });
      expect(waiting()).toHaveLength(1);
    }
  });

  it("is saved with the progress of a scope that did not refuse it last", async () => {
    refuse();
    await run(async (context) => {
      const first = context.forScope("A");
      await first.upsert(testType.id, [bad]);
      await context
        .forScope("B")
        .upsert(testType.id, [{ ...bad, properties: { title: "Longer" } }]);
      await first.state.checkpoint("page", 1);
      throw new Error("stopped before the other scope saved");
    }, 1);
    expect(state()).toEqual({ page: 1 });
    expect(waiting()?.[0]?.entry?.properties).toEqual({ title: "Longer" });
  });

  it("waits by its key alone where an update of it is too large for a request", async () => {
    await run(sends([bad]));
    harness.server.bodyCap = 50_000;
    const large = { ...bad, properties: { title: "x".repeat(60_000) } };
    await run(sends([large, good], 1));
    expect(state()).toEqual({ page: 1 });
    expect(waiting()).toEqual([
      expect.objectContaining({ sourceId: "bad", code: "request_too_large" }),
    ]);
  });

  it("waits by its key alone where a proxy in front of Marfa takes no request so large", async () => {
    harness.server.proxied = {
      status: 413,
      from: ({ method, path, body }) =>
        `${method} ${path}` === "POST /items/bulk" &&
        JSON.stringify(body).length > 50_000,
    };
    const large = { ...bad, properties: { title: "x".repeat(60_000) } };
    await run(sends([large, good], 1));
    expect(state()).toEqual({ page: 1 });
    expect(waiting()).toEqual([
      expect.objectContaining({ sourceId: "bad", code: "request_too_large" }),
    ]);
  });

  it("is still there after a run that fails", async () => {
    refuse();
    await run(sends([bad]));
    harness.server.entryRefusals.clear();
    harness.server.refuseNext("POST /items/bulk", 503, "service_unavailable");
    await run(sends([]), 1);
    expect(waiting()).toHaveLength(1);
    await run(sends([]));
    expect(titleOf("bad")).toBe("Too long");
  });

  it("lands archived where the vendor holds it archived", async () => {
    const held = vendor();
    held.archivedWhen = ({ note }) => note === "archived";
    held.entries = [{ ...bad, properties: { title: "T", note: "archived" } }];
    held.archived = ["bad"];
    refuse();
    expect(await harness.once(held)).toBe(0);
    expect(waiting()).toHaveLength(1);
    held.entries = [];
    held.archived = [];
    harness.server.entryRefusals.clear();
    expect(await harness.once(held)).toBe(0);
    expect(harness.server.row("bad").state).toBe("archived");
  });
});

describe("a waiting row is let go", () => {
  it.each(["archive", "purge"] as const)(
    "by an %s of it, whether or not it reached Marfa",
    async (operation) => {
      refuse();
      await run(sends([bad]));
      await run((context) => context[operation](testType.id, ["bad"]));
      expect(waiting()).toBeUndefined();
      expect(harness.problems()).toEqual({});

      harness.server.entryRefusals.clear();
      await run(sends([{ ...bad, properties: { title: "First" } }]));
      refuseTitle("Too long");
      await run(sends([bad]));
      expect(waiting()).toHaveLength(1);
      await run((context) => context[operation](testType.id, ["bad"]));
      expect(waiting()).toBeUndefined();
      harness.server.beforeAnswer = undefined;
      await run(sends([]));
      expect(
        harness.server.rows.filter((row) => row.state === "active"),
      ).toEqual([]);
    },
  );

  it.each(["trashed", "purged"])("where it is %s in Marfa", async (how) => {
    await run(sends([{ ...bad, properties: { title: "First" } }]));
    refuseTitle("Too long");
    await run(sends([bad]));
    harness.server.beforeAnswer = undefined;
    harness.server.trash(harness.server.row("bad").id);
    if (how === "purged") harness.server.purge("bad");
    await run(sends([], 1));
    expect(waiting()).toBeUndefined();
    expect(state()).toEqual({ page: 1 });
    expect(harness.server.rows.every((row) => row.state !== "active")).toBe(
      true,
    );
  });

  it("by an archive, though its row reached Marfa since the run looked for it", async () => {
    refuse();
    await run(sends([bad]));
    await run(async (context) => {
      await context.known(testType.id, ["bad"]);
      harness.server.entryRefusals.clear();
      await createClient({
        baseUrl: harness.server.url,
        credential: harness.server.key,
      }).POST("/items", {
        body: { type: testType.id, source: "test", ...bad } as never,
      });
      await context.archive(testType.id, ["bad"]);
    });
    expect(waiting()).toBeUndefined();
    expect(harness.server.row("bad").state).toBe("archived");
  });

  it("for good, though the run then fails", async () => {
    refuse();
    await run(sends([bad]));
    await run(async (context) => {
      await context.archive(testType.id, ["bad"]);
      throw new Error("the vendor stopped");
    }, 1);
    harness.server.entryRefusals.clear();
    await run(sends([]));
    expect(harness.server.rows).toEqual([]);
  });

  describe("with the row it hangs from", () => {
    const connections: ConnectionDefinition[] = [
      {
        id: "attached-to",
        cardinality: "many-to-many",
        cascade_on_delete: "with-hosts",
        from_type_constraints: [testType.id],
        to_type_constraints: [testType.id],
      },
      {
        id: "child-of",
        cardinality: "many-to-one",
        cascade_on_delete: "cascade",
        from_type_constraints: [testType.id],
        to_type_constraints: [testType.id],
      },
    ];
    const to = (...ids: string[]) =>
      ids.map((id) => ({ type: testType.id, id }));
    const hosts = ["host", "other"].map((id) => ({ ...good, source_id: id }));
    const parts: Entry[] = [
      { ...bad, source_id: "part", connections: { "attached-to": to("host") } },
      {
        ...bad,
        source_id: "shared",
        connections: { "attached-to": to("host", "other") },
      },
      { ...bad, source_id: "child", connections: { "child-of": to("host") } },
    ];
    beforeEach(async () => {
      harness.server.grants = {
        type_permissions: { [testType.id]: "write" },
        edge_permissions: { "attached-to": "write", "parent-of": "write" },
      };
      for (const { source_id: id } of parts) refuse(id);
      await run(sends([...hosts, ...parts]), 0, { connections });
      expect(waiting()).toHaveLength(3);
      harness.server.entryRefusals.clear();
    });
    const arrived = async (
      read: (context: Context) => Promise<void>,
    ): Promise<string[]> => {
      await run(read, 0, { connections });
      await run(sends([]), 0, { connections });
      expect(waiting()).toBeUndefined();
      return parts
        .map(({ source_id: id }) => id)
        .filter((id) => titleOf(id) !== undefined);
    };

    it("where the connector archives it, unless another host stays", async () => {
      expect(
        await arrived((context) => context.archive(testType.id, ["host"])),
      ).toEqual(["shared", "child"]);
    });

    it("where the connector purges it", async () => {
      expect(
        await arrived((context) => context.purge(testType.id, ["host"])),
      ).toEqual(["shared"]);
    });

    it.each(["trashed", "purged"])("where a person has %s it", async (how) => {
      harness.server.trash(harness.server.row("host").id);
      if (how === "purged") harness.server.purge("host");
      expect(await arrived(sends([]))).toEqual(["shared"]);
    });

    it.each(["trashed", "purged"])(
      "where a person has %s it while a change to it waits",
      async (how) => {
        for (const { source_id: id } of parts) refuse(id);
        refuseTitle("Too long");
        await run(sends([{ ...bad, source_id: "host" }, ...parts]), 0, {
          connections,
        });
        expect(waiting()).toHaveLength(4);
        harness.server.entryRefusals.clear();
        harness.server.beforeAnswer = undefined;
        harness.server.trash(harness.server.row("host").id);
        if (how === "purged") harness.server.purge("host");
        expect(await arrived(sends([]))).toEqual(["shared"]);
      },
    );
  });

  it("where its kind is turned off, and stays out once it is on again", async () => {
    refuse();
    await run(sends([bad]));
    harness.server.entryRefusals.clear();
    const entry = (enabled: boolean): void => {
      harness.server.mapping.version += 1;
      harness.server.mapping.kinds["entry"] = {
        enabled,
        target_type: testType.id,
        tier: "feed",
      };
    };
    entry(false);
    await run(sends([]));
    expect(waiting()).toBeUndefined();
    entry(true);
    await run(sends([]));
    expect(harness.server.rows).toEqual([]);
  });
});

it("lands on the type its kind was mapped to while it waited, by the vendor's fields", async () => {
  refuse();
  await run(sends([{ ...bad, properties: { title: "T", note: "N" } }]));
  harness.server.entryRefusals.clear();
  harness.server.installType({
    id: "common.ticket",
    label: "Ticket",
    fields: { name: { type: "string" }, note: { type: "string" } },
  });
  harness.server.mapping.version += 1;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: "common.ticket",
    tier: "feed",
    fields: { name: { from: "title" }, note: { from: "note" } },
  };
  await run(sends([]));
  expect(harness.server.row("bad")).toMatchObject({
    type: "common.ticket",
    properties: { name: "T", note: "N" },
  });
  expect(waiting()).toBeUndefined();
});

describe("the room for waiting rows", () => {
  const many = (count: number): Entry[] =>
    Array.from({ length: count }, (_, at) => ({
      source_id: `bad-${String(at)}`,
      properties: { title: "Too long" },
    }));

  it.each([false, true])(
    "holds the progress past 128 rows and says so, scoped=%s",
    async (scoped) => {
      const send =
        (entries: readonly Entry[], page: number) =>
        async (context: Context): Promise<void> => {
          if (!scoped) return sends(entries, page)(context);
          const scope = context.forScope("A");
          await scope.upsert(testType.id, entries);
          await scope.state.checkpoint("page", page);
        };
      const key = scoped ? "retry-journal-full:A" : "retry-journal-full";
      for (const { source_id: id } of many(129)) refuse(id);
      await run(send([...many(128), good], 1));
      expect(state()).toEqual({ page: 1 });
      expect(waiting()).toHaveLength(128);
      expect(harness.problems()).not.toHaveProperty([key]);

      await run(send([...many(129), good], 2));
      expect(state()).toEqual({ page: 1 });
      expect(waiting()).toHaveLength(128);
      expect(harness.problems()).toHaveProperty([key]);

      harness.server.entryRefusals.delete("bad-0");
      await run(send([...many(129), good], 3));
      expect(state()).toEqual({ page: 3 });
      expect(waiting()).toHaveLength(128);
      expect(harness.problems()).not.toHaveProperty([key]);
    },
  );

  it("lets the progress move past a row too large to keep, which lands once it is sent again", async () => {
    const large = { ...bad, properties: { title: "x".repeat(64 * 1024) } };
    refuse();
    await run(sends([large, good], 1));
    expect(state()).toEqual({ page: 1 });
    expect(waiting()?.[0]).not.toHaveProperty("entry");
    expect(harness.problems()["refused:bad"]).toContain(
      "lands only once the connector sends it again",
    );
    harness.server.entryRefusals.clear();
    await run(async (context) => {
      const row = {
        key: "bad",
        type: testType.id,
        source_id: "bad",
        properties: {},
        whole: false,
      };
      expect(context.waiting(testType.id)).toEqual([row]);
      expect(await context.held(testType.id)).toMatchObject({
        rows: [{ source_id: "good" }],
        waiting: [row],
      });
    });
    expect(waiting()).toHaveLength(1);
    await run(sends([large]));
    expect(waiting()).toBeUndefined();
    expect(titleOf("bad")).toBe(large.properties.title);
  });

  it("is 128 rows and 64 KiB of UTF-8, and a state past it is not read", () => {
    const row: WaitingRow = {
      type: "test.entry",
      sourceId: "bad",
      code: "invalid_properties",
      reason: "",
    };
    const room = 64 * 1024 - Buffer.byteLength(JSON.stringify([row]));
    row.reason = "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
    expect(fitsJournal([row])).toBe(true);
    expect(fitsJournal([{ ...row, reason: `${row.reason}x` }])).toBe(false);
    expect(fitsJournal([{ ...row, carried: ["note"] }])).toBe(true);
    expect(() => readJournal([{ ...row, sourceId: "" }])).toThrow("read");
    expect(() =>
      readJournal([
        { ...row, reason: "", entry: { ...bad, source_id: "other" } },
      ]),
    ).toThrow("read");
    expect(() => readJournal([row, row])).toThrow();
    expect(() => readJournal([{ ...row, reason: "", entry: good }])).toThrow(
      "read",
    );
  });
});

describe("a refusal that is not of the values", () => {
  it.each(["unknown", "version_conflict", "link_taken"])(
    "holds the progress for %s",
    async (code) => {
      refuse("bad", code);
      await run(async (context) => {
        await sends([bad, good], 1)(context);
        const scope = context.forScope("A");
        await scope.upsert(testType.id, [bad]);
        expect(await scope.state.checkpoint("scoped", 1)).toEqual({
          committed: false,
          reason: "row-refused",
        });
      });
      expect(state()).toEqual({});
      expect(waiting()).toBeUndefined();
    },
  );

  it.each([
    [503, "service_unavailable", 1],
    [401, "unauthorized", 3],
  ])("fails the run for a %i", async (status, code, exit) => {
    harness.server.refuseNext("POST /items/bulk", status, code);
    await run(sends([bad], 1), exit);
    expect(state()).not.toEqual({ page: 1 });
    expect(waiting()).toBeUndefined();
  });
});

describe("a waiting change to a row that syncs both ways", () => {
  const linked = (title: string, note?: string): Entry => ({
    source_id: "bad",
    properties: { title, vendor_id: "v1", ...(note !== undefined && { note }) },
  });

  it("gives way to the owner's edit of what the vendor changed", async () => {
    harness.server.types.set(linkedType.id, { ...linkedType });
    const held = vendor([linked("First")]);
    expect(await harness.twoWay(held)).toBe(0);
    refuseTitle("Too long");
    held.entries = [linked("Too long")];
    expect(await harness.twoWay(held)).toBe(0);
    held.entries = [];
    harness.server.edit(harness.server.row("bad").id, { title: "Mine" });
    harness.server.beforeAnswer = undefined;
    for (let at = 0; at < 2; at += 1)
      expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes.map(({ item }) => item.properties["title"])).toEqual([
      "Mine",
    ]);
    expect(titleOf("bad")).toBe("Mine");
    expect(waiting()).toBeUndefined();
  });

  it.each([false, true])(
    "keeps what the owner did not edit, and none of what they did, journaled=%s",
    async (journaled) => {
      harness.server.types.set(linkedType.id, { ...linkedType });
      const held = vendor([linked("First", "N")]);
      held.journaled = journaled;
      expect(await harness.twoWay(held)).toBe(0);
      refuseTitle("Too long");
      held.entries = [linked("Too long", "Theirs")];
      expect(await harness.twoWay(held)).toBe(0);
      held.entries = [];
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toEqual([]);
      expect(harness.problems()).not.toHaveProperty("unagreed");

      harness.server.edit(harness.server.row("bad").id, { note: "Mine" });
      expect(await harness.twoWay(held)).toBe(0);
      expect(
        held.changes.map(({ kind, changed }) => [kind, [...changed]]),
      ).toEqual([["updated", ["note"]]]);
      expect(waiting()?.[0]?.entry?.properties).toMatchObject({
        title: "Too long",
        note: "Mine",
      });

      harness.server.beforeAnswer = undefined;
      for (let at = 0; at < 2; at += 1)
        expect(await harness.twoWay(held)).toBe(0);
      expect(waiting()).toBeUndefined();
      expect(harness.server.row("bad").properties).toMatchObject({
        title: "Too long",
        note: "Mine",
      });
      expect(held.changes).toHaveLength(1);
    },
  );

  it.each([
    ["taken", ["Mine"]],
    ["edited again before it lands", ["Mine", "Mine again"]],
  ])(
    "keeps the rest where the owner's edit has no room beside it, %s",
    async (_, edits) => {
      harness.server.types.set(linkedType.id, { ...linkedType });
      const other = {
        source_id: "other",
        properties: { title: "Other", vendor_id: "v2" },
      };
      const held = vendor([linked("First", "N"), other]);
      expect(await harness.twoWay(held)).toBe(0);
      const long = "x".repeat(32_000);
      refuseTitle(long);
      held.entries = [
        linked(long, "N"),
        { ...other, properties: { ...other.properties, title: long } },
      ];
      expect(await harness.twoWay(held)).toBe(0);
      expect(waiting()?.map(({ entry }) => entry !== undefined)).toEqual([
        true,
        true,
      ]);
      held.entries = [];
      const notes = edits.map((edit) => edit.padEnd(1_600, "."));
      for (const [at, note] of notes.entries()) {
        harness.server.edit(harness.server.row("bad").id, { note });
        if (at === 1) harness.server.beforeAnswer = undefined;
        expect(await harness.twoWay(held)).toBe(0);
      }
      harness.server.beforeAnswer = undefined;
      for (let at = 0; at < 2; at += 1)
        expect(await harness.twoWay(held)).toBe(0);
      expect(waiting()).toBeUndefined();
      expect(harness.server.row("bad").properties).toMatchObject({
        title: long,
        note: notes.at(-1),
      });
      expect(held.changes.map(({ item }) => item.properties["note"])).toEqual(
        notes,
      );
    },
  );

  // The first edit, then the vendor's change that Marfa refuses, then the next.
  const editedAround = async (
    held: Vendor,
    next: Record<string, unknown>,
    together: boolean,
  ): Promise<string> => {
    harness.server.types.set(linkedType.id, { ...linkedType });
    held.entries = [linked("First")];
    expect(await harness.twoWay(held)).toBe(0);
    const { id } = harness.server.row("bad");
    const first = harness.server.edit(id, { title: "Draft" }).updated_at;
    const changed_at = new Date(Date.parse(first) + 5_000).toISOString();
    refuseTitle("Too long");
    held.entries = [{ ...linked("Too long"), changed_at }];
    if (!together) {
      expect(await harness.twoWay(held)).toBe(0);
      held.entries = [];
    }
    harness.server.advance(10_000);
    harness.server.edit(id, next);
    expect(await harness.twoWay(held)).toBe(0);
    held.entries = [];
    harness.server.beforeAnswer = undefined;
    for (let at = 0; at < 2; at += 1)
      expect(await harness.twoWay(held)).toBe(0);
    expect(waiting()).toBeUndefined();
    return id;
  };
  const sent = (held: Vendor) =>
    held.changes.map(({ item, changed }) =>
      Object.fromEntries(
        [...changed].map((field) => [field, item.properties[field]]),
      ),
    );

  it.each([false, true])(
    "gives way to the owner's edit made after it, together=%s",
    async (together) => {
      const held = vendor();
      const id = await editedAround(held, { title: "Newest" }, together);
      expect(sent(held)).toEqual([{ title: "Newest" }]);
      expect(harness.server.byId(id).properties["title"]).toBe("Newest");
    },
  );

  it.each([false, true])(
    "keeps the owner's edit made before it from the vendor, though another field was edited after, together=%s",
    async (together) => {
      const held = vendor();
      const id = await editedAround(held, { note: "Mine" }, together);
      expect(sent(held)).toEqual([{ note: "Mine" }]);
      expect(harness.server.byId(id).properties).toMatchObject({
        title: "Too long",
        note: "Mine",
      });
    },
  );

  describe("while the vendor's later change of a field is refused", () => {
    const at = (time: string, ms: number): string =>
      new Date(Date.parse(time) + ms).toISOString();
    const row = () => harness.server.row("bad");
    // The person's edit, then the vendor's later one, which Marfa refuses.
    const refusedLater = async (
      over: Partial<Vendor> = {},
      more: Partial<Entry> = {},
    ): Promise<Vendor> => {
      harness.server.types.set(linkedType.id, { ...linkedType });
      const held = Object.assign(vendor([{ ...linked("First"), ...more }]), {
        ...over,
      });
      expect(await harness.twoWay(held)).toBe(0);
      const { updated_at } = harness.server.edit(row().id, { title: "Draft" });
      refuseTitle("Too long");
      const changed_at = at(updated_at, 5_000);
      held.entries = [{ ...linked("Too long"), ...more, changed_at }];
      expect(await harness.twoWay(held)).toBe(0);
      held.entries = [];
      harness.server.advance(10_000);
      expect(held.changes).toEqual([]);
      return held;
    };
    const again = async (held: Vendor, runs = 1): Promise<void> => {
      for (let one = 0; one < runs; one += 1)
        expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    };
    const holdsTitle = (): void => {
      expect(harness.problems()[`conflict-held:${row().id}`]).toMatch(
        /title on .* is not sent.*edit title again in Marfa.*invalid_properties/,
      );
    };
    const landed = async (held: Vendor): Promise<void> => {
      const sentBefore = held.changes.length;
      harness.server.beforeAnswer = undefined;
      await again(held);
      expect(row().properties["title"]).toBe("Too long");
      expect(harness.problems()).toMatchObject({
        [`conflict-lost:${row().id}`]: expect.stringContaining(
          "title",
        ) as string,
      });
      expect(harness.problems()).not.toHaveProperty([
        `conflict-held:${row().id}`,
      ]);
      await again(held);
      expect(harness.problems()).toEqual({});
      expect(held.changes).toHaveLength(sentBefore);
    };

    it.each<[string, Partial<Vendor>]>([
      ["", {}],
      [", journaled", { journaled: true }],
      [
        ", and the vendor answers with its own value",
        { answer: () => linked("Too long", "Mine") },
      ],
    ])(
      "sends an edit of another field, and not of that one%s",
      async (_, over) => {
        const held = await refusedLater(over);
        holdsTitle();
        await again(held, 2);
        expect(held.changes).toEqual([]);

        for (const note of ["Mine", "Mine again"]) {
          harness.server.edit(row().id, { note });
          await again(held, 2);
          holdsTitle();
        }
        expect(sent(held)).toEqual([{ note: "Mine" }, { note: "Mine again" }]);
        // A handler may read a field beside the one it is sent.
        expect(held.changes[0]?.item.properties["title"]).toBe("Too long");
        expect(row().properties["title"]).toBe("Draft");
        await landed(held);
      },
    );

    it("holds the field back after a send of another that got no answer", async () => {
      const held = await refusedLater({ journaled: true });
      harness.server.edit(row().id, { note: "Mine" });
      held.unreachable = new Set([row().id]);
      await again(held);
      held.unreachable = undefined;
      await again(held, 2);
      expect(sent(held)).toEqual([{ note: "Mine" }, { note: "Mine" }]);
      holdsTitle();
      await landed(held);
    });

    it("holds the field back where the vendor answers a tag with its whole entry", async () => {
      const held = await refusedLater(
        { tagKind: { tags: true }, answer: () => linked("Too long") },
        { tags: ["both"] },
      );
      harness.server.setTags(row().id, ["both", "mine"]);
      await again(held, 3);
      expect(held.changes.map(({ tags }) => tags?.added)).toEqual([["mine"]]);
      expect(sent(held)).toEqual([{}]);
      holdsTitle();
      await landed(held);
    });

    it("sends an archive", async () => {
      const held = await refusedLater();
      harness.server.transition(row().id, "archived");
      await again(held, 2);
      expect(held.changes.map(({ kind }) => kind)).toEqual(["archived"]);
      expect(sent(held)).toEqual([{}]);
      holdsTitle();
      await landed(held);
      expect(row().state).toBe("archived");
    });

    it("sends a connection", async () => {
      harness.server.grants = {
        type_permissions: { [testType.id]: "write" },
        edge_permissions: { "test.blocks": "write" },
      };
      const held = await refusedLater(
        {
          connections: [
            {
              id: "test.blocks",
              cardinality: "many-to-many",
              from_type_constraints: [testType.id],
              to_type_constraints: [testType.id],
            },
          ],
        },
        { connections: { "test.blocks": [] } },
      );
      held.entries = [
        { source_id: "other", properties: { title: "Other", vendor_id: "v2" } },
      ];
      await again(held);
      held.entries = [];
      const other = harness.server.row("other").id;
      harness.server.drawEdge(row().id, other, "test.blocks");
      await again(held, 2);
      expect(
        held.changes.map(({ changed, connections }) => [
          [...changed],
          connections?.["test.blocks"]?.added.map(({ id }) => id),
        ]),
      ).toEqual([[[], [other]]]);
      holdsTitle();
      await landed(held);
    });

    it("sends a newer edit of the field", async () => {
      const held = await refusedLater();
      harness.server.edit(row().id, { note: "Mine" });
      await again(held);
      harness.server.edit(row().id, { title: "Newest" });
      await again(held, 2);
      expect(sent(held)).toEqual([{ note: "Mine" }, { title: "Newest" }]);
      expect(row().properties["title"]).toBe("Newest");
      expect(waiting()).toBeUndefined();
      expect(harness.problems()).toEqual({});
    });

    it("keeps one conflicted copy of the edit, whatever else is sent", async () => {
      const held = await refusedLater({ conflictedCopy: { create: false } });
      for (const note of ["Mine", "Mine again"]) {
        harness.server.edit(row().id, { note });
        await again(held);
      }
      expect(sent(held)).toEqual([{ note: "Mine" }, { note: "Mine again" }]);
      harness.server.beforeAnswer = undefined;
      await again(held, 2);
      expect(row().properties["title"]).toBe("Too long");
      expect(
        harness.server.rows.filter(
          (one) => one.properties["title"] === "Draft",
        ),
      ).toHaveLength(1);
    });

    it("restores the row with the vendor's status", async () => {
      const status = (word: string): Entry => ({
        source_id: "bad",
        properties: { title: "First", vendor_id: "v1", status: word },
      });
      const kindType: TypeDefinition = {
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
      harness.server.types.set(linkedType.id, kindType);
      const held = Object.assign(vendor([status("open")]), {
        kindType,
        kindFields: ["title", "vendor_id", "status"],
      });
      await again(held);
      harness.server.transition(row().id, "archived");
      await again(held);
      held.changes.length = 0;
      const { updated_at } = harness.server.edit(row().id, { status: "doing" });
      harness.server.advance(10_000);
      harness.server.transition(row().id, "active");
      harness.server.beforeAnswer = ({ method, path, body }) => {
        const { properties } = (body ?? {}) as Partial<Entry>;
        if (method === "PATCH" && properties?.["status"] === "done")
          harness.server.refuseNext(`PATCH ${path}`, 400, "invalid_properties");
      };
      held.entries = [{ ...status("done"), changed_at: at(updated_at, 5_000) }];
      await again(held, 2);
      expect(
        held.changes.map(({ kind, changed, item }) => [
          kind,
          [...changed],
          item.properties["status"],
        ]),
      ).toEqual([["restored", [], "done"]]);
      harness.server.beforeAnswer = undefined;
      await again(held);
      expect(row().properties["status"]).toBe("done");
      expect(held.changes).toHaveLength(1);
    });
  });

  it("never undoes an edit the vendor took, though the state is not saved after it", async () => {
    harness.server.types.set(linkedType.id, { ...linkedType });
    const held = vendor([linked("First")]);
    expect(await harness.twoWay(held)).toBe(0);
    refuseTitle("Too long");
    held.entries = [linked("Too long")];
    expect(await harness.twoWay(held)).toBe(0);
    held.entries = [];
    harness.server.beforeAnswer = undefined;
    harness.server.edit(harness.server.row("bad").id, { title: "Mine" });
    held.duringChange = () => {
      harness.server.refuseNext(
        "PUT /connectors/connector-1/state",
        400,
        "validation_error",
      );
    };
    expect(await harness.twoWay(held)).toBe(1);
    held.duringChange = undefined;
    for (let at = 0; at < 2; at += 1)
      expect(await harness.twoWay(held)).toBe(0);
    expect(titleOf("bad")).toBe("Mine");
  });

  it("waits on where the owner archives its row", async () => {
    harness.server.types.set(linkedType.id, { ...linkedType });
    const held = vendor([linked("First")]);
    expect(await harness.twoWay(held)).toBe(0);
    refuseTitle("Too long");
    held.entries = [linked("Too long")];
    expect(await harness.twoWay(held)).toBe(0);
    held.entries = [];
    harness.server.transition(harness.server.row("bad").id, "archived");
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes.map(({ kind }) => kind)).toEqual(["archived"]);
    expect(waiting()).toHaveLength(1);
    harness.server.beforeAnswer = undefined;
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("bad")).toMatchObject({
      state: "archived",
      properties: { title: "Too long" },
    });
  });

  it("goes where the owner bins its row, though the vendor takes the trash", async () => {
    harness.server.types.set(linkedType.id, { ...linkedType });
    const held = vendor([linked("First")]);
    expect(await harness.twoWay(held)).toBe(0);
    refuseTitle("Too long");
    held.entries = [linked("Too long")];
    expect(await harness.twoWay(held)).toBe(0);
    held.entries = [];
    harness.server.beforeAnswer = undefined;
    harness.server.trash(harness.server.row("bad").id);
    for (let at = 0; at < 2; at += 1)
      expect(await harness.twoWay(held)).toBe(0);
    expect(waiting()).toBeUndefined();
    expect(harness.server.row("bad").state).toBe("trashed");
  });

  it("never reads as the owner's delete where the row never reached Marfa", async () => {
    harness.server.types.set(linkedType.id, { ...linkedType });
    refuse();
    const held = vendor([linked("Too long")]);
    for (let at = 0; at < 3; at += 1) {
      expect(await harness.twoWay(held)).toBe(0);
      held.entries = [];
    }
    expect(waiting()).toHaveLength(1);
    expect(held.changes).toEqual([]);
  });
});
