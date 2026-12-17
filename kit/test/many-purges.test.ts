import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defineConnector,
  type Change,
  type Entry,
  type SettingsDeclaration,
} from "../src/define.js";
import { Refused, Unreachable } from "../src/rows.js";
import { start } from "./installed.js";
import { Harness, linkedType, noteType } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(() => harness.close());

const confirm = "test_confirm_deletes";
const settings = [
  { name: confirm, label: "Confirm deletes", kind: "text" },
] as const satisfies SettingsDeclaration;

const note = "n".repeat(3_000);
const stateLimit = 512 * 1024;
// What the kit leaves for a connector's own state and its journals.
const roomForTheRest = 128 * 1024;

interface Options {
  hold?: boolean;
  journaled?: boolean;
  before?: ((change: Change, at: number) => void) | undefined;
  after?: ((change: Change, at: number) => void) | undefined;
  // Once journaled, and before anything is deleted.
  refuse?: ((change: Change) => boolean) | undefined;
  create?: (() => never) | undefined;
  seed?: number;
  // What the vendor sends on the next run.
  entries?: Entry[];
  // Bytes of the connector's own state.
  progress?: number;
  // Declares a second kind.
  notes?: boolean;
}

const idOf = (change: Change): string =>
  String(change.item.properties["vendor_id"]);

function fixture(options: Options = {}) {
  const deleted: string[] = [];
  const seen: string[][] = [];
  let seed = options.seed ?? 1;
  let calls = 0;
  let linksAsked = 0;
  const countLookups = (): void => {
    linksAsked += harness.server
      .requestsTo("POST", "/items/lookup")
      .filter(({ body }) => JSON.stringify(body).includes('"links"')).length;
    harness.server.requests.length = 0;
  };
  const use = { ...options };
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings,
    types: [
      {
        name: "entry",
        type: linkedType,
        fields: ["title", "note", "vendor_id"],
      },
      ...(options.notes === true
        ? [{ name: "note", type: noteType, fields: ["title", "vendor_id"] }]
        : []),
    ],
    async run(context) {
      const entries: Entry[] = Array.from({ length: seed }, (_, at) => ({
        source_id: `seed-${String(at)}`,
        properties: {
          title: "Seed",
          note,
          vendor_id: `vendor-seed-${String(at)}`,
        },
      }));
      seed = 0;
      if (use.progress !== undefined)
        context.state.set("progress", "p".repeat(use.progress));
      entries.push(...(use.entries?.splice(0) ?? []));
      if (entries.length > 0) await context.upsert(linkedType.id, entries);
    },
    preflight({ purges, trashes }, context) {
      const changes = [...purges, ...trashes];
      for (const change of purges)
        expect(change.item.properties["note"]).toMatch(/^n{900,}$/);
      seen.push(changes.map(idOf));
      if (use.hold === true)
        context.holdDeletes({
          vendor: "Test Vendor",
          things: "entries",
          from: [
            {
              where: "in the library",
              size: 100_000,
              deletes: changes
                .filter((change) => !deleted.includes(idOf(change)))
                .map((change) => ({
                  id: idOf(change),
                  trashed: change.kind === "trashed",
                })),
            },
          ],
        });
      return Promise.resolve();
    },
    async onChange(change, context) {
      if (change.kind === "created") {
        if (
          use.journaled === true &&
          context.outbound.get(change.item.id) === undefined
        )
          await context.outbound.save(change, {
            request: null,
            baseline: null,
          });
        use.create?.();
        return;
      }
      if (change.kind === "updated") {
        await context.outbound.save(change, { request: null, baseline: null });
        throw new Refused("read only");
      }
      if (change.kind !== "purged" && change.kind !== "trashed") return;
      const at = (calls += 1);
      // The server keeps every request it was sent.
      countLookups();
      use.before?.(change, at);
      if (use.journaled !== true) {
        deleted.push(idOf(change));
        use.after?.(change, at);
        return;
      }
      const held = context.outbound.get(change.item.id);
      const intent =
        held ??
        (await context.outbound.save(change, {
          request: { delete: idOf(change) },
          baseline: null,
        }));
      if (use.refuse?.(change) === true) throw new Refused("not yours");
      // A kept intent says the delete may have landed, so the vendor is asked.
      if (held === undefined || !deleted.includes(idOf(change)))
        deleted.push(idOf(change));
      use.after?.(change, at);
      await context.outbound.acknowledge(change.item.id, intent.token);
    },
  });
  return {
    deleted,
    seen,
    use,
    linksAsked: () => {
      countLookups();
      return linksAsked;
    },
    once: (value?: string) =>
      start(connector, harness.runtime(["--once"], { [confirm]: value })),
  };
}

