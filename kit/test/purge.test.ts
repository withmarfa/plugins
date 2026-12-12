import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defineConnector,
  type RunContext,
  type SettingsDeclaration,
} from "../src/define.js";
import { ownTombstoneBytes, withdrawnBytes, type Kept } from "../src/store.js";
import { start } from "./installed.js";
import { Harness, testType, vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

const entry = (name: string) => ({
  source_id: name,
  properties: { title: name, vendor_id: name },
});

function sourceIds(): (string | undefined)[] {
  return harness.server.rows.map((row) => row.source_id).sort();
}

describe("purging a row the vendor withdrew", () => {
  it("trashes the row, purges it at the version it read, and leaves the rest", async () => {
    const held = vendor([entry("a"), entry("b")]);
    expect(await harness.once(held)).toBe(0);
    const { id, version } = harness.server.row("a");
    held.read = (context) => context.purge(testType.id, ["a", "unknown"]);
    expect(await harness.once(held), harness.lines.join("\n")).toBe(0);
    expect(sourceIds()).toEqual(["b"]);
    expect(harness.server.requestsTo("DELETE", `/items/${id}`)).toHaveLength(1);
    expect(
      harness.server
        .requestsTo("POST", `/items/${id}/purge`)
        .map((request) => request.query.get("version")),
    ).toEqual([String(version)]);
    expect(harness.lastRun().summary).toMatch(/, purged 1$/);
  });

  it("purges a row already in the bin without trashing it again", async () => {
    const held = vendor([entry("a")]);
    expect(await harness.once(held)).toBe(0);
    const { id } = harness.server.trash(harness.server.row("a").id);
    held.read = (context) => context.purge(testType.id, ["a"]);
    expect(await harness.once(held)).toBe(0);
    expect(sourceIds()).toEqual([]);
    expect(harness.server.requestsTo("DELETE", `/items/${id}`)).toEqual([]);
  });

  it("keeps a row someone else changed in the bin, says so, and writes the rest of the run", async () => {
    const held = vendor([entry("a"), entry("b")]);
    expect(await harness.once(held)).toBe(0);
    const { id } = harness.server.edit(harness.server.row("a").id, {
      title: "a, by a person",
    });
    // Every purge of the batch refused fails nothing.
    held.read = async (context) => {
      await context.purge(testType.id, ["a"]);
      await context.upsert(testType.id, [entry("c")]);
    };
    expect(await harness.once(held), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).state).toBe("trashed");
    expect(harness.problems()[`purge-refused:${id}`]).toContain("in the bin");
    expect(sourceIds()).toEqual(["a", "b", "c"]);
    expect(harness.lastRun().outcome).toBe("succeeded");
  });

  it("leaves a row a person restored after the kit put it in the bin", async () => {
    const held = vendor([entry("a")]);
    expect(await harness.once(held)).toBe(0);
    const { id } = harness.server.edit(harness.server.row("a").id, {
      title: "a, by a person",
    });
    held.read = (context) => context.purge(testType.id, ["a"]);
    expect(await harness.once(held)).toBe(0);
    harness.server.restore(id);
    expect(await harness.once(held)).toBe(0);
    expect(harness.server.byId(id).state).toBe("active");
    expect(harness.server.requestsTo("DELETE", `/items/${id}`)).toHaveLength(1);
    // Once the vendor sends it again, a later withdrawal purges it again.
    held.read = (context) => context.upsert(testType.id, [entry("a")]);
    expect(await harness.once(held)).toBe(0);
    held.read = (context) => context.purge(testType.id, ["a"]);
    expect(await harness.once(held)).toBe(0);
    expect(harness.server.requestsTo("DELETE", `/items/${id}`)).toHaveLength(2);
  });

  it("trashes again on the next run a row whose trash Marfa answered with a failure", async () => {
    const held = vendor([entry("a")]);
    expect(await harness.once(held)).toBe(0);
    const { id } = harness.server.row("a");
    harness.server.refuseNext(`DELETE /items/${id}`, 503, "unavailable");
    held.read = (context) => context.purge(testType.id, ["a"]);
    await harness.once(held);
    expect(harness.server.byId(id).state).toBe("active");
    expect(await harness.once(held), harness.lines.join("\n")).toBe(0);
    expect(sourceIds()).toEqual([]);
  });

  it("trashes again a row whose trash got no answer and did not take", async () => {
    const held = vendor([entry("a")]);
    expect(await harness.once(held)).toBe(0);
    const { id } = harness.server.row("a");
    harness.server.cutAnswer = { route: `DELETE /items/${id}`, applied: false };
    held.read = (context) => context.purge(testType.id, ["a"]);
    await harness.once(held);
    expect(harness.server.byId(id).state).toBe("active");
    expect(await harness.once(held), harness.lines.join("\n")).toBe(0);
    expect(sourceIds()).toEqual([]);
  });

  it("leaves a row whose trash got no answer once a person restored it", async () => {
    const held = vendor([entry("a")]);
    expect(await harness.once(held)).toBe(0);
    const { id } = harness.server.row("a");
    harness.server.cutAnswer = { route: `DELETE /items/${id}`, applied: true };
    held.read = (context) => context.purge(testType.id, ["a"]);
    await harness.once(held);
    harness.server.restore(id);
    expect(await harness.once(held), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).state).toBe("active");
    expect(harness.server.requestsTo("DELETE", `/items/${id}`)).toHaveLength(1);
  });

  it("trashes again a row a person restored long ago whose trash got no answer and did not take", async () => {
    const held = vendor([entry("a")]);
    expect(await harness.once(held)).toBe(0);
    const { id } = harness.server.row("a");
    harness.server.trash(id);
    harness.server.restore(id);
    expect(await harness.once(held)).toBe(0);
    harness.server.cutAnswer = { route: `DELETE /items/${id}`, applied: false };
    held.read = (context) => context.purge(testType.id, ["a"]);
    await harness.once(held);
    expect(harness.server.byId(id).state).toBe("active");
    expect(await harness.once(held), harness.lines.join("\n")).toBe(0);
    expect(sourceIds()).toEqual([]);
  });

  it("leaves a row a person restored after its trash took and was answered with a 5xx", async () => {
    const held = vendor([entry("a")]);
    expect(await harness.once(held)).toBe(0);
    const { id } = harness.server.row("a");
    harness.server.cutAnswer = {
      route: `DELETE /items/${id}`,
      applied: true,
      status: 502,
    };
    held.read = (context) => context.purge(testType.id, ["a"]);
    await harness.once(held);
    expect(harness.server.byId(id).state).toBe("trashed");
    harness.server.restore(id);
    expect(await harness.once(held), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).state).toBe("active");
    expect(harness.server.requestsTo("DELETE", `/items/${id}`)).toHaveLength(1);
  });

  it("purges no row of another source", async () => {
    const theirs = harness.server.insert(
      "a",
      { title: "Theirs" },
      testType.id,
      "elsewhere",
    );
    const held = vendor([]);
    held.read = (context) => context.purge(testType.id, ["a"]);
    expect(await harness.once(held)).toBe(0);
    expect(harness.server.byId(theirs.id).state).toBe("active");
    expect(harness.server.requestsTo("DELETE", `/items/${theirs.id}`)).toEqual(
      [],
    );
  });
});

