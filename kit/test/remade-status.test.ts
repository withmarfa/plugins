import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry, TypeDefinition } from "../src/define.js";
import { Unreachable } from "../src/rows.js";
import {
  Harness,
  linkedType,
  testFields,
  testType,
  vendor,
} from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.clock.now = () => new Date(harness.server.time);
});
afterEach(() => harness.close());

const statusOf = (...values: [value: string, group: string][]) => ({
  type: "status" as const,
  status_values: values.map(([value, group]) => ({ value, group })),
});
const kindType: TypeDefinition = {
  ...linkedType,
  fields: {
    ...linkedType.fields,
    status: statusOf(
      ["open", "not_started"],
      ["started", "in_progress"],
      ["done", "completed"],
    ) as never,
  },
};
const target = "my.entry";

interface Service {
  readonly place: "status" | "progress";
  readonly dated?: boolean;
  // Hands over only what changed since the last run that ended well.
  readonly delta?: boolean;
  readonly journaled?: boolean;
  // Starts an item made again without a status as it starts a new one.
  readonly restarts?: boolean;
}

// A service that is never told of a cleared status, nor of "doing", since the
// owner's type has no exact pair for either.
async function begin({ place, dated, delta, journaled, restarts }: Service) {
  const { server } = harness;
  server.types.set(testType.id, { ...kindType });
  server.installType({
    id: target,
    fields: {
      title: { type: "string" },
      vendor_id: { type: "string" },
      [place]:
        place === "progress"
          ? { type: "string" }
          : statusOf(
              ["open", "not_started"],
              ["doing", "in_progress"],
              ["done", "completed"],
            ),
    },
  });
  server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: target,
    fields: { title: { from: "title" }, [place]: { from: "status" } },
  };
  server.saveMapping();
  const item = { link: "v1", status: "done", at: server.time, isThere: true };
  const use: { fails?: "before" | "after" | "put off" | undefined } = {};
  const sent: string[] = [];
  let since = -1;
  const entry = (): Entry => ({
    source_id: item.link,
    properties: { title: "One", status: item.status, vendor_id: item.link },
    ...(dated === true && { changed_at: new Date(item.at).toISOString() }),
  });
  const held = {
    ...vendor(),
    kindType,
    kindFields: [...testFields, "status"],
    journaled: journaled === true,
  };
  Object.assign(held, {
    twoWayRead: async (context) => {
      if (item.isThere && (delta !== true || item.at > since))
        await context.upsert(testType.id, [entry()]);
    },
    answer: ({ kind, changed, item: { properties } }) => {
      if (kind === "trashed") item.isThere = false;
      if (!changed.has("status")) return undefined;
      sent.push(String(properties["status"]));
      Object.assign(item, { status: properties["status"], at: server.time });
      return undefined;
    },
    remaking: ({ item: { properties } }) => {
      const { fails } = use;
      use.fails = undefined;
      if (fails === "before") throw new Unreachable("not sent");
      if (fails === "put off")
        throw new Unreachable("busy", {
          requestNotApplied: true,
          retryAt: new Date(server.time + 1000).toISOString(),
        });
      const { status = restarts === true ? "open" : item.status } = properties;
      const at = server.time;
      if (!item.isThere)
        Object.assign(item, { link: "v1+", status, at, isThere: true });
      if (fails === "after") throw new Unreachable("no answer");
    },
  } satisfies Partial<typeof held>);
  const run = async (): Promise<void> => {
    const from = server.time;
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    since = from;
    server.advance(60_000);
  };
  await run();
  const { id } = server.row("v1");
  return {
    item,
    use,
    sent,
    run,
    here: () => server.byId(id).properties[place] ?? null,
    set: (word: string | null) => {
      server.advance(1000);
      server.edit(id, { [place]: word });
    },
    changes: (status: string) => {
      server.advance(1000);
      Object.assign(item, { status, at: server.time });
    },
    bin: async () => {
      server.advance(1000);
      server.trash(id);
      await run();
      expect(item.isThere).toBe(false);
      held.gone = new Map([[id, "v1+"]]);
    },
    restore: () => {
      server.advance(1000);
      server.restore(id);
    },
  };
}

