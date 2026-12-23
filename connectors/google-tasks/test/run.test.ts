import { afterEach, beforeEach, expect, test } from "vitest";
import { refusedDoor } from "../../../shared/google/test/stub.js";
import { World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
});
afterEach(() => w.close());

const always = 1_000;
const write = /^(POST|PATCH|DELETE) /;

test.each([
  ["throttled", { kind: "throttled", retryAfter: 30 }],
  ["over its rate", { kind: "rate" }],
  ["over its quota", { kind: "quota" }],
  ["down", { kind: "down" }],
  ["answering with a page that is not JSON", { kind: "garbled" }],
] as const)(
  "a first sync with Google %s halfway keeps what it read and goes on from there",
  async (_, fault) => {
    const second = w.tasks.addList("Second");
    const one = w.tasks.add("One");
    const two = w.tasks.add("Two", { list: second.id });
    w.tasks.arm(new RegExp(`/lists/${second.id}/tasks$`), fault, always);
    expect(await w.once()).toBe(1);
    expect(w.rowsOf(one.id)).toHaveLength(1);
    expect(w.rowsOf(two.id)).toHaveLength(0);
    w.tasks.disarm();
    w.later();
    w.tasks.calls.length = 0;
    await w.settled();
    expect(w.rowsOf(two.id)).toHaveLength(1);
    expect(
      w.marfa.rows.map((row) => row.state).filter((s) => s !== "active"),
    ).toEqual([]);
    expect(w.harness.problems()).toEqual({});
  },
);

/** One of each write, and what must be so once they have all landed. */
async function everyWrite(): Promise<() => void> {
  const { tasks, marfa } = w;
  const other = tasks.addList("Other");
  const edited = tasks.add("Edited");
  const moved = tasks.add("Moved");
  const under = tasks.add("Under", { parent: moved.id });
  const nested = tasks.add("Nested");
  const binned = tasks.add("Binned");
  const below = tasks.add("Below", { parent: binned.id });
  const back = tasks.add("Back");
  const step = tasks.add("Step", { parent: back.id });
  await w.once();
  marfa.trash(w.row(back).id);
  await w.settled();
  expect([back.deleted, step.deleted]).toEqual([true, true]);

  marfa.edit(w.row(edited).id, { title: "Changed", due_at: "2026-12-24" });
  marfa.edit(w.row(other).id, { title: "Renamed" });
  w.apart(w.row(moved), w.row(tasks.home));
  w.into(w.row(moved), w.row(other));
  w.under(w.row(nested), w.row(edited));
  marfa.trash(w.row(binned).id);
  marfa.restore(w.row(back).id);
  const made = w.make("Made");
  w.under(made, w.row(edited));
  return () => {
    expect(edited).toMatchObject({
      title: "Changed",
      due: "2026-12-24T00:00:00.000Z",
    });
    expect(other.title).toBe("Renamed");
    expect([moved.list, under.list, under.parent]).toEqual([
      other.id,
      other.id,
      moved.id,
    ]);
    expect(nested.parent).toBe(edited.id);
    expect([binned.deleted, below.deleted]).toEqual([true, true]);
    expect([back.deleted, step.deleted, step.parent]).toEqual([
      false,
      false,
      back.id,
    ]);
    expect(w.inGoogle("Made")).toHaveLength(1);
    expect(w.row(w.inGoogle("Made")[0]).id).toBe(made.id);
    expect(tasks.tasks.size).toBe(9);
    expect(tasks.lists.size).toBe(2);
    expect(w.marfa.rows).toHaveLength(11);
    expect(w.placeOf(w.row(step)).parents).toEqual(["Back"]);
    expect(w.placeOf(w.row(moved)).lists).toEqual(["Renamed"]);
    expect(w.harness.problems()).toEqual({});
  };
}

test.each(["lost", "garbled"] as const)(
  "every write whose answer is %s lands once",
  async (kind) => {
    const landed = await everyWrite();
    w.tasks.arm(write, { kind }, always);
    await w.settled();
    landed();
  },
);