let purged = 0;
// Straight into the log: a row at a time would cost the scripted server the
// square of their number.
function emptyBin(
  count: number,
  ids: readonly string[] = [],
  type = linkedType.id,
): string[] {
  const made = Array.from({ length: count }, (_, at) => {
    purged += 1;
    const name = String(purged);
    const vendorId = ids[at] ?? `vendor-${name}`;
    const when = "2026-09-25T08:00:00.000Z";
    harness.server.log.push({
      id: harness.server.head + 1,
      event: "item.purged",
      item: {
        id: `00000000-0000-7000-8000-${name.padStart(12, "0")}`,
        type,
        source: "test",
        source_id: `row-${name}`,
        properties: { title: `Row ${name}`, note, vendor_id: vendorId },
        state: "trashed",
        tier: "feed",
        version: 2,
        occurred_at: when,
        created_at: when,
        updated_at: when,
        trashed_at: when,
      },
    });
    return vendorId;
  });
  return made;
}

function largestState(): () => number {
  const { states } = harness.server;
  const set = states.set.bind(states);
  let most = 0;
  states.set = (key, value) => {
    most = Math.max(most, Buffer.byteLength(JSON.stringify(value)));
    return set(key, value);
  };
  return () => most;
}

// What Marfa holds at a moment, put back later as a process killed then leaves it.
function snapshot(): () => void {
  const { server } = harness;
  const states = structuredClone([...server.states]);
  const problems = structuredClone([...server.problems]);
  const agreements = structuredClone([...server.agreements]);
  return () => {
    server.states.clear();
    for (const [key, value] of states) server.states.set(key, value);
    server.problems.clear();
    for (const [key, value] of problems) server.problems.set(key, value);
    server.agreements.clear();
    for (const [key, value] of agreements) server.agreements.set(key, value);
  };
}

const said = (): string => harness.lines.slice(-5).join("\n");
const held = (): string | undefined => harness.problems()["deletes-held"];
const value = (): string => {
  const match = /test_confirm_deletes=(\S+) for one run/.exec(held() ?? "");
  if (match?.[1] === undefined)
    throw new Error(`no value in ${String(held())}`);
  return match[1];
};

it.each([300, 3_000])(
  "carries %i purges, its state never near Marfa's limit",
  { timeout: 300_000 },
  async (count) => {
    const f = fixture();
    expect(await f.once(), said()).toBe(0);
    const most = largestState();
    const expected = emptyBin(count);
    expect(await f.once(), said()).toBe(0);
    expect(f.seen.at(-1)).toEqual(expected);
    expect(f.deleted).toEqual(expected);
    expect(most()).toBeLessThan(stateLimit - roomForTheRest);
    expect(await f.once(), said()).toBe(0);
    expect(f.deleted).toHaveLength(count);
    expect(harness.kept()["purges"]).toBeUndefined();
    expect(harness.kept()["loggedPurges"]).toBeUndefined();
  },
);

it.each([300, 3_000, 20_000])(
  "holds %i purges whole under one code, and what a stopped run leaves of them under another",
  { timeout: 300_000 },
  async (count) => {
    const f = fixture({ hold: true });
    expect(await f.once(), said()).toBe(0);
    const most = largestState();
    const expected = emptyBin(count);
    expect(await f.once()).toBe(1);
    const code = value();
    expect(code).toMatch(new RegExp(`^${String(count)}:`));
    expect(await f.once()).toBe(1);
    expect(value()).toBe(code);
    expect(f.deleted).toEqual([]);

    const third = Math.floor(count / 3);
    f.use.before = (_, at) => {
      if (at > third)
        throw new Unreachable("the vendor stopped answering", {
          scope: "vendor",
        });
    };
    expect(await f.once(code), said()).toBe(0);
    expect(f.deleted).toEqual(expected.slice(0, third));
    expect(held()).toBeUndefined();
    delete f.use.before;

    const later = emptyBin(150);
    expect(await f.once(code)).toBe(1);
    const next = value();
    expect(next).toMatch(new RegExp(`^${String(count - third + 150)}:`));
    expect(await f.once()).toBe(1);
    expect(value()).toBe(next);
    expect(f.deleted).toHaveLength(third);

    expect(await f.once(next), said()).toBe(0);
    expect(f.deleted).toEqual([...expected, ...later]);
    expect(most()).toBeLessThan(stateLimit - roomForTheRest);
  },
);