describe("an entry under a key the kit purged", () => {
  it("comes back as a new row, though the vendor has not changed it since", async () => {
    const held = vendor([entry("a"), entry("b")]);
    expect(await harness.once(held)).toBe(0);
    const purged = harness.server.row("a").id;
    held.read = (context) => context.purge(testType.id, ["a"]);
    expect(await harness.once(held)).toBe(0);
    expect(sourceIds()).toEqual(["b"]);
    delete held.read;
    expect(await harness.once(held), harness.lines.join("\n")).toBe(0);
    expect(sourceIds()).toEqual(["a", "b"]);
    expect(harness.server.row("a").id).not.toBe(purged);
  });

  it("stays out once a person purges the row it came back as", async () => {
    const held = vendor([entry("a")]);
    expect(await harness.once(held)).toBe(0);
    held.read = (context) => context.purge(testType.id, ["a"]);
    expect(await harness.once(held)).toBe(0);
    delete held.read;
    expect(await harness.once(held)).toBe(0);
    harness.server.trash(harness.server.row("a").id);
    harness.server.purge("a");
    expect(await harness.once(held)).toBe(0);
    expect(sourceIds()).toEqual([]);
    expect(harness.lastRun().summary).toContain(
      "1 entry names a row purged in Marfa",
    );
  });

  it("stays out where a person purged the row the kit's purge left in the bin", async () => {
    const held = vendor([entry("a"), entry("b")]);
    expect(await harness.once(held)).toBe(0);
    const { id } = harness.server.edit(harness.server.row("a").id, {
      title: "a, by a person",
    });
    held.read = (context) => context.purge(testType.id, ["a", "b"]);
    expect(await harness.once(held)).toBe(0);
    expect(harness.server.byId(id).state).toBe("trashed");
    harness.server.purge("a");
    delete held.read;
    expect(await harness.once(held), harness.lines.join("\n")).toBe(0);
    // The witness: the row the kit purged itself comes back.
    expect(sourceIds()).toEqual(["b"]);
  });

  it("stays out where the state gave up the key, the oldest first", async () => {
    const names = Array.from({ length: 1_000 }, (_, at) => `e${String(at)}`);
    const held = vendor(names.map(entry));
    expect(await harness.once(held)).toBe(0);
    held.read = (context) => context.purge(testType.id, names);
    expect(await harness.once(held)).toBe(0);
    const kept = harness.kept()["ownTombstones"] as string[];
    expect(Buffer.byteLength(JSON.stringify(kept))).toBeLessThanOrEqual(
      ownTombstoneBytes,
    );
    expect(kept).not.toContain(`${testType.id}\nkey:e0`);
    expect(kept).toContain(`${testType.id}\nkey:e999`);
    delete held.read;
    expect(await harness.once(held), harness.lines.join("\n")).toBe(0);
    const back = new Set(sourceIds());
    expect(back.has("e0")).toBe(false);
    expect(back.has("e999")).toBe(true);
  });

  it("comes back under a two-way kind's link, from the next run's state", async () => {
    const held = vendor([entry("a"), entry("b")]);
    expect(await harness.twoWay(held)).toBe(0);
    const purged = harness.server.row("a").id;
    held.twoWayRead = (context) => context.purge(testType.id, ["a"]);
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    expect(sourceIds()).toEqual(["b"]);
    expect(harness.kept()["ownTombstones"]).toBeDefined();
    delete held.twoWayRead;
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    expect(sourceIds()).toEqual(["a", "b"]);
    expect(harness.server.row("a").id).not.toBe(purged);
    expect(harness.kept()["ownTombstones"]).toBeUndefined();
    expect(held.changes).toEqual([]);
  });
});