test("a process that ends before and after every write lands each once", async () => {
  const landed = await everyWrite();
  let kills = 0;
  for (; kills < 60; kills += 1)
    if ((await w.killedAt(write, kills % 2 ? "after" : "before")) === "ended")
      break;
  // Nine writes at least, each stopped on both sides.
  expect(kills).toBeGreaterThanOrEqual(18);
  expect(kills).toBeLessThan(60);
  await w.settled();
  landed();
});

test("access removed stops the run, and what waited goes once signed in again", async () => {
  const task = w.tasks.add("Task");
  await w.once();
  w.marfa.edit(w.row(task).id, { title: "Marfa" });
  w.tasks.calls.length = 0;
  w.google.onToken = () =>
    refusedDoor(409, "connector_sign_in_required", {
      reason: "invalid_grant",
    });
  expect(await w.once()).toBe(4);
  expect(w.problems).toContain("marfa plugins sign-in google-tasks");
  expect(w.tasks.calls).toEqual([]);
  expect(w.row(task)).toMatchObject({
    state: "active",
    properties: { title: "Marfa" },
  });
  w.google.onToken = () => undefined;
  await w.settled();
  expect(task.title).toBe("Marfa");
  expect(w.harness.problems()).toEqual({});
});

test("another account, or one without the permission for tasks, reads and writes nothing", async () => {
  const task = w.tasks.add("Task");
  await w.once();
  w.marfa.edit(w.row(task).id, { title: "Marfa" });
  w.tasks.calls.length = 0;
  const { sub, scope } = w.google;
  w.google.sub = "sub-2222222222";
  expect(await w.once()).toBe(4);
  w.google.sub = sub;
  w.google.scope = "openid";
  expect(await w.once()).toBe(1);
  expect(w.problems).toContain("marfa plugins sign-in google-tasks");
  expect(w.tasks.calls).toEqual([]);
  expect(w.row(task).state).toBe("active");
  // The witness: with both put right, the same edit goes.
  w.google.scope = scope;
  await w.settled();
  expect(task.title).toBe("Marfa");
});

test("a run between two for a change in Marfa takes what changed in Google before it, and leaves what changes during it to a later look", async () => {
  const mine = w.tasks.add("Mine");
  const theirs = w.tasks.add("Theirs");
  const after = w.tasks.add("After");
  const gone = w.tasks.add("Gone");
  w.tasks.addList("Quiet");
  await w.once();
  await w.running(async (wake) => {
    const runs = w.marfa.runs.length;
    w.tasks.calls.length = 0;
    w.marfa.edit(w.row(mine).id, { title: "Marfa" });
    await wake(5_000);
    // The lists, what changed in each of the two, and the edit.
    expect(w.tasks.calls).toHaveLength(4);
    w.tasks.edit(theirs, { title: "Google" });
    w.tasks.remove(gone);
    w.marfa.edit(w.row(mine).id, { title: "Marfa again" });
    w.tasks.onCall = (call) => {
      if (!call.startsWith("PATCH")) return;
      w.tasks.onCall = undefined;
      w.tasks.edit(after, { title: "Meanwhile" });
    };
    await wake(5_000);
    expect(w.marfa.runs).toHaveLength(runs + 2);
    expect(mine.title).toBe("Marfa again");
    expect(w.row(theirs).properties["title"]).toBe("Google");
    expect(w.row(gone).state).toBe("archived");
    expect(w.row(after).properties["title"]).toBe("After");
    for (let look = 0; look < 14; look += 1) await wake(5_000);
    expect(w.row(after).properties["title"]).toBe("Meanwhile");
    expect(w.harness.problems()).toEqual({});
  });
});

