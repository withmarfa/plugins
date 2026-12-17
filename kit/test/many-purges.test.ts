import { afterEach, beforeEach, expect, it } from "vitest";
import {
  defineConnector,
  type Change,
  type SettingsDeclaration,
} from "../src/define.js";
import { Refused, Unreachable } from "../src/rows.js";
import { start } from "./installed.js";
import { Harness, linkedType } from "./harness.js";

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
  seed?: number;
}

const idOf = (change: Change): string =>
  String(change.item.properties["vendor_id"]);

function fixture(options: Options = {}) {
  const deleted: string[] = [];
  const seen: string[][] = [];
  let seed = options.seed ?? 1;
  let calls = 0;
  const use = { ...options };
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings,
    types: [{ type: linkedType, fields: ["title", "note", "vendor_id"] }],
    async run(context) {
      const entries = Array.from({ length: seed }, (_, at) => ({
        source_id: `seed-${String(at)}`,
        properties: {
          title: "Seed",
          note,
          vendor_id: `vendor-seed-${String(at)}`,
        },
      }));
      seed = 0;
      if (entries.length > 0) await context.upsert(linkedType.id, entries);
    },
    preflight({ purges, trashes }, context) {
      const changes = [...purges, ...trashes];
      for (const change of purges)
        expect(change.item.properties["note"]).toBe(note);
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
      if (change.kind !== "purged" && change.kind !== "trashed") return;
      const at = (calls += 1);
      // The server keeps every request it was sent.
      harness.server.requests.length = 0;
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
    once: (value?: string) =>
      start(connector, harness.runtime(["--once"], { [confirm]: value })),
  };
}

let purged = 0;
// Straight into the log: a row at a time would cost the scripted server the
// square of their number.
function emptyBin(count: number, ids: readonly string[] = []): string[] {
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
        type: linkedType.id,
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

it("asks for a refused purge again a day after, and gives it up by name after seven", async () => {
  const f = fixture();
  expect(await f.once(), said()).toBe(0);
  const most = largestState();
  const expected = emptyBin(400);
  let asked = 0;
  f.use.before = () => {
    asked += 1;
    throw new Refused("not yours");
  };
  const givenUp = () =>
    Object.keys(harness.problems()).filter((key) =>
      key.startsWith("purge-given-up:"),
    );
  for (let refusal = 1; refusal <= 7; refusal += 1) {
    expect(givenUp()).toEqual([]);
    expect(await f.once(), said()).toBe(0);
    expect(asked).toBe(expected.length * refusal);
    if (refusal === 7) break;
    harness.clock.advance(23 * 3_600_000);
    expect(await f.once(), said()).toBe(0);
    expect(asked).toBe(expected.length * refusal);
    harness.clock.advance(2 * 3_600_000);
  }
  expect(givenUp()).not.toEqual([]);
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
