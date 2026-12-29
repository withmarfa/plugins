import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  edgeOf,
  listRow,
  ok,
  person,
  problem,
  problems,
  reminderRow,
  tagsOf,
  targets,
  writes,
} from "./helpers.js";
import { listType, reminderType, world, type World } from "./world.js";

let w: World;

beforeEach(async () => {
  w = await world();
});

afterEach(async () => {
  await w.close();
});

const creates = /^\/v1\/reminders\/reminders$/;
const listCreates = /^\/v1\/reminders\/lists$/;
const renamed = "4D0A6B8C-1E2F-4A3B-9C4D-5E6F7A8B9C0D";

const linkOf = (id: string, field = "reminder_id"): unknown =>
  w.marfa.byId(id).properties[field];

describe("a part of a change", () => {
  for (const [how, set] of [
    ["saved and not shown", () => w.bridge.unshown],
    ["refused by every save", () => w.bridge.dropped],
  ] as const) {
    it(`${how} is not agreed, and is sent again alone`, async () => {
      const one = w.bridge.reminder("Plan", w.inbox);
      await ok(w);
      const row = reminderRow(w, one.id);
      set().add("tags");
      w.marfa.edit(row.id, { title: "Plan it" });
      w.marfa.setTags(row.id, ["work"]);
      await ok(w);
      expect(problem(w, "")).toContain("tags");
      expect(tagsOf(w, row.id)).toEqual(["work"]);
      set().clear();
      await ok(w);
      // The kit carries the title and the tags as two changes.
      const bodies = writes(w, /\/change$/).map(
        (sent) => sent.body as { set?: unknown; tags?: unknown },
      );
      expect(
        bodies.map((body) => Object.keys(body.set ?? body.tags ?? {})),
      ).toEqual([["title"], ["add", "remove"], ["add", "remove"]]);
      expect(w.bridge.reminders.get(one.id)?.tags).toEqual(["work"]);
      expect(tagsOf(w, row.id)).toEqual(["work"]);
    });
  }

  it("that isn't shown leaves a move beside it agreed, so moving back is sent", async () => {
    const work = w.bridge.list("Work");
    const one = w.bridge.reminder("Plan", w.inbox);
    await ok(w);
    const row = reminderRow(w, one.id);
    const move = (to: string): void => {
      w.marfa.removeEdge(edgeOf(w, row.id, "in-collection"));
      w.marfa.drawEdge(row.id, listRow(w, to).id, "in-collection");
    };
    w.bridge.unshown.add("priority");
    w.marfa.edit(row.id, { priority: "high" });
    move(work.id);
    await ok(w);
    expect(problem(w, "")).toContain("priority");
    expect(w.bridge.reminders.get(one.id)?.list).toBe(work.id);
    w.bridge.unshown.clear();
    move(w.inbox.id);
    await ok(w);
    expect(w.bridge.reminders.get(one.id)?.list).toBe(w.inbox.id);
    expect(targets(w, row.id, "in-collection")).toEqual([
      listRow(w, w.inbox.id).id,
    ]);
  });

  it("to a move goes back where the person moved the reminder back since", async () => {
    const work = w.bridge.list("Work");
    const one = w.bridge.reminder("Plan", w.inbox);
    await ok(w);
    const row = reminderRow(w, one.id);
    const move = (to: string): void => {
      w.marfa.removeEdge(edgeOf(w, row.id, "in-collection"));
      w.marfa.drawEdge(row.id, listRow(w, to).id, "in-collection");
    };
    move(work.id);
    w.bridge.loseNext = /\/change$/;
    await ok(w);
    expect(w.bridge.reminders.get(one.id)?.list).toBe(work.id);
    move(w.inbox.id);
    await ok(w);
    await ok(w);
    expect(w.bridge.reminders.get(one.id)?.list).toBe(w.inbox.id);
    expect(targets(w, row.id, "in-collection")).toEqual([
      listRow(w, w.inbox.id).id,
    ]);
  });

  it("to a move gives way to the phone's own move where the person moved the reminder back since", async () => {
    const work = w.bridge.list("Work");
    const home = w.bridge.list("Home");
    const one = w.bridge.reminder("Milk", w.inbox);
    await ok(w);
    const row = reminderRow(w, one.id);
    const move = (to: string): void => {
      w.marfa.removeEdge(edgeOf(w, row.id, "in-collection"));
      w.marfa.drawEdge(row.id, listRow(w, to).id, "in-collection");
    };
    move(work.id);
    w.bridge.loseNext = /\/change$/;
    await ok(w);
    move(w.inbox.id);
    w.bridge.edit(one.id, { list: home.id });
    for (let runs = 0; runs < 2; runs += 1) {
      await ok(w);
      expect(w.harness.problems()).toEqual({});
    }
    expect(w.bridge.reminders.get(one.id)?.list).toBe(home.id);
    expect(targets(w, row.id, "in-collection")).toEqual([
      listRow(w, home.id).id,
    ]);
  });

  it("that lands after the answer is not sent again", async () => {
    const one = w.bridge.reminder("Plan", w.inbox);
    await ok(w);
    const row = reminderRow(w, one.id);
    w.bridge.unshown.add("tags");
    w.marfa.setTags(row.id, ["work"]);
    await ok(w);
    w.bridge.unshown.clear();
    w.harness.clock.advance(1000);
    w.bridge.edit(one.id, { tags: ["work"] });
    await ok(w);
    await ok(w);
    expect(writes(w, /\/change$/)).toHaveLength(1);
    expect(tagsOf(w, row.id)).toEqual(["work"]);
  });
});

