import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { StubTask } from "../../../scripts/proof/google-tasks-stub.js";
import { plain, Times } from "../src/dates.js";
import { World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
});
afterEach(() => w.close());

const dated = (task: StubTask) => {
  const { due_at, precision, timezone } = w.row(task).properties;
  return { due_at, precision, timezone };
};
const google = (day: string): string => `${day}T00:00:00.000Z`;

// Each clock time falls on another day in UTC than in its own zone.
describe.each([
  [
    "east of UTC",
    "Pacific/Auckland",
    "2026-12-23T20:30:00.000Z",
    "2026-12-26T20:30:00.000Z",
  ],
  [
    "west of UTC",
    "America/Los_Angeles",
    "2026-12-25T06:30:00.000Z",
    "2026-12-28T06:30:00.000Z",
  ],
])("a time set in Marfa, %s", (_, timezone, at, after) => {
  const set = { due_at: at, precision: "time", timezone };
  let task: StubTask;
  beforeEach(async () => {
    task = w.tasks.add("Task", { due: google("2026-12-20") });
    await w.once();
    w.marfa.edit(w.row(task).id, set);
    await w.settled();
  });

  test("reaches Google as its own day and stays in Marfa, its state lost too", async () => {
    expect(task.due).toBe(google("2026-12-24"));
    expect(dated(task)).toEqual(set);
    w.tasks.edit(task, { notes: "Edited" });
    await w.settled();
    w.marfa.edit(w.row(task).id, { title: "Renamed" });
    await w.once();
    expect(task.title).toBe("Renamed");
    expect(dated(task)).toEqual(set);
    await w.settled();
    w.marfa.states.clear();
    w.marfa.agreements.clear();
    await w.settled();
    expect(dated(task)).toEqual(set);
    expect(task.due).toBe(google("2026-12-24"));
  });

  test("keeps its clock time where Google moves the day", async () => {
    w.tasks.edit(task, { due: google("2026-12-27") });
    await w.settled();
    expect(dated(task)).toEqual({ ...set, due_at: after });
    w.tasks.edit(task, { due: undefined });
    await w.settled();
    expect(w.row(task).properties).not.toHaveProperty("due_at");
    expect(task.due).toBeUndefined();
  });

  test("keeps its clock time where Google moves the day while its row is in the bin", async () => {
    const { id } = w.row(task);
    w.marfa.trash(id);
    w.tasks.arm(/^DELETE /, { kind: "invalid" });
    w.tasks.edit(task, { due: google("2026-12-27") });
    await w.once();
    w.later();
    w.tasks.add("Later");
    await w.once();
    w.marfa.restore(id);
    await w.once();
    expect(dated(task)).toEqual({ ...set, due_at: after });
    await w.settled();
    expect(task.due).toBe(google("2026-12-27"));
  });

  test("moved in Marfa while Google changed something else, goes to Google", async () => {
    w.marfa.edit(w.row(task).id, { due_at: after });
    w.later();
    w.tasks.edit(task, { notes: "Edited later" });
    await w.settled();
    expect(task).toMatchObject({
      notes: "Edited later",
      due: google("2026-12-27"),
    });
    expect(dated(task)).toEqual({ ...set, due_at: after });
  });

  test("cleared in Marfa while Google changed something else, is cleared in Google", async () => {
    w.marfa.edit(w.row(task).id, {
      due_at: null,
      precision: null,
      timezone: null,
    });
    w.later();
    w.tasks.edit(task, { notes: "Edited later" });
    await w.settled();
    expect(task.due).toBeUndefined();
    expect(w.row(task).properties).not.toHaveProperty("due_at");
  });

  test("with an edit to it waiting, gives way to a day Google set later", async () => {
    const hour = 3_600_000;
    const moved = new Date(Date.parse(at) + hour).toISOString();
    w.marfa.edit(w.row(task).id, { due_at: moved });
    w.later();
    w.tasks.edit(task, { due: google("2026-12-27") });
    await w.settled();
    expect(task.due).toBe(google("2026-12-27"));
    expect(dated(task)).toEqual({
      ...set,
      due_at: new Date(Date.parse(after) + hour).toISOString(),
    });
  });
});

