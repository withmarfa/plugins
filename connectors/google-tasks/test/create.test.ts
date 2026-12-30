import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Row } from "../../../kit/test/scripted-server.js";
import { listType, taskType } from "../src/config.js";
import { World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
  await w.once();
});
afterEach(() => w.close());

const insert = /^POST .*\/tasks$/;
const ticket = "common.ticket.task";
const insertList = /^POST .*\/lists$/;

function landed(title: string, row: Row): void {
  const made = w.inGoogle(title);
  expect(made).toHaveLength(1);
  expect(w.row(made[0]).id).toBe(row.id);
}

test("what is made in Marfa is made in Google, in its list and under its parent", async () => {
  const list = w.make("Trip", {}, listType);
  const parent = w.make("Pack", {
    body: "Light",
    due_at: "2026-12-24",
    deadline: "2026-12-25",
  });
  const child = w.make("Socks", {
    status: "completed",
    completed_at: "2026-09-24T10:00:00.000Z",
  });
  const loose = w.make("Loose");
  const untitled = w.make("");
  w.into(parent, list);
  w.under(child, parent);
  await w.settled();

  for (const [title, row] of [
    ["Pack", parent],
    ["Socks", child],
    ["Loose", loose],
  ] as const)
    landed(title, row);
  const trip = [...w.tasks.lists.values()].find((one) => one.title === "Trip");
  expect(w.row(trip).id).toBe(list.id);
  expect(w.inGoogle("Pack")[0]).toMatchObject({
    list: trip?.id,
    notes: "Light",
    due: "2026-12-24T00:00:00.000Z",
    deadline: { year: 2026, month: 12, day: 25 },
  });
  expect(w.inGoogle("Socks")[0]).toMatchObject({
    list: trip?.id,
    parent: w.inGoogle("Pack")[0]?.id,
    status: "completed",
    completed: "2026-09-24T10:00:00.000Z",
  });
  expect(w.placeOf(child)).toEqual({ lists: ["Trip"], parents: ["Pack"] });
  expect(w.placeOf(loose)).toEqual({ lists: ["My Tasks"], parents: [] });
  expect(w.row(w.inGoogle("")[0]).id).toBe(untitled.id);
  expect(w.harness.problems()).toEqual({});
});

// Google made it each time, and the connector was not told.
test.each([
  ["lost", () => w.once()],
  ["garbled", () => w.once()],
  ["hung", () => w.killedAt(insert, "after")],
] as const)(
  "a create with its answer %s makes one task, not two, beside one of the same title",
  async (kind, run) => {
    const twin = w.tasks.add("Milk");
    await w.once();
    const made = w.make("Milk", { body: "Oat" });
    if (kind !== "hung") w.tasks.arm(insert, { kind });
    await run();
    expect(w.inGoogle("Milk")).toHaveLength(2);
    await w.settled();
    expect(w.inGoogle("Milk")).toHaveLength(2);
    expect(w.row(w.inGoogle("Milk").find((one) => one !== twin)).id).toBe(
      made.id,
    );
    expect(w.marfa.rows.filter((one) => one.type !== listType)).toHaveLength(2);
    expect(w.harness.problems()).toEqual({});
  },
);

test("a create that never reached Google is sent again", async () => {
  const made = w.make("Milk");
  expect(await w.killedAt(insert, "before")).toBe("killed");
  expect(w.inGoogle("Milk")).toHaveLength(0);
  await w.settled();
  landed("Milk", made);
});

test("a create lost and then edited in Google is the same task, with Google's edit", async () => {
  const made = w.make("Milk", { body: "Oat" });
  w.tasks.arm(insert, { kind: "lost" });
  await w.once();
  const [task] = w.inGoogle("Milk");
  if (task === undefined) throw new Error("not made");
  w.later();
  w.tasks.edit(task, { notes: "Soya", due: "2026-12-24T00:00:00.000Z" });
  await w.settled();
  landed("Milk", made);
  expect(w.row(task).properties).toMatchObject({
    body: "Soya",
    due_at: "2026-12-24",
  });
  expect(task.notes).toBe("Soya");
});