const unsent = (): string | undefined =>
  harness.problems()["mapping-status-back:entry"];

const every = <T extends object>(...each: readonly T[][]): T[] =>
  each.reduce<T[]>(
    (all, next) =>
      all.flatMap((one) => next.map((other) => ({ ...one, ...other }))),
    [{} as T],
  );

describe("a word that the service isn't told of, on an item that it makes again", () => {
  const words: [string | null, Service["place"]][] = [
    [null, "status"],
    [null, "progress"],
    ["doing", "status"],
  ];
  describe.each(words)("%s in the field %s", (word, place) => {
    it.each(
      every<Omit<Service, "place"> & { inBin?: boolean }>(
        [{ restarts: true }, { restarts: false }],
        [{ dated: true }, { dated: false }],
        [{ delta: true }, { delta: false }],
        [{ journaled: true }, { journaled: false }],
        [{ inBin: true }, { inBin: false }],
      ),
    )("stands as a person set it, and is named: %o", async (one) => {
      const { inBin, ...service } = one;
      const w = await begin({ place, ...service });
      if (inBin === true) w.set(word);
      await w.bin();
      w.restore();
      if (inBin !== true) w.set(word);
      await w.run();
      await w.run();
      expect(w.item).toMatchObject({
        isThere: true,
        status: service.restarts === true ? "open" : "done",
      });
      expect(w.here()).toBe(word);
      expect(w.sent).toEqual([]);
      expect(unsent()).toBeDefined();
      // What somebody sets there since is a change.
      w.changes("started");
      await w.run();
      await w.run();
      expect(w.here()).toBe(place === "status" ? "doing" : "started");
    });
  });

  it.each(
    (["before", "after", "put off"] as const).flatMap((fails) =>
      ["in the bin", "with the restore", "after the first try"].map((when) => ({
        fails,
        when,
      })),
    ),
  )(
    "stands where the first try got no answer ($fails) and it was set $when",
    async ({ fails, when }) => {
      const w = await begin({
        place: "status",
        restarts: true,
        journaled: true,
      });
      if (when === "in the bin") w.set(null);
      await w.bin();
      w.restore();
      if (when === "with the restore") w.set(null);
      w.use.fails = fails;
      await w.run();
      if (when === "after the first try") {
        expect(w.here()).toBe("done");
        w.set(null);
      }
      for (let run = 0; run < 3; run += 1) await w.run();
      expect(w.item.isThere).toBe(true);
      expect(w.here()).toBeNull();
      expect(w.sent).toEqual([]);
      expect(unsent()).toBeDefined();
    },
  );

  it("is where the service started it, where no person set one", async () => {
    const w = await begin({ place: "status", restarts: true });
    w.changes("started");
    await w.run();
    expect(w.here()).toBe("doing");
    await w.bin();
    w.restore();
    await w.run();
    expect([w.here(), w.item.status]).toEqual(["open", "open"]);
    expect(w.sent).toEqual([]);
  });
});

describe("a word that a person sets back once the service has gone on to another", () => {
  it.each(
    every<Omit<Service, "restarts">>(
      [{ place: "status" }, { place: "progress" }],
      [{ dated: true } as Service, { dated: false } as Service],
      [{ delta: true } as Service, { delta: false } as Service],
    ),
  )("goes to the service: %o", async (service) => {
    const w = await begin(service);
    w.changes("started");
    w.set(null);
    await w.run();
    w.set("done");
    await w.run();
    await w.run();
    expect(w.sent).toEqual(["done"]);
    expect(w.item.status).toBe("done");
    expect(w.here()).toBe("done");
    expect(unsent()).toBeUndefined();
  });
});
