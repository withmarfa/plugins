import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, Entry } from "../src/define.js";
import type { KindMapping } from "../src/mapping.js";
import { Declined, Unreachable } from "../src/rows.js";
import {
  Harness,
  linkedType,
  testFields,
  twoWayConnector,
  vendor,
  type Vendor,
} from "./harness.js";
import { start } from "./installed.js";

type Fields = NonNullable<KindMapping["fields"]>;

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

const one = { source_id: "a:1", properties: { title: "One", vendor_id: "v1" } };
const two = { source_id: "a:2", properties: { title: "Two", vendor_id: "v2" } };
const plain = { source_id: "a:1", properties: { title: "One" } };
const other = { source_id: "a:2", properties: { title: "Two" } };

function lookups(): Record<string, unknown>[] {
  return harness.server
    .requestsTo("POST", "/items/lookup")
    .map((request) => request.body as Record<string, unknown>);
}

function kinds(changes: readonly Change[]): string[] {
  return changes.map(
    (change) => `${change.kind} ${change.item.source_id ?? ""}`,
  );
}

describe("the rows a run reads", () => {
  it("are those its entries and the log name, by one lookup each, never the type's listing", async () => {
    const held = vendor([one, two]);
    await harness.twoWay(held);
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    harness.server.edit(row.id, { title: "One, by a person" });
    held.entries = [
      { ...two, properties: { ...two.properties, title: "Two, later" } },
    ];
    held.changes.length = 0;
    const before = lookups().length;
    const listed = harness.server.requestsTo("GET", "/items").length;
    expect(await harness.twoWay(held)).toBe(0);
    expect(lookups().slice(before)).toEqual([
      { type: "test.entry", ids: [row.id] },
      { type: "test.entry", links: ["v2"] },
    ]);
    expect(harness.server.requestsTo("GET", "/items")).toHaveLength(listed);
    expect(kinds(held.changes)).toEqual(["updated a:1"]);
    expect(harness.server.row("a:2").properties["title"]).toBe("Two, later");
  });
});

describe("a purge", () => {
  it("holds against the vendor's unchanged entry once the connector's store is lost", async () => {
    await harness.once(vendor([plain, other]));
    harness.server.row("a:1").state = "trashed";
    harness.server.purge("a:1");
    harness.server.states.clear();
    harness.server.agreements.clear();
    expect(await harness.once(vendor([plain, other]))).toBe(0);
    expect(harness.server.rows.map((row) => row.source_id)).toEqual(["a:2"]);
    expect(harness.lastRun().summary).toContain("unchanged 1, skipped 1");
  });

  it("carried to the vendor is remembered past the vendor's own change carrying it made", async () => {
    const closedAt = "2026-10-01T00:00:00.000Z";
    const held = vendor([one]);
    held.answer = (change) =>
      change.kind === "purged"
        ? {
            ...one,
            properties: { ...one.properties, note: "closed" },
            changed_at: closedAt,
          }
        : undefined;
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    harness.server.trash(row.id);
    await harness.twoWay(held);
    harness.server.purge("a:1");
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(kinds(held.changes)).toEqual(["purged a:1"]);
    expect(
      harness.server.requestsTo("POST", "/items/tombstones").map((r) => r.body),
    ).toEqual([
      { type: "test.entry", settled_at: closedAt, links: ["v1"] },
      {
        type: "test.entry",
        settled_at: closedAt,
        source: "test",
        source_ids: ["a:1"],
      },
    ]);

    held.entries = [
      {
        ...one,
        properties: { ...one.properties, note: "closed" },
        changed_at: closedAt,
      },
    ];
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.rows).toEqual([]);
    held.entries = [
      {
        ...one,
        properties: { ...one.properties, note: "reopened" },
        changed_at: "2026-10-02T00:00:00.000Z",
      },
    ];
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").id).not.toBe(row.id);
    expect(harness.server.row("a:1").properties["note"]).toBe("reopened");
  });
});

describe("a cascade", () => {
  it("carries neither the trash another row's trash made nor the restore out of it, and keeps what changed before it", async () => {
    const held = vendor([one, two]);
    await harness.twoWay(held);
    const taken = harness.server.row("a:1");
    const own = harness.server.row("a:2");
    harness.server.edit(taken.id, { title: "One, by a person" });
    harness.server.cascadeTrash(taken.id, "root-1");
    harness.server.trash(own.id);
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(kinds(held.changes)).toEqual(["trashed a:2"]);
    expect(harness.agreement(taken.id)).toMatchObject({
      state: "trashed",
      stateBy: "cascade",
    });

    harness.server.restore(taken.id);
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(kinds(held.changes)).toEqual(["updated a:1"]);
    expect([...(held.changes[0]?.changed ?? [])]).toEqual(["title"]);
  });

  it("only returns a row back from a cascade trash that the vendor still has", async () => {
    const held = vendor([one]);
    await harness.twoWay(held);
    const taken = harness.server.row("a:1");
    // The cascade landed after the log was read and the restore is not in it:
    // the agreement says trashed by cascade while the row is active.
    harness.server.agreements.set(taken.id, {
      waiting: false,
      updated_at: taken.updated_at,
      record: {
        ...harness.agreement(taken.id),
        state: "trashed",
        stateBy: "cascade",
        stateAt: taken.updated_at,
      },
    });
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(
      held.remakes?.map(({ change }) => [change.item.id, change.was]),
    ).toEqual([[taken.id, "trashed"]]);
    expect(held.changes).toEqual([]);
    expect(harness.agreement(taken.id)).toMatchObject({ state: "active" });
    expect(harness.agreement(taken.id)).not.toHaveProperty("stateBy");
    held.remakes = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.remakes).toEqual([]);
    expect(held.changes).toEqual([]);
  });

  it.each(["the vendor", "a person"])(
    "tells a remake whether %s brought back the row whose trash took it",
    async (who) => {
      const held = vendor([one, two]);
      held.revive = true;
      held.revived = [];
      await harness.twoWay(held);
      const root = harness.server.row("a:1").id;
      harness.server.trash(root);
      harness.server.cascadeTrash(harness.server.row("a:2").id, root);
      await harness.twoWay(held);
      if (who === "a person") harness.server.restore(root);
      else
        held.entries = [
          { ...one, properties: { ...one.properties, note: "restored" } },
          two,
        ];
      expect(await harness.twoWay(held)).toBe(0);
      expect(await harness.twoWay(held)).toBe(0);
      expect(harness.server.row("a:2").state).toBe("active");
      expect(new Set(held.revived)).toEqual(new Set([who === "the vendor"]));
    },
  );

  it("offers to remake a restored row whose own trash reached the vendor", async () => {
    const held = vendor([one]);
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    harness.server.trash(row.id);
    await harness.twoWay(held);
    expect(harness.agreement(row.id)).toMatchObject({ state: "trashed" });
    harness.server.restore(row.id);
    await harness.twoWay(held);
    expect(held.remakes?.map((remake) => remake.change.kind)).toEqual([
      "restored",
    ]);
  });

  it("carries no purge of a row another row's trash took", async () => {
    const held = vendor([one, two]);
    await harness.twoWay(held);
    const taken = harness.server.row("a:1");
    const own = harness.server.row("a:2");
    harness.server.cascadeTrash(taken.id, "root-1");
    harness.server.trash(own.id);
    await harness.twoWay(held);
    harness.server.purge("a:1");
    harness.server.purge("a:2");
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(kinds(held.changes)).toEqual(["purged a:2"]);
  });
});