describe("a list Reminders can't say is shared inside the bridge", () => {
  for (const [what, fields, status] of [
    ["with nothing saved before it", { section: "Soon" }, 503],
    ["after the title was saved", { title: "Plan it", section: "Soon" }, 200],
  ] as const) {
    it(`leaves the change waiting ${what}`, async () => {
      const one = w.bridge.reminder("Plan", w.inbox);
      await ok(w);
      const row = reminderRow(w, one.id);
      w.bridge.refusedInProcess.set("section", "sharing_unknown");
      w.marfa.edit(row.id, fields);
      await ok(w);
      expect(writes(w, /\/change$/).map((sent) => sent.status)).toEqual([
        status,
      ]);
      expect(problem(w, "declined:")).toBe("");
      expect(reminderRow(w, one.id).properties["section"]).toBe("Soon");
      w.bridge.refusedInProcess.clear();
      await ok(w);
      expect(w.bridge.reminders.get(one.id)?.section).not.toBeNull();
      expect(reminderRow(w, one.id).properties["section"]).toBe("Soon");
    });
  }
});

describe("a section on a reminder that stays a subtask", () => {
  it("is declined and put back", async () => {
    const parent = w.bridge.reminder("Trip", w.inbox);
    const child = w.bridge.reminder("Pack", w.inbox, { parent: parent.id });
    await ok(w);
    const row = reminderRow(w, child.id);
    w.marfa.edit(row.id, { section: "Soon" });
    await ok(w);
    expect(problem(w, "declined:")).toContain("section_on_subtask");
    await ok(w);
    expect(writes(w, /\/change$/).map((sent) => sent.status)).toEqual([422]);
    expect(reminderRow(w, child.id).properties["section"]).toBeUndefined();
  });
});

describe("a create whose parts may still land", () => {
  for (const [what, fail, mend] of [
    [
      "saved and not shown",
      () => w.bridge.unshown.add("tags"),
      () => {
        w.bridge.unshown.clear();
      },
    ],
    ...["conflict", "not_found", "sharing_unknown"].map(
      (code) =>
        [
          `refused as ${code}`,
          () => w.bridge.refusedInProcess.set("tags", code),
          () => {
            w.bridge.refusedInProcess.clear();
          },
        ] as const,
    ),
  ] as const) {
    it(`sends the same create again for a part ${what}`, async () => {
      await ok(w);
      fail();
      const row = person(w, reminderType, { title: "Tagged" });
      w.marfa.setTags(row.id, ["kept"]);
      await ok(w);
      expect(problem(w, "apple-reminders-not-kept:")).toBe("");
      expect(tagsOf(w, row.id)).toEqual(["kept"]);
      mend();
      await ok(w);
      await ok(w);
      const sent = writes(w, creates);
      expect(sent).toHaveLength(2);
      expect(sent[1]?.body).toEqual(sent[0]?.body);
      expect(w.bridge.reminders.size).toBe(1);
      expect(w.bridge.reminders.get(String(linkOf(row.id)))?.tags).toEqual([
        "kept",
      ]);
      expect(tagsOf(w, row.id)).toEqual(["kept"]);
    });
  }
});

