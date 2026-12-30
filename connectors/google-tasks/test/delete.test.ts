import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type {
  StubList,
  StubTask,
} from "../../../scripts/proof/google-tasks-stub.js";
import { World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
});
afterEach(() => w.close());

const state = (one: StubTask | StubList): string => w.row(one).state;

test("a task binned in Marfa is deleted in Google with its subtasks, and restored as the same tasks", async () => {
  const { tasks } = w;
  const parent = tasks.add("Parent");
  const child = tasks.add("Child", { parent: parent.id });
  const grandchild = tasks.add("Grandchild", { parent: child.id });
  const hidden = tasks.add("Hidden", { parent: parent.id });
  tasks.tick(hidden);
  const all = [parent, child, grandchild, hidden];
  await w.once();
  w.marfa.trash(w.row(parent).id);
  await w.settled();
  expect(all.map((one) => one.deleted)).toEqual([true, true, true, true]);
  expect(all.map(state)).toEqual(all.map(() => "trashed"));

  w.marfa.restore(w.row(parent).id);
  await w.settled();
  expect(all.map((one) => one.deleted)).toEqual([false, false, false, false]);
  expect([child.parent, grandchild.parent]).toEqual([parent.id, child.id]);
  expect(all.map(state)).toEqual(all.map(() => "active"));
  expect(w.placeOf(w.row(grandchild)).parents).toEqual(["Child"]);
  expect(tasks.tasks.size).toBe(4);
  expect(w.harness.problems()).toEqual({});
});

test("an edit that a trash overtook waits with nothing said", async () => {
  const task = w.tasks.add("Task");
  await w.once();
  w.marfa.edit(w.row(task).id, { title: "Mine" });
  w.marfa.trash(w.row(task).id);
  await w.settled();
  await w.once();
  expect([task.title, task.deleted]).toEqual(["Task", true]);
  expect(w.harness.problems()).toEqual({});
});

test("a task changed in Google while its trash was refused has that change once its row is restored", async () => {
  const task = w.tasks.add("Task");
  const other = w.tasks.addList("Other");
  await w.once();
  const { id } = w.row(task);
  w.later(60_000);
  w.marfa.trash(id);
  w.tasks.arm(/^DELETE /, { kind: "invalid" });
  await w.once();
  expect(w.problems).toContain("change-refused");
  w.later(60_000);
  w.tasks.edit(task, { title: "Theirs" });
  w.tasks.move(task, { list: other });
  await w.once();
  // Longer ago than a run reads again.
  w.later(3_600_000);
  w.tasks.add("Later");
  await w.once();
  w.marfa.restore(id);
  await w.once();
  const row = w.marfa.byId(id);
  expect([row.state, row.properties["title"]]).toEqual(["active", "Theirs"]);
  expect(w.placeOf(row).lists).toEqual(["Other"]);
  expect([task.title, task.deleted]).toEqual(["Theirs", false]);
  expect(w.harness.problems()).toEqual({});
});

test("a done subtask whose trash was refused comes back under no task that Google deleted meanwhile", async () => {
  const parent = w.tasks.add("Parent");
  const child = w.tasks.add("Child", { parent: parent.id });
  w.tasks.tick(child);
  await w.once();
  const { id } = w.row(child);
  w.marfa.trash(id);
  w.tasks.arm(/^DELETE /, { kind: "invalid" });
  await w.once();
  w.tasks.remove(parent);
  w.tasks.edit(child, { title: "Theirs" });
  await w.once();
  expect([child.parent, child.deleted]).toEqual([parent.id, false]);
  w.marfa.restore(id);
  await w.once();
  expect(w.placeOf(w.marfa.byId(id)).parents).toEqual([]);
});

test("a subtask not in the bin is taken out from under a task that is deleted", async () => {
  const parent = w.tasks.add("Parent");
  await w.once();
  w.marfa.trash(w.row(parent).id);
  const added = w.tasks.add("Added", { parent: parent.id });
  await w.settled();
  expect([parent.deleted, added.deleted]).toEqual([true, false]);
  expect(state(added)).toBe("active");
  expect(w.placeOf(w.row(added)).parents).toEqual([]);
});

test("a subtask the feed window took is taken out from under a task that is deleted", async () => {
  const parent = w.tasks.add("Parent");
  const [expired, purged, binned] = ["Expired", "Purged", "Binned"].map(
    (title) => w.tasks.add(title, { parent: parent.id }),
  ) as [StubTask, StubTask, StubTask];
  await w.once();
  w.marfa.trash(w.row(expired).id, null);
  w.marfa.trash(w.row(purged).id, null);
  await w.once();
  w.marfa.trash(w.row(parent).id);
  w.marfa.purgeById(w.row(purged).id);
  await w.settled();
  expect([parent, binned].map((one) => one.deleted)).toEqual([true, true]);
  for (const one of [expired, purged])
    expect([one.deleted, one.parent]).toEqual([false, undefined]);
  expect(state(expired)).toBe("trashed");
  expect(Object.keys(w.harness.problems())).toEqual(["remembered"]);
});

test.each(["binned", "purged"] as const)(
  "a subtask purged with a %s task and edited in Google since is taken out from under it, and comes back",
  async (parentIs) => {
    const parent = w.tasks.add("Parent");
    const [edited, other] = ["Edited", "Other"].map((title) =>
      w.tasks.add(title, { parent: parent.id }),
    ) as [StubTask, StubTask];
    await w.once();
    const above = w.row(parent).id;
    w.later();
    w.marfa.trash(above);
    for (const one of [edited, other]) {
      w.marfa.cascadeTrash(w.row(one).id, above);
      w.marfa.purgeById(w.row(one).id);
    }
    if (parentIs === "purged") w.marfa.purgeById(above);
    w.later();
    w.tasks.edit(edited, { notes: "Since" });
    await w.settled();
    expect([parent.deleted, other.deleted]).toEqual([true, true]);
    expect([edited.deleted, edited.parent]).toEqual([false, undefined]);
    expect(state(edited)).toBe("active");
  },
);

