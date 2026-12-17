import { afterEach, beforeEach, expect, test } from "vitest";
import { World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
});
afterEach(() => w.close());

test("a first sync reads every list and task, hidden, assigned and done ones included", async () => {
  const work = w.tasks.addList("");
  const plan = w.tasks.add("Plan", {
    list: work.id,
    notes: "  two\n\nlines ",
    due: "2026-12-24T00:00:00.000Z",
    deadline: { year: 2026, month: 12, day: 31 },
    links: [
      { type: "email", description: "Mail", link: "https://mail.example/1" },
    ],
  });
  const step = w.tasks.add("", { parent: plan.id });
  const given = w.tasks.add("Given", { assigned: "DOCUMENT" });
  const done = w.tasks.add("Done");
  w.tasks.tick(done);
  expect(await w.once()).toBe(0);

  expect(w.row(work).properties).toMatchObject({
    title: "Untitled list",
    is_default: false,
  });
  expect(w.row(w.tasks.home).properties["is_default"]).toBe(true);
  expect(w.row(plan)).toMatchObject({
    source_id: `sub-1111111111:task:${plan.id}`,
    tier: "feed",
    properties: {
      title: "Plan",
      body: "  two\n\nlines ",
      status: "not_started",
      due_at: "2026-12-24",
      precision: "day",
      deadline: "2026-12-31",
      url: `https://tasks.google.com/task/${plan.id}?sa=6`,
      links: [
        { type: "email", description: "Mail", url: "https://mail.example/1" },
      ],
      list_id: work.id,
    },
  });
  expect(w.row(plan).properties).not.toHaveProperty("timezone");
  expect(w.row(step).properties["title"]).toBe("Untitled task");
  expect(w.placeOf(w.row(step))).toEqual({
    lists: ["Untitled list"],
    parents: ["Plan"],
  });
  expect(w.row(given).properties).toMatchObject({
    assigned_from: "document",
    assigned_url: "https://docs.google.com/document/d/one/edit?disco=two",
  });
  expect(w.row(done).properties).toMatchObject({
    status: "completed",
    completed_at: done.completed,
  });
  expect(await w.settled()).toBe(1);
  expect(w.harness.problems()).toEqual({});
});

test("an unchanged account is asked for its lists and for nothing else", async () => {
  w.tasks.add("One");
  await w.once();
  w.tasks.calls.length = 0;
  await w.once();
  expect(w.tasks.calls).toEqual([
    "GET /tasks/v1/users/@me/lists?maxResults=1000",
  ]);
});

test("each change in Google reads in, the ones Google doesn't date included", async () => {
  const { tasks } = w;
  const other = tasks.addList("Other");
  const parent = tasks.add("Parent");
  const child = tasks.add("Child");
  const moved = tasks.add("Moved");
  const under = tasks.add("Under", { parent: moved.id });
  const ticked = tasks.add("Ticked");
  const binned = tasks.add("Binned");
  tasks.add("Witness");
  await w.once();

  const was = child.updated;
  tasks.move(child, { parent });
  expect(child.updated).toBe(was);
  tasks.move(moved, { list: other });
  tasks.tick(ticked);
  tasks.remove(binned);
  tasks.edit(parent, { title: "Renamed", notes: "More" });
  tasks.renameList(other, "Another");
  await w.once();

  expect(w.placeOf(w.row(child)).parents).toEqual(["Renamed"]);
  expect(w.placeOf(w.row(moved)).lists).toEqual(["Another"]);
  expect(w.placeOf(w.row(under))).toEqual({
    lists: ["Another"],
    parents: ["Moved"],
  });
  expect(w.row(under).properties["list_id"]).toBe(other.id);
  expect(w.row(ticked)).toMatchObject({
    state: "active",
    properties: { status: "completed" },
  });
  expect(w.row(binned).state).toBe("archived");
  expect(w.row(parent).properties["body"]).toBe("More");

  tasks.edit(binned, { deleted: false });
  tasks.edit(ticked, {
    status: "needsAction",
    completed: undefined,
    hidden: false,
  });
  await w.once();
  expect(w.row(binned).state).toBe("active");
  expect(w.row(ticked).properties).toMatchObject({ status: "not_started" });
  expect(w.row(ticked).properties).not.toHaveProperty("completed_at");
  expect(w.harness.problems()).toEqual({});
});

test("a done, hidden subtask outlives its parent's move and delete", async () => {
  const { tasks } = w;
  const other = tasks.addList("Other");
  const moves = tasks.add("Moves");
  const goes = tasks.add("Goes");
  const stays = tasks.add("Stays", { parent: moves.id });
  const left = tasks.add("Left", { parent: goes.id });
  tasks.tick(stays);
  tasks.tick(left);
  await w.once();
  tasks.move(moves, { list: other });
  tasks.remove(goes);
  expect([stays.list, left.deleted]).toEqual([tasks.home.id, false]);
  await w.settled();
  expect(w.row(stays).state).toBe("active");
  expect(w.placeOf(w.row(stays)).lists).toEqual(["My Tasks"]);
  expect(w.row(goes).state).toBe("archived");
  expect(w.row(left).state).toBe("active");
  expect(w.placeOf(w.row(left)).parents).toEqual([]);
});