describe("a time set in Marfa for the first time", () => {
  const set = {
    due_at: "2026-12-23T20:30:00.000Z",
    precision: "time",
    timezone: "Pacific/Auckland",
  };
  let task: StubTask;
  beforeEach(async () => {
    task = w.tasks.add("Task", { due: google("2026-12-20") });
    await w.once();
  });

  test.each([
    ["stays where the answer is lost", undefined],
    ["goes where a person then takes it back", "2026-12-20"],
  ])("%s", async (_what, back) => {
    w.marfa.edit(w.row(task).id, set);
    w.tasks.arm(/^PATCH /, { kind: "lost" });
    await w.once();
    expect(task.due).toBe(google("2026-12-24"));
    w.later();
    const plain = { due_at: back, precision: "day", timezone: null };
    if (back !== undefined) w.marfa.edit(w.row(task).id, plain);
    await w.settled();
    expect(dated(task)).toMatchObject(
      back === undefined ? set : { due_at: back, precision: "day" },
    );
    expect(task.due).toBe(google(back ?? "2026-12-24"));
    expect(w.harness.problems()).toEqual({});
  });

  test.each<[string, Partial<StubTask>, object]>([
    ["nothing since", {}, set],
    [
      "then another day set in Google",
      { due: google("2026-12-27") },
      { ...set, due_at: "2026-12-26T20:30:00.000Z" },
    ],
    [
      "then the date cleared in Google",
      { due: undefined },
      { due_at: undefined, precision: undefined },
    ],
  ])(
    "stays where Google took its day and the answer was lost, with %s",
    async (_, since, ends) => {
      w.marfa.edit(w.row(task).id, set);
      w.tasks.arm(/^PATCH /, { kind: "lost" });
      await w.once();
      expect(task.due).toBe(google("2026-12-24"));
      w.later();
      if ("due" in since) w.tasks.edit(task, since);
      await w.settled();
      expect(dated(task)).toMatchObject(ends);
      // Where Google's later change took its place, a copy holds what Marfa had.
      if (ends !== set) return;
      expect(w.marfa.rows).toHaveLength(2);
      expect(w.harness.problems()).toEqual({});
    },
  );

  test("moves to a day Google set later", async () => {
    w.marfa.edit(w.row(task).id, set);
    w.later();
    w.tasks.edit(task, { due: google("2026-12-27") });
    await w.settled();
    expect(task.due).toBe(google("2026-12-27"));
    expect(dated(task)).toEqual({ ...set, due_at: "2026-12-26T20:30:00.000Z" });
  });

  test("replaces a day Google set earlier, whole", async () => {
    w.tasks.edit(task, { due: google("2026-12-27") });
    w.later();
    w.marfa.edit(w.row(task).id, set);
    await w.settled();
    expect(task.due).toBe(google("2026-12-24"));
    expect(dated(task)).toEqual(set);
  });
});

test("a time given in Marfa to a day that Google had moved conflicts with nothing", async () => {
  await w.once();
  const { id } = w.make("Milk");
  await w.once();
  w.later();
  w.marfa.edit(id, { due_at: "2026-12-22", precision: "day" });
  await w.once();
  const [task] = w.inGoogle("Milk");
  if (task === undefined) throw new Error("not made");
  w.later();
  w.tasks.edit(task, { due: google("2026-12-20") });
  await w.once();
  w.later();
  const due_at = "2026-12-21T09:30:00.000Z";
  w.marfa.edit(id, { due_at, precision: null });
  await w.once();
  expect(w.problems).not.toContain("conflict");
  expect(w.marfa.byId(id).properties["due_at"]).toBe(due_at);
});

test("a date Google can't hold is refused and named", async () => {
  const task = w.tasks.add("Task", { due: google("2026-12-20") });
  await w.once();
  for (const [properties, said] of [
    [{ due_at: "9999-12-31" }, "Invalid Value"],
    [
      { due_at: "2026-12-24T10:00:00Z", timezone: "Nowhere/None" },
      "Nowhere/None is not a time zone",
    ],
  ] as const) {
    w.marfa.edit(w.row(task).id, properties);
    await w.once();
    expect(task.due).toBe(google("2026-12-20"));
    expect(w.problems).toContain(said);
  }
});

test("the dates remembered are bounded, the oldest going first", () => {
  const times = new Times(undefined);
  for (let at = 0; at < 2_001; at += 1)
    times.agreed(String(at), "2026-12-24", {
      due_at: "2026-12-24T10:00:00.000Z",
    });
  const kept = new Times(JSON.parse(JSON.stringify(times.value())));
  expect(Object.keys(kept.value())).toHaveLength(2_000);
  expect(kept.value()).not.toHaveProperty("0");
  expect(new Times({ broken: 1, worse: [2] }).value()).toEqual({});
  expect(plain(undefined).due_at).toBeNull();
});
