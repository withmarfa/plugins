import { describe, expect, it } from "vitest";
import {
  few,
  first,
  highlightType,
  linkedId,
  problems,
  sendings,
} from "./returned-library.js";

type Run = Awaited<ReturnType<typeof few>>;

const edited = [1_000, 1_001, 1_002, 1_003, 1_004, 1_005];
const mine = (id: number) => `Cleaned ${String(id)}`;
const marks = ({ held }: Run) =>
  edited.map((id) => held(id).properties["readwise_replaced"]);
const patches = ({ vendor }: Run) =>
  sendings(vendor).filter((line) => line.startsWith("PATCH")).length;

// With no address, and dated anew when it is sent again, only its words say what a copy is of.
const bare = { each: 8, addresses: false };

async function editing(): Promise<Run> {
  const run = await few(bare);
  for (const id of edited) run.marfa.edit(run.id(id), { text: mine(id) });
  return run;
}

/** The source's own words come back, under the same IDs or under new ones, and each row keeps the person's. */
async function keepsMine(run: Run, anew: boolean) {
  const { vendor } = run;
  const copies = new Map(edited.map((id) => [id, id]));
  if (anew) {
    vendor.deleteSent(true);
    vendor.sendAgain().forEach((sent, at) => copies.set(1_000 + at, sent));
  }
  for (const [id, sent] of copies)
    Object.assign(run.live(sent) ?? {}, {
      text: first(id),
      updated_at: new Date().toISOString(),
      ...(anew && { highlighted_at: "2026-07-01T09:00:00Z" }),
    });
  const sent = vendor.writes.length;
  run.nextDay();
  await run.walk();
  for (const id of edited) {
    const { state, properties } = run.held(id);
    expect([state, properties["text"]]).toEqual(["active", mine(id)]);
    expect(linkedId(properties)).toBe(copies.get(id));
  }
  expect(run.rows(highlightType)).toHaveLength(8);
  expect(vendor.writes).toHaveLength(sent);
}

describe.each([
  ["the same IDs", false],
  ["new IDs, with no address", true],
])("what Marfa replaced at Readwise, sent back under %s", (_, anew) => {
  it("is known after an answer was lost", async () => {
    const run = await editing();
    run.vendor.fail("lost", /^PATCH /);
    run.vendor.fail("lost", /^PATCH /, 2);
    await run.once();
    await run.walk();
    expect(patches(run)).toBe(edited.length);
    expect(marks(run)).not.toContain(undefined);
    expect(problems(run)).toEqual([]);
    await keepsMine(run, anew);
  });

  it.each<["Readwise" | "Marfa", string, (run: Run) => number]>([
    ["Readwise", "before its answer", patches],
    ["Marfa", "once it had its answer", patches],
    [
      "Marfa",
      "once the row was written and before that was agreed",
      (run) => marks(run).filter((mark) => mark !== undefined).length,
    ],
  ])(
    "is known after the process was killed while sending, at %s, %s",
    async (point, _when, done) => {
      const run = await editing();
      await run.killed(point, () => done(run) === 3);
      expect(patches(run)).toBe(3);
      for (let runs = 0; runs < 2; runs++) {
        await run.walk();
        expect(problems(run)).toEqual([]);
      }
      expect(marks(run)).not.toContain(undefined);
      expect(edited.map((id) => run.live(id)?.text)).toEqual(edited.map(mine));
      expect(patches(run)).toBe(edited.length);
      await keepsMine(run, anew);
    },
  );
});

describe("an edit whose answer was lost", () => {
  const lost = async (how: "lost" | "down" = "lost") => {
    const run = await few(bare);
    run.marfa.edit(run.id(1_000), { text: mine(1_000) });
    run.vendor.fail(how, /^PATCH /);
    await run.once();
    return run;
  };
  const marked = (run: Run) =>
    run.held(1_000).properties["readwise_replaced"] as string[] | undefined;

  it("is sent again where it never landed", async () => {
    const run = await lost("down");
    expect(run.live(1_000)?.text).toBe(first(1_000));
    await run.walk();
    expect(run.live(1_000)?.text).toBe(mine(1_000));
    expect(marked(run)).toHaveLength(1);
    expect(problems(run)).toEqual([]);
  });

  it.each(["lost", "down"] as const)(
    "is not sent over a later change at Readwise, %s",
    async (how) => {
      const run = await lost(how);
      const sent = patches(run);
      Object.assign(run.live(1_000) ?? {}, {
        text: "Edited at Readwise",
        updated_at: new Date(Date.now() + 1_000).toISOString(),
      });
      run.nextDay();
      await run.walk();
      await run.walk();
      expect(run.held(1_000).properties["text"]).toBe("Edited at Readwise");
      expect(run.live(1_000)?.text).toBe("Edited at Readwise");
      expect(patches(run)).toBe(sent);
    },
  );

  it("is followed by a later edit, with both values it replaced kept", async () => {
    const run = await lost();
    run.marfa.edit(run.id(1_000), { text: "Cleaned twice" });
    await run.walk();
    await run.walk();
    expect(run.live(1_000)?.text).toBe("Cleaned twice");
    expect(marked(run)).toHaveLength(2);
    expect(problems(run)).toEqual([]);
  });

  it("stays in Marfa and reaches the copy where its source then sends every highlight again", async () => {
    const run = await lost();
    const [copy = 0] = await run.returns();
    await run.walk();
    expect(run.held(1_000)).toMatchObject({
      state: "active",
      properties: {
        text: mine(1_000),
        canonical_key: `primary:highlight:${String(copy)}`,
      },
    });
    expect(run.live(copy)?.text).toBe(mine(1_000));
    expect(marked(run)).toHaveLength(1);
    expect(problems(run)).toEqual(["readwise:returned"]);
  });

  it("goes with its row to the bin", async () => {
    const run = await lost();
    run.marfa.trash(run.id(1_000));
    await run.walk();
    await run.walk();
    expect(run.live(1_000)).toBeUndefined();
    expect(run.held(1_000)).toMatchObject({
      state: "trashed",
      properties: { text: mine(1_000) },
    });
    expect(problems(run)).toEqual([]);
  });
});