describe("a create lost and then edited on both sides", () => {
  let made: Row;
  beforeEach(async () => {
    made = w.make("Milk", { body: "Oat" });
    w.tasks.arm(insert, { kind: "lost" });
    await w.once();
  });
  const there = (notes: string): void => {
    const [task] = w.inGoogle("Milk");
    if (task === undefined) throw new Error("not made");
    w.later();
    w.tasks.edit(task, { notes });
  };
  const here = (body: string): void => {
    w.later();
    w.marfa.edit(made.id, { body });
  };
  const ends = async (body: string, named: string[]): Promise<void> => {
    await w.once();
    expect(Object.keys(w.harness.problems())).toEqual(
      named.map((one) => `${one}:${made.id}`),
    );
    await w.settled();
    expect(w.inGoogle("Milk").map(({ notes }) => notes)).toEqual([body]);
    expect(w.marfa.byId(made.id).properties["body"]).toBe(body);
  };

  test("holds Google's text where that is the later", async () => {
    here("Mine");
    there("Soya");
    await ends("Soya", ["conflict-lost"]);
  });

  test("holds Marfa's text where that is the later", async () => {
    there("Soya");
    here("Mine");
    await ends("Mine", ["conflict-kept"]);
  });

  // The request that was kept says what Google was sent, whatever the row held since.
  test("holds that somebody cleared the text last, as the row held it at a later try", async () => {
    here("");
    w.tasks.arm(/^GET /, { kind: "down" });
    await w.once();
    w.tasks.disarm();
    here("Oat");
    there("");
    await w.once();
    await w.settled();
    expect(w.inGoogle("Milk").map(({ notes }) => notes)).toEqual([""]);
    expect(w.marfa.byId(made.id).properties["body"] ?? "").toBe("");
  });

  test("holds the text that a person set back after another try and Google's", async () => {
    here("Mine");
    w.tasks.arm(/^GET /, { kind: "down" });
    await w.once();
    w.tasks.disarm();
    there("Soya");
    here("Oat");
    await ends("Oat", ["conflict-kept"]);
  });
});

test.each([
  ["another day", "2026-12-24T09:30:00.000Z", "2026-12-25T10:00:00.000Z"],
  ["another time", "2026-12-24T09:30:00.000Z", "2026-12-24T11:00:00.000Z"],
  ["none", "2026-12-24T09:30:00.000Z", null],
  ["a time, where it had a day", "2026-12-23", "2026-12-20T09:30:00.000Z"],
])(
  "a create lost and then given %s in Marfa sends that with no word",
  async (_, made, due_at) => {
    const { id } = w.make("Milk", {
      due_at: made,
      ...(!made.includes("T") && { precision: "day" }),
    });
    w.tasks.arm(insert, { kind: "lost" });
    await w.once();
    w.later();
    w.marfa.edit(id, { due_at, precision: null });
    await w.once();
    expect(w.problems).not.toContain("conflict");
    await w.settled();
    expect(w.inGoogle("Milk").map(({ due }) => due?.slice(0, 10))).toEqual([
      due_at?.slice(0, 10),
    ]);
    expect(w.marfa.byId(id).properties["due_at"] ?? null).toBe(due_at);
  },
);