it.each([
  ["asks again for a large rest", 50, 250],
  ["sends a small rest", 250, 50],
])(
  "%s of a confirmed batch once the run that sent it was killed",
  async (_, sent, rest) => {
    const f = fixture({ hold: true });
    expect(await f.once(), said()).toBe(0);
    const expected = emptyBin(300);
    expect(await f.once()).toBe(1);
    const code = value();
    let restore: (() => void) | undefined;
    f.use.before = (_change, at) => {
      if (at <= sent) return;
      restore = snapshot();
      throw new Error("killed");
    };
    expect(await f.once(code)).toBe(1);
    expect(restore).toBeDefined();
    restore?.();
    delete f.use.before;
    if (rest > 100) {
      expect(await f.once(code)).toBe(1);
      expect(f.deleted).toEqual(expected.slice(0, sent));
      expect(value()).toMatch(new RegExp(`^${String(rest)}:`));
      expect(await f.once(value()), said()).toBe(0);
    } else expect(await f.once(), said()).toBe(0);
    expect(f.deleted).toEqual(expected);
  },
);

it("never releases a vendor ID used again by the value its first delete was confirmed with", async () => {
  const f = fixture({ hold: true });
  expect(await f.once(), said()).toBe(0);
  const ids = emptyBin(150);
  expect(await f.once()).toBe(1);
  const code = value();
  expect(await f.once(code), said()).toBe(0);
  expect(f.deleted.splice(0)).toEqual(ids);
  emptyBin(150, ids);
  expect(await f.once(code)).toBe(1);
  expect(await f.once()).toBe(1);
  expect(value()).not.toBe(code);
  expect(f.deleted).toEqual([]);
});

it.each([
  ["", false],
  [" a journal keeps", true],
])(
  "repeats and loses no delete%s when the run is killed between any two",
  async (_, journaled) => {
    const f = fixture({ journaled });
    expect(await f.once(), said()).toBe(0);
    const expected = emptyBin(120);
    for (const [kill, moment] of [
      [1, "before"],
      [40, "before"],
      [2, journaled ? "after" : "before"],
      [30, journaled ? "after" : "before"],
    ] as const) {
      let restore: (() => void) | undefined;
      let at = 0;
      f.use[moment] = () => {
        at += 1;
        if (at !== kill) return;
        restore = snapshot();
        throw new Error("killed");
      };
      expect(await f.once()).toBe(1);
      expect(restore).toBeDefined();
      restore?.();
      f.use[moment] = undefined;
    }
    expect(await f.once(), said()).toBe(0);
    expect(f.deleted).toEqual(expected);
  },
);

it("keeps waiting for a vendor that answers nothing, then carries every purge", async () => {
  for (const journaled of [false, true]) {
    const f = fixture({ journaled });
    expect(await f.once(), said()).toBe(0);
    const most = largestState();
    const first = emptyBin(400);
    f.use[journaled ? "after" : "before"] = () => {
      throw new Unreachable("no answer");
    };
    expect(await f.once(), said()).toBe(0);
    const second = emptyBin(400);
    for (let run = 0; run < 3; run += 1) expect(await f.once(), said()).toBe(0);
    expect(most()).toBeLessThan(stateLimit - roomForTheRest);
    delete f.use.before;
    delete f.use.after;
    expect(await f.once(), said()).toBe(0);
    expect(await f.once(), said()).toBe(0);
    expect([...f.deleted].sort()).toEqual([...first, ...second].sort());
    expect(harness.kept()["loggedPurges"]).toBeUndefined();
  }
});

it("asks for a refused purge again a day after, and gives it up after seven", async () => {
  const f = fixture();
  expect(await f.once(), said()).toBe(0);
  const most = largestState();
  const expected = emptyBin(400);
  let asked = 0;
  f.use.before = () => {
    asked += 1;
    throw new Refused("not yours");
  };
  const givenUp = () => harness.problems()["purges-given-up"];
  for (let refusal = 1; refusal <= 7; refusal += 1) {
    expect(givenUp()).toBeUndefined();
    expect(await f.once(), said()).toBe(0);
    expect(asked).toBe(expected.length * refusal);
    if (refusal === 7) break;
    harness.clock.advance(23 * 3_600_000);
    expect(await f.once(), said()).toBe(0);
    expect(asked).toBe(expected.length * refusal);
    harness.clock.advance(2 * 3_600_000);
  }
  expect(givenUp()).toMatch(/^400 purges were each refused 7 times/);
  expect(await f.once(), said()).toBe(0);
  expect(asked).toBe(expected.length * 7);
  expect(f.deleted).toEqual([]);
  expect(harness.kept()["purges"]).toBeUndefined();
  expect(harness.kept()["loggedPurges"]).toBeUndefined();
  expect(most()).toBeLessThan(stateLimit - roomForTheRest);
});