describe("the rows someone restored from a purge", () => {
  it("names a row a person took out of the bin the kit's purge left, and no other", async () => {
    const held = vendor([entry("a"), entry("b"), entry("c")]);
    expect(await harness.once(held)).toBe(0);
    for (const name of ["a", "b"]) {
      harness.server.edit(harness.server.row(name).id, {
        title: `${name}, by a person`,
      });
    }
    held.read = (context) => context.purge(testType.id, ["a", "b"]);
    expect(await harness.once(held)).toBe(0);
    harness.server.restore(harness.server.row("a").id);
    let restored: ReadonlySet<string> | undefined;
    held.read = async (context) => {
      restored = await context.restored(testType.id, ["a", "b", "c", "d"]);
    };
    expect(await harness.once(held), harness.lines.join("\n")).toBe(0);
    expect(restored).toEqual(new Set(["a"]));
  });
});

describe("a two-way kind's own purge", () => {
  it("is not carried back to the vendor", async () => {
    const held = vendor([entry("a"), entry("b")]);
    expect(await harness.twoWay(held)).toBe(0);
    held.twoWayRead = (context) => context.purge(testType.id, ["a"]);
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    delete held.twoWayRead;
    held.entries = [entry("b")];
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    expect(sourceIds()).toEqual(["b"]);
    expect(held.changes).toEqual([]);
    // The witness: a person's purge of the other row is carried.
    harness.server.trash(harness.server.row("b").id);
    harness.server.purge("b");
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes.map((change) => change.kind)).toContain("purged");
  });

  it("is not carried back for a row already in the bin", async () => {
    const held = vendor([entry("a"), entry("b")]);
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.trash(harness.server.row("a").id);
    held.twoWayRead = (context) => context.purge(testType.id, ["a"]);
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    expect(sourceIds()).toEqual(["b"]);
    delete held.twoWayRead;
    held.entries = [entry("b")];
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    expect(held.changes.map((change) => change.kind)).not.toContain("purged");
  });

  it("purges more rows than the state could name in one run over the runs after, carrying nothing back", async () => {
    const names = Array.from({ length: 3_000 }, (_, at) => `e${String(at)}`);
    const held = vendor(names.map(entry));
    expect(await harness.twoWay(held)).toBe(0);
    held.twoWayRead = (context) => context.purge(testType.id, names);
    let runs = 0;
    while (harness.server.rows.length > 0 && runs < 20) {
      runs += 1;
      expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
      expect(harness.lastRun().summary).toContain(", purged 1000,");
      if (runs === 1) {
        expect(harness.problems()["purges-waiting"]).toMatch(
          /^2000 rows .* at most 1000$/,
        );
      }
    }
    expect(runs).toBe(3);
    expect(harness.problems()["purges-waiting"]).toBeUndefined();
    for (const { body } of harness.server.requestsTo(
      "PUT",
      "/connectors/connector-1/state",
    )) {
      const { withdrawn, trashing } = (body as { state: Kept }).state;
      expect(
        Buffer.byteLength(JSON.stringify({ withdrawn, trashing })),
      ).toBeLessThanOrEqual(withdrawnBytes);
    }
    delete held.twoWayRead;
    held.entries = [];
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    expect(held.changes).toEqual([]);
  });

  it("leaves a purge for a later run while the state has no room to name it", async () => {
    const held = vendor([entry("a")]);
    expect(await harness.twoWay(held)).toBe(0);
    const { id } = harness.server.row("a");
    const kept = harness.server.states.get("test");
    const filler = Array.from(
      { length: Math.ceil(withdrawnBytes / 39) },
      (_, at) => `0190a000-0000-7000-9000-${String(at).padStart(12, "0")}`,
    );
    if (kept !== undefined) kept["withdrawn"] = filler;
    held.twoWayRead = (context) => context.purge(testType.id, ["a"]);
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).state).toBe("active");
    expect(harness.problems()["purges-waiting"]).toContain("no room");
    // The witness: with the room back, the same purge goes through.
    const after = harness.server.states.get("test");
    if (after !== undefined) after["withdrawn"] = [];
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    expect(harness.server.rows).toEqual([]);
  });

  describe("after a stop between the trash and the purge", () => {
    async function stopped(held: ReturnType<typeof vendor>): Promise<string> {
      expect(await harness.twoWay(held)).toBe(0);
      const { id } = harness.server.row("a");
      harness.server.cutAnswer = {
        route: `DELETE /items/${id}`,
        applied: true,
      };
      held.twoWayRead = (context) => context.purge(testType.id, ["a"]);
      await harness.twoWay(held);
      expect(harness.server.byId(id).state).toBe("trashed");
      expect(harness.server.requestsTo("POST", `/items/${id}/purge`)).toEqual(
        [],
      );
      return id;
    }

    it("purges the row when the vendor names it again", async () => {
      const held = vendor([entry("a"), entry("b")]);
      const id = await stopped(held);
      expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
      expect(sourceIds()).toEqual(["b"]);
      expect(harness.server.requestsTo("DELETE", `/items/${id}`)).toHaveLength(
        1,
      );
      delete held.twoWayRead;
      held.entries = [entry("b")];
      expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
      expect(held.changes.map((change) => change.kind)).not.toContain("purged");
    });

    it("carries back no purge a person made of the row in the bin", async () => {
      const held = vendor([entry("a"), entry("b")]);
      await stopped(held);
      harness.server.purge("a");
      delete held.twoWayRead;
      held.entries = [entry("b")];
      expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
      expect(held.changes.map((change) => change.kind)).not.toContain("purged");
    });
  });
});