describe.each(["its own type", "a ticket", "a field of text"] as const)(
  "the status of a task made on %s",
  (on) => {
    const field = on === "a field of text" ? "progress" : "status";
    const type = on === "its own type" ? taskType : ticket;
    let row: Row;
    const tick = (): void => {
      w.marfa.advance(1000);
      w.marfa.edit(row.id, { [field]: "completed" });
    };
    const both = async (): Promise<void> => {
      await w.settled();
      const [task] = w.inGoogle("Milk");
      expect(w.inGoogle("Milk")).toHaveLength(1);
      expect([
        task?.status,
        w.marfa.byId(row.id).properties[field],
        w.harness.problems(),
      ]).toEqual(["completed", "completed", {}]);
    };

    beforeEach(async () => {
      if (on !== "its own type") {
        w.marfa.mapOntoTickets("task");
        const mapped = w.marfa.mapping.kinds["task"];
        if (mapped === undefined) throw new Error("not mapped");
        mapped.owner_items = true;
        if (on === "a field of text") {
          const there = w.marfa.types.get(ticket);
          if (there === undefined) throw new Error("no ticket");
          w.marfa.types.set(ticket, {
            ...there,
            fields: {
              ...(there["fields"] as object),
              progress: { type: "string" },
            },
          });
          mapped.fields = {
            title: { from: "title" },
            progress: { from: "status" },
          };
        }
        w.marfa.saveMapping();
        await w.once();
      }
      row = w.marfa.insert(
        undefined,
        { title: "Milk", [field]: "not_started" },
        type,
        "person",
      );
    });

    test("reaches Google when it's set while Google makes the task", async () => {
      w.tasks.onCall = (call) => {
        if (!insert.test(call)) return;
        w.tasks.onCall = undefined;
        tick();
      };
      await w.once();
      await both();
    });

    test.each(["lost", "garbled"] as const)(
      "reaches Google when it's set after a create whose answer was %s",
      async (kind) => {
        w.tasks.arm(insert, { kind });
        await w.once();
        tick();
        await both();
      },
    );

    test.each(["before", "after"] as const)(
      "reaches Google when it's set after a run that was killed %s it made the task",
      async (when) => {
        expect(await w.killedAt(insert, when)).toBe("killed");
        tick();
        await both();
      },
    );

    test("reaches Marfa when it's set in Google after a create whose answer was lost", async () => {
      w.tasks.arm(insert, { kind: "lost" });
      await w.once();
      const [task] = w.inGoogle("Milk");
      if (task === undefined) throw new Error("not made");
      w.later();
      w.tasks.tick(task);
      await both();
    });
  },
);

test.each(["lost", "down"] as const)(
  "a task stays completed where the owner maps its status to another field while its create has no answer (%s)",
  async (kind) => {
    w.marfa.installType({
      id: "my.task",
      parent: "core.task",
      label: "Task",
      description: "Mine.",
      fields: { progress: { type: "string" } },
    });
    const map = (field: string): void => {
      w.marfa.mapping.kinds["task"] = {
        enabled: true,
        target_type: "my.task",
        owner_items: true,
        fields: { title: { from: "title" }, [field]: { from: "status" } },
      };
      w.marfa.mapping.version += 1;
      w.marfa.saveMapping();
    };
    map("progress");
    await w.once();
    const { id } = w.marfa.insert(
      undefined,
      { title: "Milk", progress: "completed" },
      "my.task",
      "person",
    );
    w.tasks.arm(insert, { kind });
    await w.once();
    w.tasks.disarm();
    map("status");
    await w.settled();
    await w.settled();
    expect(w.tasks.calls.filter((call) => call.startsWith("PATCH"))).toEqual(
      [],
    );
    expect(w.inGoogle("Milk").map(({ status }) => status)).toEqual([
      "completed",
    ]);
    expect(w.marfa.byId(id).properties["status"]).toBe("completed");
    expect(w.harness.problems()).toEqual({});
  },
);

test("a task made again with no answer is ticked off in Google once it's ticked off in Marfa", async () => {
  const task = w.tasks.add("Milk");
  w.tasks.add("Witness");
  await w.once();
  const { id } = w.row(task);
  w.marfa.trash(id);
  await w.settled();
  w.later();
  // Google keeps no trace of it, so only another can be made.
  w.tasks.tasks.delete(task.id);
  w.marfa.restore(id);
  w.tasks.arm(insert, { kind: "lost" });
  await w.once();
  w.marfa.advance(1000);
  w.marfa.edit(id, { status: "completed" });
  await w.settled();
  expect(w.inGoogle("Milk").map((one) => one.status)).toEqual(["completed"]);
  expect(w.row(w.inGoogle("Milk")[0])).toMatchObject({
    id,
    properties: { status: "completed" },
  });
});

test("a create lost and then deleted in Google is archived and not made again", async () => {
  const made = w.make("Milk");
  w.tasks.add("Witness");
  w.tasks.arm(insert, { kind: "lost" });
  await w.once();
  const [task] = w.inGoogle("Milk");
  if (task === undefined) throw new Error("not made");
  w.tasks.remove(task);
  await w.settled();
  expect(w.inGoogle("Milk")).toHaveLength(0);
  expect(w.marfa.byId(made.id).state).toBe("archived");
});