test.each([false, true])(
  "a task purged in Marfa and edited in Google before a run stays, comes back, and a condition names it (under a task that is deleted: %s)",
  async (under) => {
    const parent = w.tasks.add("Parent");
    const edited = w.tasks.add("Edited", {
      ...(under && { parent: parent.id }),
    });
    const other = w.tasks.add("Other");
    await w.once();
    const before = w.row(edited).id;
    w.later();
    for (const one of under ? [edited, other, parent] : [edited, other]) {
      const { id } = w.row(one);
      w.marfa.trash(id);
      w.marfa.purgeById(id);
    }
    w.later();
    w.tasks.edit(edited, { notes: "Since" });
    await w.once();
    expect([edited, other, parent].map((one) => one.deleted)).toEqual([
      false,
      true,
      under,
    ]);
    const { id } = w.row(edited);
    expect(id).not.toBe(before);
    expect(w.harness.problems()["purges-let-go:returned"]).toContain(id);
    await w.settled();
    expect(edited.deleted).toBe(false);
  },
);

test("a purged subtask goes though the one above it was edited in Google and stays, which a condition names", async () => {
  const parent = w.tasks.add("Parent");
  const edited = w.tasks.add("Edited", { parent: parent.id });
  const below = w.tasks.add("Below", { parent: edited.id });
  const lowest = w.tasks.add("Lowest", { parent: below.id });
  await w.once();
  const above = w.row(parent).id;
  w.later();
  w.marfa.trash(above);
  for (const one of [edited, below, lowest]) {
    w.marfa.cascadeTrash(w.row(one).id, above);
    w.marfa.purgeById(w.row(one).id);
  }
  w.later();
  w.tasks.edit(edited, { notes: "Since" });
  await w.once();
  expect(w.problems).toContain('Google Tasks keeps \\"Edited\\"');
  await w.settled();
  expect([parent, edited, below, lowest].map((one) => one.deleted)).toEqual([
    true,
    false,
    true,
    true,
  ]);
  expect(state(edited)).toBe("active");
});

describe("a parent whose delete Google has not taken", () => {
  let parent: StubTask;
  let child: StubTask;
  let grandchild: StubTask;
  let on: RegExp;
  beforeEach(async () => {
    parent = w.tasks.add("Parent");
    child = w.tasks.add("Child", { parent: parent.id });
    grandchild = w.tasks.add("Grandchild", { parent: child.id });
    on = new RegExp(`^DELETE .*/tasks/${parent.id}$`);
    await w.once();
    w.marfa.trash(w.row(parent).id);
  });
  const purge = (...tasks: StubTask[]): void => {
    for (const one of tasks) w.marfa.purgeById(w.row(one).id);
  };
  const editSince = (...tasks: StubTask[]): void => {
    w.later();
    for (const one of tasks) w.tasks.edit(one, { notes: "Since" });
  };
  const refusedOnce = async (): Promise<void> => {
    w.tasks.arm(on, { kind: "down" });
    await w.once();
    expect(parent.deleted).toBe(false);
  };
  const gone = async (): Promise<void> => {
    w.later();
    await w.settled();
    for (const one of [parent, child, grandchild])
      expect([one.title, one.deleted]).toEqual([one.title, true]);
    for (const one of [child, grandchild]) expect(w.rowsOf(one.id)).toEqual([]);
    expect(w.harness.problems()).toEqual({});
  };
  const childKept = async (): Promise<void> => {
    w.later();
    await w.settled();
    expect(parent.deleted).toBe(true);
    expect([child.deleted, child.parent]).toEqual([false, undefined]);
  };

  test.each(["down", "quota", "rate"] as const)(
    "takes its purged subtasks with it later, after %s",
    async (kind) => {
      purge(grandchild, child, parent);
      w.tasks.arm(on, { kind });
      await w.once();
      expect(parent.deleted).toBe(false);
      await gone();
    },
  );

  test("takes its purged subtasks with it after the process ended there", async () => {
    purge(grandchild, child, parent);
    expect(await w.killedAt(on)).toBe("killed");
    await gone();
  });

  test("takes subtasks purged between two tries with it", async () => {
    await refusedOnce();
    purge(grandchild, child);
    await refusedOnce();
    await gone();
  });

  test("takes subtasks purged between two tries with it, itself purged after another", async () => {
    await refusedOnce();
    purge(grandchild, child);
    await refusedOnce();
    purge(parent);
    await refusedOnce();
    await gone();
  });

  test("takes its purged subtasks with it where Google was down as lists were turned on", async () => {
    w.marfa.restore(w.row(parent).id);
    await w.once();
    w.marfa.mapping.version += 1;
    w.marfa.mapping.kinds["list"] = { enabled: false };
    await w.once();
    w.marfa.trash(w.row(parent).id);
    purge(grandchild, child, parent);
    w.marfa.mapping.version += 1;
    w.marfa.mapping.kinds["list"] = { enabled: true };
    w.tasks.arm(/^GET /, { kind: "down" });
    await w.once();
    expect(w.harness.lastRun().outcome).toBe("failed");
    await gone();
  });

  test("leaves a subtask restored alone that the feed window then took", async () => {
    await refusedOnce();
    w.marfa.restore(w.row(child).id);
    w.later();
    w.marfa.trash(w.row(child).id, null);
    purge(child);
    await childKept();
  });

  test("leaves a subtask restored alone and purged with the bin after its parent was", async () => {
    purge(parent);
    await refusedOnce();
    w.marfa.restore(w.row(child).id);
    w.later();
    w.marfa.trash(w.row(child).id, null);
    purge(child);
    await childKept();
  });

  test("leaves a subtask purged before its parent was restored and binned again", async () => {
    await refusedOnce();
    purge(child);
    editSince(child);
    await refusedOnce();
    w.marfa.restore(w.row(parent).id);
    w.later();
    w.marfa.trash(w.row(parent).id);
    await childKept();
    expect(state(child)).toBe("active");
  });

  test("leaves a purged subtask where the log no longer shows its purge, and it comes back", async () => {
    purge(grandchild, child, parent);
    editSince(child, grandchild);
    await refusedOnce();
    w.marfa.retired = w.marfa.head;
    await childKept();
    expect(state(child)).toBe("active");
    expect(w.harness.problems()).toEqual({});
  });
});

