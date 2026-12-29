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
  // Brings the item back when it's restored, and answers its trash with the link.
  readonly revives?: boolean;
  // Is read once more just before a trash.
  readonly rereads?: boolean;
  // Leaves an item that the kit made again out of what changed.
  readonly skipsOwn?: boolean;
  // Answers a trash with the item as it was.
  readonly answers?: boolean;
}

// A service that is never told of a cleared status, nor of "doing", since the
// owner's type has no exact pair for either.
async function begin(service: Service) {
  const { place, dated, delta, journaled, restarts, revives, rereads } =
    service;
  const { skipsOwn, answers } = service;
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
  const putOff = (): Unreachable =>
    new Unreachable("busy", {
      requestNotApplied: true,
      retryAt: new Date(server.time + 1000).toISOString(),
    });
  const held = {
    ...vendor(),
    kindType,
    kindFields: [...testFields, "status"],
    journaled: journaled === true,
    revive: revives === true,
  };
  Object.assign(held, {
    twoWayRead: async (context) => {
      if (item.isThere && (delta !== true || item.at > since))
        await context.upsert(testType.id, [entry()]);
    },
    answer: ({ kind, changed, item: { properties } }) => {
      if (kind === "trashed") {
        const { fails } = use;
        use.fails = undefined;
        if (fails === "put off") throw putOff();
        item.isThere = false;
        if (answers === true) return entry();
        if (revives === true)
          return { source_id: item.link, properties: { vendor_id: item.link } };
      }
      if (!changed.has("status")) return undefined;
      sent.push(String(properties["status"]));
      Object.assign(item, { status: properties["status"], at: server.time });
      return undefined;
    },
    last: () => (rereads === true && item.isThere ? entry() : undefined),
    remaking: ({ item: { properties } }) => {
      const { fails } = use;
      use.fails = undefined;
      if (fails === "before") throw new Unreachable("not sent");
      if (fails === "put off") throw putOff();
      const { status = restarts === true ? "open" : item.status } = properties;
      const at = skipsOwn === true ? item.at : server.time;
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
  const comesBack = (): void => {
    held.gone = new Map([[id, "v1+"]]);
  };
  return {
    id,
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
      comesBack();
    },
    comesBack,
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

  it.each(
    every<Omit<Service, "place"> & { word?: string | null }>(
      [{ word: null }, { word: "Blocked" }],
      [{ journaled: true }, { journaled: false }],
      [{ dated: true }, { dated: false }],
    ),
  )(
    "stands where the answer to the trash gives the link alone: %o",
    async ({ word = null, ...service }) => {
      const w = await begin({
        place: "progress",
        restarts: true,
        revives: true,
        ...service,
      });
      w.set(word);
      await w.run();
      await w.bin();
      w.restore();
      await w.run();
      await w.run();
      expect(w.item).toMatchObject({ isThere: true, status: "open" });
      expect(w.here()).toBe(word);
      expect(w.sent).toEqual([]);
    },
  );

  const later = every<Omit<Service, "place"> & { inBin?: boolean }>(
    [{ restarts: true }, { restarts: false }],
    [{ journaled: true }, { journaled: false }],
    [{ dated: true }, { dated: false }],
    [{ inBin: true }, { inBin: false }],
  );
  it.each(later)(
    "stays cleared over what the service set just before the trash: %o",
    async ({ inBin, ...service }) => {
      const w = await begin({ place: "progress", rereads: true, ...service });
      w.changes("started");
      if (inBin === true) w.set(null);
      await w.bin();
      w.restore();
      if (inBin !== true) w.set(null);
      for (let run = 0; run < 3; run += 1) {
        await w.run();
        expect(w.here()).toBeNull();
      }
      expect(w.item).toMatchObject({
        isThere: true,
        status: service.restarts === true ? "open" : "started",
      });
      expect(w.sent).toEqual([]);
      w.changes("done");
      await w.run();
      expect(w.here()).toBe("done");
    },
  );

  it.each(["Blocked", null])(
    "gives way, from %s, to what the service set just before the trash, which only the remade item shows",
    async (word) => {
      const w = await begin({ place: "progress", revives: true });
      w.set(word);
      await w.run();
      w.changes("started");
      await w.bin();
      w.restore();
      await w.run();
      await w.run();
      expect([w.here(), w.item.status]).toEqual(["started", "started"]);
    },
  );

  it.each(
    every<Omit<Service, "place">>(
      [{ restarts: true }, { restarts: false }],
      [{ journaled: true }, { journaled: false }],
    ),
  )(
    "gives way to what the service set after the person went back to its word, with no run between: %o",
    async (service) => {
      const w = await begin({
        place: "progress",
        dated: true,
        delta: true,
        skipsOwn: true,
        ...service,
      });
      w.set(null);
      await w.run();
      await w.bin();
      w.restore();
      await w.run();
      w.set("done");
      w.changes("started");
      for (let run = 0; run < 3; run += 1) {
        await w.run();
        expect([w.here(), w.item.status]).toEqual(["started", "started"]);
      }
      expect(w.sent).toEqual([]);
    },
  );

  it.each(
    every<Omit<Service, "place">>(
      [{ restarts: true }, { restarts: false }],
      [{ journaled: true }, { journaled: false }],
    ),
  )(
    "gives way to a later one that only the answer to the trash gave, also where that is one it starts items at: %o",
    async (service) => {
      const w = await begin({
        place: "progress",
        dated: true,
        answers: true,
        ...service,
      });
      w.set(null);
      w.use.fails = "put off";
      harness.server.trash(w.id);
      await w.run();
      expect(w.item.isThere).toBe(true);
      w.changes("open");
      await w.run();
      expect(w.item.isThere).toBe(false);
      w.comesBack();
      w.restore();
      for (let run = 0; run < 2; run += 1) {
        await w.run();
        expect([w.here(), w.item.status]).toEqual(["open", "open"]);
      }
      expect(w.sent).toEqual([]);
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
    every<Omit<Service, "restarts"> & { between?: boolean }>(
      [{ place: "status" }, { place: "progress" }],
      [{ dated: true } as Service, { dated: false } as Service],
      [{ delta: true } as Service, { delta: false } as Service],
      [
        { between: true } as Service & { between: boolean },
        { between: false } as Service & { between: boolean },
      ],
    ),
  )("goes to the service: %o", async ({ between, ...service }) => {
    const w = await begin(service);
    if (between === true) w.changes("started");
    w.set(null);
    await w.run();
    if (between !== true) w.changes("started");
    w.set("done");
    await w.run();
    expect(w.here()).toBe("done");
    await w.run();
    expect(w.sent).toEqual(["done"]);
    expect(w.item.status).toBe("done");
    expect(w.here()).toBe("done");
    expect(unsent()).toBeUndefined();
  });
});