test("a lost create binned before it was found is left in Google and comes back", async () => {
  const made = w.make("Milk");
  w.tasks.arm(insert, { kind: "lost" });
  await w.once();
  w.marfa.trash(made.id);
  await w.once();
  expect(w.problems).toContain("before Google said whether it was made");
  await w.settled();
  expect(w.inGoogle("Milk")).toHaveLength(1);
  expect(w.row(w.inGoogle("Milk")[0])).toMatchObject({ state: "active" });
});

test.each(["trash", "purge"])(
  "a task that a person typed, and a create that never landed was linked to, stays on a %s",
  async (way) => {
    const { id } = w.make("Milk");
    w.tasks.arm(insert, { kind: "down" });
    await w.once();
    const theirs = w.tasks.add("Milk");
    await w.settled();
    expect(w.inGoogle("Milk")).toEqual([theirs]);
    expect(w.row(theirs).id).toBe(id);
    w.marfa.trash(id);
    if (way === "purge") w.marfa.purgeById(id);
    await w.once();
    expect(w.inGoogle("Milk")).toEqual([theirs]);
    expect(w.harness.problems()[`declined:${id}`]).toContain(theirs.id);
  },
);

describe.each([
  [
    "the choice is off and on",
    [
      [true, false],
      [true, true],
    ],
  ],
  [
    "the kind is off and on, then the choice",
    [
      [false, true],
      [true, false],
      [true, true],
    ],
  ],
  [
    "the kind is off and on",
    [
      [false, true],
      [true, true],
    ],
  ],
] as const)(
  "the owner's older tasks, where Google gave no answer and then %s",
  (_, turns) => {
    test.each(["down", "lost"] as const)(
      "are made once (the creates: %s)",
      async (kind) => {
        w.marfa.mapOntoTickets("task");
        const turn = async (
          enabled: boolean,
          owner_items: boolean,
        ): Promise<void> => {
          const { mapping } = w.marfa;
          Object.assign(mapping.kinds["task"] ?? {}, { enabled, owner_items });
          mapping.version += 1;
          w.marfa.saveMapping();
          await w.once();
        };
        await turn(true, false);
        const titles = ["Milk", "Eggs", "Bread"];
        for (const title of titles)
          w.marfa.insert(undefined, { title }, ticket, "person");
        await w.once();
        w.tasks.arm(insert, { kind }, 100);
        await turn(true, true);
        w.tasks.disarm();
        expect(titles.flatMap((title) => w.inGoogle(title))).toHaveLength(
          kind === "lost" ? 3 : 0,
        );
        for (const [enabled, ownerItems] of turns) {
          await turn(enabled, ownerItems);
          await w.once();
        }
        await w.once();
        for (const title of titles) {
          expect(w.inGoogle(title)).toHaveLength(1);
          expect(
            w.marfa.rows.filter((row) => row.properties["title"] === title),
          ).toHaveLength(1);
        }
        expect(w.harness.problems()).toEqual({});
      },
    );
  },
);

test("a create that never landed is not said to be in Google where another item has the task", async () => {
  const first = w.make("Milk");
  const second = w.make("Milk");
  w.tasks.arm(insert, { kind: "down" });
  await w.once();
  landed("Milk", second);
  w.marfa.trash(first.id);
  await w.once();
  expect(w.problems).not.toContain("before Google said whether it was made");
  await w.settled();
  landed("Milk", second);
});

test("a task that another item's create may have made is not said to come in as one more", async () => {
  const [first, second] = [w.make("Milk"), w.make("Milk")];
  w.tasks.arm(insert, { kind: "down" });
  w.tasks.arm(insert, { kind: "lost" });
  await w.once();
  w.marfa.trash(first.id);
  await w.once();
  expect(w.problems).toContain("If it comes into Marfa as an item you don't");
  await w.settled();
  landed("Milk", second);
});

test("a list whose create was lost is one list, with the tasks put in it", async () => {
  const list = w.make("Trip", {}, listType);
  const task = w.make("Pack");
  w.into(task, list);
  w.tasks.arm(insertList, { kind: "lost" });
  await w.once();
  await w.settled();
  const trips = [...w.tasks.lists.values()].filter(
    (one) => one.title === "Trip",
  );
  expect(trips).toHaveLength(1);
  expect(w.row(trips[0]).id).toBe(list.id);
  landed("Pack", task);
  expect(w.inGoogle("Pack")[0]?.list).toBe(trips[0]?.id);
});

