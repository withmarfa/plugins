import { afterEach, beforeEach, expect, test } from "vitest";
import { World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
});
afterEach(() => w.close());

const writes = (): string[] =>
  w.tasks.calls.filter((one) => !one.startsWith("GET"));

test("each change made in Marfa goes to Google, and comes back as no change", async () => {
  const task = w.tasks.add("Task", {
    notes: "Old",
    due: "2026-12-24T00:00:00.000Z",
    deadline: { year: 2026, month: 12, day: 31 },
  });
  const cleared = w.tasks.add("Cleared", {
    notes: "Old",
    due: "2026-12-24T00:00:00.000Z",
    deadline: { year: 2026, month: 12, day: 31 },
  });
  const list = w.tasks.addList("List");
  await w.once();

  w.marfa.edit(w.row(task).id, {
    title: " New ",
    body: "two\r\n lines",
    due_at: "2027-01-02",
    deadline: "2027-01-03",
    status: "completed",
    completed_at: "2026-09-24T10:00:00.000Z",
  });
  w.marfa.edit(w.row(cleared).id, {
    body: null,
    due_at: null,
    precision: null,
    deadline: null,
  });
  w.marfa.edit(w.row(list).id, { title: "Renamed" });
  await w.once();
  expect(task).toMatchObject({
    title: " New ",
    notes: "two\r\n lines",
    due: "2027-01-02T00:00:00.000Z",
    deadline: { year: 2027, month: 1, day: 3 },
    status: "completed",
    completed: "2026-09-24T10:00:00.000Z",
  });
  expect([cleared.notes, cleared.due, cleared.deadline]).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
  expect(list.title).toBe("Renamed");

  w.marfa.edit(w.row(task).id, { status: "not_started", completed_at: null });
  await w.once();
  expect([task.status, task.completed]).toEqual(["needsAction", undefined]);
  const sent = writes().length;
  expect(await w.settled()).toBe(1);
  expect(writes()).toHaveLength(sent);
  expect(w.harness.problems()).toEqual({});
});

test("words for a status that Google doesn't have stay in Marfa, with the connector's state lost too", async () => {
  const doing = w.tasks.add("Doing");
  const dropped = w.tasks.add("Dropped");
  await w.once();
  w.marfa.edit(w.row(doing).id, { status: "in_progress" });
  w.marfa.edit(w.row(dropped).id, { status: "canceled" });
  const words = (): unknown[] =>
    [doing, dropped].map((one) => w.row(one).properties["status"]);
  await w.once();
  expect([doing.status, dropped.status]).toEqual(["needsAction", "completed"]);
  expect(words()).toEqual(["in_progress", "canceled"]);

  w.tasks.edit(doing, { title: "Still doing" });
  await w.settled();
  w.marfa.states.clear();
  w.marfa.agreements.clear();
  await w.settled();
  expect(words()).toEqual(["in_progress", "canceled"]);
  expect(w.row(doing).properties["title"]).toBe("Still doing");

  w.tasks.tick(doing);
  w.tasks.edit(dropped, { status: "needsAction", completed: undefined });
  await w.settled();
  expect(words()).toEqual(["completed", "not_started"]);
});

test("a task moves between lists and under another task, with what is under it", async () => {
  const { tasks } = w;
  const other = tasks.addList("Other");
  const parent = tasks.add("Parent", { list: other.id });
  const moved = tasks.add("Moved");
  const child = tasks.add("Child", { parent: moved.id });
  const hidden = tasks.add("Hidden", { parent: moved.id });
  tasks.tick(hidden);
  const alone = tasks.add("Alone", { parent: moved.id });
  const nested = tasks.add("Nested");
  await w.once();

  // Moved to the other list, out from under its parent, and under one there.
  w.apart(w.row(moved), w.row(tasks.home));
  w.into(w.row(moved), w.row(other));
  w.apart(w.row(moved), w.row(alone));
  w.under(w.row(nested), w.row(parent));
  await w.settled();

  expect([moved.list, child.list, hidden.list]).toEqual([
    other.id,
    other.id,
    tasks.home.id,
  ]);
  expect([alone.parent, alone.list]).toEqual([undefined, tasks.home.id]);
  expect([nested.parent, nested.list]).toEqual([parent.id, other.id]);
  expect(w.placeOf(w.row(moved)).lists).toEqual(["Other"]);
  expect(w.placeOf(w.row(child))).toEqual({
    lists: ["Other"],
    parents: ["Moved"],
  });
  expect(w.placeOf(w.row(hidden)).lists).toEqual(["My Tasks"]);
  expect(w.placeOf(w.row(nested))).toEqual({
    lists: ["Other"],
    parents: ["Parent"],
  });
  expect(w.harness.problems()).toEqual({});
});

test.each([
  ["the parent first", ["Parent", "Child"]],
  ["the subtask first", ["Child", "Parent"]],
])(
  "a task and its subtask moved to one list together stay together, %s",
  async (_, order) => {
    const other = w.tasks.addList("Other");
    const parent = w.tasks.add("Parent");
    const child = w.tasks.add("Child", { parent: parent.id });
    await w.once();
    for (const title of order) {
      const row = w.row(title === "Parent" ? parent : child);
      w.apart(row, w.row(w.tasks.home));
      w.into(row, w.row(other));
    }
    await w.settled();
    expect([parent.list, child.list, child.parent]).toEqual([
      other.id,
      other.id,
      parent.id,
    ]);
    expect(w.placeOf(w.row(child))).toEqual({
      lists: ["Other"],
      parents: ["Parent"],
    });
  },
);