test("a subtask added just before its parent is deleted is not deleted with it", async () => {
  const first = w.tasks.add("First");
  const parent = w.tasks.add("Parent");
  await w.once();
  w.marfa.trash(w.row(first).id);
  w.marfa.trash(w.row(parent).id);
  let added: StubTask | undefined;
  w.tasks.onCall = (call) => {
    if (call.startsWith("DELETE"))
      added ??= w.tasks.add("Added", { parent: parent.id });
  };
  await w.once();
  expect(added?.deleted).toBe(false);
  await w.settled();
  if (added === undefined) throw new Error("not added");
  expect([first.deleted, parent.deleted, added.deleted]).toEqual([
    true,
    true,
    false,
  ]);
  expect(state(added)).toBe("active");
  expect(w.placeOf(w.row(added)).parents).toEqual([]);
  expect(w.harness.problems()).toEqual({});
});

test("subtasks restored with their parent take an edit in the next run", async () => {
  const parent = w.tasks.add("Parent");
  const children = ["One", "Two"].map((title) =>
    w.tasks.add(title, { parent: parent.id }),
  );
  await w.once();
  w.marfa.trash(w.row(parent).id);
  await w.settled();
  await w.running(async (wake) => {
    w.marfa.restore(w.row(parent).id);
    await wake(5_000);
    expect(children.map((one) => one.deleted)).toEqual([false, false]);
    for (const one of children)
      w.marfa.edit(w.row(one).id, { title: `${one.title} edited` });
    await wake(5_000);
    expect(children.map((one) => one.title)).toEqual([
      "One edited",
      "Two edited",
    ]);
    expect(w.harness.problems()).toEqual({});
  });
});

test("a subtask restored under a parent ticked in Google's app since comes back beside it", async () => {
  const parent = w.tasks.add("Parent");
  const child = w.tasks.add("Child", { parent: parent.id });
  await w.once();
  w.marfa.trash(w.row(child).id);
  await w.settled();
  w.tasks.tick(parent);
  await w.once();
  w.marfa.restore(w.row(child).id);
  await w.once();
  expect([child.deleted, child.parent]).toEqual([false, undefined]);
  expect(w.problems).toContain("stays where it is in Google Tasks");
  await w.settled();
  expect(state(child)).toBe("active");
  expect(w.placeOf(w.row(child)).parents).toEqual([]);
  expect(w.harness.problems()).toEqual({});
});

test("a task purged in Marfa is deleted in Google for good", async () => {
  const task = w.tasks.add("Task");
  await w.once();
  w.marfa.trash(w.row(task).id);
  w.marfa.purgeById(w.row(task).id);
  await w.settled();
  expect(task.deleted).toBe(true);
  expect(w.rowsOf(task.id)).toEqual([]);
});

test("a task whose row the feed window binned stays in Google", async () => {
  const core = w.marfa.types.get("core.task");
  if (core === undefined) throw new Error("no core.task");
  w.marfa.types.set("user.later", { ...core, id: "user.later" });
  w.marfa.mapping.version += 1;
  w.marfa.mapping.kinds["task"] = {
    enabled: true,
    target_type: "user.later",
    tier: "feed",
  };
  const task = w.tasks.add("Renew passport");
  await w.once();
  const row = w.marfa.rows.find(({ type }) => type === "user.later");
  if (row === undefined) throw new Error("no row");
  w.marfa.trash(row.id, null);
  await w.once();
  expect(task.deleted).toBe(false);
  w.marfa.purgeById(row.id);
  await w.once();
  expect(task.deleted).toBe(false);
});

test("a task assigned from a document is never deleted, and says why", async () => {
  const task = w.tasks.add("Given", { assigned: "DOCUMENT" });
  const list = w.tasks.addList("Holds one");
  w.tasks.add("Given too", { assigned: "SPACE", list: list.id });
  await w.once();
  w.marfa.trash(w.row(task).id);
  w.marfa.trash(w.row(list).id);
  await w.once();
  expect(task.deleted).toBe(false);
  expect(w.tasks.lists.has(list.id)).toBe(true);
  expect(w.problems).toContain("it was assigned to you");
  expect(w.problems).toContain("a task in it was assigned to you");
  expect(w.problems).not.toContain("google_tasks_confirm_deletes");
});

test("25 tasks binned at once wait for a confirmation", async () => {
  const tasks = Array.from({ length: 30 }, (_, at) =>
    w.tasks.add(`Task ${String(at)}`),
  );
  await w.once();
  for (const one of tasks.slice(0, 25)) w.marfa.trash(w.row(one).id);
  await w.once();
  await w.once();
  const deleted = (): number => tasks.filter((one) => one.deleted).length;
  expect(deleted()).toBe(0);
  const value = w.confirmation("google_tasks_confirm_deletes");
  await w.settled({ google_tasks_confirm_deletes: value });
  expect(deleted()).toBe(25);
});

test("a confirmation doesn't cover a batch in which a subtask was since deleted for good", async () => {
  const pairs = Array.from({ length: 13 }, (_, at) => {
    const parent = w.tasks.add(`Task ${String(at)}`);
    return {
      parent,
      child: w.tasks.add(`Under ${String(at)}`, { parent: parent.id }),
    };
  });
  await w.once();
  for (const { parent } of pairs) w.marfa.trash(w.row(parent).id);
  await w.once();
  const value = w.confirmation("google_tasks_confirm_deletes");
  const [first] = pairs as [(typeof pairs)[number]];
  w.marfa.purgeById(w.row(first.child).id);
  await w.once({ google_tasks_confirm_deletes: value });
  expect(w.confirmation("google_tasks_confirm_deletes")).not.toBe(value);
  expect(pairs.some(({ parent }) => parent.deleted)).toBe(false);
});