test.each([
  ["throttled", { kind: "throttled", retryAfter: 30 }],
  ["over its rate", { kind: "rate" }],
  ["over its quota", { kind: "quota" }],
  ["down", { kind: "down" }],
] as const)(
  "a create Google is %s for is made once, later",
  async (_, fault) => {
    const made = w.make("Milk");
    w.tasks.arm(insert, fault);
    await w.once();
    expect(w.inGoogle("Milk")).toHaveLength(0);
    w.later();
    await w.settled();
    landed("Milk", made);
    expect(w.harness.problems()).toEqual({});
  },
);

test("a task under one that can't take it is made beside it, with a condition", async () => {
  const daily = w.tasks.add("Daily", { repeats: true });
  await w.once();
  const made = w.make("Step");
  w.under(made, w.row(daily));
  await w.once();
  landed("Step", made);
  expect(w.problems).toContain('doesn\'t put \\"Step\\" under');
  await w.settled();
  expect(w.placeOf(made).parents).toEqual([]);
});

test("a lost list binned before it was found is left in Google with a task added there, and comes back", async () => {
  const made = w.make("Trip", {}, listType);
  w.tasks.arm(insertList, { kind: "lost" });
  await w.once();
  const trip = [...w.tasks.lists.values()].find((one) => one.title === "Trip");
  if (trip === undefined) throw new Error("not made");
  const added = w.tasks.add("Added", { list: trip.id });
  w.marfa.trash(made.id);
  await w.once();
  expect(w.problems).toContain("before Google said whether it was made");
  expect(w.problems).not.toContain("google_tasks_confirm_deletes");
  await w.settled();
  expect(w.tasks.lists.has(trip.id)).toBe(true);
  expect(w.row(trip).state).toBe("active");
  expect(w.placeOf(w.row(added)).lists).toEqual(["Trip"]);
});

// Marfa hands out the token it holds while it has time left, so asking again
// after a 401 gives the one Google just refused.
function holdingToken(): () => void {
  const token = w.google.door();
  w.google.onToken = () => token;
  return () => {
    w.tasks.disarm();
    w.google.onToken = () => undefined;
  };
}

test.each([
  ["every request", /./],
  ["the create alone", insert],
])(
  "a create goes on the first run after Google accepts the sign-in it refused for %s",
  async (_, on) => {
    const made = w.make("Milk");
    const signIn = holdingToken();
    w.tasks.arm(on, { kind: "ended" }, 100);
    await w.once();
    await w.once();
    expect(w.inGoogle("Milk")).toHaveLength(0);
    const problems = w.harness.problems();
    expect(problems["unreachable-in:google:access"]).toContain(
      "marfa plugins sign-in google-tasks",
    );
    expect(w.problems).not.toContain("refused");
    signIn();
    await w.once();
    landed("Milk", made);
    expect(w.harness.problems()).toEqual({});
  },
);

test("a create met by a 401 is not taken for a task a person made since, and holds back no read", async () => {
  const made = w.make("Milk");
  const signIn = holdingToken();
  w.tasks.arm(insert, { kind: "ended" }, 2);
  await w.once();
  const theirs = w.tasks.add("Milk");
  const bread = w.tasks.add("Bread");
  w.tasks.arm(insert, { kind: "ended" }, 2);
  await w.once();
  expect(w.row(bread).state).toBe("active");
  expect(w.row(theirs).id).not.toBe(made.id);
  w.marfa.trash(made.id);
  signIn();
  await w.settled();
  expect(w.inGoogle("Milk")).toEqual([theirs]);
  expect(w.harness.problems()).toEqual({});
});

test("a restore goes on the first run after Google accepts the sign-in", async () => {
  const task = w.tasks.add("Milk");
  await w.once();
  w.marfa.trash(w.row(task).id);
  await w.settled();
  expect(task.deleted).toBe(true);
  w.marfa.restore(w.row(task).id);
  const signIn = holdingToken();
  w.tasks.arm(/^PATCH /, { kind: "ended" }, 100);
  await w.once();
  expect(task.deleted).toBe(true);
  expect(w.problems).not.toContain("refused");
  signIn();
  await w.once();
  expect(task.deleted).toBe(false);
  expect(w.row(task).state).toBe("active");
  expect(w.harness.problems()).toEqual({});
});