describe("a kind that revives", () => {
  const closedAt = "2026-10-01T00:00:00.000Z";
  const closed: Entry = {
    ...one,
    properties: { ...one.properties, note: "closed" },
    changed_at: closedAt,
  };
  const reopened: Entry = {
    ...one,
    properties: { ...one.properties, note: "reopened" },
    changed_at: "2026-10-02T00:00:00.000Z",
  };

  it("brings a row back when the vendor changes it after its trash reached the vendor, and never on its own close", async () => {
    const held = vendor([one]);
    held.revive = true;
    held.answer = (change) => {
      if (change.kind !== "trashed") return undefined;
      held.entries = [closed];
      return closed;
    };
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    harness.server.trash(row.id);
    await harness.twoWay(held);
    expect(kinds(held.changes)).toEqual(["trashed a:1"]);

    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").state).toBe("trashed");

    held.entries = [
      {
        ...one,
        properties: { ...one.properties, note: "reopened" },
        changed_at: "2026-10-02T00:00:00.000Z",
      },
    ];
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").state).toBe("active");
    expect(harness.server.row("a:1").properties["note"]).toBe("reopened");
    expect(harness.lastRun().summary).toContain(
      `the vendor changed ${row.id} while it was in the bin, so it was brought back`,
    );
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
  });

  const takes = (held: Vendor): void => {
    held.answer = ({ kind, item }) =>
      kind === "trashed"
        ? held.entries.find((entry) => entry.source_id === item.source_id)
        : undefined;
  };

  it("leaves a row in the bin where its trash was declined, if only a delivered one revives, whatever the vendor changes", async () => {
    const held = vendor([one, two]);
    held.revive = "delivered";
    takes(held);
    await harness.twoWay(held);
    const { id } = harness.server.row("a:1");
    held.declined = new Set([id]);
    harness.server.trash(id);
    harness.server.trash(harness.server.row("a:2").id);
    await harness.twoWay(held);
    held.entries = [one, two].map((entry) => ({
      ...entry,
      properties: { ...entry.properties, note: "answered" },
      changed_at: "2026-10-02T00:00:00.000Z",
    }));
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").state).toBe("trashed");
    expect(harness.server.row("a:2").state).toBe("active");
  });

  describe.each([true, "delivered"] as const)(
    "with revive as %s, a row in the bin whose field the mapping moves",
    (revive) => {
      const noted = (note: string): Entry => ({
        ...one,
        properties: { ...one.properties, note },
        changed_at: "2026-10-02T00:00:00.000Z",
      });
      let held: Vendor;
      let id: string;
      const map = (place: string): void => {
        const { mapping } = harness.server;
        mapping.kinds["entry"] = {
          enabled: true,
          target_type: "my.thing",
          fields: { title: { from: "title" }, [place]: { from: "note" } },
        };
        mapping.version += 1;
        harness.server.saveMapping();
      };
      const now = (): unknown[] => {
        const { state, properties } = harness.server.byId(id);
        return [state, properties["note"], properties["summary"]];
      };
      beforeEach(async () => {
        harness.server.installType({
          ...linkedType,
          id: "my.thing",
          fields: {
            ...linkedType.fields,
            summary: { type: "string" },
            abstract: { type: "string" },
          },
        });
        held = vendor([noted("Theirs")]);
        held.revive = revive;
        takes(held);
        map("note");
        await harness.twoWay(held);
        ({ id } = harness.server.row("a:1"));
      });
      const moved = async (): Promise<void> => {
        harness.server.trash(id);
        await harness.twoWay(held);
        map("summary");
        for (let run = 0; run < 2; run += 1)
          expect(await harness.twoWay(held)).toBe(0);
      };

      it("stays there while the vendor changes nothing, and has the field once restored", async () => {
        await moved();
        expect(now()).toEqual(["trashed", "Theirs", undefined]);
        harness.server.restore(id);
        for (let run = 0; run < 2; run += 1)
          expect(await harness.twoWay(held)).toBe(0);
        expect(now()).toEqual(["active", "Theirs", "Theirs"]);
        expect(kinds(held.changes)).toEqual(["trashed a:1", "restored a:1"]);
      });

      it("has the field where its restore got no answer before the mapping moved it again", async () => {
        await moved();
        held.journaled = true;
        harness.server.restore(id);
        held.pushFail = { id, error: new Unreachable("no answer") };
        await harness.twoWay(held);
        map("abstract");
        for (let run = 0; run < 2; run += 1)
          expect(await harness.twoWay(held)).toBe(0);
        const { state, properties } = harness.server.byId(id);
        expect([state, properties["abstract"]]).toEqual(["active", "Theirs"]);
      });

      it.each([
        ["got no answer", new Unreachable("no answer")],
        [
          "was put off",
          new Unreachable("busy", {
            requestNotApplied: true,
            retryAt: "2026-09-25T09:00:01.000Z",
          }),
        ],
      ])(
        "stays there where its trash %s before the mapping moved it",
        async (_, error) => {
          held.journaled = true;
          held.pushFail = { id, error };
          harness.server.trash(id);
          await harness.twoWay(held);
          harness.clock.advance(60_000);
          map("summary");
          for (let run = 0; run < 2; run += 1)
            expect(await harness.twoWay(held)).toBe(0);
          expect(now()).toEqual(["trashed", "Theirs", undefined]);
          harness.server.restore(id);
          for (let run = 0; run < 2; run += 1)
            expect(await harness.twoWay(held)).toBe(0);
          expect(now()).toEqual(["active", "Theirs", "Theirs"]);
        },
      );

      it("has the field where it's restored before its trash was sent", async () => {
        held.unreachable = new Set([id]);
        await moved();
        expect(now()).toEqual(["trashed", "Theirs", undefined]);
        harness.server.restore(id);
        held.unreachable = undefined;
        for (let run = 0; run < 2; run += 1)
          expect(await harness.twoWay(held)).toBe(0);
        expect(now()).toEqual(["active", "Theirs", "Theirs"]);
        expect(harness.problems()).toEqual({});
        expect(held.changes.every(({ changed }) => !changed.has("note"))).toBe(
          true,
        );
      });

      it("has the field where it's restored before any run reached the vendor", async () => {
        harness.server.trash(id);
        map("summary");
        held.preflight = () => {
          throw new Unreachable("down");
        };
        expect(await harness.twoWay(held)).not.toBe(0);
        expect(now()).toEqual(["trashed", "Theirs", undefined]);
        held.preflight = undefined;
        harness.server.restore(id);
        for (let run = 0; run < 2; run += 1)
          expect(await harness.twoWay(held)).toBe(0);
        expect(now()).toEqual(["active", "Theirs", "Theirs"]);
        expect(held.changes).toEqual([]);
      });

      it("comes back once the vendor changes the field", async () => {
        await moved();
        held.entries = [noted("Changed")];
        expect(await harness.twoWay(held)).toBe(0);
        expect(now()).toEqual(["active", "Theirs", "Changed"]);
      });
    },
  );

  describe.each([true, "delivered"] as const)(
    "with revive as %s, a row in the bin whose trash gave its item another status",
    (revive) => {
      const statusOf = (...values: [value: string, group: string][]) => ({
        type: "status" as const,
        status_values: values.map(([value, group]) => ({ value, group })),
      });
      const at = (status: string): Entry => ({
        ...one,
        properties: { ...one.properties, status },
      });
      let held: Vendor;
      let id: string;
      const begin = async (word: string, isMapped = true): Promise<void> => {
        const { server } = harness;
        const kindType = {
          ...linkedType,
          fields: {
            ...linkedType.fields,
            status: statusOf(
              ["open", "not_started"],
              ["paused", "in_progress"],
              ["done", "completed"],
              ["dropped", "completed"],
            ) as never,
          },
        };
        server.types.set(linkedType.id, { ...kindType });
        server.installType({
          ...linkedType,
          id: "my.thing",
          fields: {
            ...linkedType.fields,
            status: statusOf(["open", "not_started"], ["done", "completed"]),
          },
        });
        if (isMapped) {
          server.mapping.kinds["entry"] = {
            enabled: true,
            target_type: "my.thing",
            fields: { title: { from: "title" }, status: { from: "status" } },
          };
          server.saveMapping();
        }
        held = {
          ...vendor([at("open")]),
          kindType,
          kindFields: [...testFields, "status"],
          revive,
          answer: ({ kind }) => {
            if (kind === "trashed") held.entries = [at(word)];
            if (kind === "restored") held.entries = [at("open")];
            return held.entries[0];
          },
        };
        await run();
        ({ id } = server.row("a:1"));
        server.trash(id);
        await run();
      };
      const run = async (): Promise<void> => {
        expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
      };
      const now = (): unknown[] => {
        const { state, properties } = harness.server.byId(id);
        return [state, properties["status"]];
      };

      it.each([
        ["lands as another", "dropped", true],
        ["has no place on the owner's type", "paused", true],
        ["its own type lacks", "binned", false],
      ])(
        "stays there where the word %s, until the vendor changes it",
        async (_, word, isMapped) => {
          await begin(word, isMapped);
          await run();
          expect(now()).toEqual(["trashed", "open"]);
          expect(kinds(held.changes)).toEqual(["trashed a:1"]);
          held.entries = [at("open")];
          await run();
          expect(now()).toEqual(["active", "open"]);
        },
      );

      it("comes back where the vendor gives it another word that lands alike", async () => {
        await begin("dropped");
        held.entries = [at("done")];
        await run();
        expect(now()).toEqual(["active", "done"]);
      });

      it.each([
        ["lands as another", "dropped"],
        ["has no place on the owner's type", "paused"],
      ])(
        "has its own status once restored where the word %s",
        async (_, word) => {
          await begin(word);
          harness.server.restore(id);
          await run();
          await run();
          expect(now()).toEqual(["active", "open"]);
          expect(kinds(held.changes)).toEqual(["trashed a:1", "restored a:1"]);
        },
      );

      it("stays there where it goes back to the bin before its restore is taken", async () => {
        await begin("dropped");
        harness.server.restore(id);
        held.unreachable = new Set([id]);
        await run();
        harness.server.trash(id);
        await run();
        held.unreachable = undefined;
        await run();
        await run();
        expect(now()).toEqual(["trashed", "open"]);
      });

      it("stays there where the vendor reads the word back as a coarser one", async () => {
        await begin("dropped");
        held.readBack = { dropped: "done" };
        held.entries = [at("done")];
        await run();
        expect(now()).toEqual(["trashed", "open"]);
        held.entries = [at("open")];
        await run();
        expect(now()).toEqual(["active", "open"]);
      });

      it("stays there where the mapping then lands the word elsewhere", async () => {
        await begin("dropped");
        const { mapping } = harness.server;
        mapping.kinds["entry"] = {
          ...mapping.kinds["entry"],
          enabled: true,
          status_overrides: { dropped: "open" },
        };
        mapping.version += 1;
        harness.server.saveMapping();
        await run();
        await run();
        expect(now()).toEqual(["trashed", "open"]);
      });
    },
  );

  describe.each([true, "delivered"] as const)(
    "with revive as %s, a row in the bin whose fields the owner maps",
    (revive) => {
      const whole = { title: "One", note: "Theirs", status: "open" };
      const entry = (properties: Record<string, string>): Entry => ({
        source_id: "a:1",
        properties: { vendor_id: "1", ...properties },
      });
      const title = { title: { from: "title" } };
      let held: Vendor;
      let id: string;
      const map = (fields: Fields): void => {
        const { mapping } = harness.server;
        mapping.kinds["entry"] = {
          enabled: true,
          target_type: "my.thing",
          fields,
        };
        mapping.version += 1;
        harness.server.saveMapping();
      };
      const run = async (): Promise<void> => {
        expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
      };
      const state = (): string => harness.server.byId(id).state;
      const binned = async (fields: Fields, answer: Entry): Promise<void> => {
        const status = {
          type: "status",
          status_values: [
            { value: "open", group: "not_started" },
            { value: "done", group: "completed" },
          ],
        } as never;
        const kindType = {
          ...linkedType,
          fields: { ...linkedType.fields, status },
        };
        harness.server.types.set(linkedType.id, { ...kindType });
        harness.server.installType({
          ...kindType,
          id: "my.thing",
          fields: { ...kindType.fields, summary: { type: "string" } },
        });
        map(fields);
        held = {
          ...vendor([entry(whole)]),
          kindType,
          kindFields: [...testFields, "status"],
          revive,
          answer: ({ kind }) => (kind === "trashed" ? answer : held.entries[0]),
        };
        await run();
        ({ id } = harness.server.row("a:1"));
        harness.server.trash(id);
      };

      it.each([
        ["a template, the answer the link alone", "{{ title + '!' }}", {}],
        [
          "a template, the answer without its field",
          "{{ title + '!' }}",
          { status: "open" },
        ],
        ["a fixed value, the answer the link alone", undefined, {}],
      ])(
        "comes back once its item does, its title from %s",
        async (_, template, answer) => {
          const source = template === undefined ? { fixed: "F" } : { template };
          await binned({ title: source }, entry(answer));
          held.entries = [];
          await run();
          expect(harness.problems()).toEqual({});
          await run();
          expect(state()).toBe("trashed");
          held.entries = [entry(whole)];
          await run();
          expect(state()).toBe("active");
        },
      );

      it.each<[string, Fields]>([
        ["a field", { note: { from: "note" } }],
        ["a status", { status: { from: "status" } }],
        ["a template", { summary: { template: "{{ note + '!' }}" } }],
        ["a fixed value", { summary: { fixed: "F" } }],
      ])(
        "stays there where the mapping adds %s, until the vendor changes what was agreed",
        async (_, added) => {
          await binned(title, entry({ ...whole, status: "done" }));
          held.entries = [entry({ ...whole, status: "done" })];
          await run();
          map({ ...title, ...added });
          await run();
          await run();
          expect(state()).toBe("trashed");
          held.entries = [entry({ ...whole, title: "Two" })];
          await run();
          expect(harness.server.byId(id)).toMatchObject({
            state: "active",
            properties: { title: "Two" },
          });
        },
      );

      it.each(["was declined", "was never sent"])(
        "stays there where the mapping adds a field and its trash %s",
        async (how) => {
          await binned(title, entry(whole));
          if (how === "was declined")
            held.pushFail = { id, error: new Declined("not yours") };
          else held.carries = [];
          await run();
          held.pushFail = undefined;
          held.carries = undefined;
          await run();
          map({ ...title, note: { from: "note" } });
          await run();
          await run();
          expect(state()).toBe("trashed");
          harness.server.restore(id);
          await run();
          await run();
          expect(harness.server.byId(id)).toMatchObject({
            state: "active",
            properties: { note: "Theirs" },
          });
        },
      );
    },
  );

  it.each([
    [true, "active"],
    ["delivered", "trashed"],
  ] as const)(
    "with revive as %s, leaves a row whose trash got no answer %s once its item changes",
    async (revive, state) => {
      const held = vendor([one]);
      held.revive = revive;
      await harness.twoWay(held);
      harness.server.trash(harness.server.row("a:1").id);
      await harness.twoWay(held);
      held.entries = [reopened];
      expect(await harness.twoWay(held)).toBe(0);
      expect(harness.server.row("a:1").state).toBe(state);
    },
  );

  it.each([
    ["the item still deleted", "active"],
    ["nothing", "trashed"],
  ])(
    "tells a second trash that the first was delivered, and where it finds %s leaves the row %s once the item is back",
    async (finds, state) => {
      const held = vendor([one]);
      held.revive = "delivered";
      takes(held);
      await harness.twoWay(held);
      const { id } = harness.server.row("a:1");
      harness.server.trash(id);
      await harness.twoWay(held);
      if (finds === "nothing") held.answer = undefined;
      harness.server.restore(id);
      harness.server.trash(id);
      await harness.twoWay(held);
      expect(held.changes.map((change) => change.delivered)).toEqual([
        undefined,
        true,
      ]);
      held.entries = [reopened];
      expect(await harness.twoWay(held)).toBe(0);
      expect(harness.server.row("a:1").state).toBe(state);
    },
  );

  it.each([
    ["got no answer", "delivered", {}, true],
    [
      "took nothing",
      "delivered",
      { requestNotApplied: true, retryAt: "2026-09-25T09:00:01.000Z" },
      undefined,
    ],
    ["got no answer", true, {}, undefined],
  ] as const)(
    "tells a second trash of a first that %s, with revive as %s",
    async (_, revive, options, delivered) => {
      const held = vendor([one]);
      held.revive = revive;
      held.journaled = true;
      await harness.twoWay(held);
      const { id } = harness.server.row("a:1");
      held.answer = () => {
        throw new Unreachable("no answer", options);
      };
      harness.server.trash(id);
      await harness.twoWay(held);
      harness.clock.advance(60_000);
      // A read that shows the item live proves that the first took nothing.
      held.entries = [];
      harness.server.restore(id);
      held.duringChange = () => {
        throw new Unreachable("the vendor is down");
      };
      await harness.twoWay(held);
      held.duringChange = undefined;
      held.answer = () => one;
      harness.server.trash(id);
      await harness.twoWay(held);
      const last = held.changes.at(-1);
      expect([last?.kind, last?.delivered]).toEqual(["trashed", delivered]);
    },
  );

  it.each(["before the run", "as the run reads"])(
    "carries a person's second trash, made %s, though the vendor brought the item back after the first",
    async (when) => {
      const held = vendor([one]);
      held.revive = "delivered";
      takes(held);
      await harness.twoWay(held);
      const { id } = harness.server.row("a:1");
      harness.server.trash(id);
      await harness.twoWay(held);
      const again = () => {
        harness.server.restore(id);
        harness.server.trash(id);
      };
      if (when === "before the run") again();
      else
        harness.server.beforeAnswer = ({ path }) => {
          if (path !== "/items/lookup") return;
          harness.server.beforeAnswer = undefined;
          again();
        };
      held.entries = [reopened];
      held.changes.length = 0;
      expect(await harness.twoWay(held)).toBe(0);
      expect(harness.server.row("a:1").state).toBe("trashed");
      expect(await harness.twoWay(held)).toBe(0);
      expect(harness.server.row("a:1").state).toBe("trashed");
      expect(kinds(held.changes)).toEqual(["trashed a:1"]);
    },
  );

  describe("a second trash that no run has sent", () => {
    let held: Vendor;
    let id: string;
    const fails = async (): Promise<void> => {
      held.preflight = () => {
        throw new Unreachable("the vendor is down");
      };
      expect(await harness.twoWay(held)).not.toBe(0);
      held.preflight = undefined;
    };
    beforeEach(async () => {
      held = vendor([one]);
      held.revive = "delivered";
      takes(held);
      await harness.twoWay(held);
      ({ id } = harness.server.row("a:1"));
      harness.server.trash(id);
      await harness.twoWay(held);
      harness.server.restore(id);
      harness.server.trash(id);
      held.changes.length = 0;
    });

    it.each([1, 2])(
      "leaves the item agreed as deleted through %s failed runs, so a restore after them is sent",
      async (runs) => {
        for (let run = 0; run < runs; run += 1) {
          await fails();
          expect(harness.agreement(id)?.["state"]).toBe("trashed");
        }
        expect(held.changes).toEqual([]);
        harness.server.restore(id);
        expect(await harness.twoWay(held)).toBe(0);
        expect(kinds(held.changes)).toEqual(["restored a:1"]);
        expect(harness.server.byId(id).state).toBe("active");
      },
    );

    it("is sent once by the run after a failed one", async () => {
      await fails();
      expect(await harness.twoWay(held)).toBe(0);
      expect(await harness.twoWay(held)).toBe(0);
      expect(kinds(held.changes)).toEqual(["trashed a:1"]);
      expect(held.changes[0]?.delivered).toBe(true);
    });

    it.each(["restored", "left in the bin"])(
      "is known where a failed run saved the item as live there, and the row is %s",
      async (then) => {
        await fails();
        Object.assign(harness.agreement(id) ?? {}, { state: "active" });
        if (then === "restored") harness.server.restore(id);
        expect(await harness.twoWay(held)).toBe(0);
        expect(await harness.twoWay(held)).toBe(0);
        expect(kinds(held.changes)).toEqual([
          then === "restored" ? "restored a:1" : "trashed a:1",
        ]);
      },
    );
  });

  describe("a second trash after a change that the connector leaves", () => {
    let held: Vendor;
    let id: string;
    // Reads only what changed, and has no remake, whose question would settle the restore first.
    const once = (): Promise<number> => {
      const connector = { ...twoWayConnector(held) };
      Reflect.deleteProperty(connector, "remake");
      return start(connector, harness.runtime(["--once"]));
    };
    const leaves = (kind: Change["kind"]): void => {
      held.answer = (change) => {
        if (change.kind === kind) throw new Declined("later", { leave: true });
        return change.kind === "trashed" ? one : undefined;
      };
    };
    beforeEach(async () => {
      held = vendor([one]);
      held.revive = "delivered";
      held.journaled = true;
      takes(held);
      await once();
      ({ id } = harness.server.row("a:1"));
      harness.server.trash(id);
      await once();
      held.entries = [];
      harness.server.restore(id);
    });

    it.each(["restored", "updated"] as const)(
      "is sent once where the change is %s and sent again after no answer",
      async (kind) => {
        if (kind === "updated") {
          await once();
          harness.server.edit(id, { title: "Mine" });
        }
        held.answer = () => {
          throw new Unreachable("no answer");
        };
        await once();
        harness.server.trash(id);
        leaves(kind);
        held.changes.length = 0;
        for (let run = 0; run < 3; run += 1) expect(await once()).toBe(0);
        expect(kinds(held.changes)).toEqual([`${kind} a:1`, "trashed a:1"]);
      },
    );

    it.each([
      ["left in the bin", ["trashed a:1"]],
      ["restored", []],
    ])(
      "is known as unsent after a failed run, with the row %s",
      async (then, sent) => {
        held.journaled = false;
        leaves("restored");
        await once();
        harness.server.trash(id);
        held.preflight = () => {
          throw new Unreachable("the vendor is down");
        };
        expect(await once()).not.toBe(0);
        held.preflight = undefined;
        held.changes.length = 0;
        if (then === "restored") harness.server.restore(id);
        for (let run = 0; run < 2; run += 1) expect(await once()).toBe(0);
        expect(kinds(held.changes)).toEqual(sent);
      },
    );
  });

  it("sends no restore for an item made again, binned and restored since a run that ended with its link", async () => {
    const held = vendor([one]);
    held.revive = "delivered";
    takes(held);
    await harness.twoWay(held);
    const { id } = harness.server.row("a:1");
    harness.server.trash(id);
    await harness.twoWay(held);
    harness.server.restore(id);
    held.gone = new Map([[id, "v1-again"]]);
    await harness.cutOff(
      held,
      () => harness.server.byId(id).properties["vendor_id"] === "v1-again",
    );
    held.entries = [];
    held.changes.length = 0;
    harness.server.trash(id);
    held.preflight = () => {
      throw new Unreachable("the vendor is down");
    };
    expect(await harness.twoWay(held)).not.toBe(0);
    held.preflight = undefined;
    harness.server.restore(id);
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(held.remakes).toHaveLength(1);
    expect(harness.server.byId(id).state).toBe("active");
  });

  it("asks a declined second trash once, though it reads the log from the start", async () => {
    const held = vendor([one]);
    held.revive = "delivered";
    takes(held);
    await harness.twoWay(held);
    const { id } = harness.server.row("a:1");
    harness.server.trash(id);
    await harness.twoWay(held);
    held.declined = new Set([id]);
    harness.server.restore(id);
    harness.server.trash(id);
    await harness.twoWay(held);
    held.changes.length = 0;
    harness.server.tooOld = true;
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
  });

  it("never takes a derived field for the vendor's activity, and gives it to the row once the row comes back", async () => {
    const held = vendor([one]);
    held.revive = true;
    held.readOnly = ["note"];
    held.derived = ["note"];
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    harness.server.trash(row.id);
    await harness.twoWay(held);
    held.changes.length = 0;

    held.entries = [
      {
        ...one,
        properties: { ...one.properties, note: "where it sits" },
        changed_at: "2026-10-02T00:00:00.000Z",
      },
    ];
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").state).toBe("trashed");
    expect(held.changes).toEqual([]);
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").state).toBe("trashed");

    held.entries = [
      {
        ...one,
        properties: {
          ...one.properties,
          title: "Reopened",
          note: "where it sits",
        },
        changed_at: "2026-10-03T00:00:00.000Z",
      },
    ];
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").state).toBe("active");
    expect(harness.server.row("a:1").properties["note"]).toBe("where it sits");
  });

  it("sets a derived field on the rows held, and not on one in the bin", async () => {
    const held = vendor([one, two]);
    held.revive = true;
    held.readOnly = ["note"];
    held.derived = ["note"];
    await harness.twoWay(held);
    harness.server.trash(harness.server.row("a:2").id);
    await harness.twoWay(held);
    held.derive = { keys: ["v1", "v2"], values: { note: "unreadable" } };
    held.entries = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").properties["note"]).toBe("unreadable");
    expect(harness.server.row("a:2").properties["note"]).toBeUndefined();
    const version = harness.server.row("a:1").version;
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").version).toBe(version);
    held.derive = { keys: ["v1"], values: { title: "No" } };
    expect(await harness.twoWay(held)).toBe(1);
    expect(harness.lastRun().error).toContain(
      "declares no derived field title",
    );
  });

  it("sets a derived field only on a row that still holds what `when` names, as written", async () => {
    const held = vendor([one, two]);
    held.readOnly = ["note"];
    held.derived = ["note"];
    await harness.twoWay(held);
    // The run reads both rows as it writes the entries, before the edits.
    held.derive = {
      keys: ["v1", "v2"],
      values: { note: "from One" },
      when: { title: "One" },
    };
    // A person retitles a:1 after the run read it.
    held.beforeDerive = () => {
      harness.server.edit(harness.server.row("a:1").id, { title: "Renamed" });
    };
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").properties["note"]).toBeUndefined();
    expect(harness.server.row("a:1").properties["title"]).toBe("Renamed");
    // a:2's title is not the one named, so it is left too.
    expect(harness.server.row("a:2").properties["note"]).toBeUndefined();

    // Without the person's edit, the same guard writes, through an edit of
    // another field made since the run read the row.
    held.beforeDerive = () => {
      harness.server.edit(harness.server.row("a:1").id, {
        title: "One",
        link: "https://example.com/one",
      });
    };
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").properties).toMatchObject({
      title: "One",
      note: "from One",
      link: "https://example.com/one",
    });
  });

  it("sets a derived field where `when` names a field the installed type lacks", async () => {
    harness.server.types.set("test.entry", {
      ...linkedType,
      fields: {
        title: { type: "string", required: true },
        note: { type: "string" },
        vendor_id: { type: "string" },
      },
    });
    const held = vendor([one]);
    held.readOnly = ["note"];
    held.derived = ["note"];
    expect(await harness.twoWay(held)).toBe(0);
    held.derive = {
      keys: ["v1"],
      values: { note: "from One" },
      when: { title: "One", link: "https://example.com/one" },
    };
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").properties["note"]).toBe("from One");
  });

  it("refuses a `when` that names a field the derive writes", async () => {
    const held = vendor([one]);
    held.readOnly = ["note"];
    held.derived = ["note"];
    await harness.twoWay(held);
    held.derive = {
      keys: ["v1"],
      values: { note: "x" },
      when: { note: "y" },
    };
    expect(await harness.twoWay(held)).toBe(1);
    expect(harness.lastRun().error).toContain("cannot guard on note");
  });

  it("counts a row the upsert found unchanged and the derive then updated once, as updated", async () => {
    const held = vendor([one, two]);
    held.readOnly = ["note"];
    held.derived = ["note"];
    await harness.twoWay(held);
    held.derive = { keys: ["v1"], values: { note: "unreadable" } };
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").properties["note"]).toBe("unreadable");
    expect(harness.lastRun().summary).toMatch(
      /^created 0, updated 1, archived 0, unchanged 1, skipped 0/,
    );
  });

  it("counts a row created in the run and then derived once, as created", async () => {
    const held = vendor([one]);
    held.readOnly = ["note"];
    held.derived = ["note"];
    held.derive = { keys: ["v1"], values: { note: "unreadable" } };
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").properties["note"]).toBe("unreadable");
    expect(harness.lastRun().summary).toMatch(
      /^created 1, updated 0, archived 0, unchanged 0, skipped 0/,
    );
  });

  it("brings a row back as the vendor has it, its close among the fields, and carries nothing", async () => {
    const held = vendor([one]);
    held.revive = true;
    held.answer = (change) => {
      if (change.kind !== "trashed") return undefined;
      held.entries = [closed];
      return closed;
    };
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    harness.server.trash(row.id);
    await harness.twoWay(held);
    held.entries = [
      {
        ...closed,
        properties: { ...closed.properties, title: "Commented on" },
        changed_at: "2026-10-02T00:00:00.000Z",
      },
    ];
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").state).toBe("active");
    expect(harness.server.row("a:1").properties).toMatchObject({
      title: "Commented on",
      note: "closed",
    });
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
  });

  it("leaves a row in the bin whose trash still waits to be carried", async () => {
    const held = vendor([one]);
    held.revive = true;
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    harness.server.trash(row.id);
    held.entries = [
      {
        ...one,
        properties: { ...one.properties, note: "edited at the vendor" },
        changed_at: "2026-10-02T00:00:00.000Z",
      },
    ];
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").state).toBe("trashed");
    expect(kinds(held.changes)).toEqual(["trashed a:1"]);
  });

  it("leaves a row in the bin that a person trashed again after restoring it, before the restore was carried", async () => {
    const held = vendor([one]);
    held.revive = true;
    held.answer = (change) => {
      if (change.kind !== "trashed") return undefined;
      held.entries = [closed];
      return closed;
    };
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    harness.server.trash(row.id);
    await harness.twoWay(held);
    harness.server.restore(row.id);
    harness.server.beforeAnswer = (request) => {
      if (request.path !== "/items/lookup") return;
      harness.server.trash(row.id);
      harness.server.beforeAnswer = undefined;
    };
    held.entries = [
      {
        ...one,
        properties: { ...one.properties, note: "reopened" },
        changed_at: "2026-10-02T00:00:00.000Z",
      },
    ];
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").state).toBe("trashed");
    expect(held.changes).toEqual([]);
  });

  it("is a choice: a kind that does not revive keeps the row in the bin", async () => {
    const held = vendor([one]);
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    harness.server.trash(row.id);
    await harness.twoWay(held);
    held.entries = [
      {
        ...one,
        properties: { ...one.properties, note: "reopened" },
        changed_at: "2026-10-02T00:00:00.000Z",
      },
    ];
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").state).toBe("trashed");
  });
});