test("many deleted tasks are looked under together", async () => {
  const asked = async (count: number): Promise<number> => {
    const parents = Array.from({ length: count }, (_, at) => {
      const parent = w.tasks.add(`Task ${String(count)} ${String(at)}`);
      w.tasks.add(`Under ${String(count)} ${String(at)}`, {
        parent: parent.id,
      });
      return parent;
    });
    await w.once();
    for (const parent of parents) w.marfa.trash(w.row(parent).id);
    const before = w.marfa.requests.length;
    await w.once();
    const requests = w.marfa.requests.length - before;
    await w.once({
      google_tasks_confirm_deletes: w.confirmation(
        "google_tasks_confirm_deletes",
      ),
    });
    return requests;
  };
  const few = await asked(13);
  expect((await asked(40)) - few).toBeLessThan(13);
});

// 400 are more than the state keeps as whole rows.
test.each([25, 400])(
  "%i tasks purged with a subtask each are deleted once confirmed, less the subtask that expired since",
  async (count) => {
    const pairs = Array.from({ length: count }, (_, at) => {
      const parent = w.tasks.add(`Task ${String(at)}`);
      const child = w.tasks.add(`Under ${String(at)}`, { parent: parent.id });
      return { parent, child };
    });
    await w.once();
    const [first] = pairs as [(typeof pairs)[number]];
    for (const { parent, child } of pairs) {
      w.marfa.trash(w.row(parent).id);
      if (child !== first.child) w.marfa.purgeById(w.row(child).id);
      w.marfa.purgeById(w.row(parent).id);
    }
    await w.once();
    const held = w.confirmation("google_tasks_confirm_deletes");
    expect(held).toMatch(new RegExp(`^${String(count * 2)}:`));
    await w.once();
    expect(w.confirmation("google_tasks_confirm_deletes")).toBe(held);
    w.marfa.restore(w.row(first.child).id);
    w.later();
    w.marfa.trash(w.row(first.child).id, null);
    w.marfa.purgeById(w.row(first.child).id);
    await w.once();
    const value = w.confirmation("google_tasks_confirm_deletes");
    expect(value).toMatch(new RegExp(`^${String(count * 2 - 1)}:`));
    await w.settled({ google_tasks_confirm_deletes: value });
    expect(
      pairs
        .flatMap(({ parent, child }) => [parent, child])
        .filter((one) => !one.deleted),
    ).toEqual([first.child]);
    expect(first.child.parent).toBeUndefined();
  },
  // 800 deletes, each with a save of its own, can pass the default limit on a
  // busy runner.
  120_000,
);

test.each([15, 30])(
  "%i tasks that expire together stay in Google, and nothing waits for a confirmation",
  async (count) => {
    const tasks = Array.from({ length: count }, (_, at) =>
      w.tasks.add(`Task ${String(at)}`),
    );
    await w.once();
    const rows = tasks.map((one) => w.row(one).id);
    for (const id of rows) w.marfa.trash(id, null);
    await w.once();
    for (const id of rows) w.marfa.purgeById(id);
    await w.once();
    expect(tasks.filter((one) => one.deleted)).toEqual([]);
    expect(w.tasks.calls.filter((one) => !one.startsWith("GET"))).toEqual([]);
    expect(Object.keys(w.harness.problems())).toEqual(["remembered"]);
  },
);