it("lets go of the purges Marfa's log no longer holds, says how many, and carries the rest", async () => {
  const f = fixture();
  expect(await f.once(), said()).toBe(0);
  const expected = emptyBin(400);
  f.use.before = () => {
    throw new Unreachable("down", { scope: "vendor" });
  };
  expect(await f.once(), said()).toBe(0);
  delete f.use.before;
  const listed = (harness.kept()["purges"] as unknown[]).length;
  expect(listed).toBeGreaterThan(0);
  const gone = 100;
  harness.server.retired =
    harness.server.head - expected.length + listed + gone;
  expect(await f.once(), said()).toBe(0);
  expect(f.deleted).toEqual([
    ...expected.slice(0, listed),
    ...expected.slice(listed + gone),
  ]);
  expect(harness.problems()["purges-unread"]).toContain("100 purges");
  expect(await f.once(), said()).toBe(0);
  expect(harness.problems()["purges-unread"]).toBeUndefined();
});

it("recovers a connector the purges had already stopped", async () => {
  const f = fixture();
  expect(await f.once(), said()).toBe(0);
  // Queued by an earlier run in full, with no note of where the log holds them.
  const queued = emptyBin(140);
  const kept = {
    ...harness.kept(),
    cursor: String(harness.server.head),
    purges: harness.server.log
      .slice(-140)
      .map((event) => ("item" in event ? event.item : undefined)),
  };
  harness.server.states.set("test", kept);
  const more = emptyBin(300);
  const size = Buffer.byteLength(JSON.stringify(kept));
  expect(size).toBeGreaterThan(440 * 1024);
  expect(size).toBeLessThan(stateLimit);
  // The rest of the state had taken all but a little of what was left.
  harness.server.states.set("test", {
    ...kept,
    state: { progress: "p".repeat(stateLimit - size - 600) },
  });
  expect(await f.once(), said()).toBe(0);
  expect(f.deleted).toEqual([...queued, ...more]);
  expect(harness.kept()["purges"]).toBeUndefined();
});

it("deletes by the agreed link after several runs, not the one a person typed", async () => {
  const f = fixture({ seed: 60 });
  expect(await f.once(), said()).toBe(0);
  const row = harness.server.row("seed-59");
  for (let at = 0; at < 59; at += 1) {
    const { id } = harness.server.row(`seed-${String(at)}`);
    harness.server.trash(id);
    harness.server.purge(`seed-${String(at)}`);
  }
  harness.server.edit(row.id, { vendor_id: "vendor-typed" });
  harness.server.trash(row.id);
  // Its trash fails, so the typed link stands on the row that is then purged.
  f.use.before = () => {
    throw new Unreachable("down", { scope: "vendor" });
  };
  expect(await f.once(), said()).toBe(0);
  harness.server.purge("seed-59");
  expect(await f.once(), said()).toBe(0);
  expect(await f.once(), said()).toBe(0);
  expect(JSON.stringify(harness.kept()["loggedPurges"])).toContain(
    "vendor-seed-59",
  );
  delete f.use.before;
  expect(await f.once(), said()).toBe(0);
  expect(f.deleted).toHaveLength(60);
  expect(f.deleted).toContain("vendor-seed-59");
  expect(f.deleted).not.toContain("vendor-typed");
});

it("holds and deletes by the agreed link however often the batch is held", async () => {
  const f = fixture({ hold: true });
  expect(await f.once(), said()).toBe(0);
  const row = harness.server.row("seed-0");
  harness.server.edit(row.id, { vendor_id: "vendor-typed" });
  harness.server.trash(row.id);
  f.use.before = () => {
    throw new Unreachable("down", { scope: "vendor" });
  };
  expect(await f.once(), said()).toBe(0);
  f.use.before = undefined;
  harness.server.purge("seed-0");
  const others = emptyBin(150);
  for (let run = 0; run < 3; run += 1) {
    expect(await f.once()).toBe(1);
    expect(f.seen.at(-1)).toContain("vendor-seed-0");
    expect(f.seen.at(-1)).not.toContain("vendor-typed");
  }
  expect(await f.once(value()), said()).toBe(0);
  expect([...f.deleted].sort()).toEqual(["vendor-seed-0", ...others].sort());
});

const refuseCreates = (
  f: ReturnType<typeof fixture>,
  count: number,
  properties: Record<string, unknown> = { title: "Typed", note },
): string[] => {
  f.use.create = () => {
    throw new Refused("no room");
  };
  return Array.from(
    { length: count },
    () => harness.server.insert(undefined, properties, linkedType.id).id,
  );
};
const outbound = (): { change: Change }[] =>
  (harness.kept()["outbound"] ?? []) as { change: Change }[];

