import type { TypeDefinition } from "@withmarfa/connector";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { StubTask } from "../../../scripts/proof/google-tasks-stub.js";
import { listType, taskFields } from "../src/config.js";
import taskDefinition from "../src/google.tasks.task.json" with { type: "json" };
import { World } from "./world.js";
import type { Row } from "../../../kit/test/scripted-server.js";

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

describe.each([
  ["in_progress", "completed", "needsAction", "completed"],
  ["canceled", "needsAction", "completed", "not_started"],
] as const)("%s set in Marfa, its answer lost", (word, was, is, after) => {
  let task: StubTask;
  beforeEach(async () => {
    task = w.tasks.add("Task", { status: was });
    await w.once();
    w.marfa.edit(w.row(task).id, { status: word, completed_at: null });
    w.tasks.arm(/^PATCH /, { kind: "lost" });
    await w.once();
    expect(task.status).toBe(is);
  });
  const status = () => w.row(task).properties["status"];

  test("stays", async () => {
    w.tasks.edit(task, { title: "Edited" });
    await w.settled();
    expect(status()).toBe(word);
    expect(w.row(task).properties["title"]).toBe("Edited");
    expect(w.marfa.rows).toHaveLength(2);
    expect(w.harness.problems()).toEqual({});
  });

  test("goes back on both sides where a person takes it back", async () => {
    w.later();
    w.marfa.edit(w.row(task).id, {
      status: after === "completed" ? "completed" : "not_started",
    });
    await w.settled();
    expect(status()).toBe(after);
    expect(task.status).toBe(was);
    expect(w.marfa.rows).toHaveLength(2);
    expect(w.harness.problems()).toEqual({});
  });

  test("gives way to the change a person then makes in Google", async () => {
    await w.once();
    w.tasks.edit(task, {
      status: was,
      completed: was === "completed" ? task.updated : undefined,
    });
    await w.settled();
    expect(status()).toBe(after);
    expect(task.status).toBe(was);
  });
});

describe.each(["", null])("notes emptied as %j, the answer lost", (emptied) => {
  let task: StubTask;
  beforeEach(async () => {
    task = w.tasks.add("Task", { notes: "Words" });
    await w.once();
    w.marfa.edit(w.row(task).id, { body: emptied });
    w.tasks.arm(/^PATCH /, { kind: "lost" });
    await w.once();
    expect(task.notes ?? "").toBe("");
  });

  test("stay empty, with no conflict", async () => {
    await w.settled();
    expect(w.row(task).properties["body"] ?? "").toBe("");
    expect(task.notes ?? "").toBe("");
    expect(w.harness.problems()).toEqual({});
  });

  test("are back on both sides where a person puts them back", async () => {
    w.later();
    w.marfa.edit(w.row(task).id, { body: "Words" });
    await w.settled();
    expect(w.row(task).properties["body"]).toBe("Words");
    expect(task.notes).toBe("Words");
    expect(w.harness.problems()).toEqual({});
  });
});

test("a run killed after four of six tasks were canceled leaves all six canceled, with no copy", async () => {
  const six = [1, 2, 3, 4, 5, 6].map((n) => w.tasks.add(`Task ${String(n)}`));
  await w.once();
  for (const one of six) w.marfa.edit(w.row(one).id, { status: "canceled" });
  w.later();
  let patched = 0;
  w.tasks.onCall = (call) => {
    if (call.startsWith("PATCH ") && (patched += 1) === 5)
      w.tasks.arm(/^PATCH /, { kind: "hung" });
  };
  expect(await w.killedAt(/^never$/)).toBe("killed");
  w.tasks.onCall = undefined;
  expect(six.filter((one) => one.status === "completed")).toHaveLength(4);
  await w.settled();
  expect(six.map((one) => w.row(one).properties["status"])).toEqual(
    six.map(() => "canceled"),
  );
  expect(six.every((one) => one.status === "completed")).toBe(true);
  expect(w.marfa.rows).toHaveLength(7);
  expect(w.harness.problems()).toEqual({});
});