describe("a row the connector archived", () => {
  it("comes back when the vendor sends it again, where one a person archived stays", async () => {
    const held = vendor([plain, other]);
    await harness.once(held);
    held.entries = [plain];
    held.archived = ["a:2"];
    await harness.once(held);
    expect(harness.server.row("a:2").state).toBe("archived");
    harness.server.transition(harness.server.row("a:1").id, "archived");

    held.entries = [plain, other];
    held.archived = [];
    expect(await harness.once(held)).toBe(0);
    expect(harness.server.row("a:2").state).toBe("active");
    expect(harness.server.row("a:1").state).toBe("archived");
    expect(harness.lastRun().summary).toContain("updated 1");
  });
});

describe("an archive and the sign-in that made it", () => {
  const predecessor = { kind: "key" as const, id: "key-old", name: "old" };
  const unrelated = { kind: "key" as const, id: "other-key", name: "other" };

  async function archivedByConnector(): Promise<string> {
    const held = vendor([plain]);
    await harness.once(held);
    const id = harness.server.row("a:1").id;
    held.entries = [];
    held.archived = ["a:1"];
    await harness.once(held);
    expect(harness.server.row("a:1").state).toBe("archived");
    expect(harness.agreement(id)?.["stateBy"]).toBe("vendor");
    return id;
  }

  function loseAgreement(id: string): void {
    const record = harness.agreement(id);
    if (record === undefined) throw new Error("no agreement");
    record["state"] = "active";
    Reflect.deleteProperty(record, "stateBy");
  }

  async function sentAgain(): Promise<void> {
    const held = vendor([plain]);
    expect(await harness.once(held)).toBe(0);
  }

  it("remembers the key it ran as", async () => {
    await harness.once(vendor([plain]));
    expect(harness.kept()["ownKeys"]).toEqual(["key-1"]);
  });

  it("comes back after the agreement was lost when this key archived it", async () => {
    const id = await archivedByConnector();
    expect(harness.server.stateWriter(id)).toMatchObject({
      kind: "key",
      id: "key-1",
    });
    loseAgreement(id);
    await sentAgain();
    expect(harness.server.row("a:1").id).toBe(id);
    expect(harness.server.row("a:1").state).toBe("active");
  });

  it("comes back after the agreement was lost when a key it succeeded archived it", async () => {
    const id = await archivedByConnector();
    harness.kept()["ownKeys"] = ["key-old"];
    harness.server.setStateWriter(id, predecessor);
    loseAgreement(id);
    await sentAgain();
    expect(harness.server.row("a:1").id).toBe(id);
    expect(harness.server.row("a:1").state).toBe("active");
  });

  it("stays archived when a person archives it again", async () => {
    const id = await archivedByConnector();
    const cursor = Number(harness.kept()["cursor"]);
    harness.server.transition(id, "active");
    harness.server.transition(id, "archived");
    // The log no longer holds the person's moves, so the agreement still
    // says the connector archived the row.
    const log = harness.server.log;
    const retained = log.filter((event) => event.id <= cursor);
    log.splice(0, log.length, ...retained);
    expect(harness.agreement(id)?.["stateBy"]).toBe("vendor");
    expect(harness.server.stateWriter(id)?.kind).toBe("browser");
    await sentAgain();
    expect(harness.server.row("a:1").id).toBe(id);
    expect(harness.server.row("a:1").state).toBe("archived");
  });

  it("stays archived when no sign-in archived it", async () => {
    const id = await archivedByConnector();
    harness.server.setStateWriter(id, null);
    await sentAgain();
    expect(harness.server.row("a:1").id).toBe(id);
    expect(harness.server.row("a:1").state).toBe("archived");
  });

  it("stays archived when another key archived it", async () => {
    const id = await archivedByConnector();
    harness.server.setStateWriter(id, unrelated);
    await sentAgain();
    expect(harness.server.row("a:1").id).toBe(id);
    expect(harness.server.row("a:1").state).toBe("archived");
  });
});