describe("a kind that holds its archives", () => {
  const confirm = "test_confirm_archives";
  const settings = [
    { name: confirm, label: "Confirm archives", kind: "text" },
  ] as const satisfies SettingsDeclaration;
  const names = (from: number, to: number): string[] =>
    Array.from({ length: to - from }, (_, at) => `e${String(from + at)}`);

  function fixture() {
    let read: (context: RunContext<typeof settings>) => Promise<void> = () =>
      Promise.resolve();
    const connector = defineConnector({
      name: "test",
      source: "test",
      settings,
      types: [{ type: testType, fields: ["title"], holdArchives: true }],
      run: (context) => read(context),
    });
    return {
      reads: (
        next: (context: RunContext<typeof settings>) => Promise<void>,
      ) => {
        read = next;
      },
      once: (values: Record<string, unknown> = { [confirm]: undefined }) =>
        start(connector, harness.runtime(["--once"], values)),
    };
  }

  it("holds a large batch of purges as it holds archives, until confirmed", async () => {
    const f = fixture();
    f.reads((context) =>
      context.upsert(
        testType.id,
        names(0, 40).map((name) => ({
          source_id: name,
          properties: { title: name },
        })),
      ),
    );
    expect(await f.once(), harness.lines.join("\n")).toBe(0);
    f.reads((context) => context.purge(testType.id, names(0, 30)));
    expect(await f.once(), harness.lines.join("\n")).toBe(0);
    expect(harness.server.rows).toHaveLength(40);
    const held = harness.problems()["archives-held"];
    expect(held).toContain("30 of the 40 active Entry rows");
    expect(held).toContain("withdrawn");
    const value = /test_confirm_archives=(\S+) for one run/.exec(
      held ?? "",
    )?.[1];
    expect(await f.once({ [confirm]: value }), harness.lines.join("\n")).toBe(
      0,
    );
    expect(sourceIds()).toEqual(names(30, 40).sort());
    expect(harness.problems()["archives-held"]).toBeUndefined();
  });

  it("purges a small batch at once", async () => {
    const f = fixture();
    f.reads((context) =>
      context.upsert(
        testType.id,
        names(0, 40).map((name) => ({
          source_id: name,
          properties: { title: name },
        })),
      ),
    );
    expect(await f.once()).toBe(0);
    f.reads((context) => context.purge(testType.id, names(0, 3)));
    expect(await f.once(), harness.lines.join("\n")).toBe(0);
    expect(sourceIds()).toEqual(names(3, 40).sort());
  });
});