describe("a task on a ticket", () => {
  beforeEach(() => {
    w.marfa.mapOntoTickets("task");
  });
  const set = async (task: StubTask, status: string): Promise<unknown> => {
    w.later();
    w.marfa.edit(w.row(task).id, { status });
    await w.once();
    return w.row(task).properties["status"];
  };

  test("reopens in Google when it's set to not_started, from the backlog too", async () => {
    const task = w.tasks.add("Done", { status: "completed" });
    await w.once();
    expect(await set(task, "backlog")).toBe("backlog");
    expect(task.status).toBe("completed");
    expect(await set(task, "not_started")).toBe("not_started");
    expect(task.status).toBe("needsAction");
  });

  test("stays in the backlog after it was canceled, until Google changes", async () => {
    const task = w.tasks.add("One");
    await w.once();
    expect(await set(task, "canceled")).toBe("canceled");
    await w.once();
    expect(await set(task, "backlog")).toBe("backlog");
    await w.settled();
    expect(w.row(task).properties["status"]).toBe("backlog");
    expect(task.status).toBe("completed");

    w.tasks.edit(task, { status: "needsAction", completed: undefined });
    await w.settled();
    expect(w.row(task).properties["status"]).toBe("not_started");
  });

  test("keeps the backlog where the agreement says that Google called it canceled", async () => {
    const task = w.tasks.add("One");
    await w.once();
    await set(task, "canceled");
    const { id } = w.row(task);
    const agreed = w.harness.agreement(id) as {
      vendor: Record<string, string>;
      marfa: Record<string, string>;
      paired: Record<string, unknown>;
    };
    agreed.vendor["status"] = agreed.marfa["status"] ?? "";
    agreed.paired["vendor"] = "canceled";
    w.later();
    w.marfa.edit(id, { status: "backlog" });
    w.tasks.edit(task, { title: "Edited" });
    await w.settled();
    expect(w.row(task).properties).toMatchObject({
      status: "backlog",
      title: "Edited",
    });
    expect(task.status).toBe("completed");
  });
});

const target = "common.ticket.task";

function ontoTickets(): void {
  w.marfa.types.set(target, {
    ...(taskDefinition as TypeDefinition),
    id: target,
    link_field: undefined,
    fields: {
      ...(taskDefinition as TypeDefinition).fields,
      status: {
        type: "status",
        status_values: [
          { value: "Open", group: "not_started" },
          { value: "Doing", group: "in_progress" },
          { value: "Review", group: "in_progress" },
          { value: "Done", group: "completed" },
        ],
      },
    },
  });
  w.marfa.mapping.version += 1;
  w.marfa.mapping.kinds["task"] = {
    enabled: true,
    target_type: target,
    tier: "feed",
    status_overrides: {},
    fields: Object.fromEntries(
      taskFields.map((field) => [field, { from: field }]),
    ),
  };
}

test("an owner's own word for a status stays through a change to something else", async () => {
  ontoTickets();
  const task = w.tasks.add("Task");
  await w.once();
  expect(w.row(task)).toMatchObject({
    type: target,
    properties: { status: "Open" },
  });
  w.marfa.edit(w.row(task).id, { status: "Review" });
  await w.settled();
  w.tasks.edit(task, { title: "Edited" });
  await w.settled();
  expect(w.row(task).properties).toMatchObject({
    title: "Edited",
    status: "Review",
  });
});