test("more tasks than a page holds are all read, with a page repeated by a move in between", async () => {
  for (let one = 0; one < 230; one += 1) w.tasks.add(`Task ${String(one)}`);
  let pages = 0;
  w.tasks.onCall = (call) => {
    if (!call.includes("pageToken")) return;
    pages += 1;
    const last = w.inGoogle("Task 0")[0];
    if (pages === 1 && last !== undefined) w.tasks.move(last, {});
  };
  await w.once();
  expect(pages).toBe(2);
  w.tasks.onCall = undefined;
  w.later();
  await w.settled();
  expect(w.marfa.rows.filter((one) => one.state === "active")).toHaveLength(
    231,
  );
});

test("no lists at all is taken for a failure and archives nothing", async () => {
  const kept = w.tasks.add("Kept");
  await w.once();
  w.later();
  const home = w.tasks.lists.get(w.tasks.home.id);
  w.tasks.lists.clear();
  expect(await w.once()).toBe(1);
  expect(w.harness.lastRun().error).toContain("no task lists at all");
  expect(w.row(kept).state).toBe("active");
  if (home !== undefined) w.tasks.lists.set(home.id, home);
  expect(await w.once()).toBe(0);
});

test("a list deleted in Google archives it and its task", async () => {
  const gone = w.tasks.addList("Gone");
  const task = w.tasks.add("Task", { list: gone.id });
  const kept = w.tasks.add("Kept");
  await w.once();
  w.tasks.dropList(gone);
  await w.once();
  expect([w.row(gone).state, w.row(task).state, w.row(kept).state]).toEqual([
    "archived",
    "archived",
    "active",
  ]);
});

test("a list of 30 deleted in Google waits for a confirmation, at a later run too", async () => {
  const gone = w.tasks.addList("Gone");
  const tasks = Array.from({ length: 30 }, (_, at) =>
    w.tasks.add(`Task ${String(at)}`, { list: gone.id }),
  );
  await w.once();
  w.tasks.dropList(gone);
  await w.once();
  const active = (): number =>
    tasks.filter((one) => w.row(one).state === "active").length;
  expect(active()).toBe(30);
  const held = w.confirmation("google_tasks_confirm_archives");
  await w.once();
  await w.once();
  expect(active()).toBe(30);
  expect(w.confirmation("google_tasks_confirm_archives")).toBe(held);
  await w.once({ google_tasks_confirm_archives: held });
  expect(active()).toBe(0);
  await w.once();
  expect(w.row(gone).state).toBe("archived");
  expect(w.harness.problems()).toEqual({});
});

test("a task moved out of a list before the list went is moved, after a restart too", async () => {
  const gone = w.tasks.addList("Gone");
  const moved = w.tasks.add("Moved", { list: gone.id });
  const lost = w.tasks.add("Lost", { list: gone.id });
  await w.once();
  w.tasks.move(moved, { list: w.tasks.home });
  w.tasks.dropList(gone);
  // Each request of the run that finds out is the last of its process.
  const requests = [/lists$/, /lists\/\w+$/, /@default$/, /tasks$/];
  for (const on of requests) {
    for (const when of ["before", "after"] as const) {
      expect(await w.killedAt(on, when), String(on)).toBe("killed");
      expect(w.row(moved).state).toBe("active");
    }
  }
  await w.settled();
  expect(w.row(moved).state).toBe("active");
  expect(w.placeOf(w.row(moved)).lists).toEqual(["My Tasks"]);
  expect(w.row(lost).state).toBe("archived");
});

test.each(["after the first list", "after the last list"])(
  "a task moved between lists while they are read stays, %s",
  async (at) => {
    const other = w.tasks.addList("Other");
    const task = w.tasks.add("Task", { list: other.id });
    const gone = w.tasks.add("Gone", { list: other.id });
    await w.once();
    w.later();
    w.tasks.tasks.delete(gone.id);
    let reads = 0;
    w.tasks.onCall = (call) => {
      if (!/\/tasks[?/]/.test(call.split("v1")[1] ?? "")) return;
      reads += 1;
      if (reads === (at === "after the first list" ? 2 : 3))
        w.tasks.move(task, { list: w.tasks.home });
    };
    await w.once();
    expect(w.row(task).state).toBe("active");
    w.tasks.onCall = undefined;
    await w.settled();
    expect(w.row(task).state).toBe("active");
    expect(w.placeOf(w.row(task)).lists).toEqual(["My Tasks"]);
    // The witness: one no list holds is archived by the same read.
    expect(w.row(gone).state).toBe("archived");
  },
);

test("between runs a look asks for the lists once a minute, and reads a change at once", async () => {
  const task = w.tasks.add("Before");
  await w.once();
  await w.running(async (wake) => {
    for (let at = 0; at < 12; at += 1) await wake(5_000);
    w.tasks.calls.length = 0;
    for (let at = 0; at < 12; at += 1) await wake(5_000);
    expect(w.tasks.calls).toHaveLength(1);
    w.tasks.edit(task, { title: "After" });
    for (let at = 0; at < 12; at += 1) await wake(5_000);
  });
  expect(w.row(task).properties["title"]).toBe("After");
});