it("sends purges past any number of creates the vendor refused", async () => {
  const f = fixture({ journaled: true });
  expect(await f.once(), said()).toBe(0);
  refuseCreates(f, 40);
  expect(await f.once(), said()).toBe(0);
  expect(outbound()).toHaveLength(40);
  const expected = emptyBin(3);
  expect(await f.once(), said()).toBe(0);
  expect(f.deleted).toEqual(expected);
  expect(harness.problems()["purges-unsent"]).toBeUndefined();
});

it("sends purges past any number of purges the vendor refused, and those once it takes them", async () => {
  const f = fixture({ journaled: true });
  expect(await f.once(), said()).toBe(0);
  const refused = emptyBin(40);
  let asked = 0;
  f.use.refuse = () => {
    asked += 1;
    return true;
  };
  expect(await f.once(), said()).toBe(0);
  expect(asked).toBe(40);
  expect(outbound()).toEqual([]);
  delete f.use.refuse;
  const later = emptyBin(2);
  expect(await f.once(), said()).toBe(0);
  expect(f.deleted).toEqual(later);
  harness.clock.advance(25 * 3_600_000);
  expect(await f.once(), said()).toBe(0);
  expect(f.deleted).toEqual([...later, ...refused]);
  expect(harness.problems()).toEqual({});
});

it.each(["edit", "trash"])(
  "sends the purge of a row whose %s the vendor refused",
  async (refused) => {
    const f = fixture({ journaled: true });
    expect(await f.once(), said()).toBe(0);
    const { id } = harness.server.row("seed-0");
    if (refused === "edit") harness.server.edit(id, { title: "Typed" });
    else harness.server.trash(id);
    f.use.refuse = () => true;
    expect(await f.once(), said()).toBe(0);
    expect(outbound()).toHaveLength(1);
    delete f.use.refuse;
    if (refused === "edit") harness.server.trash(id);
    harness.server.purgeById(id);
    expect(await f.once(), said()).toBe(0);
    expect(f.deleted).toEqual(["vendor-seed-0"]);
    expect(outbound()).toEqual([]);
    expect(harness.kept()["purges"]).toBeUndefined();
  },
);

it("gives up a purge of a create never answered once it is refused seven times", async () => {
  const f = fixture({ journaled: true });
  expect(await f.once(), said()).toBe(0);
  f.use.create = () => {
    throw new Unreachable("no answer");
  };
  const { id } = harness.server.insert(
    undefined,
    { title: "Typed", note },
    linkedType.id,
  );
  expect(await f.once(), said()).toBe(0);
  harness.server.trash(id);
  harness.server.purgeById(id);
  let asked = 0;
  f.use.refuse = () => {
    asked += 1;
    return true;
  };
  for (let day = 0; day < 8; day += 1) {
    expect(await f.once(), said()).toBe(0);
    if (day === 5) expect(outbound()).toHaveLength(1);
    if (day === 6)
      expect(harness.problems()[`purge-given-up:${id}`]).toContain("7 times");
    harness.clock.advance(25 * 3_600_000);
  }
  expect(asked).toBe(7);
  expect(outbound()).toEqual([]);
  expect(harness.kept()["purges"]).toBeUndefined();
});

it("stays under Marfa's limit with a full journal and a large bin, and carries every purge once answered", async () => {
  const f = fixture({ journaled: true });
  expect(await f.once(), said()).toBe(0);
  const most = largestState();
  refuseCreates(f, 100);
  expect(await f.once(), said()).toBe(0);
  const creates = Buffer.byteLength(JSON.stringify(outbound()));
  expect(creates).toBeGreaterThan(320 * 1024);
  const refused = emptyBin(5);
  f.use.refuse = () => true;
  expect(await f.once(), said()).toBe(0);
  delete f.use.refuse;
  const expected = emptyBin(300);
  f.use.after = () => {
    throw new Unreachable("no answer");
  };
  for (let run = 0; run < 3; run += 1) {
    expect(await f.once(), said()).toBe(0);
    const sent = outbound().filter(({ change }) => change.kind === "purged");
    expect(sent.length).toBeGreaterThan(1);
    expect(harness.problems()["purges-unsent"]).toBe(
      `${String(300 - sent.length)} purges wait for a later run, since earlier ones are not settled with the vendor and the state has no room to keep more until they are`,
    );
  }
  expect(most()).toBeLessThan(stateLimit);
  delete f.use.after;
  expect(await f.once(), said()).toBe(0);
  expect([...f.deleted].sort()).toEqual([...expected].sort());
  expect(harness.problems()["purges-unsent"]).toBeUndefined();
  harness.clock.advance(25 * 3_600_000);
  expect(await f.once(), said()).toBe(0);
  expect([...f.deleted].sort()).toEqual([...expected, ...refused].sort());
  expect(outbound()).toHaveLength(100);
});