describe("a list in the bin", () => {
  let work: StubList;
  let held: StubTask[];
  beforeEach(async () => {
    work = w.tasks.addList("Work");
    held = [
      w.tasks.add("One", { list: work.id }),
      w.tasks.add("Two", { list: work.id }),
    ];
    const [, two] = held;
    if (two !== undefined) w.tasks.tick(two);
    w.tasks.add("Elsewhere");
    await w.once();
  });
  const bin = (list = work): void => {
    w.marfa.trash(w.row(list).id);
  };
  const there = (list = work): boolean => w.tasks.lists.has(list.id);
  const settings = () => ({
    google_tasks_confirm_deletes: w.confirmation(
      "google_tasks_confirm_deletes",
    ),
  });

  test("waits for the owner, naming its tasks, and goes once confirmed", async () => {
    bin();
    await w.once();
    await w.once();
    expect(there()).toBe(true);
    expect(w.problems).toContain('the list \\"Work\\" and its 2 tasks');
    await w.settled(settings());
    expect(there()).toBe(false);
    expect(held.map(state)).toEqual(["archived", "archived"]);
    expect(state(work)).toBe("trashed");
    await w.once();
    expect(w.harness.problems()).toEqual({});
  });

  test("restored before it was confirmed, stays and asks nothing", async () => {
    bin();
    await w.once();
    w.marfa.restore(w.row(work).id);
    await w.settled();
    expect(there()).toBe(true);
    expect(w.tasks.lists.size).toBe(2);
    expect(w.harness.problems()).toEqual({});
  });

  test("renamed in Google before it was confirmed, has that name once restored", async () => {
    bin();
    await w.once();
    w.later(60_000);
    w.tasks.renameList(work, "Theirs");
    await w.once();
    w.later(60_000);
    w.marfa.restore(w.row(work).id);
    await w.once();
    expect(w.row(work).properties["title"]).toBe("Theirs");
  });

  test("purged before it was confirmed, stays in Google", async () => {
    bin();
    await w.once();
    const value = settings();
    w.marfa.purgeById(w.row(work).id);
    await w.once(value);
    expect(there()).toBe(true);
    expect(w.problems).toContain("purges-unconfirmed");
    await w.settled(value);
    expect(there()).toBe(true);
    expect(held.map(state)).toEqual(["active", "active"]);
  });

  test("renamed in Google just before the bin, which no run had read, has that name when it is made again", async () => {
    const one = w.tasks.addList("Old");
    await w.settled();
    const { id } = w.row(one);
    w.later(60_000);
    w.tasks.renameList(one, "Theirs");
    w.marfa.trash(id);
    await w.once();
    await w.settled(settings());
    expect(there(one)).toBe(false);
    w.marfa.restore(id);
    await w.settled();
    expect([...w.tasks.lists.values()].map(({ title }) => title)).toContain(
      "Theirs",
    );
    expect(w.marfa.byId(id).properties["title"]).toBe("Theirs");
  });

  test("restored after it was deleted, is made again, empty, and says so", async () => {
    bin();
    await w.once();
    await w.settled(settings());
    const row = w.row(work);
    w.marfa.transition(row.id, "active");
    await w.once();
    expect(w.problems).toContain("so it was made again, empty");
    await w.settled();
    const again = [...w.tasks.lists.values()].filter(
      (one) => one.title === "Work",
    );
    expect(again).toHaveLength(1);
    expect(w.row(again[0]).id).toBe(row.id);
    const [one] = held;
    if (one === undefined) throw new Error("no task");
    w.marfa.transition(w.row(one).id, "active");
    await w.settled();
    expect(w.inGoogle("One")).toHaveLength(1);
    expect(w.inGoogle("One")[0]?.list).toBe(again[0]?.id);
  });

  test("with 30 tasks, archives them without a second question", async () => {
    const more = Array.from({ length: 30 }, (_, at) =>
      w.tasks.add(`Task ${String(at)}`, { list: work.id }),
    );
    await w.once();
    bin();
    await w.once();
    await w.settled(settings());
    expect(new Set(more.map(state))).toEqual(new Set(["archived"]));
    expect(w.problems).not.toContain("google_tasks_confirm_archives");
  });

  test.each(["run", "look"] as const)(
    "its delete failed and it restored, asks before its 30 tasks go once Google deletes it, after a %s",
    async (how) => {
      const more = Array.from({ length: 30 }, (_, at) =>
        w.tasks.add(`Task ${String(at)}`, { list: work.id }),
      );
      await w.once();
      bin();
      await w.once();
      w.tasks.arm(/^DELETE .*\/lists\/\w+$/, { kind: "down" });
      const restore = (): void => {
        expect(there()).toBe(true);
        w.marfa.restore(w.row(work).id);
      };
      if (how === "run") {
        await w.once(settings());
        restore();
        await w.once();
      } else
        await w.running((wake) => {
          restore();
          return wake(5_000);
        }, settings());
      w.tasks.dropList(work);
      await w.once();
      await w.once();
      expect(new Set(more.map(state))).toEqual(new Set(["active"]));
      expect(w.problems).toContain("google_tasks_confirm_archives");
    },
  );

  test("waits without the other lists being read whole", async () => {
    bin();
    await w.once();
    w.tasks.calls.length = 0;
    await w.once();
    expect(w.problems).toContain('the list \\"Work\\" and its 2 tasks');
    const whole = w.tasks.calls.filter(
      (one) => one.includes("/tasks?") && !one.includes("updatedMin"),
    );
    expect(whole.length).toBeGreaterThan(0);
    expect(whole.filter((one) => !one.includes(work.id))).toEqual([]);
  });

  test("deleted, has its tasks restored without asking every list about each", async () => {
    for (let one = 0; one < 10; one += 1) w.tasks.addList(String(one));
    const more = Array.from({ length: 20 }, (_, at) =>
      w.tasks.add(`Task ${String(at)}`, { list: work.id }),
    );
    await w.once();
    bin();
    await w.once();
    await w.settled(settings());
    for (const one of more) w.marfa.transition(w.row(one).id, "active");
    w.tasks.calls.length = 0;
    await w.once();
    const asked = w.tasks.calls.filter((one) => one.startsWith("GET"));
    expect(w.inGoogle("Task 19")).toHaveLength(1);
    // Twice for each list there is: what changed in it, and all it holds.
    expect(asked.length).toBeLessThan(40);
  });

  test("with a task added in Google since it was asked about, asks again", async () => {
    bin();
    await w.once();
    const first = settings();
    w.tasks.add("Three", { list: work.id });
    await w.once(first);
    expect(there()).toBe(true);
    expect(w.problems).toContain("3 tasks");
    // One added while the confirmed run is on its way to the delete.
    const second = settings();
    let reads = 0;
    w.tasks.onCall = (call) => {
      if (!call.includes(`/lists/${work.id}/tasks?`)) return;
      reads += 1;
      if (reads === 2) w.tasks.add("Four", { list: work.id });
    };
    await w.once(second);
    w.tasks.onCall = undefined;
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(there()).toBe(true);
    await w.once();
    expect(w.problems).toContain("4 tasks");
  });

  test("a task moved out and one made in it, in the run that confirms its delete, are not lost", async () => {
    const [one] = held;
    if (one === undefined) throw new Error("no task");
    bin();
    await w.once();
    const value = settings();
    w.apart(w.row(one), w.row(work));
    w.into(w.row(one), w.row(w.tasks.home));
    const made = w.make("Made");
    w.into(made, w.row(work));
    await w.settled(value);
    expect(one).toMatchObject({ list: w.tasks.home.id, deleted: false });
    expect(state(one)).toBe("active");
    expect(w.inGoogle("Made")).toHaveLength(1);
    expect(w.marfa.byId(made.id).state).toBe("active");
  });

  test("with another, waits for one confirmation naming both", async () => {
    const other = w.tasks.addList("Other");
    const sole = w.tasks.add("Sole", { list: other.id });
    await w.once();
    bin();
    bin(other);
    await w.once();
    expect(w.problems).toContain('the list \\"Work\\" and its 2 tasks');
    expect(w.problems).toContain('the list \\"Other\\" and its task');
    await w.settled(settings());
    expect([there(), there(other)]).toEqual([false, false]);
    expect([...held, sole].map(state)).toEqual([
      "archived",
      "archived",
      "archived",
    ]);
  });

  test.each(["lost", "before", "after"] as const)(
    "its delete cut off, %s, ends the same",
    async (how) => {
      bin();
      await w.once();
      const value = settings();
      const on = /^DELETE .*\/lists\/\w+$/;
      if (how === "lost") {
        w.tasks.arm(on, { kind: "lost" });
        await w.once(value);
      } else expect(await w.killedAt(on, how, value)).toBe("killed");
      await w.settled(value);
      expect(there()).toBe(false);
      expect(held.map(state)).toEqual(["archived", "archived"]);
      expect(state(work)).toBe("trashed");
    },
  );

  test.each(["lost", "down"] as const)(
    "restored after its delete ended %s, is there once",
    async (kind) => {
      const row = w.row(work);
      bin();
      await w.once();
      w.tasks.arm(/^DELETE .*\/lists\/\w+$/, { kind });
      await w.once(settings());
      expect(there()).toBe(kind === "down");
      w.marfa.restore(row.id);
      await w.settled();
      const left = [...w.tasks.lists.values()].filter(
        (one) => one.title === "Work",
      );
      expect(left).toHaveLength(1);
      expect(there()).toBe(kind === "down");
      expect(w.row(left[0])).toMatchObject({ id: row.id, state: "active" });
      expect(held.map(state)).toEqual(
        held.map(() => (kind === "down" ? "active" : "archived")),
      );
    },
  );

  test("restored while one listing leaves it out, is not made twice", async () => {
    bin();
    await w.once();
    w.tasks.arm(/^DELETE .*\/lists\/\w+$/, { kind: "down" });
    await w.once(settings());
    w.marfa.restore(w.row(work).id);
    let asked = 0;
    w.tasks.onCall = (call) => {
      asked += 1;
      if (call.startsWith("GET /tasks/v1/users/@me/lists?") && asked === 1)
        w.tasks.lists.delete(work.id);
      else w.tasks.lists.set(work.id, work);
    };
    await w.settled();
    w.tasks.onCall = undefined;
    expect(w.tasks.lists.size).toBe(2);
    expect(there()).toBe(true);
    expect(state(work)).toBe("active");
    expect(held.map(state)).toEqual(["active", "active"]);
  });

  test("already deleted in Google, goes without a question, once Google says so", async () => {
    bin();
    w.tasks.dropList(work);
    const on = new RegExp(`^GET .*/lists/${work.id}$`);
    w.tasks.arm(on, { kind: "down" });
    expect(await w.once()).not.toBe(0);
    expect(w.problems).not.toContain("google_tasks_confirm_deletes");
    await w.settled();
    expect(state(work)).toBe("trashed");
    expect(held.map(state)).toEqual(["archived", "archived"]);
    expect(w.harness.problems()).toEqual({});
  });

  test("that Google did not hold when asked, and then does, is never deleted unasked", async () => {
    bin();
    w.tasks.lists.delete(work.id);
    let reads = 0;
    w.tasks.onCall = (call) => {
      if (call !== `GET /tasks/v1/users/@me/lists/${work.id}`) return;
      reads += 1;
      if (reads === 2) w.tasks.lists.set(work.id, work);
    };
    await w.once();
    w.tasks.onCall = undefined;
    expect(reads).toBeGreaterThan(1);
    await w.once();
    expect(there()).toBe(true);
    expect(w.tasks.calls.filter((one) => one.startsWith("DELETE"))).toEqual([]);
    expect(w.problems).toContain('the list \\"Work\\" and its 2 tasks');
  });

  test("the default one is never deleted or asked about", async () => {
    bin(w.tasks.home);
    await w.once();
    expect(there(w.tasks.home)).toBe(true);
    expect(w.problems).toContain("doesn't delete the default list");
    expect(w.problems).not.toContain("google_tasks_confirm_deletes");
  });
});