test.each<[string, (list: string) => void]>([
  [
    "lists",
    () => {
      for (let more = 0; more < 4; more += 1) w.tasks.addList(String(more));
    },
  ],
  [
    "tasks in one",
    (list) => {
      for (let more = 0; more < 1_001; more += 1)
        w.tasks.add(String(more), { list });
    },
  ],
])(
  "a run between two for a change in Marfa doesn't read every list of an account with many %s",
  async (_, fill) => {
    const task = w.tasks.add("Task");
    const quiet = w.tasks.addList("Quiet");
    fill(quiet.id);
    await w.once();
    await w.running(async (wake) => {
      w.tasks.renameList(quiet, "Moved");
      w.tasks.calls.length = 0;
      w.marfa.edit(w.row(task).id, { title: "Marfa" });
      await wake(5_000);
    });
    expect(task.title).toBe("Marfa");
    expect(w.tasks.calls.filter((one) => one.includes(quiet.id))).toEqual([]);
  },
);

test("a run between two for a change in Marfa takes at most 13 requests to read Google, though every list moved", async () => {
  const task = w.tasks.add("Task");
  const big = w.tasks.addList("Big");
  const lists = [big, w.tasks.addList("Second"), w.tasks.addList("Third")];
  for (let more = 0; more < 400; more += 1)
    w.tasks.add(String(more), { list: big.id });
  w.later();
  for (const list of lists) w.tasks.renameList(list, `${list.title}, old`);
  await w.once();
  await w.running(async (wake) => {
    for (const list of [w.tasks.home, ...lists])
      w.tasks.renameList(list, `${list.title}, moved`);
    w.tasks.calls.length = 0;
    w.marfa.edit(w.row(task).id, { title: "Marfa" });
    await wake(5_000);
    expect(w.tasks.calls.filter((one) => one.startsWith("GET"))).toHaveLength(
      13,
    );
  });
});

test("a task changed in Marfa is read and sent while a create stays unanswered", async () => {
  const quiet = w.tasks.add("Quiet");
  const newer = w.tasks.add("Newer");
  await w.once();
  await w.running(async (wake) => {
    const made = w.make("Made");
    w.tasks.arm(/^POST /, { kind: "lost" });
    await wake(5_000);
    w.tasks.arm(/^GET .*\/tasks$/, { kind: "down" }, always);
    w.marfa.edit(w.row(quiet).id, { title: "Marfa" });
    w.marfa.edit(w.row(newer).id, { title: "Marfa" });
    w.tasks.edit(newer, { title: "Google" });
    await wake(5_000);
    expect(w.marfa.byId(made.id).properties["task_id"]).toBeUndefined();
    expect(quiet.title).toBe("Marfa");
    expect(w.row(newer).properties["title"]).toBe("Google");
  });
});

test("a task Google no longer has at all is made again when it is restored", async () => {
  const task = w.tasks.add("Task", { notes: "Kept" });
  await w.once();
  w.marfa.trash(w.row(task).id);
  await w.settled();
  const { id } = w.row(task);
  w.tasks.tasks.delete(task.id);
  w.marfa.restore(id);
  await w.settled();
  const [again] = w.inGoogle("Task");
  expect(again?.notes).toBe("Kept");
  expect(w.row(again).id).toBe(id);
});

test("a rewrite moves the rows onto the type the mapping names", async () => {
  const task = w.tasks.add("Task");
  await w.once();
  const { id } = w.row(task);
  w.marfa.types.set("my.task", {
    id: "my.task",
    fields: { title: { type: "string" } },
  });
  w.marfa.mapping.version = 1;
  w.marfa.mapping.kinds["task"] = { enabled: true, target_type: "my.task" };
  w.marfa.saveMapping();
  w.marfa.mapping.rewrites = [
    {
      number: 1,
      version: 1,
      kinds: ["task"],
      requested_at: "2026-12-01T00:00:00.000Z",
    },
  ];
  expect(await w.once()).toBe(0);
  expect(w.marfa.byId(id).type).toBe("my.task");
  expect(w.marfa.rewritesDone).toEqual([1]);
});