describe("the kit's own move of a row, its agreement never saved", () => {
  const otherKey = { kind: "key" as const, id: "other-key", name: "other" };
  const newer: Entry = {
    ...one,
    properties: { ...one.properties, note: "reopened" },
    changed_at: "2026-10-02T00:00:00.000Z",
  };
  const loseAgreementAfter = (move: string): void => {
    harness.server.beforeAnswer = ({ method, path }) => {
      if (`${method} ${path}` !== move) return;
      harness.server.beforeAnswer = undefined;
      harness.server.refuseWhere(
        "POST /connectors/connector-1/agreements",
        () => true,
        503,
        "unavailable",
      );
    };
  };
  async function archived(held: Vendor): Promise<string> {
    await harness.twoWay(held);
    const { id } = harness.server.row("a:1");
    held.entries = [two];
    held.archived = ["v1"];
    loseAgreementAfter(`POST /items/${id}/transition`);
    expect(await harness.twoWay(held)).toBe(1);
    expect(harness.server.row("a:1").state).toBe("archived");
    expect(harness.agreement(id)?.["state"]).toBe("active");
    harness.server.stopRefusing();
    return id;
  }

  it("is not sent as an archive, and the row comes back when the vendor sends it again", async () => {
    const held = vendor([one, two]);
    const id = await archived(held);
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(harness.problems()).toEqual({});
    expect(harness.agreement(id)).toMatchObject({
      state: "archived",
      stateBy: "vendor",
    });
    held.entries = [one, two];
    held.archived = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").state).toBe("active");
    expect(held.changes).toEqual([]);
  });

  it.each([
    ["a person", undefined],
    ["another key", otherKey],
  ])("is told from an archive by %s, which is sent", async (_, by) => {
    const held = vendor([one, two]);
    const id = await archived(held);
    harness.server.transition(id, "active", by);
    harness.server.transition(id, "archived", by);
    expect(await harness.twoWay(held)).toBe(0);
    expect(kinds(held.changes)).toEqual(["archived a:1"]);
  });

  it("is not sent as a restore, nor offered to remake", async () => {
    const held = vendor([one, two]);
    held.revive = true;
    held.answer = () => one;
    await harness.twoWay(held);
    const { id } = harness.server.row("a:1");
    harness.server.trash(id);
    await harness.twoWay(held);
    held.changes.length = 0;
    held.entries = [newer, two];
    loseAgreementAfter(`POST /items/${id}/transition`);
    expect(await harness.twoWay(held)).toBe(1);
    expect(harness.server.row("a:1").state).toBe("active");
    expect(harness.agreement(id)?.["state"]).toBe("trashed");
    harness.server.stopRefusing();
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.remakes ?? []).toEqual([]);
    expect(kinds(held.changes)).not.toContain("restored a:1");
    expect(harness.agreement(id)?.["state"]).toBe("active");
  });

  it("is not sent as a trash, where the purge after it was refused", async () => {
    const held = vendor([one, two]);
    await harness.twoWay(held);
    const { id } = harness.server.row("a:1");
    harness.server.edit(id, { note: "a person's" });
    await harness.twoWay(held);
    held.changes.length = 0;
    held.twoWayRead = (context) => context.purge(linkedType.id, ["v1"]);
    loseAgreementAfter(`DELETE /items/${id}`);
    expect(await harness.twoWay(held)).toBe(1);
    expect(harness.server.row("a:1").state).toBe("trashed");
    expect(harness.agreement(id)?.["state"]).toBe("active");
    harness.server.stopRefusing();
    delete held.twoWayRead;
    held.entries = [two];
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    // The witness: a person's trash of the other row is sent.
    harness.server.trash(harness.server.row("a:2").id);
    held.entries = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect(kinds(held.changes)).toEqual(["trashed a:2"]);
  });
});