it("purges the rows of a journal full of refused creates", async () => {
  const f = fixture({ journaled: true });
  expect(await f.once(), said()).toBe(0);
  const most = largestState();
  // Each value is short enough that no purge gives it up.
  const text = "n".repeat(900);
  const ids = refuseCreates(f, 100, { title: text, note: text, link: text });
  expect(await f.once(), said()).toBe(0);
  expect(outbound()).toHaveLength(100);
  for (const id of ids) {
    harness.server.trash(id);
    harness.server.purgeById(id);
  }
  f.use.before = () => {
    throw new Unreachable("down", { scope: "vendor" });
  };
  for (let run = 0; run < 2; run += 1) {
    expect(await f.once(), said()).toBe(0);
    expect(harness.problems()["purges-unread"]).toBeUndefined();
  }
  // None has a vendor ID to tell it by.
  const sent = new Set<string>();
  f.use.before = ({ item }) => sent.add(item.id);
  expect(await f.once(), said()).toBe(0);
  expect([...sent].sort()).toEqual([...ids].sort());
  expect(most()).toBeLessThan(stateLimit);
  expect(outbound()).toEqual([]);
  expect(harness.kept()["purges"]).toBeUndefined();
  expect(harness.kept()["loggedPurges"]).toBeUndefined();
});

it("does not repeat deletes whose answer was lost, though the vendor refuses the next try", async () => {
  const f = fixture({ journaled: true });
  expect(await f.once(), said()).toBe(0);
  const expected = emptyBin(60);
  f.use.after = () => {
    throw new Unreachable("no answer");
  };
  expect(await f.once(), said()).toBe(0);
  const unanswered = f.deleted.length;
  expect(unanswered).toBeLessThan(60);
  expect(harness.problems()["purges-unsent"]).toBeDefined();
  delete f.use.after;
  f.use.refuse = () => true;
  for (let day = 0; day < 2; day += 1) {
    expect(await f.once(), said()).toBe(0);
    expect(outbound()).toHaveLength(unanswered);
    expect(harness.problems()["purges-unsent"]).toBeUndefined();
    harness.clock.advance(25 * 3_600_000);
  }
  delete f.use.refuse;
  expect(await f.once(), said()).toBe(0);
  expect(f.deleted).toEqual(expected);
  expect(outbound()).toEqual([]);
  expect(harness.kept()["purges"]).toBeUndefined();
});

it("stays under Marfa's limit while purges go unanswered, then refused, beside a full journal", async () => {
  const f = fixture({ journaled: true });
  expect(await f.once(), said()).toBe(0);
  const most = largestState();
  refuseCreates(f, 100);
  expect(await f.once(), said()).toBe(0);
  const expected = emptyBin(300);
  for (let run = 0; run < 30; run += 1) {
    f.use.after = () => {
      throw new Unreachable("no answer");
    };
    if (run % 2 === 1) f.use.refuse = () => true;
    else delete f.use.refuse;
    expect(await f.once(), said()).toBe(0);
    harness.clock.advance(5 * 3_600_000);
  }
  expect(most()).toBeLessThan(stateLimit);
  delete f.use.after;
  delete f.use.refuse;
  harness.clock.advance(25 * 3_600_000);
  for (let run = 0; run < 2; run += 1) expect(await f.once(), said()).toBe(0);
  expect([...f.deleted].sort()).toEqual([...expected].sort());
  expect(outbound()).toHaveLength(100);
});