describe("a create whose parent Reminders doesn't show yet", () => {
  it("keeps the connection the person drew until the create finishes", async () => {
    const trip = w.bridge.reminder("Trip", w.inbox);
    await ok(w);
    w.bridge.unshown.add("parent");
    const child = person(w, reminderType, { title: "Book trains" });
    const above = reminderRow(w, trip.id).id;
    w.marfa.drawEdge(above, child.id, "parent-of");
    await ok(w);
    expect(targets(w, above, "parent-of")).toEqual([child.id]);
    w.bridge.unshown.clear();
    await ok(w);
    await ok(w);
    expect(w.bridge.reminders.get(String(linkOf(child.id)))?.parent).toBe(
      trip.id,
    );
    expect(targets(w, above, "parent-of")).toEqual([child.id]);
  });
});

describe("a create answered outcome_unknown with an identifier", () => {
  it("links the row to the identifier Reminders holds, and the same create finishes it", async () => {
    await ok(w);
    w.bridge.savedIdentifier = renamed;
    const row = person(w, reminderType, { title: "Renamed" });
    w.marfa.setTags(row.id, ["favorite", "kept"]);
    await ok(w);
    expect(linkOf(row.id)).toBe(renamed);
    expect(tagsOf(w, row.id)).toEqual(["favorite", "kept"]);
    await ok(w);
    await ok(w);
    const sent = writes(w, creates);
    expect(sent.map((one) => one.status)).toEqual([504, 200]);
    expect(sent[1]?.body).toEqual(sent[0]?.body);
    expect(w.bridge.reminders.size).toBe(1);
    expect(w.bridge.reminders.get(renamed)).toMatchObject({
      tags: ["kept"],
      flagged: true,
    });
    expect(tagsOf(w, row.id)).toEqual(["favorite", "kept"]);
    expect(
      w.marfa.rows.filter((one) => one.type === reminderType),
    ).toHaveLength(1);
  });

  it("keeps the section and the parent the person gave until the create finishes", async () => {
    const trip = w.bridge.reminder("Trip", w.inbox);
    await ok(w);
    w.bridge.savedIdentifier = renamed;
    const sorted = person(w, reminderType, {
      title: "Sorted",
      section: "Soon",
    });
    await ok(w);
    expect(w.marfa.byId(sorted.id).properties["section"]).toBe("Soon");
    await ok(w);
    await ok(w);
    expect(w.bridge.reminders.get(renamed)?.section).not.toBeNull();
    expect(w.marfa.byId(sorted.id).properties["section"]).toBe("Soon");

    w.bridge.savedIdentifier = "5E1B7C9D-2F3A-4B4C-8D5E-6F7A8B9C0D1E";
    const child = person(w, reminderType, { title: "Book trains" });
    w.marfa.drawEdge(reminderRow(w, trip.id).id, child.id, "parent-of");
    await ok(w);
    const above = reminderRow(w, trip.id).id;
    expect(targets(w, above, "parent-of")).toEqual([child.id]);
    await ok(w);
    await ok(w);
    expect(w.bridge.reminders.get(String(linkOf(child.id)))?.parent).toBe(
      trip.id,
    );
    expect(targets(w, above, "parent-of")).toEqual([child.id]);
  });

  it("links a list the same way", async () => {
    await ok(w);
    w.bridge.savedIdentifier = renamed;
    const row = person(w, listType, { title: "Renamed" });
    await ok(w);
    expect(linkOf(row.id, "list_id")).toBe(renamed);
    await ok(w);
    await ok(w);
    expect(writes(w, listCreates).map((one) => one.status)).toEqual([504, 200]);
    expect(
      [...w.bridge.lists.values()].filter((one) => one.name === "Renamed"),
    ).toHaveLength(1);
    expect(w.marfa.rows.filter((one) => one.type === listType)).toHaveLength(2);
    expect(w.marfa.byId(row.id).state).toBe("active");
  });

  it("keeps the row linked and active while Reminders doesn't show what it saved", async () => {
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    w.bridge.unshown.add("create");
    const row = person(w, reminderType, { title: "Slow to show" });
    await ok(w);
    const [made] = [...w.bridge.hidden];
    expect(linkOf(row.id)).toBe(made);
    expect(w.marfa.byId(row.id).state).toBe("active");
    w.bridge.hidden.clear();
    await ok(w);
    await ok(w);
    expect(w.marfa.byId(row.id).state).toBe("active");
    expect(linkOf(row.id)).toBe(made);
    expect(w.bridge.reminders.size).toBe(2);
    expect(
      w.marfa.rows.filter((one) => one.type === reminderType),
    ).toHaveLength(2);
  });
});