describe("a row the vendor holds archived", () => {
  const kept = {
    source_id: "a:1",
    properties: { title: "One", note: "archive" },
  };
  const moves = () =>
    harness.server.requestsTo(
      "POST",
      `/items/${harness.server.row("a:1").id}/transition`,
    ).length;

  it("stays archived while sent again, and comes back when moved out of the vendor's archive", async () => {
    const held = vendor([kept]);
    held.archived = ["a:1"];
    held.archivedWhen = (properties) => properties["note"] === "archive";
    await harness.once(held);
    expect(harness.server.row("a:1").state).toBe("archived");
    const before = moves();
    held.entries = [
      { ...kept, properties: { ...kept.properties, title: "One, renamed" } },
    ];
    await harness.once(held);
    expect(harness.server.row("a:1").state).toBe("archived");
    expect(harness.server.row("a:1").properties["title"]).toBe("One, renamed");
    expect(moves()).toBe(before);

    held.entries = [{ ...kept, properties: { title: "One", note: "later" } }];
    held.archived = [];
    await harness.once(held);
    expect(harness.server.row("a:1").state).toBe("active");
  });

  it("comes back from an archive a person made too, once the vendor moves it out", async () => {
    const held = vendor([plain]);
    held.archivedWhen = (properties) => properties["note"] === "archive";
    await harness.once(held);
    const row = harness.server.row("a:1");
    harness.server.transition(row.id, "archived");
    held.entries = [
      { ...plain, properties: { title: "One", note: "archive" } },
    ];
    await harness.once(held);
    expect(harness.server.row("a:1").state).toBe("archived");
    held.entries = [{ ...plain, properties: { title: "One", note: "later" } }];
    await harness.once(held);
    expect(harness.server.row("a:1").state).toBe("active");
  });
});