describe.each([
  ["", false],
  [", journaled", true],
])("a purge that waited%s", (_, journaled) => {
  it.each([
    ["the run that asks again", false],
    ["an earlier run", true],
  ])(
    "is let go where the vendor's edit brought its row back in %s",
    async (_run, early) => {
      const f = fixture({ journaled, seed: 2 });
      expect(await f.once(), said()).toBe(0);
      for (const key of ["seed-0", "seed-1"]) {
        harness.server.trash(harness.server.row(key).id);
        harness.server.purge(key);
      }
      f.use[journaled ? "refuse" : "before"] = () => {
        throw new Refused("not yours");
      };
      expect(await f.once(), said()).toBe(0);
      delete f.use.before;
      delete f.use.refuse;
      f.use.entries = [
        {
          source_id: "seed-0",
          changed_at: "2099-01-01T00:00:00.000Z",
          properties: { title: "Back", note, vendor_id: "vendor-seed-0" },
        },
      ];
      const letGo = (): void => {
        const { id } = harness.server.row("seed-0");
        expect(harness.problems()["purges-let-go:live"]).toBe(
          `1 purge is let go, since another row now holds its link, and the vendor's item goes with that row: ${id}`,
        );
      };
      if (early) {
        expect(await f.once(), said()).toBe(0);
        letGo();
      }
      harness.clock.advance(25 * 3_600_000);
      expect(await f.once(), said()).toBe(0);
      expect(f.deleted).toEqual(["vendor-seed-1"]);
      if (!early) letGo();
      expect(await f.once(), said()).toBe(0);
      expect(f.deleted).toEqual(["vendor-seed-1"]);
      expect(harness.problems()).toEqual({});
      expect(outbound()).toEqual([]);
      expect(harness.kept()["purges"]).toBeUndefined();
    },
  );

  it("is looked up in pages, and only once it has waited", async () => {
    const f = fixture({ journaled, seed: 0 });
    expect(await f.once(), said()).toBe(0);
    const expected = emptyBin(1_200);
    f.use.before = () => {
      throw new Unreachable("down", { scope: "vendor" });
    };
    expect(await f.once(), said()).toBe(0);
    expect(f.linksAsked()).toBe(0);
    delete f.use.before;
    expect(await f.once(), said()).toBe(0);
    expect(f.deleted).toEqual(expected);
    expect(f.linksAsked()).toBe(6);
  });
});

it("lets go of a held purge for good once another row holds its link", async () => {
  const f = fixture({ hold: true });
  expect(await f.once(), said()).toBe(0);
  harness.server.trash(harness.server.row("seed-0").id);
  harness.server.purge("seed-0");
  const expected = emptyBin(150);
  expect(await f.once()).toBe(1);
  expect(f.seen.at(-1)).toContain("vendor-seed-0");
  harness.server.insert(
    "again",
    { title: "Again", note, vendor_id: "vendor-seed-0" },
    linkedType.id,
  );
  for (let run = 0; run < 2; run += 1) {
    expect(await f.once()).toBe(1);
    expect(f.seen.at(-1)).toEqual(expected);
  }
  expect(await f.once(value()), said()).toBe(0);
  expect(f.deleted).toEqual(expected);
});

it("names many purges refused for good in one condition no other crowds out", async () => {
  const f = fixture();
  expect(await f.once(), said()).toBe(0);
  emptyBin(250);
  const ids = harness.server.log
    .slice(-250)
    .map((event) => ("item" in event ? event.item.id : ""));
  f.use.before = () => {
    throw new Refused("not yours");
  };
  for (let refusal = 1; refusal < 7; refusal += 1) {
    expect(await f.once(), said()).toBe(0);
    harness.clock.advance(25 * 3_600_000);
  }
  refuseCreates(f, 220);
  expect(await f.once(), said()).toBe(0);
  const problems = harness.problems();
  expect(Object.keys(problems)).toHaveLength(200);
  expect(problems["purges-given-up"]).toBe(
    `250 purges were each refused 7 times, so they are given up and the vendor may still hold those rows: ${ids.slice(0, 5).join(", ")} and 245 more`,
  );
  expect(
    Object.keys(problems).filter((key) => key.startsWith("purge-given-up:")),
  ).toEqual([]);
  expect(harness.kept()["purges"]).toBeUndefined();
});