describe("a write that names what such a create made", () => {
  for (const [how, fail] of [
    ["under another identifier", () => (w.bridge.savedIdentifier = renamed)],
    ["and not shown yet", () => w.bridge.unshown.add("create")],
  ] as const) {
    it(`waits for it: a subtask of a reminder made ${how}`, async () => {
      await ok(w);
      fail();
      const parent = person(w, reminderType, { title: "Pack" });
      const child = person(w, reminderType, { title: "Find the passport" });
      w.marfa.drawEdge(parent.id, child.id, "parent-of");
      await ok(w);
      w.bridge.hidden.clear();
      await ok(w);
      await ok(w);
      expect(w.bridge.reminders.size).toBe(2);
      expect(w.bridge.reminders.get(String(linkOf(child.id)))?.parent).toBe(
        linkOf(parent.id),
      );
    });

    it(`waits for it: a reminder in a list made ${how}`, async () => {
      await ok(w);
      fail();
      const list = person(w, listType, { title: "Trip" });
      const one = person(w, reminderType, { title: "Tickets" });
      w.marfa.drawEdge(one.id, list.id, "in-collection");
      await ok(w);
      w.bridge.hidden.clear();
      await ok(w);
      await ok(w);
      expect(problem(w, "change-refused:")).toBe("");
      expect(w.bridge.reminders.get(String(linkOf(one.id)))?.list).toBe(
        linkOf(list.id, "list_id"),
      );
      expect(w.marfa.byId(list.id).state).toBe("active");
    });

    it(`waits for it: a move and a new parent for reminders already there, ${how}`, async () => {
      const moved = w.bridge.reminder("Moved", w.inbox);
      const put = w.bridge.reminder("Put under", w.inbox);
      await ok(w);
      fail();
      const list = person(w, listType, { title: "Trip" });
      const movedRow = reminderRow(w, moved.id);
      w.marfa.removeEdge(edgeOf(w, movedRow.id, "in-collection"));
      w.marfa.drawEdge(movedRow.id, list.id, "in-collection");
      await ok(w);
      expect(problem(w, "declined:")).toBe("");
      w.bridge.hidden.clear();
      await ok(w);
      await ok(w);
      expect(w.bridge.reminders.get(moved.id)?.list).toBe(
        linkOf(list.id, "list_id"),
      );
      fail();
      const parent = person(w, reminderType, { title: "Pack" });
      w.marfa.drawEdge(parent.id, reminderRow(w, put.id).id, "parent-of");
      await ok(w);
      expect(problem(w, "declined:")).toBe("");
      w.bridge.hidden.clear();
      await ok(w);
      await ok(w);
      expect(w.bridge.reminders.get(put.id)?.parent).toBe(linkOf(parent.id));
    });
  }

  describe("while the create's retry loses its answer", () => {
    it("waits for it: a subtask of the reminder", async () => {
      await ok(w);
      w.bridge.unshown.add("create");
      const parent = person(w, reminderType, { title: "Pack" });
      await ok(w);
      const child = person(w, reminderType, { title: "Find the passport" });
      w.marfa.drawEdge(parent.id, child.id, "parent-of");
      w.bridge.loseNext = creates;
      await ok(w);
      expect(targets(w, parent.id, "parent-of")).toEqual([child.id]);
      w.bridge.hidden.clear();
      await ok(w);
      await ok(w);
      expect(w.bridge.reminders.size).toBe(2);
      expect(w.bridge.reminders.get(String(linkOf(child.id)))?.parent).toBe(
        linkOf(parent.id),
      );
      expect(targets(w, parent.id, "parent-of")).toEqual([child.id]);
    });

    it("waits for it: a reminder in the list", async () => {
      await ok(w);
      w.bridge.unshown.add("create");
      const list = person(w, listType, { title: "Trip" });
      await ok(w);
      const one = person(w, reminderType, { title: "Tickets" });
      w.marfa.drawEdge(one.id, list.id, "in-collection");
      w.bridge.loseNext = listCreates;
      await ok(w);
      expect(problem(w, "change-refused:")).toBe("");
      expect(writes(w, creates)).toEqual([]);
      w.bridge.hidden.clear();
      await ok(w);
      await ok(w);
      expect(problem(w, "change-refused:")).toBe("");
      expect(w.bridge.reminders.get(String(linkOf(one.id)))?.list).toBe(
        linkOf(list.id, "list_id"),
      );
    });

    it("waits for it: a move into the list and a new parent for reminders already there", async () => {
      const moved = w.bridge.reminder("Moved", w.inbox);
      const put = w.bridge.reminder("Put under", w.inbox);
      await ok(w);
      w.bridge.unshown.add("create");
      const list = person(w, listType, { title: "Trip" });
      await ok(w);
      const movedRow = reminderRow(w, moved.id);
      w.marfa.removeEdge(edgeOf(w, movedRow.id, "in-collection"));
      w.marfa.drawEdge(movedRow.id, list.id, "in-collection");
      w.bridge.loseNext = listCreates;
      await ok(w);
      expect(problem(w, "declined:")).toBe("");
      expect(targets(w, movedRow.id, "in-collection")).toEqual([list.id]);
      w.bridge.hidden.clear();
      await ok(w);
      await ok(w);
      expect(w.bridge.reminders.get(moved.id)?.list).toBe(
        linkOf(list.id, "list_id"),
      );

      w.bridge.unshown.add("create");
      const parent = person(w, reminderType, { title: "Pack" });
      await ok(w);
      const putRow = reminderRow(w, put.id);
      w.marfa.drawEdge(parent.id, putRow.id, "parent-of");
      w.bridge.loseNext = creates;
      await ok(w);
      expect(problem(w, "declined:")).toBe("");
      expect(targets(w, parent.id, "parent-of")).toEqual([putRow.id]);
      w.bridge.hidden.clear();
      await ok(w);
      await ok(w);
      expect(w.bridge.reminders.get(put.id)?.parent).toBe(linkOf(parent.id));
    });

    it("waits for it: a restore into the list", async () => {
      const one = w.bridge.reminder("Back", w.inbox);
      w.bridge.reminder("Other", w.inbox);
      await ok(w);
      const row = reminderRow(w, one.id);
      w.marfa.trash(row.id);
      await ok(w);
      w.bridge.unshown.add("create");
      const list = person(w, listType, { title: "Trip" });
      await ok(w);
      w.marfa.removeEdge(edgeOf(w, row.id, "in-collection"));
      w.marfa.drawEdge(row.id, list.id, "in-collection");
      w.marfa.restore(row.id);
      w.bridge.loseNext = listCreates;
      await ok(w);
      expect(writes(w, /\/restore$/)).toEqual([]);
      w.bridge.hidden.clear();
      await ok(w);
      await ok(w);
      expect(w.bridge.reminders.get(one.id)?.list).toBe(
        linkOf(list.id, "list_id"),
      );
    });
  });

  it("waits for it: a restore into a list made and not shown yet", async () => {
    const one = w.bridge.reminder("Back", w.inbox);
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    const row = reminderRow(w, one.id);
    w.marfa.trash(row.id);
    await ok(w);
    w.bridge.unshown.add("create");
    const list = person(w, listType, { title: "Trip" });
    w.marfa.removeEdge(edgeOf(w, row.id, "in-collection"));
    w.marfa.drawEdge(row.id, list.id, "in-collection");
    w.marfa.restore(row.id);
    await ok(w);
    expect(writes(w, /\/restore$/)).toEqual([]);
    w.bridge.hidden.clear();
    await ok(w);
    await ok(w);
    expect(w.bridge.reminders.get(one.id)?.list).toBe(
      linkOf(list.id, "list_id"),
    );
  });
});