describe("a conflicted copy of a task mapped onto another type", () => {
  const copies = (): Row[] =>
    w.marfa.rows.filter((row) =>
      w.marfa.tags.get(row.id)?.includes("conflicted-copy"),
    );

  test("sends Google neither its text nor its trip to the bin", async () => {
    ontoTickets();
    const task = w.tasks.add("Task", { notes: "First" });
    await w.settled();
    // One is made for the edit that lost to Google, and one by Marfa.
    w.marfa.edit(w.row(task).id, { body: "Lost to Google" });
    w.later();
    w.tasks.edit(task, { notes: "Google's" });
    await w.settled();
    w.marfa.conflictedCopy(w.row(task).id, { body: "Lost in Marfa" });
    await w.settled();

    const lost = ["Lost to Google", "Lost in Marfa"];
    expect(copies().map((row) => row.properties["body"])).toEqual(lost);
    expect(task.notes).toBe("Google's");
    for (const { id } of copies()) w.marfa.trash(id);
    await w.settled();
    for (const { id } of copies()) w.marfa.purgeById(id);
    await w.settled();
    expect(writes()).toEqual([]);
    expect(task).toMatchObject({ deleted: false, notes: "Google's" });
  });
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

test("a task that both sides moved goes to the later one's list, and one taken out of its list stays, each with a condition", async () => {
  const { tasks } = w;
  const [here, there] = [tasks.addList("Here"), tasks.addList("There")];
  const [both, out] = [tasks.add("Both"), tasks.add("Out")];
  await w.once();
  w.apart(w.row(both), w.row(tasks.home));
  w.into(w.row(both), w.row(here));
  w.later();
  tasks.move(both, { list: there });
  w.apart(w.row(out), w.row(tasks.home));
  await w.once();
  expect(w.harness.problems()).toEqual({
    [`move-lost:${w.row(both).id}`]: expect.stringContaining(
      w.row(here).id,
    ) as string,
    [`one-place:${w.row(out).id}:in-collection`]: expect.stringContaining(
      w.row(tasks.home).id,
    ) as string,
  });
  await w.settled();
  expect([both.list, out.list]).toEqual([there.id, tasks.home.id]);
  expect(w.placeOf(w.row(both)).lists).toEqual(["There"]);
  expect(w.placeOf(w.row(out)).lists).toEqual(["My Tasks"]);
  expect(w.harness.problems()).toEqual({});
});

test("a task that both sides put under a parent stays under Marfa's, though it was edited later in Google", async () => {
  const { tasks } = w;
  const [theirs, mine] = [tasks.add("Theirs"), tasks.add("Mine")];
  const task = tasks.add("Task");
  await w.once();
  tasks.move(task, { parent: theirs });
  w.later();
  w.under(w.row(task), w.row(mine));
  w.later();
  tasks.edit(task, { title: "Edited" });
  await w.once();
  expect(w.harness.problems()).toEqual({
    [`move-kept:${w.row(task).id}`]: expect.stringContaining(
      w.row(theirs).id,
    ) as string,
  });
  await w.settled();
  expect([task.parent, task.title]).toEqual([mine.id, "Edited"]);
  expect(w.placeOf(w.row(task)).parents).toEqual(["Mine"]);
  expect(w.harness.problems()).toEqual({});
});

test("a task whose move got no answer goes back where the person moved it back since", async () => {
  const { tasks } = w;
  const other = tasks.addList("Other");
  const parent = tasks.add("Parent");
  const moved = tasks.add("Moved");
  const nested = tasks.add("Nested");
  await w.once();
  w.apart(w.row(moved), w.row(tasks.home));
  w.into(w.row(moved), w.row(other));
  w.under(w.row(nested), w.row(parent));
  tasks.arm(/\/move$/, { kind: "lost" }, 2);
  await w.once();
  expect([moved.list, nested.parent]).toEqual([other.id, parent.id]);

  w.apart(w.row(moved), w.row(other));
  w.into(w.row(moved), w.row(tasks.home));
  w.apart(w.row(parent), w.row(nested));
  await w.settled();
  await w.settled();
  expect([moved.list, nested.parent]).toEqual([tasks.home.id, undefined]);
  expect(w.placeOf(w.row(nested)).parents).toEqual([]);
});

test("lists mapped onto a collection keep their tasks, made and moved on either side", async () => {
  w.marfa.mapping.version = 1;
  w.marfa.mapping.kinds["list"] = {
    enabled: true,
    target_type: "core.collection",
    tier: "feed",
  };
  w.marfa.saveMapping();
  const other = w.tasks.addList("Other");
  const task = w.tasks.add("One");
  await w.once();
  expect(w.harness.problems()).toEqual({});
  expect(w.placeOf(w.row(task)).lists).toEqual(["My Tasks"]);

  const made = w.make("By hand");
  w.into(made, w.row(other));
  w.apart(w.row(task), w.row(w.tasks.home));
  w.into(w.row(task), w.row(other));
  await w.settled();

  expect(w.inGoogle("By hand").map((one) => one.list)).toEqual([other.id]);
  expect(task.list).toBe(other.id);
  expect(w.placeOf(made).lists).toEqual(["Other"]);
  expect(w.placeOf(w.row(task)).lists).toEqual(["Other"]);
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

test.each([
  ["put under one ticked in Google's app", "One"],
  ["ticked in Google's app and put under another", "Two"],
])(
  "a task %s is put back, and the rest of its edit lands",
  async (_, hidden) => {
    const parent = w.tasks.add("One");
    const task = w.tasks.add("Two");
    w.tasks.tick(hidden === "One" ? parent : task);
    await w.once();
    w.marfa.edit(w.row(task).id, { title: "Edited" });
    w.under(w.row(task), w.row(parent));
    await w.once();
    expect([task.title, task.parent]).toEqual(["Edited", undefined]);
    expect(w.placeOf(w.row(task)).parents).toEqual([]);
    expect(w.problems).toContain("stays where it is in Google Tasks");
    await w.settled();
    expect(w.row(task).state).toBe("active");
    expect(w.harness.problems()).toEqual({});
  },
);

test("a hidden subtask put in the list its parent moved to goes there by itself", async () => {
  const other = w.tasks.addList("Other");
  const parent = w.tasks.add("Parent");
  const child = w.tasks.add("Child", { parent: parent.id });
  w.tasks.tick(child);
  w.tasks.move(parent, { list: other });
  await w.once();
  w.apart(w.row(child), w.row(w.tasks.home));
  w.into(w.row(child), w.row(other));
  await w.settled();
  expect([child.list, child.deleted]).toEqual([other.id, false]);
  expect(w.placeOf(w.row(child)).lists).toEqual(["Other"]);
});

test.each(["parent", "task"] as const)(
  "a %s deleted in Google as the task is put under it is archived, and the other one stays",
  async (which) => {
    const both = { parent: w.tasks.add("Parent"), task: w.tasks.add("Task") };
    w.tasks.add("Kept");
    await w.once();
    w.under(w.row(both.task), w.row(both.parent));
    w.tasks.onCall = (call) => {
      if (!call.includes("/move?")) return;
      w.tasks.onCall = undefined;
      if (which === "parent") w.tasks.remove(both.parent);
      else w.tasks.tasks.delete(both.task.id);
    };
    await w.once();
    expect(w.tasks.onCall).toBeUndefined();
    expect(w.row(both.task).state).toBe("active");
    w.later();
    await w.settled();
    const left = which === "parent" ? "task" : "parent";
    expect(w.row(both[which]).state).toBe("archived");
    expect(w.row(both[left]).state).toBe("active");
    expect(both[left].deleted).toBe(false);
    expect(w.placeOf(w.row(both.task)).parents).toEqual(
      which === "parent" ? [] : ["Parent"],
    );
    expect(w.harness.problems()).toEqual({});
  },
);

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

test("a task edited in Google while the run is on its way to it is not written over", async () => {
  const task = w.tasks.add("Task");
  // Read too long ago for the run to read it again by itself.
  w.later();
  w.tasks.add("Newer");
  await w.once();
  w.marfa.edit(w.row(task).id, { title: "Marfa" });
  w.tasks.onCall = (call) => {
    if (call !== `GET /tasks/v1/lists/${task.list}/tasks/${task.id}`) return;
    w.tasks.onCall = undefined;
    w.harness.clock.advance(60_000);
    w.tasks.edit(task, { title: "Google" });
  };
  await w.settled();
  expect(w.tasks.onCall).toBeUndefined();
  expect(task.title).toBe("Google");
  expect(w.row(task).properties["title"]).toBe("Google");
});

test("a subtask edited in Google while its parent is completed is not written over", async () => {
  const parent = w.tasks.add("Parent");
  const child = w.tasks.add("Child", { parent: parent.id });
  await w.once();
  w.marfa.edit(w.row(parent).id, { status: "completed" });
  w.marfa.edit(w.row(child).id, { title: "Marfa" });
  w.later();
  w.tasks.onCall = (call) => {
    if (!call.startsWith("PATCH")) return;
    w.tasks.onCall = undefined;
    w.tasks.edit(child, { title: "Google" });
  };
  await w.settled();
  expect(w.tasks.onCall).toBeUndefined();
  expect(parent.status).toBe("completed");
  expect(child).toMatchObject({ title: "Google", status: "completed" });
  expect(w.row(child).properties["title"]).toBe("Google");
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

const mapOnto = (...fields: string[]): void => {
  w.marfa.mapping.version = 1;
  w.marfa.mapping.kinds["task"] = {
    enabled: true,
    target_type: "core.task",
    tier: "feed",
    fields: Object.fromEntries(fields.map((one) => [one, { from: one }])),
  };
  w.marfa.saveMapping();
};

test("a completion time edited with the status left out keeps the task as completed as it was", async () => {
  mapOnto("title", "completed_at");
  const done = w.tasks.add("Done", { status: "completed" });
  const open = w.tasks.add("Open");
  await w.once();
  for (const task of [done, open])
    w.marfa.edit(w.row(task).id, { completed_at: "2026-09-20T10:00:00.000Z" });
  await w.once();
  expect(done).toMatchObject({
    status: "completed",
    completed: "2026-09-20T10:00:00.000Z",
  });
  expect(open.status).toBe("needsAction");
  w.marfa.edit(w.row(done).id, { completed_at: null });
  await w.once();
  expect(done.status).toBe("completed");
});

test("a change of status completes and reopens a task with the completion time left out", async () => {
  mapOnto("title", "status");
  const task = w.tasks.add("Task");
  await w.once();
  w.marfa.edit(w.row(task).id, { status: "completed" });
  await w.once();
  expect(task.status).toBe("completed");
  w.marfa.edit(w.row(task).id, { status: "not_started" });
  await w.once();
  expect(task.status).toBe("needsAction");
});

test("a time zone set with the date left out keeps the date in Google", async () => {
  mapOnto("title", "timezone");
  const task = w.tasks.add("Task", { due: "2026-12-24T00:00:00.000Z" });
  await w.once();
  w.marfa.edit(w.row(task).id, { title: "New", timezone: "Europe/Paris" });
  await w.once();
  expect(task).toMatchObject({ title: "New", due: "2026-12-24T00:00:00.000Z" });
});

test("a task completed after its completion time was set completes at that time", async () => {
  const task = w.tasks.add("Task");
  await w.once();
  const completed_at = "2026-09-20T10:00:00.000Z";
  w.marfa.edit(w.row(task).id, { completed_at });
  await w.once();
  expect(task.status).toBe("needsAction");
  w.marfa.edit(w.row(task).id, { status: "completed" });
  await w.once();
  expect(task).toMatchObject({ status: "completed", completed: completed_at });
  await w.settled();
  expect(w.row(task).properties["completed_at"]).toBe(completed_at);
});

test.each([
  ["alone", {}],
  ["beside an edit", { title: "New" }],
])(
  "what a person clears %s after Google was down is not sent where Google filled it meanwhile, and is back once Google next sends the task",
  async (_how, also) => {
    const task = w.tasks.add("Task");
    await w.once();
    w.tasks.edit(task, { notes: "Google", due: "2026-12-24T00:00:00.000Z" });
    w.later();
    w.marfa.edit(w.row(task).id, {
      body: "Marfa",
      due_at: "2026-12-30",
      precision: "day",
    });
    w.tasks.arm(/^PATCH /, { kind: "down" }, 20);
    await w.once();
    w.tasks.disarm();
    expect([task.notes, w.row(task).properties["body"]]).toEqual([
      "Google",
      "Marfa",
    ]);
    const cleared = { body: null, due_at: null, precision: null };
    w.marfa.edit(w.row(task).id, { ...also, ...cleared });
    await w.settled();
    expect(task).toMatchObject({
      title: "Task",
      ...also,
      notes: "Google",
      due: "2026-12-24T00:00:00.000Z",
    });
    w.tasks.edit(task, { title: "Later" });
    await w.settled();
    expect(w.row(task).properties).toMatchObject({
      body: "Google",
      due_at: "2026-12-24",
    });
  },
);

test.each([false, true])(
  "keeps Google's later title of a list, and sends one Google didn't change, where a create got no answer: %s",
  async (lost) => {
    const list = w.tasks.addList("First");
    const other = w.tasks.addList("Second");
    await w.once();
    w.marfa.edit(w.row(list).id, { title: "From Marfa" });
    w.marfa.edit(w.row(other).id, { title: "From Marfa too" });
    w.later();
    w.tasks.renameList(list, "From Google, later");
    if (lost) {
      w.make("Made in Marfa", {}, listType);
      w.tasks.arm(/^POST .*\/lists$/, { kind: "lost" });
    }
    await w.once();
    const titles = ["From Google, later", "From Marfa too"];
    expect([list.title, other.title]).toEqual(titles);
    expect([list, other].map((one) => w.row(one).properties["title"])).toEqual(
      titles,
    );
    await w.settled();
  },
);

test("an edit that Google took without an answer stays undone after a run that can't find its list", async () => {
  const list = w.tasks.addList("Work");
  const task = w.tasks.add("First", { list: list.id });
  await w.once();
  const { id } = w.row(task);
  w.later(1000);
  w.marfa.edit(id, { title: "Second" });
  w.tasks.arm(/^PATCH /, { kind: "lost" }, 100);
  await w.once();
  w.tasks.disarm();
  expect(task.title).toBe("Second");
  w.later(1000);
  w.marfa.edit(id, { title: "First" });
  let missed = 0;
  w.tasks.onCall = (call) => {
    if (!call.startsWith(`GET /tasks/v1/lists/${list.id}/tasks`)) return;
    missed += 1;
    w.tasks.lists.delete(list.id);
    queueMicrotask(() => w.tasks.lists.set(list.id, list));
  };
  await w.once();
  w.tasks.onCall = undefined;
  expect(missed).toBeGreaterThan(0);
  await w.once();
  await w.settled();
  expect([task.title, w.row(task).properties["title"]]).toEqual([
    "First",
    "First",
  ]);
});

test("keeps a title that Google gave a list between the read and the write", async () => {
  const list = w.tasks.addList("First");
  await w.once();
  w.marfa.edit(w.row(list).id, { title: "From Marfa" });
  w.later();
  w.tasks.onCall = (call) => {
    // Only a write asks for one list.
    if (!call.startsWith("GET ") || !call.endsWith(`/lists/${list.id}`)) return;
    w.tasks.onCall = undefined;
    w.tasks.renameList(list, "From Google, later");
  };
  await w.once();
  expect(w.tasks.onCall).toBeUndefined();
  expect(list.title).toBe("From Google, later");
  expect(w.row(list).properties["title"]).toBe("From Google, later");
  await w.settled();
});