describe("purges that wait on a kind mapped onto another type", () => {
  const target = "common.ticket";
  const mapTo = (type: string | undefined): void => {
    const { mapping } = harness.server;
    mapping.version += 1;
    mapping.kinds = {
      entry: {
        enabled: true,
        tier: "feed",
        ...(type !== undefined && { target_type: type }),
      },
    };
  };
  const waiting = async (type = target, notes = false) => {
    for (const id of [target, "common.page"])
      harness.server.installType({
        id,
        label: "Ticket",
        fields: { title: { type: "string" }, note: { type: "string" } },
      });
    const f = fixture({ notes });
    expect(await f.once(), said()).toBe(0);
    mapTo(target);
    // The cursor follows the target only from a run's end.
    expect(await f.once(), said()).toBe(0);
    const expected = emptyBin(100, [], type);
    f.use.before = () => {
      throw new Unreachable("down", { scope: "vendor" });
    };
    expect(await f.once(), said()).toBe(0);
    expect(harness.kept()["loggedPurges"]).toHaveLength(1);
    delete f.use.before;
    return { f, expected };
  };

  it("are all sent where they were made on its own type", async () => {
    const { f, expected } = await waiting(linkedType.id);
    mapTo(undefined);
    expect(await f.once(), said()).toBe(0);
    expect(f.deleted).toEqual(expected);
  });

  it.each([
    ["back to its own type", undefined],
    ["onto a third", "common.page"],
  ])(
    "wait, and say so, once it is mapped %s, then are all sent once it is mapped there again",
    async (_, next) => {
      const { f, expected } = await waiting();
      mapTo(next);
      for (let run = 0; run < 2; run += 1) {
        expect(await f.once(), said()).toBe(0);
        const left = expected.length - f.deleted.length;
        expect(left).toBeGreaterThan(0);
        expect(harness.problems()[`purges-pending:${linkedType.id}`]).toBe(
          `${String(left)} purges of ${linkedType.id} wait in Marfa's log, since they were made while the kind was mapped onto ${target}, which Marfa does not let this connector read now; mapping the kind onto it again sends them`,
        );
        expect(harness.problems()["purges-unread"]).toBeUndefined();
      }
      mapTo(target);
      expect(await f.once(), said()).toBe(0);
      expect([...f.deleted].sort()).toEqual([...expected].sort());
      expect(await f.once(), said()).toBe(0);
      expect(harness.problems()).toEqual({});
    },
  );

  it.each([
    ["", false],
    [" the vendor did not answer", true],
  ])(
    "are let go%s where rows made since hold their links on either type",
    async (_, journaled) => {
      harness.server.installType({
        id: target,
        label: "Ticket",
        fields: { title: { type: "string" }, note: { type: "string" } },
      });
      const f = fixture({ journaled });
      expect(await f.once(), said()).toBe(0);
      mapTo(target);
      expect(await f.once(), said()).toBe(0);
      const expected = emptyBin(60, [], target);
      f.use[journaled ? "refuse" : "before"] = () => {
        throw new Unreachable("down", { scope: "vendor" });
      };
      expect(await f.once(), said()).toBe(0);
      const letGo = (): number =>
        Number.parseInt(harness.problems()["purges-let-go:live"] ?? "0");
      mapTo(undefined);
      const back = expected.slice(0, 40);
      f.use.entries = back.map((id) => ({
        source_id: `again-${id}`,
        properties: { title: "Again", note, vendor_id: id },
      }));
      expect(await f.once(), said()).toBe(0);
      const first = letGo();
      expect(first).toBeLessThan(40);
      harness.server.edit(harness.server.row(`again-${back[0] ?? ""}`).id, {
        title: "Typed",
      });
      delete f.use.before;
      delete f.use.refuse;
      mapTo(target);
      // The vendor's read comes after a journaled purge is replayed.
      const gone = journaled ? 40 : 50;
      f.use.entries = expected.slice(40, gone).map((id) => ({
        source_id: `again-${id}`,
        properties: { title: "Again", note, vendor_id: id },
      }));
      expect(await f.once(), said()).toBe(0);
      expect([...f.deleted].sort()).toEqual(expected.slice(gone).sort());
      expect(first + letGo()).toBe(gone);
      expect(await f.once(), said()).toBe(0);
      expect(f.deleted).toHaveLength(60 - gone);
    },
  );

  it("are sent once where the journal replayed them while it was mapped elsewhere", async () => {
    harness.server.installType({
      id: target,
      label: "Ticket",
      fields: { title: { type: "string" }, note: { type: "string" } },
    });
    // Little room is left, so the state keeps no purge whole.
    const f = fixture({ journaled: true, progress: 400 * 1024 });
    expect(await f.once(), said()).toBe(0);
    mapTo(target);
    expect(await f.once(), said()).toBe(0);
    const expected = emptyBin(60, [], target);
    f.use.after = () => {
      throw new Unreachable("no answer");
    };
    expect(await f.once(), said()).toBe(0);
    expect(outbound().length).toBeGreaterThan(3);
    delete f.use.after;
    mapTo(undefined);
    expect(await f.once(), said()).toBe(0);
    expect(outbound()).toEqual([]);
    mapTo(target);
    expect(await f.once(), said()).toBe(0);
    expect([...f.deleted].sort()).toEqual([...expected].sort());
  });

  it("are all sent while another kind is mapped onto that type", async () => {
    harness.server.types.set(noteType.id, { ...noteType });
    harness.server.grants = {
      type_permissions: { [linkedType.id]: "write", [noteType.id]: "write" },
    };
    const { f, expected } = await waiting(target, true);
    mapTo(undefined);
    harness.server.mapping.kinds["note"] = {
      enabled: true,
      tier: "feed",
      target_type: target,
    };
    expect(await f.once(), said()).toBe(0);
    expect(f.deleted).toEqual(expected);
    expect(harness.kept()["loggedPurges"]).toBeUndefined();
  });
});