describe("a create sent again after its answer was lost", () => {
  const firstMade = (): string => {
    const made = [...w.bridge.reminders.values()].find(
      (one) => one.title === "First",
    );
    if (made === undefined) throw new Error("no reminder made");
    return made.id;
  };

  it("takes a change made on the phone in between, so both sides agree", async () => {
    await ok(w);
    w.bridge.loseNext = creates;
    const row = person(w, reminderType, { title: "First" });
    await ok(w);
    const made = firstMade();
    w.harness.clock.advance(1000);
    w.bridge.edit(made, { title: "Phone" });
    await ok(w);
    await ok(w);
    await ok(w);
    expect(linkOf(row.id)).toBe(made);
    expect(w.bridge.reminders.get(made)?.title).toBe("Phone");
    expect(w.marfa.byId(row.id).properties["title"]).toBe("Phone");
    expect(writes(w, creates)).toHaveLength(2);
    expect(w.bridge.reminders.size).toBe(1);
  });

  it("sends again a basic field the first answer couldn't show, never taking it off the row", async () => {
    await ok(w);
    w.bridge.droppedOnCreate.add("due");
    const row = person(w, reminderType, {
      title: "First",
      due_at: "2031-06-02",
      precision: "day",
    });
    await w.once();
    const made = firstMade();
    expect(w.bridge.reminders.get(made)?.due).toBeNull();
    await ok(w);
    await ok(w);
    await ok(w);
    expect(w.marfa.byId(row.id).properties["due_at"]).toBe("2031-06-02");
    expect(w.bridge.reminders.get(made)?.due?.date).toBe("2031-06-02");
    expect(w.bridge.reminders.size).toBe(1);
    expect(writes(w, /\/change$/)).toHaveLength(1);
  });

  it.each([
    [
      "while Reminders couldn't be read",
      (): void => {
        w.bridge.access = false;
      },
      (): void => {
        w.bridge.access = true;
      },
    ],
    [
      "after its create got no answer",
      (): void => {
        w.bridge.loseNext = creates;
      },
      (): void => undefined,
    ],
  ])(
    "completes a reminder that was ticked off in Marfa %s",
    async (_when, begin, end) => {
      await ok(w);
      const row = person(w, reminderType, { title: "First" });
      begin();
      await ok(w);
      end();
      w.marfa.edit(row.id, { status: "completed" });
      w.harness.clock.advance(60_000);
      await ok(w);
      await ok(w);
      expect(w.bridge.reminders.size).toBe(1);
      expect(w.bridge.reminders.get(firstMade())?.completed).toBe(true);
      expect(w.marfa.byId(row.id).properties["status"]).toBe("completed");
      expect(problems(w)).toEqual({});
    },
  );

  it("completes one on the row that was ticked off on the phone in between", async () => {
    await ok(w);
    w.bridge.loseNext = creates;
    const row = person(w, reminderType, { title: "First" });
    await ok(w);
    w.harness.clock.advance(1000);
    w.bridge.edit(firstMade(), { completed: true });
    await ok(w);
    await ok(w);
    expect(w.bridge.reminders.get(firstMade())?.completed).toBe(true);
    expect(w.marfa.byId(row.id).properties["status"]).toBe("completed");
  });

  it("takes a list renamed on the phone in between", async () => {
    await ok(w);
    w.bridge.loseNext = listCreates;
    const row = person(w, listType, { title: "First" });
    await ok(w);
    const made = [...w.bridge.lists.values()].find(
      (one) => one.name === "First",
    );
    if (made === undefined) throw new Error("no list made");
    made.name = "Phone";
    await ok(w);
    await ok(w);
    await ok(w);
    expect(linkOf(row.id, "list_id")).toBe(made.id);
    expect(w.bridge.lists.get(made.id)?.name).toBe("Phone");
    expect(w.marfa.byId(row.id).properties["title"]).toBe("Phone");
  });

  it("keeps on the row the section and tags Reminders didn't take", async () => {
    const errands = w.bridge.list("Errands", { sectionNames: ["Soon"] });
    await ok(w);
    w.bridge.loseNext = creates;
    w.bridge.refusedInProcess.set("section", "section_ambiguous");
    w.bridge.capabilities["tags"] = false;
    const row = person(w, reminderType, { title: "First", section: "Soon" });
    w.marfa.drawEdge(row.id, listRow(w, errands.id).id, "in-collection");
    w.marfa.setTags(row.id, ["kept"]);
    await ok(w);
    const made = firstMade();
    await ok(w);
    await ok(w);
    await ok(w);
    expect(linkOf(row.id)).toBe(made);
    expect(w.bridge.reminders.get(made)).toMatchObject({
      section: null,
      tags: [],
    });
    expect(w.marfa.byId(row.id).properties["section"]).toBe("Soon");
    expect(tagsOf(w, row.id)).toEqual(["kept"]);
  });

  for (const [later, wins] of [
    ["in Marfa", "Second"],
    ["on the phone", "Phone"],
  ] as const) {
    it(`gives the title to the later edit, here the one ${later}, when both changed it`, async () => {
      await ok(w);
      w.bridge.loseNext = creates;
      const row = person(w, reminderType, { title: "First" });
      await ok(w);
      const made = firstMade();
      // The instance's clock starts hours before the bridge's, so an edit
      // made in Marfa is the earlier one until it is moved past the phone's.
      if (later === "on the phone") w.marfa.edit(row.id, { title: "Second" });
      w.harness.clock.advance(1000);
      w.bridge.edit(made, { title: "Phone" });
      if (later === "in Marfa") {
        w.marfa.advance(24 * 60 * 60 * 1000);
        w.marfa.edit(row.id, { title: "Second" });
      }
      await ok(w);
      await ok(w);
      await ok(w);
      expect(w.bridge.reminders.get(made)?.title).toBe(wins);
      expect(w.marfa.byId(row.id).properties["title"]).toBe(wins);
      const changes = writes(w, /\/change$/);
      if (wins === "Second") {
        expect(changes).toHaveLength(1);
        expect(changes[0]?.body).toMatchObject({ set: { title: "Second" } });
      } else {
        expect(changes).toEqual([]);
      }
    });
  }
});