test("a subtask binned in Marfa goes though its task is completed while Google doesn't answer", async () => {
  const parent = w.tasks.add("Parent");
  const child = w.tasks.add("Child", { parent: parent.id });
  await w.once();
  w.marfa.trash(w.row(child).id);
  w.marfa.edit(w.row(parent).id, { status: "completed" });
  w.tasks.arm(/^DELETE /, { kind: "down" }, 10);
  await w.once();
  w.tasks.disarm();
  await w.settled();
  await w.settled();
  expect([child.deleted, parent.status]).toEqual([true, "completed"]);
  expect(state(child)).toBe("trashed");
});

describe("a task binned in Marfa and restored in Google", () => {
  let task: StubTask;
  let parent: StubTask;
  let id: string;
  let before: StubTask;
  const restore = (): void => {
    w.later();
    w.tasks.edit(task, { deleted: false });
  };
  beforeEach(async () => {
    task = w.tasks.add("Task");
    parent = w.tasks.add("Parent");
    await w.once();
    ({ id } = w.row(task));
    before = { ...task };
    w.marfa.trash(id);
    await w.settled();
  });

  test("is not deleted when Marfa's bin empties", async () => {
    restore();
    await w.once();
    if (w.marfa.byId(id).state === "trashed") w.marfa.purgeById(id);
    await w.once();
    expect(task.deleted).toBe(false);
  });

  test("brings its row out of the bin and says so, and a late list of it doesn't", async () => {
    w.later();
    Object.assign(task, before);
    await w.once();
    expect(state(task)).toBe("trashed");
    restore();
    await w.once();
    expect(state(task)).toBe("active");
    expect(w.problems).toContain("so it was brought back");
    await w.settled();
    expect([task.deleted, state(task)]).toEqual([false, "active"]);
    expect(w.harness.problems()).toEqual({});
  });

  test("stays when its row was purged before a run saw it", async () => {
    restore();
    w.marfa.purgeById(id);
    await w.once();
    expect(w.problems).toContain('Google Tasks still holds \\"Task\\"');
    await w.settled();
    expect(task.deleted).toBe(false);
  });

  test("stays when a second trash of its row found it still deleted", async () => {
    w.marfa.restore(id);
    w.marfa.trash(id);
    await w.settled();
    restore();
    w.marfa.purgeById(id);
    await w.settled();
    expect(task.deleted).toBe(false);
  });

  test("goes once its row, back from the bin, is binned and purged again", async () => {
    restore();
    await w.settled();
    w.later();
    w.marfa.trash(id);
    w.marfa.purgeById(id);
    await w.settled();
    expect(task.deleted).toBe(true);
  });

  test("as a subtask, stays when its parent is purged and goes", async () => {
    restore();
    task.parent = parent.id;
    const above = w.row(parent).id;
    w.marfa.trash(above);
    w.marfa.purgeById(id);
    w.marfa.purgeById(above);
    await w.settled();
    expect([parent.deleted, task.deleted]).toEqual([true, false]);
  });
});