test("a place Google refuses is taken back with a condition, and the rest of the edit lands", async () => {
  const daily = w.tasks.add("Daily", { repeats: true });
  const task = w.tasks.add("Task");
  const other = w.tasks.addList("Other");
  await w.once();
  w.marfa.edit(w.row(task).id, { title: "Edited" });
  w.under(w.row(task), w.row(daily));
  w.into(w.row(daily), w.row(other));
  await w.once();
  expect([task.title, task.parent]).toEqual(["Edited", undefined]);
  expect(w.placeOf(w.row(task)).parents).toEqual([]);
  expect(w.problems).toContain("recurrent tasks cannot have subtasks");
  // One list in Google, so the one it was added to is the one it is in.
  expect(daily.list).toBe(other.id);
  await w.settled();
  expect(w.placeOf(w.row(daily)).lists).toEqual(["Other"]);
  expect(w.harness.problems()).toEqual({});
});

test("a deadline on a task that repeats is refused, and the rest of the edit lands", async () => {
  const daily = w.tasks.add("Daily", { repeats: true });
  await w.once();
  w.marfa.edit(w.row(daily).id, { title: "Edited", deadline: "2027-01-03" });
  await w.settled();
  expect([daily.title, daily.deadline]).toEqual(["Edited", undefined]);
  expect(w.problems).toContain("doesn't take the deadline");
});

test("edits on both sides meet: each field its own, and one field by the later change", async () => {
  const { tasks, marfa } = w;
  const fields = tasks.add("Fields", { notes: "Old" });
  const mine = tasks.add("Mine");
  const theirs = tasks.add("Theirs");
  await w.once();
  tasks.edit(fields, { notes: "Google" });
  marfa.edit(w.row(fields).id, { title: "Marfa" });
  tasks.edit(mine, { title: "Google" });
  marfa.edit(w.row(theirs).id, { title: "Marfa" });
  w.later();
  marfa.edit(w.row(mine).id, { title: "Marfa" });
  tasks.edit(theirs, { title: "Google" });
  await w.settled();
  expect([fields.title, fields.notes]).toEqual(["Marfa", "Google"]);
  expect([mine.title, theirs.title]).toEqual(["Marfa", "Google"]);
  for (const one of [fields, mine, theirs])
    expect(w.row(one).properties["title"]).toBe(one.title);
  expect(tasks.tasks.size).toBe(3);
});

test("a task changed in Google after the run read it is read again, not written over", async () => {
  const task = w.tasks.add("Task", { notes: "Old" });
  await w.once();
  w.marfa.edit(w.row(task).id, { title: "Marfa" });
  w.tasks.onCall = (call) => {
    if (!call.startsWith("PATCH")) return;
    w.tasks.onCall = undefined;
    w.tasks.edit(task, { notes: "Google" });
  };
  await w.once();
  expect([task.title, task.notes]).toEqual(["Task", "Google"]);
  await w.settled();
  expect([task.title, task.notes]).toEqual(["Marfa", "Google"]);
});

test("an edit to a task deleted in Google is not sent, and the task is archived", async () => {
  const task = w.tasks.add("Task");
  w.tasks.add("Kept");
  await w.once();
  w.marfa.edit(w.row(task).id, { title: "Edited" });
  w.tasks.remove(task);
  await w.settled();
  expect(writes()).toEqual([]);
  expect(w.row(task).state).toBe("archived");
});

test("a title and notes go up to Google's longest, and no longer", async () => {
  const fits = w.tasks.add("Fits");
  const long = w.tasks.add("Long", { notes: "Kept" });
  const list = w.tasks.addList("List");
  await w.once();
  // An emoji is two of the units Google counts.
  const longest = "\u{1F600}".repeat(512);
  w.marfa.edit(w.row(fits).id, { title: longest, body: "n".repeat(8_192) });
  w.marfa.edit(w.row(long).id, { title: `${longest}.` });
  w.marfa.edit(w.row(list).id, { title: `${longest}.` });
  await w.once();
  expect([fits.title, fits.notes?.length]).toEqual([longest, 8_192]);
  expect([long.title, list.title]).toEqual(["Long", "List"]);
  expect(w.problems).toContain("its title is 1025 characters");
  w.marfa.edit(w.row(long).id, {
    title: "Long",
    body: "n".repeat(8_193),
  });
  await w.once();
  expect(long.notes).toBe("Kept");
  expect(w.problems).toContain("its body is 8193 characters");
});

test("read only, nothing made, changed or binned in Marfa reaches Google", async () => {
  const settings = { google_tasks_read_only: true };
  const task = w.tasks.add("Task");
  const binned = w.tasks.add("Binned");
  await w.once(settings);
  w.marfa.edit(w.row(task).id, { title: "Edited" });
  w.marfa.trash(w.row(binned).id);
  w.make("Made");
  await w.once(settings);
  expect(writes()).toEqual([]);
  // The witness: the same changes go from when it is off.
  await w.once();
  w.marfa.edit(w.row(task).id, { title: "Edited again" });
  w.make("Made later");
  await w.settled();
  expect(task.title).toBe("Edited again");
  expect(w.inGoogle("Made later")).toHaveLength(1);
});