describe("a write saved and not shown", () => {
  it("renames the list at the next run", async () => {
    const made = w.bridge.list("Home");
    await ok(w);
    const row = listRow(w, made.id);
    w.bridge.unshown.add("name");
    w.marfa.edit(row.id, { title: "House" });
    await ok(w);
    expect(writes(w, /\/change$/).map((one) => one.status)).toEqual([504]);
    expect(listRow(w, made.id).properties["title"]).toBe("House");
    w.bridge.unshown.clear();
    await ok(w);
    expect(w.bridge.lists.get(made.id)?.name).toBe("House");
  });

  it("restores the reminder at the next run, making no other", async () => {
    const one = w.bridge.reminder("Back", w.inbox);
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    const row = reminderRow(w, one.id);
    w.marfa.trash(row.id);
    await ok(w);
    w.bridge.unshown.add("restore");
    w.marfa.restore(row.id);
    await ok(w);
    expect(writes(w, /\/restore$/).map((sent) => sent.status)).toEqual([504]);
    w.bridge.unshown.clear();
    await ok(w);
    await ok(w);
    expect(w.bridge.reminders.has(one.id)).toBe(true);
    expect(writes(w, creates)).toEqual([]);
    expect(w.marfa.byId(row.id).state).toBe("active");
  });
});