describe("a task binned again after its delete", () => {
  let task: StubTask;
  let id: string;
  const down = { status: 503, json: {} };
  const reads: [string, () => void, () => void][] = [
    [
      "the account",
      () => (w.google.onUserinfo = () => down),
      () => (w.google.onUserinfo = () => undefined),
    ],
    [
      "the lists",
      () => {
        w.tasks.arm(/^GET .*\/lists/, { kind: "down" }, 20);
      },
      () => {
        w.tasks.disarm();
      },
    ],
    [
      "the tasks",
      () => {
        w.tasks.arm(/^GET .*\/tasks/, { kind: "down" }, 20);
      },
      () => {
        w.tasks.disarm();
      },
    ],
  ];

  beforeEach(async () => {
    task = w.tasks.add("Task");
    w.tasks.add("Other");
    await w.once();
    ({ id } = w.row(task));
    w.marfa.trash(id);
    await w.settled();
    w.later();
    w.marfa.restore(id);
    w.marfa.trash(id);
  });

  test("stays deleted, with no run that failed", async () => {
    await w.settled();
    expect([task.deleted, state(task)]).toEqual([true, "trashed"]);
    expect(w.harness.problems()).toEqual({});
  });

  test("stays where somebody restores it in Google after that, and leaves the bin", async () => {
    w.later();
    w.tasks.edit(task, { deleted: false });
    await w.settled();
    await w.settled();
    expect([task.deleted, state(task)]).toEqual([false, "active"]);
    expect(w.harness.problems()).toEqual({});
  });

  test("goes where somebody restored it in Google before that", async () => {
    await w.settled();
    w.later();
    w.tasks.edit(task, { deleted: false });
    w.later();
    w.marfa.restore(id);
    w.marfa.trash(id);
    await w.settled();
    expect([task.deleted, state(task)]).toEqual([true, "trashed"]);
    expect(w.harness.problems()).toEqual({});
  });

  test.each(
    reads.flatMap((one) => [1, 2].map((runs) => [...one, runs] as const)),
  )(
    "comes back when it's restored after a run that couldn't read %s",
    async (_what, fail, mend, runs) => {
      for (let run = 0; run < runs; run += 1) {
        fail();
        await w.once();
        mend();
        expect(w.harness.lastRun().outcome).toBe("failed");
        expect(task.deleted).toBe(true);
      }
      w.later();
      w.marfa.restore(id);
      await w.settled();
      expect([task.deleted, state(task)]).toEqual([false, "active"]);
    },
  );
});