describe("a row restored in Marfa while the vendor holds it archived", () => {
  const archivedOne = {
    source_id: "a:1",
    properties: { title: "One", vendor_id: "v1", note: "archive" },
    changed_at: "2026-10-01T00:00:00.000Z",
  };
  async function restored() {
    const held = vendor([archivedOne]);
    held.archived = ["v1"];
    held.archivedWhen = (properties) => properties["note"] === "archive";
    await harness.twoWay(held);
    expect(harness.server.row("a:1").state).toBe("archived");
    harness.server.transition(harness.server.row("a:1").id, "active");
    return held;
  }

  it("is carried to the vendor when the vendor has not changed it since", async () => {
    const held = await restored();
    held.changes.length = 0;
    await harness.twoWay(held);
    expect(kinds(held.changes)).toEqual(["restored a:1"]);
    expect(harness.server.row("a:1").state).toBe("active");
  });

  it("loses to the vendor's later change, which puts the row away again", async () => {
    const held = await restored();
    held.entries = [
      {
        ...archivedOne,
        properties: { ...archivedOne.properties, title: "One, edited" },
        changed_at: "2026-10-03T00:00:00.000Z",
      },
    ];
    held.changes.length = 0;
    await harness.twoWay(held);
    expect(kinds(held.changes)).toEqual([]);
    expect(harness.server.row("a:1").state).toBe("archived");
  });
});