describe("a finer word whose answer is lost", () => {
  const words = [
    ["status", "canceled", "completed", "not_started"],
    ["priority", "urgent", "high", null],
  ] as const;
  const heldBy = (id: string, field: string): unknown =>
    field === "status"
      ? w.bridge.reminders.get(id)?.completed === true
        ? "completed"
        : "not_started"
      : w.bridge.reminders.get(id)?.priority === 1
        ? "high"
        : null;
  const sent = async (field: string, value: string) => {
    const one = w.bridge.reminder("One", w.inbox);
    await ok(w);
    await ok(w);
    const row = reminderRow(w, one.id);
    w.marfa.edit(row.id, { [field]: value });
    w.bridge.loseNext = /\/change$/;
    await ok(w);
    return { id: one.id, row: row.id };
  };

  it.each(words)(
    "stays on its row, a %s of %s here, with no conflict",
    async (field, finer, coarser) => {
      const { id } = await sent(field, finer);
      for (let runs = 0; runs < 2; runs += 1) {
        await ok(w);
        expect(w.harness.problems()).toEqual({});
      }
      expect(reminderRow(w, id).properties[field]).toBe(finer);
      expect(heldBy(id, field)).toBe(coarser);
      expect(
        w.marfa.rows.filter(({ type }) => type === reminderType),
      ).toHaveLength(1);
    },
  );

  it.each(words)(
    "is undone on both sides where the person takes back a %s of %s",
    async (field, finer, _coarser, before) => {
      const { id, row } = await sent(field, finer);
      w.marfa.edit(row, { [field]: before });
      await ok(w);
      await ok(w);
      expect(reminderRow(w, id).properties[field] ?? null).toBe(before);
      expect(heldBy(id, field)).toBe(before);
      expect(w.harness.problems()).toEqual({});
    },
  );

  it("gives way to a later change on the phone", async () => {
    const { id } = await sent("priority", "urgent");
    w.harness.clock.advance(60_000);
    w.bridge.edit(id, { priority: 9 });
    await ok(w);
    await ok(w);
    expect(reminderRow(w, id).properties["priority"]).toBe("low");
    expect(w.bridge.reminders.get(id)?.priority).toBe(9);
  });
});