describe("a task whose delete got no answer", () => {
  let task: StubTask;
  let id: string;
  const on = /^DELETE /;
  const deletes = (): number =>
    w.tasks.calls.filter((call) => call.startsWith("DELETE ")).length;
  const restore = (one = task): void => {
    w.later();
    w.tasks.edit(one, { deleted: false });
  };
  const lose = async (): Promise<void> => {
    w.tasks.arm(on, { kind: "lost" });
    await w.once();
    expect([task.deleted, deletes()]).toEqual([true, 1]);
    expect(w.harness.kept()["outbound"]).toHaveLength(1);
  };
  beforeEach(async () => {
    task = w.tasks.add("Task");
    w.tasks.add("Other");
    await w.once();
    ({ id } = w.row(task));
  });

  test.each([false, true])(
    "stays once restored, and its row leaves the bin (a run that could not read it in between: %s)",
    async (unread) => {
      w.marfa.trash(id);
      await lose();
      restore();
      if (unread) {
        w.tasks.arm(/^GET .*\/tasks/, { kind: "down" });
        await w.once();
        expect(w.harness.kept()["outbound"]).toHaveLength(1);
      }
      await w.once();
      expect([task.deleted, deletes()]).toEqual([false, 1]);
      expect(state(task)).toBe("active");
      expect(w.problems).toContain("so it was brought back");
      await w.settled();
      expect(w.harness.problems()).toEqual({});
      expect(w.harness.kept()["outbound"]).toBeUndefined();
      // Binned and purged after that, it goes as any other.
      w.marfa.trash(id);
      w.marfa.purgeById(id);
      await w.settled();
      expect(task.deleted).toBe(true);
    },
  );

  // Restored in Marfa and binned again, with no run in between that could read Google.
  const binnedAgain = async (): Promise<void> => {
    w.later();
    w.marfa.restore(id);
    w.google.onUserinfo = () => ({ status: 503, json: {} });
    await w.once();
    w.google.onUserinfo = () => undefined;
    w.later();
    w.marfa.trash(id);
  };

  test.each(["before the next run", "after it"] as const)(
    "stays where its row is restored and binned again, and somebody then restores it in Google %s",
    async (when) => {
      w.marfa.trash(id);
      await lose();
      await binnedAgain();
      if (when === "after it") await w.settled();
      restore();
      await w.settled();
      await w.settled();
      expect([task.deleted, state(task)]).toEqual([false, "active"]);
      expect(w.harness.problems()).toEqual({});
    },
  );

  test("stays where somebody restored it in Google before its row was restored and binned again", async () => {
    w.marfa.trash(id);
    await lose();
    restore();
    w.later();
    w.marfa.restore(id);
    w.marfa.trash(id);
    await w.settled();
    await w.settled();
    expect([task.deleted, state(task), deletes()]).toEqual([
      false,
      "active",
      1,
    ]);
  });

  test("goes once binned again where Google said that it deleted nothing, though edited there since", async () => {
    w.marfa.trash(id);
    w.tasks.arm(on, { kind: "throttled" });
    await w.once();
    expect([task.deleted, deletes()]).toEqual([false, 1]);
    await binnedAgain();
    w.later();
    w.tasks.edit(task, { title: "Edited" });
    await w.settled();
    await w.settled();
    expect([task.deleted, state(task), deletes()]).toEqual([
      true,
      "trashed",
      2,
    ]);
    expect(w.harness.problems()).toEqual({});
  });

  test("stays once restored where the process ended before anything was saved", async () => {
    w.marfa.trash(id);
    expect(await w.killedAt(on, "after")).toBe("killed");
    expect(task.deleted).toBe(true);
    restore();
    await w.settled();
    expect([task.deleted, deletes()]).toEqual([false, 1]);
    expect(state(task)).toBe("active");
  });

  test("stays once restored where its row was purged, before the delete or since", async () => {
    w.marfa.trash(id);
    await lose();
    restore();
    w.marfa.advance(86_400_000);
    w.marfa.purgeById(id);
    await w.once();
    expect(w.problems).toContain('Google Tasks still holds \\"Task\\"');
    await w.settled();
    expect([task.deleted, deletes()]).toEqual([false, 1]);
  });

  test("stays once restored where it was its purge that got no answer", async () => {
    w.marfa.trash(id);
    w.marfa.purgeById(id);
    await lose();
    restore();
    await w.settled();
    expect([task.deleted, deletes()]).toEqual([false, 1]);
  });

  test("is not deleted twice where nobody restored it, and comes back where someone does later", async () => {
    w.marfa.trash(id);
    await lose();
    await w.settled();
    expect([task.deleted, deletes()]).toEqual([true, 1]);
    expect(state(task)).toBe("trashed");
    restore();
    await w.settled();
    expect([task.deleted, state(task)]).toEqual([false, "active"]);
  });

  test("is deleted once more where the delete never reached Google, an edit just before it included", async () => {
    w.later();
    w.tasks.edit(task, { title: "Edited" });
    w.marfa.trash(id);
    w.tasks.arm(on, { kind: "down" });
    await w.once();
    expect([task.deleted, deletes()]).toEqual([false, 1]);
    await w.settled();
    expect([task.deleted, deletes()]).toEqual([true, 2]);
    expect(state(task)).toBe("trashed");
  });

  test("is deleted by the next run where it was edited between the read and the delete", async () => {
    w.marfa.trash(id);
    w.tasks.onCall = (call) => {
      if (!call.startsWith("DELETE ")) return;
      w.tasks.onCall = undefined;
      w.tasks.edit(task, { title: "Edited" });
    };
    await w.once();
    expect([task.deleted, deletes()]).toEqual([false, 1]);
    await w.settled();
    expect([task.deleted, deletes()]).toEqual([true, 2]);
  });

  test("stays once restored where the kind is mapped onto another type", async () => {
    const core = w.marfa.types.get("core.task");
    if (core === undefined) throw new Error("no core.task");
    w.marfa.types.set("user.later", { ...core, id: "user.later" });
    w.marfa.mapping.version += 1;
    w.marfa.mapping.kinds["task"] = {
      enabled: true,
      target_type: "user.later",
      tier: "feed",
    };
    task = w.tasks.add("Mapped");
    await w.once();
    const row = w.marfa.rows.find(
      (one) =>
        one.type === "user.later" && one.properties["title"] === "Mapped",
    );
    if (row === undefined) throw new Error("no row");
    w.marfa.trash(row.id);
    await lose();
    restore();
    await w.settled();
    expect([task.deleted, deletes()]).toEqual([false, 1]);
    expect(w.marfa.byId(row.id).state).toBe("active");
  });

  test("brings its subtasks back with it once it is restored", async () => {
    const child = w.tasks.add("Child", { parent: task.id });
    await w.once();
    w.marfa.trash(id);
    await lose();
    expect(child.deleted).toBe(true);
    restore();
    await w.settled();
    expect([task, child].map((one) => one.deleted)).toEqual([false, false]);
    expect([task, child].map(state)).toEqual(["active", "active"]);
    expect(deletes()).toBe(1);
  });

  test("leaves a hidden subtask that an earlier try deleted and someone restored", async () => {
    const hidden = w.tasks.add("Hidden", { parent: task.id });
    w.tasks.tick(hidden);
    await w.once();
    w.marfa.trash(id);
    w.tasks.arm(new RegExp(`^DELETE .*/tasks/${task.id}$`), { kind: "down" });
    await w.once();
    expect([task.deleted, hidden.deleted]).toEqual([false, true]);
    restore(hidden);
    await w.settled();
    expect([task.deleted, hidden.deleted]).toEqual([true, false]);
  });
});

test("a task edited, binned and purged before a run goes, though its time in Google moved since", async () => {
  const task = w.tasks.add("Task");
  await w.once();
  const { id } = w.row(task);
  w.marfa.edit(id, { title: "Edited" });
  w.later();
  w.tasks.edit(task, { title: "Task" });
  w.marfa.trash(id);
  w.marfa.purgeById(id);
  await w.settled();
  expect(task.deleted).toBe(true);
});

test("a task moved to another list just before its delete stays in the bin, and goes when its row is purged", async () => {
  const other = w.tasks.addList("Other");
  const task = w.tasks.add("Task");
  await w.once();
  const { id } = w.row(task);
  w.marfa.trash(id);
  w.tasks.onCall = (call) => {
    if (!call.startsWith("DELETE ")) return;
    w.tasks.onCall = undefined;
    w.tasks.move(task, { list: other });
  };
  await w.once();
  w.later();
  expect(task.deleted).toBe(false);
  await w.settled();
  expect(state(task)).toBe("trashed");
  w.marfa.purgeById(id);
  await w.settled();
  expect(task.deleted).toBe(true);
});