function relinkedRows(kept: Record<string, unknown>): string[] {
  const held = kept["relinked"] as { rows?: object } | undefined;
  return Object.keys(held?.rows ?? {});
}

describe("a purge of a row whose link a person changed before its trash", () => {
  it("is carried by the link agreed with the vendor, which a restore lets go", async () => {
    const held = vendor([one, two]);
    await harness.twoWay(held);
    const first = harness.server.row("a:1").id;
    harness.server.edit(first, { vendor_id: "v-other" });
    harness.server.trash(first);
    held.entries = [two];
    await harness.twoWay(held);
    harness.server.purge("a:1");
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    const purge = held.changes.find((change) => change.kind === "purged");
    expect(purge?.item.properties["vendor_id"]).toBe("v1");

    const second = harness.server.row("a:2").id;
    harness.server.edit(second, { vendor_id: "v-other" });
    harness.server.trash(second);
    await harness.twoWay(held);
    const relinked = () => relinkedRows(harness.kept());
    expect(relinked()).toEqual([second]);
    harness.server.restore(second);
    await harness.twoWay(held);
    expect(relinked()).toEqual([]);
  });

  it("is carried by the agreed link where that was changed, the row trashed and purged between two runs", async () => {
    const held = vendor([one]);
    await harness.twoWay(held);
    const row = harness.server.row("a:1").id;
    harness.server.edit(row, { vendor_id: "v-other" });
    harness.server.trash(row);
    harness.server.purge("a:1");
    held.entries = [];
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(
      held.changes.map(({ kind, item }) => [
        kind,
        item.properties["vendor_id"],
      ]),
    ).toEqual([["purged", "v1"]]);
  });

  it("is carried where the row was trashed and purged between two runs with its link untouched", async () => {
    const held = vendor([one]);
    await harness.twoWay(held);
    const row = harness.server.row("a:1").id;
    harness.server.trash(row);
    harness.server.purge("a:1");
    held.entries = [];
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(
      held.changes.map((change) => [
        change.kind,
        change.item.properties["vendor_id"],
      ]),
    ).toEqual([["purged", "v1"]]);
  });

  it("is carried by the agreed link past what the kit keeps of changed ones", async () => {
    const many = Array.from({ length: 1001 }, (_, at) => ({
      source_id: `m:${String(at)}`,
      properties: { title: `Many ${String(at)}`, vendor_id: `m${String(at)}` },
    }));
    const held = vendor(many);
    await harness.twoWay(held);
    for (const entry of many) {
      const id = harness.server.row(entry.source_id).id;
      harness.server.edit(id, { vendor_id: `other-${entry.source_id}` });
      harness.server.trash(id);
    }
    held.entries = [];
    await harness.twoWay(held);
    expect(relinkedRows(harness.kept())).toHaveLength(1000);
    for (const entry of many) harness.server.purge(entry.source_id);
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    const purged = held.changes.filter((change) => change.kind === "purged");
    expect(purged).toHaveLength(1001);
    expect(
      purged.every((change) =>
        /^m\d+$/.test(String(change.item.properties["vendor_id"])),
      ),
    ).toBe(true);
  }, 120_000);

  it("lets go of what it kept for a row purged while the log was out of reach", async () => {
    const held = vendor([one]);
    await harness.twoWay(held);
    const row = harness.server.row("a:1").id;
    harness.server.edit(row, { vendor_id: "v-other" });
    harness.server.trash(row);
    held.entries = [];
    await harness.twoWay(held);
    expect(relinkedRows(harness.kept())).toEqual([row]);
    harness.server.purge("a:1");
    harness.server.tooOld = true;
    await harness.twoWay(held);
    harness.server.tooOld = false;
    expect(harness.kept()["relinked"]).toBeUndefined();
  });

  it("goes by the agreed link where a put-back failed partway through the run that read the link's change", async () => {
    const held = vendor([one, two]);
    await harness.twoWay(held);
    const first = harness.server.row("a:1").id;
    const second = harness.server.row("a:2").id;
    harness.server.edit(first, { vendor_id: "v-first-other" });
    harness.server.edit(second, { vendor_id: "v-second-other" });
    harness.server.refuseNext(`PATCH /items/${first}`, 500, "internal");
    held.entries = [];
    await harness.twoWay(held);
    harness.server.trash(second);
    harness.server.purge("a:2");
    held.changes.length = 0;
    await harness.twoWay(held);
    expect(
      held.changes
        .filter((change) => change.item.id === second)
        .map((change) => [change.kind, change.item.properties["vendor_id"]]),
    ).toEqual([["purged", "v2"]]);
  });
});
