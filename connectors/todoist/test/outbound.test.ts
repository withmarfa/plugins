import { execFile, spawn } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mark } from "../../../kit/src/agreement.js";
import { ScriptedServer, type Row } from "../../../kit/test/scripted-server.js";
import { TodoistStub } from "../../../scripts/proof/todoist-stub.js";
import {
  argsOf as argsWith,
  destination,
  differing,
  onlyChanged,
} from "../src/outbound.js";
import { dueFor, priorityFor, taskFields, uuidFor } from "../src/todoist.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");
const token = "todoist-test-token-value";
const uuidShape =
  /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const served = {
  id: "todoist.task",
  label: "Todoist Task",
  parent: "core.task",
  link_field: "todoist_id",
  fields: {
    todoist_id: { type: "string" },
    project_id: { type: "string" },
    section_id: { type: "string" },
    parent_id: { type: "string" },
    labels: { type: "array", items_type: "string" },
    child_order: { type: "integer" },
    recurrence: { type: "array", items_type: "string" },
    recurrence_text: { type: "string" },
  },
  display_hints: { title_field: "title", body_field: "description" },
};

let marfa: ScriptedServer;
let todoist: TodoistStub;

beforeEach(async () => {
  marfa = await new ScriptedServer("todoist", {
    types: ["todoist.task"],
  }).start();
  marfa.types.set("todoist.task", served);
  todoist = await new TodoistStub(token).start();
});

afterEach(async () => {
  const sent = todoist.commands();
  for (const command of sent) expect(command.uuid).toMatch(uuidShape);
  // Args are left out: an update sent again after a failed run carries only what still differs.
  const what = (c: (typeof sent)[number]): string =>
    JSON.stringify([c.type, c.temp_id, c.args["id"]]);
  const byUuid = new Map(sent.map((c) => [c.uuid, what(c)]));
  for (const command of sent) {
    expect(byUuid.get(command.uuid)).toBe(what(command));
  }
  await marfa.stop();
  await todoist.close();
});

async function once(
  env: Record<string, unknown> = {},
): Promise<{ code: number; output: string }> {
  try {
    const { stderr } = await run("node", [built, "--once"], {
      env: marfa.processEnv({
        PATH: process.env["PATH"],
        MARFA_API_URL: marfa.url,
        MARFA_API_KEY: marfa.key,
        todoist_api_token: token,
        todoist_api_url: todoist.url,
        ...env,
      }),
    });
    return { code: 0, output: stderr };
  } catch (error) {
    const failed = error as { code: number; stderr: string };
    return { code: failed.code, output: failed.stderr };
  }
}

/** The connector's wall clock runs this many days ahead of the stubs'. */
function clockAhead(days: number): Record<string, unknown> {
  return {
    NODE_OPTIONS: `--import=${resolve(import.meta.dirname, "fixtures/clock-ahead.js")}`,
    TODOIST_TEST_DAYS_AHEAD: String(days),
  };
}

async function landed(): Promise<string> {
  const { code, output } = await once();
  expect(code, output).toBe(0);
  return output;
}

function summary(): string {
  return marfa.runs.at(-1)?.summary ?? "";
}

function copies(): Row[] {
  return marfa.rows.filter((row) =>
    (marfa.tags.get(row.id) ?? []).includes("conflicted-copy"),
  );
}

function personsRow(properties: Record<string, unknown>): Row {
  return marfa.insert(undefined, properties, "todoist.task", "person");
}

async function synced(id: string, content = `Task ${id}`): Promise<Row> {
  todoist.put(todoist.task(id, { content }));
  await landed();
  return marfa.row(`${todoist.account}:${id}`);
}

// Todoist lists completed tasks from the last 84 days only, so a task placed
// as completed must have been completed lately.
const completedAt = new Date(Date.now() - 86_400_000).toISOString();

async function placed(
  id: string,
  overrides: Partial<ReturnType<TodoistStub["task"]>>,
): Promise<Row> {
  todoist.put(todoist.task(id, overrides));
  await landed();
  return marfa.row(`${todoist.account}:${id}`);
}

describe("the mapping back", () => {
  it("writes the core's priority as Todoist's, and none as Todoist's 1", () => {
    expect(
      ["low", "medium", "high", "urgent", undefined].map(priorityFor),
    ).toEqual([1, 2, 3, 4, 1]);
  });

  const argsOf = (row: Parameters<typeof argsWith>[0], timeZone: string) =>
    argsWith(row, timeZone, taskFields);

  it.each([
    ["2031-07-04", "day", "America/New_York", "2031-07-04"],
    ["2031-07-04", "time", undefined, "2031-07-04"],
    ["2031-07-04", undefined, "Asia/Tokyo", "2031-07-04"],
    ["2031-07-03T15:00:00.000Z", "day", "Asia/Tokyo", "2031-07-04"],
    ["2031-07-04T00:00:00.000Z", "day", undefined, "2031-07-04"],
    ["2031-07-03T15:00:00.000Z", undefined, "Asia/Tokyo", "2031-07-04"],
    ["2026-09-06T04:00:00.000Z", undefined, "America/Santiago", "2026-09-06"],
    [
      "2031-07-03T15:00:00.000Z",
      undefined,
      "Europe/London",
      "2031-07-03T15:00:00Z",
    ],
    ["2031-07-03T15:00:00.000Z", "time", "Asia/Tokyo", "2031-07-03T15:00:00Z"],
  ])(
    "sends a due_at of %s with the precision %s and the timezone %s as %s",
    (due_at, precision, timezone, date) => {
      const row = { due_at, precision, timezone };
      expect(dueFor(row, "America/New_York", taskFields)).toEqual({ date });
    },
  );

  it("sends no due_at as null", () => {
    expect(dueFor({ precision: "day" }, "UTC", taskFields)).toBeNull();
  });

  it("sends only what differs, and reads a floating time Todoist holds as the fixed one the row names", () => {
    const row = {
      id: "r",
      type: "todoist.task",
      version: 1,
      state: "active",
      properties: {
        title: "Buy milk",
        description: "Organic",
        priority: "high",
        due_at: "2026-09-30T11:00:00.000Z",
        precision: "time",
      },
    } as unknown as Parameters<typeof argsOf>[0];
    const wanted = argsOf(row, "Europe/London");
    expect(wanted).toEqual({
      content: "Buy milk",
      description: "Organic",
      priority: 3,
      due: { date: "2026-09-30T11:00:00Z" },
    });
    const same = todoist.task("t", {
      content: "Buy milk",
      description: "Organic",
      priority: 3,
      due: { date: "2026-09-30T12:00:00" },
    });
    expect(differing(wanted, same, "Europe/London")).toEqual({});
    const other = todoist.task("t", {
      content: "Buy oat milk",
      description: "",
      priority: 3,
      due: null,
    });
    expect(differing(wanted, other, "Europe/London")).toEqual({
      content: "Buy milk",
      description: "Organic",
      due: { date: "2026-09-30T11:00:00Z" },
    });
  });

  it("sends no labels from a row's old labels field, which Todoist's labels are no longer kept in", () => {
    const row = {
      id: "r",
      type: "todoist.task",
      version: 1,
      state: "active",
      properties: { title: "Buy milk", labels: ["Home"] },
    } as unknown as Parameters<typeof argsOf>[0];
    const held = todoist.task("t", {
      content: "Buy milk",
      labels: ["Errands"],
    });
    expect(argsOf(row, "UTC")).not.toHaveProperty("labels");
    expect(differing(argsOf(row, "UTC"), held, "UTC")).toEqual({});
  });

  it("leaves a field the row did not change out of what is sent, so a task keeps what Todoist holds", () => {
    const diff = {
      content: "Renamed",
      recurrence_text: null,
    };
    expect(onlyChanged(diff, new Set(["title", "recurrence_text"]))).toEqual(
      diff,
    );
    expect(onlyChanged(diff, new Set(["title"]))).toEqual({
      content: "Renamed",
    });
  });

  it("compares a recurrence with Todoist's own words for a recurring due, and reads a row without one as none", () => {
    const rowWith = (recurrence?: unknown): Parameters<typeof argsOf>[0] =>
      ({
        id: "r",
        type: "todoist.task",
        version: 1,
        state: "active",
        properties: {
          title: "Water the plants",
          due_at: "2026-10-05T00:00:00.000Z",
          precision: "day",
          ...(recurrence !== undefined && { recurrence_text: recurrence }),
        },
      }) as unknown as Parameters<typeof argsOf>[0];
    const repeating = todoist.task("t", {
      content: "Water the plants",
      due: {
        date: "2026-10-05",
        string: "every day",
        lang: "en",
        is_recurring: true,
      },
    });
    const once = todoist.task("u", {
      content: "Water the plants",
      due: {
        date: "2026-10-05",
        string: "every day",
        lang: "en",
        is_recurring: false,
      },
    });
    const diffOf = (
      row: Parameters<typeof argsOf>[0],
      task: ReturnType<TodoistStub["task"]>,
    ): unknown => differing(argsOf(row, "UTC"), task, "UTC");
    expect(argsOf(rowWith("every day"), "UTC").recurrence_text).toBe(
      "every day",
    );
    expect(argsOf(rowWith(""), "UTC")).not.toHaveProperty("recurrence_text");
    expect(diffOf(rowWith("every day"), repeating)).toEqual({});
    expect(diffOf(rowWith("every week"), repeating)).toEqual({
      recurrence_text: "every week",
    });
    expect(diffOf(rowWith(), repeating)).toEqual({ recurrence_text: null });
    expect(diffOf(rowWith("every day"), once)).toEqual({
      recurrence_text: "every day",
    });
    expect(diffOf(rowWith(), once)).toEqual({});
  });

  it("names one destination for a move: the section when it changed and is set, else the project, and the project's root for a cleared section", () => {
    const row = (
      properties: Record<string, unknown>,
    ): Parameters<typeof argsOf>[0] =>
      ({
        id: "r",
        type: "todoist.task",
        version: 1,
        state: "active",
        properties: { title: "T", ...properties },
      }) as unknown as Parameters<typeof argsOf>[0];
    const task = todoist.task("t", {
      project_id: "p-work",
      section_id: "s-later",
    });
    const move = (
      properties: Record<string, unknown>,
      ...changed: string[]
    ): unknown => destination(row(properties), task, new Set(changed));

    expect(
      move(
        { project_id: "p-home", section_id: "s-home" },
        "project_id",
        "section_id",
      ),
    ).toEqual({ section_id: "s-home" });
    expect(
      move({ project_id: "p-home", section_id: "s-later" }, "project_id"),
    ).toEqual({
      project_id: "p-home",
    });
    expect(move({ project_id: "p-work" }, "section_id")).toEqual({
      project_id: "p-work",
    });
    expect(move({ project_id: "p-other" }, "section_id")).toEqual({
      project_id: "p-work",
    });
    expect(move({}, "section_id")).toEqual({ project_id: "p-work" });
    expect(move({}, "project_id", "section_id")).toEqual({
      project_id: "p-work",
    });
    expect(move({ project_id: "p-work" }, "project_id", "section_id")).toEqual({
      project_id: "p-work",
    });
    expect(
      move(
        { project_id: "p-work", section_id: "s-later" },
        "section_id",
        "project_id",
      ),
    ).toBeUndefined();
    expect(move({ section_id: "s-later" }, "project_id")).toBeUndefined();
    expect(move({}, "project_id")).toBeUndefined();
    expect(
      move({ project_id: "p-other", section_id: "s-other" }, "title"),
    ).toBeUndefined();
    expect(
      destination(
        row({ project_id: "p-work" }),
        todoist.task("u"),
        new Set(["section_id"]),
      ),
    ).toBeUndefined();
  });

  it("derives one uuid from what a command does, laid out as a UUID", () => {
    const first = uuidFor("row", "1", "item_update");
    expect(first).toMatch(uuidShape);
    expect(uuidFor("row", "1", "item_update")).toBe(first);
    expect(uuidFor("row", "2", "item_update")).not.toBe(first);
    expect(uuidFor("row", "1", "item_close")).not.toBe(first);
  });
});

describe("a row Todoist has not been told about", () => {
  it("is created there with every traveling field, linked to the task it made, and closed if completed", async () => {
    todoist.put(todoist.task("seed"));
    const timed = personsRow({
      title: "Write the note",
      description: "With the details",
      priority: "high",
      due_at: "2026-09-30T10:00:00.000Z",
      precision: "time",
      status: "not_started",
    });
    const wholeDay = personsRow({
      title: "Post the letter",
      priority: "urgent",
      due_at: "2026-09-29T23:00:00.000Z",
      precision: "day",
      timezone: "Europe/London",
      status: "completed",
      completed_at: "2026-09-25T09:00:00.000Z",
    });
    await landed();

    const adds = todoist.commands("item_add");
    expect(adds.map((command) => command.args)).toEqual([
      {
        content: "Write the note",
        description: "With the details",
        priority: 3,
        due: { date: "2026-09-30T10:00:00Z" },
      },
      {
        content: "Post the letter",
        description: "",
        priority: 4,
        due: { date: "2026-09-30" },
      },
    ]);
    for (const command of adds) {
      expect(command.uuid).toMatch(uuidShape);
      expect(command.temp_id).toMatch(uuidShape);
    }
    expect(marfa.byId(timed.id).properties["todoist_id"]).toBe("made-1");
    expect(marfa.byId(wholeDay.id).properties["todoist_id"]).toBe("made-2");
    expect(todoist.tasks.get("made-1")?.checked).toBe(false);
    expect(todoist.tasks.get("made-2")?.checked).toBe(true);
    expect(todoist.commands("item_close").map((c) => c.args["id"])).toEqual([
      "made-2",
    ]);
    expect(summary()).toMatch(/pushed 2, its own writes 0, conflicts 0/);
    expect(todoist.received.filter((r) => r.syncToken === "*")).toHaveLength(2);
  });

  it("sends the same create again after a run that failed, and Todoist makes one task", async () => {
    todoist.put(todoist.task("seed"));
    const one = personsRow({ title: "One", status: "not_started" });
    marfa.refuseNext(`PATCH /items/${one.id}`, 503, "unavailable");
    const failed = await once();
    expect(failed.code).not.toBe(0);
    expect(marfa.byId(one.id).properties["todoist_id"]).toBeUndefined();
    expect([...todoist.tasks.keys()]).toEqual(["seed", "made-1"]);

    await landed();
    const adds = todoist.commands("item_add");
    expect(adds.map((c) => c.args["content"])).toEqual(["One", "One"]);
    expect(adds[1]?.uuid).toBe(adds[0]?.uuid);
    expect(adds[1]?.temp_id).toBe(adds[0]?.temp_id);
    expect([...todoist.tasks.keys()]).toEqual(["seed", "made-1"]);
    expect(marfa.byId(one.id).properties["todoist_id"]).toBe("made-1");
  });

  it("links the task Todoist made when its answer was lost, and holds no second row for it", async () => {
    todoist.put(todoist.task("seed"));
    const one = personsRow({ title: "One", status: "not_started" });
    todoist.loseAnswer("item_add");
    await once();
    expect([...todoist.tasks.keys()]).toEqual(["seed", "made-1"]);
    expect(marfa.byId(one.id).properties["todoist_id"]).toBeUndefined();

    await landed();
    const adds = todoist.commands("item_add");
    expect(adds).toHaveLength(2);
    expect(adds[1]?.uuid).toBe(adds[0]?.uuid);
    expect(adds[1]?.temp_id).toBe(adds[0]?.temp_id);
    expect([...todoist.tasks.keys()]).toEqual(["seed", "made-1"]);
    expect(marfa.byId(one.id).properties["todoist_id"]).toBe("made-1");
    const ofTask = marfa.rows.filter((row) => row.type === "todoist.task");
    expect(ofTask.map((row) => row.properties["title"]).sort()).toEqual([
      "One",
      "Task seed",
    ]);
  });

  it("reads no task while a create stays unanswered, until Todoist's 14 days of remembering its uuid have passed", async () => {
    todoist.put(todoist.task("seed"));
    const one = personsRow({ title: "One", status: "not_started" });
    todoist.loseAnswer("item_add");
    await once();
    // Todoist keeps refusing the commands, so the create is never answered.
    for (let at = 0; at < 20; at += 1) {
      todoist.refuseNext(503, {
        when: (request) => request.commands !== undefined,
      });
    }
    const syncs = (): number =>
      todoist.received.filter((r) => r.resources?.includes("items")).length;

    const first = syncs();
    await once();
    expect(syncs()).toBe(first);
    expect(summary()).toContain("has not answered a create");

    const soon = clockAhead(13);
    expect((await once(soon)).code).toBe(0);
    expect(syncs()).toBe(first);
    expect(summary()).toContain("has not answered a create");
    expect(marfa.byId(one.id).properties["todoist_id"]).toBeUndefined();

    const late = clockAhead(15);
    const { code, output } = await once(late);
    expect(code, output).toBe(0);
    expect(syncs()).toBeGreaterThan(first);
    expect(summary()).not.toContain("has not answered a create");
    expect(summary()).toContain(
      `Todoist did not answer the create for ${one.id} within the 14 days it remembers`,
    );
  });

  it("links the task made again for a restored row when the answer was lost, and holds no second task", async () => {
    const row = await synced("a", "Task a to come back");
    marfa.trash(row.id);
    await landed();
    marfa.restore(row.id);
    todoist.loseAnswer("item_add");
    await once();
    expect(todoist.commands("item_add")).toHaveLength(1);

    await landed();
    const adds = todoist.commands("item_add");
    expect(adds).toHaveLength(2);
    expect(adds[1]?.uuid).toBe(adds[0]?.uuid);
    const made = [...todoist.tasks.keys()].filter((id) =>
      id.startsWith("made-"),
    );
    expect(made).toHaveLength(1);
    expect(marfa.byId(row.id).properties["todoist_id"]).toBe(made[0]);
    expect(marfa.byId(row.id).state).toBe("active");
  });

  it("deletes the task Todoist made when the row is trashed before the lost answer was settled", async () => {
    todoist.put(todoist.task("seed"));
    const one = personsRow({ title: "One", status: "not_started" });
    todoist.loseAnswer("item_add");
    await once();
    marfa.trash(one.id);
    await landed();
    expect(todoist.commands("item_add")).toHaveLength(2);
    expect(todoist.commands("item_delete").map((c) => c.args["id"])).toEqual([
      "made-1",
    ]);
    expect(todoist.tasks.get("made-1")?.is_deleted).toBe(true);
    expect(marfa.byId(one.id).properties["todoist_id"]).toBeUndefined();
  });

  it("carries nothing for a row trashed or archived before Todoist knew it", async () => {
    todoist.put(todoist.task("seed"));
    const trashed = personsRow({ title: "Never sent", status: "not_started" });
    marfa.trash(trashed.id);
    const archived = personsRow({ title: "Set aside", status: "not_started" });
    marfa.transition(archived.id, "archived");
    await landed();
    expect(todoist.commands()).toEqual([]);
    expect(summary()).toMatch(/pushed 0, its own writes 0/);
  });

  it("keeps a create Todoist took without naming the task it made waiting, and says so", async () => {
    todoist.put(todoist.task("seed"));
    const unmapped = personsRow({ title: "Unmapped", status: "not_started" });
    todoist.scriptCommand("item_add", "ok");
    await landed();
    expect(marfa.byId(unmapped.id).properties["todoist_id"]).toBeUndefined();
    expect(summary()).toContain(
      `the change to ${unmapped.id} was refused, so it waits until the row changes in Marfa: Todoist took the create without naming the task it made`,
    );
    expect(marfa.agreements.get(unmapped.id)?.waiting).toBe(true);
  });

  it("records a link another row carries, naming both rows, and leaves the task Todoist made", async () => {
    todoist.put(todoist.task("seed"));
    // The stub names its next task made-1, which a row already carries.
    const holder = personsRow({
      title: "Holder",
      status: "not_started",
      todoist_id: "made-1",
    });
    const taken = personsRow({ title: "Taken", status: "not_started" });
    await landed();
    expect(marfa.byId(taken.id).properties["todoist_id"]).toBeUndefined();
    expect(summary()).toContain(
      `the link made-1 is already carried by ${holder.id}, so it is not written onto ${taken.id}`,
    );
    expect([...todoist.tasks.keys()]).toEqual(["seed", "made-1"]);
  });
});

describe("a mapping that leaves fields out", () => {
  function mapOnto(
    fields?: (typeof marfa.mapping.kinds)[string]["fields"],
  ): void {
    marfa.kindTypes = { task: "todoist.task" };
    marfa.types.set("core.note", {
      id: "core.note",
      fields: {
        title: { type: "string" },
        body: { type: "string" },
        when: { type: "datetime" },
        precision: { type: "string" },
        timezone: { type: "string" },
      },
    });
    marfa.mapping.version = 1;
    marfa.mapping.kinds["task"] = {
      enabled: true,
      target_type: "core.note",
      tier: "feed",
      ...(fields !== undefined && { fields }),
    };
    marfa.saveMapping();
  }

  const note = (): Row => {
    const found = marfa.rows.find(({ type }) => type === "core.note");
    if (found === undefined) throw new Error("no row");
    return found;
  };

  const updates = (): unknown[] =>
    todoist.commands("item_update").map(({ args }) => args);

  it("leaves what it doesn't carry alone when the title is edited", async () => {
    mapOnto();
    todoist.put(
      todoist.task("1", {
        content: "One",
        description: "Notes one",
        priority: 4,
        due: { date: "2026-12-30" },
      }),
    );
    await landed();
    marfa.edit(note().id, { title: "One in Marfa" });
    await landed();
    expect(updates()).toEqual([{ id: "1", content: "One in Marfa" }]);
  });

  it.each([{ timezone: "Asia/Tokyo" }, { precision: null }])(
    "keeps the due date it leaves out when the row changes to %j",
    async (edit) => {
      mapOnto({
        title: { from: "title" },
        precision: { from: "precision" },
        timezone: { from: "timezone" },
      });
      todoist.put(
        todoist.task("1", {
          due: { date: "2026-12-30T10:00:00Z", timezone: "Europe/Paris" },
        }),
      );
      await landed();
      marfa.edit(note().id, { title: "One in Marfa", ...edit });
      await landed();
      expect(updates()).toEqual([{ id: "1", content: "One in Marfa" }]);
    },
  );

  it.each([
    ["America/New_York", { date: "2031-07-04" }, "2031-07-10T04:00:00.000Z"],
    ["Asia/Tokyo", { date: "2031-07-04" }, "2031-07-09T15:00:00.000Z"],
    ["Asia/Tokyo", null, "2031-07-09T15:00:00.000Z"],
  ])(
    "sends a time set where it carries the date alone, and a midnight as a whole day, for an account in %s and a task due %j",
    async (zone, due, midnight) => {
      mapOnto({ title: { from: "title" }, when: { from: "due_at" } });
      todoist.timezone = zone;
      todoist.put(todoist.task("1", { due }));
      await landed();
      marfa.edit(note().id, { title: "Renamed" });
      await landed();
      expect(updates()).toEqual([{ id: "1", content: "Renamed" }]);
      marfa.edit(note().id, { when: midnight });
      await landed();
      expect(todoist.tasks.get("1")?.due).toMatchObject({ date: "2031-07-10" });
      marfa.edit(note().id, { when: "2031-07-09T19:00:00.000Z" });
      await landed();
      await landed();
      expect(updates().at(-1)).toEqual({
        id: "1",
        due: { date: "2031-07-09T19:00:00Z" },
      });
      expect(note().properties["when"]).toBe("2031-07-09T19:00:00.000Z");
      marfa.edit(note().id, { when: midnight });
      await landed();
      await landed();
      expect(todoist.tasks.get("1")?.due).toMatchObject({ date: "2031-07-10" });
    },
  );

  it("keeps the account's day of a time set to a whole day where it carries no timezone", async () => {
    mapOnto({
      title: { from: "title" },
      when: { from: "due_at" },
      precision: { from: "precision" },
    });
    todoist.timezone = "America/New_York";
    todoist.put(todoist.task("1", { due: { date: "2031-01-10T20:30:00" } }));
    await landed();
    expect(note().properties["when"]).toBe("2031-01-11T01:30:00.000Z");
    marfa.edit(note().id, { precision: "day" });
    await landed();
    expect(todoist.tasks.get("1")?.due).toMatchObject({ date: "2031-01-10" });
  });

  it("never sends a field it fills from a template", async () => {
    mapOnto({
      title: { from: "title" },
      body: { template: "{{ title }} in Todoist" },
    });
    todoist.put(todoist.task("1", { description: "Notes one" }));
    await landed();
    marfa.edit(note().id, { title: "One in Marfa", body: "Mine" });
    await landed();
    expect(updates()).toEqual([{ id: "1", content: "One in Marfa" }]);
  });

  it("sends a date moved with the time and the recurrence only Todoist holds, and does not end the recurrence with a date cleared", async () => {
    mapOnto({ title: { from: "title" }, when: { from: "due_at" } });
    todoist.put(
      todoist.task("1", {
        due: {
          date: "2026-10-05T09:00:00Z",
          timezone: "Europe/Paris",
          string: "every day at 11am",
          lang: "en",
          is_recurring: true,
        },
      }),
    );
    await landed();
    marfa.edit(note().id, { when: "2026-10-07T09:00:00.000Z" });
    await landed();
    expect(updates()).toEqual([
      {
        id: "1",
        due: {
          date: "2026-10-07T09:00:00Z",
          timezone: "Europe/Paris",
          string: "every day at 11am",
          lang: "en",
        },
      },
    ]);
    marfa.edit(note().id, { when: null });
    await landed();
    expect(updates()).toHaveLength(1);
  });

  describe("a task binned and restored", () => {
    const full = {
      content: "One",
      description: "Notes one",
      priority: 4,
      labels: ["Home", "Work"],
      project_id: "p-work",
      section_id: "s-later",
      child_order: 7,
      due: {
        date: "2026-12-30T10:00:00",
        timezone: null,
        string: "every day at 10am",
        lang: "en",
        is_recurring: true,
      },
      deadline: { date: "2027-01-02" },
      duration: { amount: 30, unit: "minute" },
    };

    const standing = (): ReturnType<TodoistStub["task"]>[] =>
      [...todoist.tasks.values()].filter(({ is_deleted }) => !is_deleted);

    const withoutTags = (): void => {
      marfa.kindTypes = { task: "todoist.task" };
      marfa.mapping.version = 1;
      marfa.mapping.kinds["task"] = {
        enabled: true,
        target_type: "todoist.task",
        tier: "feed",
        tags: "none",
      };
      marfa.saveMapping();
    };

    async function binned(id: string): Promise<void> {
      marfa.trash(id);
      await landed();
    }

    it("has all that Todoist held of it when the mapping carries its title alone", async () => {
      mapOnto();
      todoist.put(todoist.task("1", full));
      await landed();
      await binned(note().id);
      expect(standing()).toEqual([]);
      marfa.restore(note().id);
      await landed();
      expect(standing()).toMatchObject([full]);
      expect(summary()).not.toContain("made again");
    });

    it("has its labels when its tags are not carried", async () => {
      const row = await placed("1", { labels: ["Home", "Work"] });
      withoutTags();
      await landed();
      await binned(row.id);
      marfa.restore(row.id);
      await landed();
      expect(standing()).toMatchObject([{ labels: ["Home", "Work"] }]);
    });

    it("takes what the person changed and cleared in the bin over what Todoist held", async () => {
      mapOnto({ title: { from: "title" }, body: { from: "description" } });
      todoist.put(todoist.task("1", full));
      await landed();
      await binned(note().id);
      marfa.edit(note().id, { title: "Mine", body: null });
      await landed();
      marfa.restore(note().id);
      await landed();
      expect(standing()).toMatchObject([
        { ...full, content: "Mine", description: "" },
      ]);
    });

    it("has what Todoist changed just before the bin, which no run had read, on its row too", async () => {
      const { id } = await placed("1", { content: "Task", description: "Old" });
      todoist.edit("1", { description: "Written in Todoist" });
      await binned(id);
      expect(standing()).toEqual([]);
      marfa.restore(id);
      await landed();
      await landed();
      expect(standing()).toMatchObject([
        { content: "Task", description: "Written in Todoist" },
      ]);
      expect(marfa.byId(id).properties["description"]).toBe(
        "Written in Todoist",
      );
    });

    it("has the labels, place, priority and due date that Todoist gave it just before the bin", async () => {
      todoist.put(
        todoist.task("9", { project_id: "p-home" }),
        todoist.task("1", full),
      );
      await landed();
      const { id } = marfa.row(`${todoist.account}:1`);
      marfa.setTags(id, ["Home", "Work", "Mine"]);
      const now = {
        content: "Renamed",
        description: "",
        priority: 2,
        labels: ["Work", "Errands"],
        project_id: "p-home",
        section_id: null,
        parent_id: "9",
        due: { date: "2027-02-03", timezone: null, is_recurring: false },
      };
      todoist.edit("1", now);
      await binned(id);
      expect(standing()).toHaveLength(1);
      marfa.restore(id);
      await landed();
      await landed();
      const [, made] = standing();
      expect(made).toMatchObject({
        ...now,
        labels: expect.arrayContaining(["Work", "Errands", "Mine"]) as string[],
        due: { date: "2027-02-03", is_recurring: false },
        deadline: full.deadline,
        duration: full.duration,
      });
      expect(made?.labels).toHaveLength(3);
      const { properties } = marfa.byId(id);
      expect(properties).toMatchObject({
        title: "Renamed",
        priority: "medium",
        project_id: "p-home",
        parent_id: "9",
      });
      expect(properties["description"]).toBeUndefined();
      expect(properties["recurrence_text"]).toBeUndefined();
      expect(marfa.tags.get(id)?.toSorted()).toEqual([
        "Errands",
        "Mine",
        "Work",
      ]);
    });

    it.each([
      [
        "before the bin",
        (id: string) => marfa.edit(id, { description: "Mine" }),
      ],
      ["in the bin", undefined],
    ])(
      "goes by what the person changed %s since Todoist did",
      async (_when, before) => {
        const { id } = await placed("1", {
          content: "One",
          description: "Old",
        });
        todoist.edit("1", { content: "Theirs", description: "Theirs" });
        marfa.advance(Math.max(0, Date.now() - marfa.time) + 5_000);
        before?.(id);
        await binned(id);
        if (before === undefined) marfa.edit(id, { description: "Mine" });
        marfa.restore(id);
        await landed();
        await landed();
        const wins = { description: "Mine" };
        expect(standing()).toMatchObject([{ content: "Theirs", ...wins }]);
        expect(marfa.byId(id).properties).toMatchObject({
          title: "Theirs",
          ...wins,
        });
      },
    );

    // Once the run has read Todoist, and before it sends the delete.
    const duringRun = (change: () => void): void => {
      const from = todoist.received.length;
      marfa.beforeAnswer = ({ path }) => {
        const syncs = todoist.received
          .slice(from)
          .filter(({ path }) => path.endsWith("/sync"));
        if (!path.endsWith("/agreements") || syncs.length < 2) return;
        marfa.beforeAnswer = undefined;
        change();
      };
    };

    it("has what Todoist changed once the run had read the task", async () => {
      const { id } = await placed("1", { description: "Old" });
      duringRun(() => todoist.edit("1", { description: "While it ran" }));
      await binned(id);
      expect(marfa.beforeAnswer).toBeUndefined();
      expect(standing()).toEqual([]);
      marfa.restore(id);
      await landed();
      expect(standing()).toMatchObject([{ description: "While it ran" }]);
      expect(marfa.byId(id).properties["description"]).toBe("While it ran");
    });

    it("waits for a run to read a subtask that Todoist changed once the run had read it, then goes", async () => {
      const { id } = await placed("1", {});
      const child = await placed("2", { parent_id: "1", description: "Old" });
      duringRun(() => todoist.edit("2", { description: "While it ran" }));
      await binned(id);
      expect(marfa.beforeAnswer).toBeUndefined();
      expect(standing()).toHaveLength(2);
      expect(summary()).toContain(
        "task 1 stays in Todoist though it is in the bin in Marfa until Marfa has what changed in Todoist on its subtask 2: description",
      );
      await landed();
      expect(standing()).toEqual([]);
      expect(marfa.byId(child.id).properties["description"]).toBe(
        "While it ran",
      );
    });

    it("waits for a run to read a label that a subtask got once the run had read it", async () => {
      const { id } = await placed("1", {});
      const child = await placed("2", { parent_id: "1", labels: ["Home"] });
      duringRun(() => todoist.edit("2", { labels: ["Home", "Late"] }));
      await binned(id);
      expect(marfa.beforeAnswer).toBeUndefined();
      expect(standing()).toHaveLength(2);
      expect(summary()).toContain(
        "until Marfa has what changed in Todoist on its subtask 2: tags",
      );
      // One run reads the label, and puts it on the row once the trash was asked for.
      await landed();
      await landed();
      expect(standing()).toEqual([]);
      expect(marfa.tags.get(child.id)).toEqual(["Home", "Late"]);
    });

    it("says why it waits while Marfa refuses what changed on a subtask", async () => {
      const { id } = await placed("1", {});
      const child = await placed("2", { parent_id: "1" });
      todoist.edit("2", { description: "Refuse me" });
      for (let at = 0; at < 20; at += 1)
        marfa.refuseWhere(
          `PATCH /items/${child.id}`,
          ({ body }) => JSON.stringify(body).includes("Refuse me"),
          400,
          "invalid_properties",
        );
      await once();
      await binned(id);
      expect(standing()).toHaveLength(2);
      expect(summary()).toContain(
        "task 1 stays in Todoist though it is in the bin in Marfa until Marfa has what changed in Todoist on its subtask 2: description",
      );
      expect(summary()).toContain("the server refused todoist.task");
      marfa.stopRefusing();
      await landed();
      await landed();
      expect(standing()).toEqual([]);
    });

    it.each([8_050, 8_090])(
      "has a description of %i characters, which leaves no room for the connector's own notes",
      async (length) => {
        const { id } = await placed("1", { description: "Old" });
        const description = "x".repeat(length);
        duringRun(() => todoist.edit("1", { description }));
        await binned(id);
        expect(standing()).toEqual([]);
        marfa.restore(id);
        await landed();
        await landed();
        expect(standing()).toMatchObject([{ description }]);
        expect(marfa.byId(id).properties["description"]).toBe(description);
      },
    );

    it.each([
      [150, 60],
      [300, 40],
    ])(
      "goes with %i labels of %i characters, which is more than Marfa holds",
      async (count, length) => {
        const labels = Array.from(
          { length: count },
          (_, at) => `${String(at)}-${"l".repeat(length)}`,
        );
        const { id } = await placed("1", { labels });
        await binned(id);
        expect(standing()).toEqual([]);
        expect(summary()).not.toContain("refused");
      },
    );

    it.each([
      ["completed", { checked: true, completed_at: "2026-12-20T08:00:00Z" }],
      ["deleted", { is_deleted: true }],
    ])(
      "is as Todoist had it where the answer to the last reading is a full one, which leaves out a task just %s",
      async (what, to) => {
        const { id } = await placed("1", { description: "Old" });
        duringRun(() => {
          todoist.edit("1", { ...to, description: "Last" });
          todoist.answersInFull = true;
        });
        await binned(id);
        expect(todoist.answersInFull).toBe(false);
        expect(standing()).toEqual([]);
        marfa.restore(id);
        await landed();
        await landed();
        expect(standing()).toMatchObject([
          what === "completed"
            ? { description: "Last", checked: true }
            : { description: "Old", checked: false },
        ]);
      },
    );

    it("is still in Todoist when what Todoist changed is too long to keep, until a run has read it", async () => {
      const { id } = await placed("1", { description: "Old" });
      const description = "x".repeat(9000);
      todoist.edit("1", { description });
      await binned(id);
      await landed();
      expect(todoist.commands()).toEqual([]);
      expect(summary()).toContain(
        `the vendor changed description of ${id} just before it went to the bin, and Marfa has no room to keep that for a restore`,
      );
      marfa.restore(id);
      await landed();
      expect(marfa.byId(id).properties["description"]).toBe(description);
      await binned(id);
      expect(standing()).toEqual([]);
    });

    it("has all that version 0.0.61 kept of it", async () => {
      mapOnto();
      todoist.put(todoist.task("1", full));
      await landed();
      await binned(note().id);
      const kept = marfa.agreements.get(note().id)?.record["beforeTrash"];
      expect(kept).toHaveProperty("theirs");
      Reflect.deleteProperty(kept as object, "theirs");
      marfa.restore(note().id);
      await landed();
      expect(standing()).toMatchObject([full]);
    });

    it("is still in Todoist when what the mapping leaves out is too long to keep", async () => {
      mapOnto();
      todoist.put(todoist.task("1", { description: "x".repeat(9000) }));
      await landed();
      await binned(note().id);
      expect(standing()).toHaveLength(1);
      expect(todoist.commands("item_delete")).toEqual([]);
      expect(summary()).toContain(
        "Marfa leaves out the description and project of task 1, which is too long to keep for a restore, so it stays in Todoist though it is in the bin in Marfa",
      );
    });

    it("has all it held when Todoist's answer to the delete was lost and it was sent again", async () => {
      mapOnto();
      todoist.put(todoist.task("1", full));
      await landed();
      todoist.loseAnswer("item_delete", 6);
      marfa.trash(note().id);
      await once();
      expect(standing()).toEqual([]);
      await landed();
      marfa.restore(note().id);
      await landed();
      expect(standing()).toMatchObject([full]);
    });

    describe("completed in Todoist before any run read that", () => {
      const at = "2026-12-20T08:00:00Z";
      const completedThere = async (
        inMarfa?: Record<string, unknown>,
      ): Promise<string> => {
        const { id } = await placed("1", {});
        todoist.edit("1", { checked: true, completed_at: at });
        if (inMarfa !== undefined) marfa.edit(id, inMarfa);
        await binned(id);
        return id;
      };

      it("is completed again, on its row too", async () => {
        const id = await completedThere();
        marfa.restore(id);
        await landed();
        await landed();
        expect(standing()).toMatchObject([{ checked: true, completed_at: at }]);
        expect(marfa.byId(id).properties["status"]).toBe("completed");
      });

      it("is open again where Todoist had opened a task the row calls completed", async () => {
        const { id } = await placed("1", {});
        todoist.edit("1", { checked: true, completed_at: at });
        await landed();
        expect(marfa.byId(id).properties["status"]).toBe("completed");
        todoist.edit("1", { checked: false, completed_at: null });
        await binned(id);
        marfa.restore(id);
        await landed();
        await landed();
        expect(standing()).toMatchObject([{ checked: false }]);
        expect(marfa.byId(id).properties["status"]).toBe("not_started");
      });

      it("is open where the person set its status in the bin", async () => {
        const id = await completedThere();
        marfa.edit(id, { status: "in_progress" });
        await landed();
        marfa.restore(id);
        await landed();
        await landed();
        expect(standing()).toMatchObject([{ checked: false }]);
        expect(marfa.byId(id).properties["status"]).toBe("in_progress");
      });

      it("is open where the person set its status before the bin", async () => {
        const id = await completedThere({ status: "in_progress" });
        await landed();
        marfa.restore(id);
        await landed();
        await landed();
        expect(standing()).toMatchObject([{ checked: false }]);
        expect(marfa.byId(id).properties["status"]).toBe("in_progress");
      });
    });

    it("is said to be gone from Todoist when it can't be made again", async () => {
      mapOnto();
      todoist.put(todoist.task("1", full));
      await landed();
      await binned(note().id);
      marfa.restore(note().id);
      todoist.scriptCommand("item_add", {
        error_code: 20,
        error: "Invalid argument value",
        http_code: 400,
      });
      await landed();
      expect(summary()).toContain("task 1 itself is gone from Todoist");
    });

    it("names what isn't known when it was gone from Todoist before the bin", async () => {
      mapOnto({ title: { from: "title" }, body: { from: "description" } });
      todoist.put(todoist.task("1", full));
      await landed();
      todoist.delete("1");
      await binned(note().id);
      marfa.restore(note().id);
      await landed();
      expect(standing()).toMatchObject([
        { content: "One", description: "Notes one", priority: 1 },
      ]);
      expect(summary()).toContain(
        `of task 1, which the mapping leaves out, aren't known, so ${note().id} was made again in Todoist without them`,
      );
    });

    it.each([
      ["their labels", { labels: ["Home"] }, "labels"],
      ["a deadline", { deadline: { date: "2027-01-02" } }, "deadline"],
    ])(
      "is still in Todoist, with a condition, when its subtasks hold %s, which their rows do not",
      async (_what, held, word) => {
        const { id } = await placed("1", {});
        todoist.put(
          todoist.task("2", { parent_id: "1" }),
          todoist.task("3", { parent_id: "2", ...held }),
        );
        withoutTags();
        await landed();
        await binned(id);
        expect(todoist.commands()).toEqual([]);
        expect(standing()).toHaveLength(3);
        expect(summary()).toContain(
          `task 1 stays in Todoist though it is in the bin in Marfa: its subtasks hold details that Marfa leaves out, such as the ${word} of task 3, so Marfa couldn't bring them back; to delete it, delete it in Todoist`,
        );
        await landed();
        expect(summary()).toContain("task 1 stays in Todoist");
        marfa.restore(id);
        await landed();
        expect(marfa.byId(id).state).toBe("active");
        expect(todoist.commands()).toEqual([]);
        expect(summary()).not.toContain("task 1 stays in Todoist");
        await binned(id);
        expect(summary()).toContain("task 1 stays in Todoist");
        marfa.purgeById(id);
        await landed();
        expect(standing()).toEqual([]);
      },
    );

    it("is still in Todoist, saying what would be lost, when the mapping leaves out the status of a completed subtask", async () => {
      mapOnto();
      todoist.put(
        todoist.task("1"),
        todoist.task("2", {
          parent_id: "1",
          checked: true,
          completed_at: completedAt,
        }),
      );
      await landed();
      await binned(marfa.row(`${todoist.account}:1`).id);
      expect(todoist.commands()).toEqual([]);
      expect(summary()).toContain(
        "the completion, project, and parent task of task 2",
      );
    });

    it("goes with its subtasks when their rows hold all of them, and each row brings its own back", async () => {
      const { id } = await placed("1", {});
      const child = await placed("2", {
        ...full,
        deadline: null,
        duration: null,
        parent_id: "1",
      });
      await binned(id);
      expect(todoist.commands().map(({ type }) => type)).toEqual([
        "item_delete",
      ]);
      expect(standing()).toEqual([]);
      await landed();
      expect(marfa.byId(child.id).state).toBe("archived");
      marfa.restore(id);
      marfa.transition(child.id, "active");
      await landed();
      await landed();
      expect(standing()).toMatchObject([
        { content: "Task 1" },
        { content: "One", labels: ["Home", "Work"] },
      ]);
    });

    it("waits for a run to read a subtask completed since the last, then goes", async () => {
      const { id } = await placed("1", {});
      const child = await placed("2", { parent_id: "1" });
      todoist.edit("2", { checked: true, completed_at: completedAt });
      await binned(id);
      expect(standing()).toHaveLength(2);
      expect(summary()).toContain(
        "task 1 stays in Todoist though it is in the bin in Marfa: its subtask 2 is completed in Todoist and not in Marfa, so Marfa couldn't bring it back as it is; to delete it anyway, complete the subtask in Marfa or delete task 1 in Todoist",
      );
      await landed();
      expect(standing()).toEqual([]);
      expect(marfa.byId(child.id).properties["status"]).toBe("completed");
    });

    it("brings what Todoist changed while it was in the bin once it is restored", async () => {
      todoist.put(
        todoist.task("2", {
          parent_id: "1",
          duration: { amount: 30, unit: "minute" },
        }),
      );
      const parent = await placed("1", { content: "First" });
      const other = await synced("3");
      marfa.trash(parent.id);
      await landed();
      todoist.edit("1", { content: "From Todoist" });
      await landed();
      todoist.edit("3", { content: "Another change" });
      await landed();
      marfa.transition(parent.id, "active");
      await landed();
      expect(marfa.byId(parent.id).properties["title"]).toBe("From Todoist");
      const asked = todoist.received.length;
      await landed();
      expect(todoist.received.slice(asked)).toHaveLength(1);
      expect(marfa.byId(other.id).properties["title"]).toBe("Another change");
    });

    it("is still in Todoist while Marfa has no item for its subtask, as after a purge that was never sent", async () => {
      const { id } = await placed("1", {});
      const child = await placed("2", { parent_id: "1" });
      marfa.purgeById(child.id);
      await once({ todoist_read_only: true });
      await landed();
      await binned(id);
      await landed();
      expect(todoist.commands()).toEqual([]);
      expect(summary()).toContain(
        "task 1 stays in Todoist though it is in the bin in Marfa: Marfa has no item for its subtask 2, so it couldn't bring it back; to delete it anyway, delete task 1 in Todoist",
      );
    });

    it("is still in Todoist when Todoist refuses to list its completed subtasks", async () => {
      const { id } = await placed("1", {});
      await placed("2", { parent_id: "1" });
      todoist.refuseNext(403, {
        when: ({ path }) => path.includes("/completed/"),
      });
      await binned(id);
      expect(todoist.commands()).toEqual([]);
      expect(summary()).toContain(
        "Todoist refused to list its completed subtasks",
      );
    });

    it("has a field that a mapping saved while it was in the bin carries for the first time", async () => {
      mapOnto();
      todoist.put(todoist.task("1", full));
      await landed();
      await binned(note().id);
      mapOnto({
        title: { from: "title" },
        body: { from: "description" },
        when: { from: "due_at" },
      });
      await landed();
      marfa.restore(note().id);
      await landed();
      await landed();
      expect(standing()).toMatchObject([full]);
      expect(note().properties).toMatchObject({
        body: "Notes one",
        when: "2026-12-30T10:00:00.000Z",
      });
    });

    it.each([
      {
        due: {
          date: "2027-05-01",
          string: "every 1 may",
          lang: "en",
          is_recurring: true,
        },
      },
      { due: { date: "2026-12-30T10:00:00", timezone: null } },
    ])(
      "is due as it was when the account's zone changed while it was in the bin: %j",
      async (held) => {
        const { id } = await placed("1", held);
        await binned(id);
        todoist.renameZone("America/Los_Angeles");
        await landed();
        marfa.restore(id);
        await landed();
        expect(standing()).toMatchObject([held]);
      },
    );

    it("is said to be open when Todoist refuses to complete it again", async () => {
      const { id } = await placed("1", {
        checked: true,
        completed_at: completedAt,
      });
      await binned(id);
      marfa.restore(id);
      todoist.scriptCommand("item_complete", {
        error_code: 20,
        error: "Invalid argument value",
        http_code: 400,
      });
      await landed();
      expect(standing()).toMatchObject([{ checked: false }]);
      expect(summary()).toContain(
        `${id} was completed, and is open now that it was made again`,
      );
      await landed();
      expect(marfa.byId(id).properties["status"]).toBe("not_started");
    });

    it("is under its parent again when both went to the bin and came back together", async () => {
      mapOnto();
      todoist.put(
        todoist.task("1", full),
        todoist.task("2", { ...full, parent_id: "1" }),
      );
      await landed();
      const rows = ["2", "1"].map((id) =>
        marfa.row(`${todoist.account}:${id}`),
      );
      for (const { id } of rows) marfa.trash(id);
      await landed();
      expect(standing()).toEqual([]);
      for (const { id } of rows) marfa.restore(id);
      await landed();
      await landed();
      expect(standing()).toMatchObject([full, { priority: 4 }]);
      expect(standing()[1]?.parent_id).toBe(standing()[0]?.id);
      await landed();
      expect(rows.map(({ id }) => marfa.byId(id).state)).toEqual([
        "active",
        "active",
      ]);
      expect(standing()).toHaveLength(2);
    });

    it("is a task of its own, with a condition, when its parent stays gone", async () => {
      mapOnto();
      todoist.put(
        todoist.task("1"),
        todoist.task("2", { ...full, parent_id: "1" }),
      );
      await landed();
      const child = marfa.row(`${todoist.account}:2`);
      await binned(child.id);
      await binned(marfa.row(`${todoist.account}:1`).id);
      marfa.restore(child.id);
      await landed();
      expect(standing()).toMatchObject([{ ...full, parent_id: null }]);
      expect(summary()).toContain(
        `Todoist no longer has the task ${child.id} was a subtask of, so ${child.id} was made again as a task of its own`,
      );
    });
  });
});

describe("a field cleared in Marfa that Todoist filled and Marfa did not take", () => {
  it.each([
    ["alone", {}],
    ["beside an edit", { title: "New" }],
  ])(
    "is not sent where an outage kept the person's own value waiting and it is cleared %s, and is back once Todoist next sends the task",
    async (_how, also) => {
      const row = await synced("a");
      todoist.put(
        todoist.task("a", {
          content: "Task a",
          description: "Todoist's",
          due: { date: "2026-12-30T10:00:00Z" },
        }),
      );
      marfa.edit(row.id, {
        description: "Mine",
        due_at: "2026-12-24T09:00:00.000Z",
        precision: "time",
      });
      for (let i = 0; i < 4; i += 1)
        todoist.refuseNext(503, {
          when: (request) => request.commands !== undefined,
        });
      await landed();
      expect(marfa.byId(row.id).properties["description"]).toBe("Mine");
      const before = todoist.commands("item_update").length;
      marfa.edit(row.id, {
        ...also,
        description: null,
        due_at: null,
        precision: null,
      });
      await landed();
      await landed();
      expect(
        todoist
          .commands("item_update")
          .slice(before)
          .map(({ args }) => args),
      ).toEqual("title" in also ? [{ id: "a", content: "New" }] : []);
      todoist.edit("a", { priority: 4 });
      await landed();
      expect(marfa.byId(row.id).properties).toMatchObject({
        description: "Todoist's",
        due_at: "2026-12-30T10:00:00.000Z",
      });
    },
    20_000,
  );

  it("is sent as empty after Todoist could not read the recurrence a task was made with", async () => {
    todoist.put(todoist.task("seed"));
    const row = personsRow({
      title: "Stretch",
      status: "not_started",
      recurrence_text: "zzqx blorp",
      due_at: "2026-10-05T00:00:00.000Z",
      precision: "day",
    });
    await landed();
    await landed();
    const before = todoist.commands("item_update").length;
    marfa.edit(row.id, {
      due_at: null,
      precision: null,
      recurrence_text: null,
    });
    await landed();
    const made = String(marfa.byId(row.id).properties["todoist_id"]);
    expect(
      todoist
        .commands("item_update")
        .slice(before)
        .map(({ args }) => args),
    ).toEqual([{ id: made, due: null }]);
    expect(todoist.tasks.get(made)?.due).toBeNull();
  });
});

describe("a row Todoist knows", () => {
  it("sends only the fields that changed, a cleared description as empty and a lost due date as null", async () => {
    const row = await synced("a");
    marfa.edit(row.id, {
      title: "Task a, renamed",
      description: "Now with details",
      priority: "urgent",
      due_at: "2026-09-30T23:00:00.000Z",
      precision: "day",
      timezone: "Europe/London",
    });
    await landed();
    expect(todoist.commands("item_update").map((c) => c.args)).toEqual([
      {
        id: "a",
        content: "Task a, renamed",
        description: "Now with details",
        priority: 4,
        due: { date: "2026-10-01" },
      },
    ]);
    expect(todoist.tasks.get("a")?.content).toBe("Task a, renamed");
    expect(todoist.tasks.get("a")?.priority).toBe(4);

    const current = marfa.byId(row.id);
    const { description, due_at, precision, ...rest } = current.properties;
    expect(description).toBe("Now with details");
    expect(due_at).toBe("2026-09-30T23:00:00.000Z");
    expect(precision).toBe("day");
    marfa.rewrite(`${todoist.account}:a`, rest);
    await landed();
    expect(todoist.commands("item_update").at(-1)?.args).toEqual({
      id: "a",
      description: "",
      due: null,
    });
    expect(todoist.tasks.get("a")?.due).toBeNull();
  });

  it("closes a task the row completes, and reopens one the row reopens", async () => {
    const row = await synced("a");
    marfa.edit(row.id, {
      status: "completed",
      completed_at: completedAt,
    });
    await landed();
    expect(todoist.commands("item_close").map((c) => c.args)).toEqual([
      { id: "a" },
    ]);
    expect(todoist.tasks.get("a")?.checked).toBe(true);

    // Todoist's task door answers a completed task, checked, so the reopen
    // is sent on the read like any other change.
    const { completed_at, ...reopened } = marfa.byId(row.id).properties;
    expect(completed_at).toBeDefined();
    marfa.rewrite(`${todoist.account}:a`, {
      ...reopened,
      status: "not_started",
    });
    await landed();
    expect(todoist.commands("item_uncomplete").map((c) => c.args)).toEqual([
      { id: "a" },
    ]);
    expect(todoist.tasks.get("a")?.checked).toBe(false);
    expect(todoist.commands("item_update")).toEqual([]);
  });

  it("is reopened when its ticket is set to not_started, from the backlog too", async () => {
    marfa.mapOntoTickets("task");
    todoist.put(todoist.task("a"));
    await landed();
    todoist.complete("a");
    await landed();
    const { id } = marfa.row(`${todoist.account}:a`);
    expect(marfa.byId(id).properties["status"]).toBe("completed");
    marfa.edit(id, { status: "backlog" });
    await landed();
    await landed();
    expect(marfa.byId(id).properties["status"]).toBe("backlog");
    expect(todoist.tasks.get("a")?.checked).toBe(true);
    marfa.edit(id, { status: "not_started" });
    await landed();
    expect(marfa.byId(id).properties["status"]).toBe("not_started");
    expect(todoist.tasks.get("a")?.checked).toBe(false);
  });

  it("reopens the ticket that completed it, where it's reopened in Todoist before the next read", async () => {
    marfa.mapOntoTickets("task");
    const { id } = await synced("a");
    marfa.edit(id, { status: "completed" });
    await landed();
    expect(todoist.tasks.get("a")?.checked).toBe(true);
    todoist.reopen("a");
    await landed();
    expect(marfa.byId(id).properties["status"]).toBe("not_started");
    expect(todoist.tasks.get("a")?.checked).toBe(false);
  });

  it("keeps in_progress and canceled while the task is open, after the connector's state is cleared", async () => {
    const doing = await synced("a");
    const dropped = await synced("b");
    marfa.edit(doing.id, { status: "in_progress" });
    marfa.edit(dropped.id, { status: "canceled" });
    await landed();
    const sent = todoist.commands().length;
    marfa.states.clear();
    marfa.agreements.clear();
    await landed();
    await landed();
    expect(todoist.commands()).toHaveLength(sent);
    expect(marfa.byId(doing.id).properties["status"]).toBe("in_progress");
    expect(marfa.byId(dropped.id).properties["status"]).toBe("canceled");

    todoist.put(todoist.task("a", { checked: true }));
    await landed();
    expect(marfa.byId(doing.id).properties["status"]).toBe("completed");
  });

  it.each([
    ["Todoist's", "2099-01-01T00:00:00.000000Z", "not_started"],
    ["Marfa's", "2026-09-24T18:00:00.000000Z", "canceled"],
  ])(
    "leaves a task canceled in Marfa and reopened in Todoist to the later change, here %s",
    async (_later, updated, status) => {
      const row = await synced("a");
      todoist.complete("a");
      await landed();
      expect(marfa.byId(row.id).properties["status"]).toBe("completed");
      marfa.edit(row.id, { status: "canceled" });
      todoist.put(todoist.task("a", { checked: false, updated_at: updated }));
      await landed();
      expect(marfa.byId(row.id).properties["status"]).toBe(status);
      expect(summary()).toMatch(/conflicts 1/);
    },
  );

  it("treats a task open after a cancel is sent as the cancel's own reading, and a later reopening as the vendor's", async () => {
    const row = await synced("a");
    todoist.complete("a");
    await landed();
    marfa.edit(row.id, { status: "canceled" });
    await landed();
    const agreed = (): Record<string, string> | undefined =>
      (
        marfa.agreements.get(row.id)?.record as
          { vendor: Record<string, string> } | undefined
      )?.vendor;
    expect(agreed()?.["status"]).toBe(mark("canceled"));
    const sent = todoist.commands().length;
    await landed();
    await landed();
    expect(marfa.byId(row.id).properties["status"]).toBe("canceled");
    expect(agreed()?.["status"]).toBe(mark("not_started"));

    todoist.complete("a");
    await landed();
    expect(marfa.byId(row.id).properties["status"]).toBe("completed");
    todoist.reopen("a");
    await landed();
    expect(marfa.byId(row.id).properties["status"]).toBe("not_started");
    expect(todoist.commands()).toHaveLength(sent);
  });

  it("does not close or reopen a task when a title edit is the only change", async () => {
    const row = await synced("a");
    const record = marfa.agreements.get(row.id)?.record as {
      vendor: Record<string, string>;
      marfa: Record<string, string>;
    };
    const completed = mark("completed");
    marfa.agreements.set(row.id, {
      waiting: false,
      updated_at: row.updated_at,
      record: {
        ...record,
        vendor: { ...record.vendor, status: completed },
        marfa: { ...record.marfa, status: completed },
      },
    });
    marfa.edit(row.id, { status: "completed", title: "Task a, renamed" });
    await landed();
    expect(todoist.commands("item_close")).toEqual([]);
    expect(todoist.commands("item_uncomplete")).toEqual([]);
    expect(todoist.tasks.get("a")?.checked).toBe(false);
    expect(todoist.tasks.get("a")?.content).toBe("Task a, renamed");

    const notStarted = mark("not_started");
    const held = marfa.agreements.get(row.id);
    const again = held?.record as typeof record;
    marfa.agreements.set(row.id, {
      waiting: false,
      updated_at: held?.updated_at ?? row.updated_at,
      record: {
        ...again,
        vendor: { ...again.vendor, status: notStarted },
        marfa: { ...again.marfa, status: notStarted },
      },
    });
    const reopened = todoist.tasks.get("a");
    if (reopened === undefined) throw new Error("missing task a");
    reopened.checked = true;
    marfa.edit(row.id, {
      status: "not_started",
      title: "Task a, reopened in name only",
    });
    await landed();
    expect(todoist.commands("item_uncomplete")).toEqual([]);
    expect(todoist.tasks.get("a")?.checked).toBe(true);
    expect(todoist.commands("item_update").at(-1)?.args).toMatchObject({
      id: "a",
      content: "Task a, reopened in name only",
    });
  });

  it("does not close a task it makes when the completed status is already agreed", async () => {
    todoist.put(todoist.task("seed"));
    const row = personsRow({
      title: "Already agreed",
      status: "completed",
      completed_at: "2026-09-25T09:00:00.000Z",
    });
    const completed = mark("completed");
    marfa.agreements.set(row.id, {
      waiting: false,
      updated_at: row.updated_at,
      record: {
        vendor: { status: completed },
        marfa: { status: completed },
        state: "active",
      },
    });
    await landed();
    expect(todoist.commands("item_add")).toHaveLength(1);
    expect(todoist.commands("item_close")).toEqual([]);
    const madeId = String(marfa.byId(row.id).properties["todoist_id"]);
    expect(todoist.tasks.get(madeId)?.checked).toBe(false);
  });

  it("deletes the task when the row is trashed, and carries nothing when it is archived", async () => {
    const a = await synced("a");
    const b = await synced("b");
    marfa.trash(a.id);
    marfa.transition(b.id, "archived");
    await landed();
    expect(todoist.commands().map((c) => [c.type, c.args["id"]])).toEqual([
      ["item_delete", "a"],
    ]);
    expect(todoist.tasks.get("a")?.is_deleted).toBe(true);
    expect(todoist.tasks.get("b")?.is_deleted).toBe(false);
  });

  it("deletes a recurring task when the row is trashed, where closing it would move it to its next occurrence", async () => {
    todoist.put(
      todoist.task("r", {
        due: { date: "2026-09-27", is_recurring: true, string: "every day" },
      }),
    );
    await landed();
    const row = marfa.row(`${todoist.account}:r`);
    marfa.trash(row.id);
    await landed();
    expect(todoist.commands().map((c) => [c.type, c.args["id"]])).toEqual([
      ["item_delete", "r"],
    ]);
    expect(todoist.tasks.get("r")?.is_deleted).toBe(true);
    expect(marfa.byId(row.id).state).toBe("trashed");
  });

  it("sends nothing when the task already matches the row", async () => {
    const row = await synced("a");
    marfa.edit(row.id, { title: "Task a" });
    await landed();
    expect(
      todoist.received.filter((r) => /^\/api\/v1\/tasks\/[^/]+$/.test(r.path)),
    ).toHaveLength(0);
    expect(todoist.commands()).toEqual([]);
    expect(summary()).toMatch(/pushed 0, its own writes 2, conflicts 0/);
  });

  it("refuses an edit to a task Todoist answers 404 for, leaves the row active, and the run lands", async () => {
    const row = await synced("a");
    todoist.tasks.delete("a");
    marfa.edit(row.id, { title: "Task a, renamed" });
    await landed();
    expect(todoist.commands()).toEqual([]);
    expect(summary()).toContain(
      `the change to ${row.id} was refused, so it waits until the row changes in Marfa: Todoist does not answer task a for this token`,
    );
    expect(marfa.byId(row.id).state).toBe("active");
  });

  it("moves a recurring task's due date by its recurrence and the new date, so it stays recurring", async () => {
    todoist.put(
      todoist.task("r", {
        due: {
          date: "2026-10-01",
          string: "every day",
          lang: "en",
          is_recurring: true,
          timezone: null,
        },
      }),
      todoist.task("t", {
        due: {
          date: "2026-10-01T10:00:00",
          string: "every day at 10:00",
          lang: "en",
          is_recurring: true,
          timezone: null,
        },
      }),
    );
    await landed();
    const daily = marfa.row(`${todoist.account}:r`);
    const timed = marfa.row(`${todoist.account}:t`);
    marfa.edit(daily.id, {
      due_at: "2026-10-04T23:00:00.000Z",
      precision: "day",
    });
    marfa.edit(timed.id, {
      due_at: "2026-10-05T09:00:00.000Z",
      precision: "time",
    });
    await landed();
    expect(todoist.commands("item_update").map((c) => c.args)).toEqual([
      { id: "r", due: { string: "every day", lang: "en", date: "2026-10-05" } },
      {
        id: "t",
        due: {
          string: "every day at 10:00",
          lang: "en",
          date: "2026-10-05T10:00:00",
        },
      },
    ]);
    expect(todoist.tasks.get("r")?.due).toMatchObject({
      date: "2026-10-05",
      string: "every day",
      is_recurring: true,
    });
    expect(todoist.tasks.get("t")?.due).toMatchObject({
      date: "2026-10-05T10:00:00",
      is_recurring: true,
      timezone: null,
    });
    await landed();
    expect(todoist.commands("item_update")).toHaveLength(2);
  });
});

describe("a due date moved in Marfa", () => {
  it.each(["America/New_York", "Pacific/Kiritimati", "Pacific/Pago_Pago"])(
    "stays on the day it names in %s, whether a date or an instant in the task's own zone",
    async (zone) => {
      todoist.timezone = zone;
      const plain = await synced("1");
      const zoned = await synced("2");
      marfa.edit(plain.id, { due_at: "2031-07-04" });
      marfa.edit(zoned.id, {
        due_at: "2031-07-04T15:00:00.000Z",
        precision: "day",
        timezone: "Asia/Tokyo",
      });
      await landed();
      const sent = todoist.commands("item_update").map((c) => c.args);
      expect(sent).toEqual([
        { id: "1", due: { date: "2031-07-04" } },
        { id: "2", due: { date: "2031-07-05" } },
      ]);
      marfa.edit(zoned.id, { timezone: "America/New_York" });
      await landed();
      await landed();
      expect(todoist.commands("item_update")).toHaveLength(sent.length);
    },
  );

  it("keeps a fixed time in the task's own zone, recurring or not", async () => {
    const inZone = {
      date: "2026-10-01T14:00:00Z",
      lang: "en",
      timezone: "America/New_York",
    };
    todoist.put(
      todoist.task("r", {
        due: { ...inZone, string: "every day at 10:00", is_recurring: true },
      }),
      todoist.task("o", {
        due: { ...inZone, string: "Oct 1 10:00", is_recurring: false },
      }),
    );
    await landed();
    for (const id of ["r", "o"]) {
      marfa.edit(marfa.row(`${todoist.account}:${id}`).id, {
        due_at: "2026-10-12T14:00:00.000Z",
        precision: "time",
      });
    }
    await landed();
    expect(todoist.commands("item_update").map((c) => c.args)).toEqual([
      {
        id: "r",
        due: {
          string: "every day at 10:00",
          lang: "en",
          date: "2026-10-12T14:00:00Z",
          timezone: "America/New_York",
        },
      },
      {
        id: "o",
        due: { date: "2026-10-12T14:00:00Z", timezone: "America/New_York" },
      },
    ]);
    for (const id of ["r", "o"]) {
      expect(todoist.tasks.get(id)?.due).toMatchObject({
        date: "2026-10-12T14:00:00Z",
        timezone: "America/New_York",
      });
    }
    await landed();
    expect(todoist.commands("item_update")).toHaveLength(2);
  });

  it("moves a recurring task between a whole day and a time, as Todoist keeps the date sent", async () => {
    todoist.put(
      todoist.task("d", {
        due: {
          date: "2026-10-01",
          string: "every day",
          lang: "en",
          is_recurring: true,
          timezone: null,
        },
      }),
      todoist.task("t", {
        due: {
          date: "2026-10-01T10:00:00",
          string: "every day at 10:00",
          lang: "en",
          is_recurring: true,
          timezone: null,
        },
      }),
    );
    await landed();
    marfa.edit(marfa.row(`${todoist.account}:d`).id, {
      due_at: "2026-10-12T08:00:00.000Z",
      precision: "time",
    });
    marfa.edit(marfa.row(`${todoist.account}:t`).id, {
      due_at: "2026-10-11T23:00:00.000Z",
      precision: "day",
    });
    await landed();
    expect(todoist.tasks.get("d")?.due).toMatchObject({
      date: "2026-10-12T08:00:00Z",
      string: "every day",
      is_recurring: true,
    });
    expect(todoist.tasks.get("t")?.due).toMatchObject({
      date: "2026-10-12",
      string: "every day at 10:00",
      is_recurring: true,
    });
    await landed();
    expect(todoist.commands("item_update")).toHaveLength(2);
    expect(marfa.row(`${todoist.account}:d`).properties).toMatchObject({
      due_at: "2026-10-12T08:00:00.000Z",
      precision: "time",
    });
    expect(marfa.row(`${todoist.account}:t`).properties).toMatchObject({
      due_at: "2026-10-11T23:00:00.000Z",
      precision: "day",
    });
  });
});

describe("a zone set in Marfa", () => {
  it("is sent with a time made in Marfa", async () => {
    todoist.put(todoist.task("seed"));
    personsRow({
      title: "Call New York",
      due_at: "2026-10-01T14:00:00.000Z",
      precision: "time",
      timezone: "America/New_York",
      status: "not_started",
    });
    await landed();
    expect(todoist.commands("item_add").map((c) => c.args["due"])).toEqual([
      { date: "2026-10-01T14:00:00Z", timezone: "America/New_York" },
    ]);
  });

  it("fixes a time in the zone the row names, at the instant it holds, and a cleared zone sends nothing", async () => {
    todoist.put(
      todoist.task("f", {
        due: {
          date: "2026-10-01T10:00:00",
          string: "every day at 10:00",
          lang: "en",
          is_recurring: true,
          timezone: null,
        },
      }),
      todoist.task("z", {
        due: {
          date: "2026-10-01T14:00:00Z",
          string: "Oct 1 10:00",
          lang: "en",
          is_recurring: false,
          timezone: "America/New_York",
        },
      }),
      todoist.task("c", {
        due: {
          date: "2026-10-01T14:00:00Z",
          string: "Oct 1 10:00",
          lang: "en",
          is_recurring: false,
          timezone: "America/New_York",
        },
      }),
    );
    await landed();
    expect(marfa.row(`${todoist.account}:f`).properties["timezone"]).toBe(
      "Europe/London",
    );
    marfa.edit(marfa.row(`${todoist.account}:f`).id, {
      timezone: "America/New_York",
    });
    marfa.edit(marfa.row(`${todoist.account}:z`).id, {
      timezone: "Asia/Tokyo",
    });
    marfa.edit(marfa.row(`${todoist.account}:c`).id, { timezone: null });
    await landed();
    expect(
      todoist.commands("item_update").map((c) => [c.args["id"], c.args["due"]]),
    ).toEqual([
      [
        "f",
        {
          string: "every day at 10:00",
          lang: "en",
          date: "2026-10-01T09:00:00Z",
          timezone: "America/New_York",
        },
      ],
      ["z", { date: "2026-10-01T14:00:00Z", timezone: "Asia/Tokyo" }],
    ]);
    await landed();
    expect(todoist.commands("item_update")).toHaveLength(2);
    expect(marfa.row(`${todoist.account}:f`).properties).toMatchObject({
      due_at: "2026-10-01T09:00:00.000Z",
      timezone: "America/New_York",
    });
    expect(marfa.row(`${todoist.account}:z`).properties).toMatchObject({
      due_at: "2026-10-01T14:00:00.000Z",
      timezone: "Asia/Tokyo",
    });
  });
});

describe("a floating time moved across a change of the clocks", () => {
  it("is fixed in the account's zone in the hour the clocks repeat, and floats in the hour after they skip one", async () => {
    const floating = {
      date: "2026-10-01T10:00:00",
      string: "every day at 10:00",
      lang: "en",
      is_recurring: true,
      timezone: null,
    };
    todoist.put(
      todoist.task("back", { due: floating }),
      todoist.task("forward", { due: floating }),
    );
    await landed();
    marfa.edit(marfa.row(`${todoist.account}:back`).id, {
      due_at: "2026-10-25T01:30:00.000Z",
      precision: "time",
    });
    marfa.edit(marfa.row(`${todoist.account}:forward`).id, {
      due_at: "2026-03-29T01:30:00.000Z",
      precision: "time",
    });
    await landed();
    expect(
      todoist.commands("item_update").map((c) => [c.args["id"], c.args["due"]]),
    ).toEqual([
      [
        "back",
        {
          string: "every day at 10:00",
          lang: "en",
          date: "2026-10-25T01:30:00Z",
          timezone: "Europe/London",
        },
      ],
      [
        "forward",
        {
          string: "every day at 10:00",
          lang: "en",
          date: "2026-03-29T02:30:00",
        },
      ],
    ]);
    await landed();
    expect(todoist.commands("item_update")).toHaveLength(2);
    expect(marfa.row(`${todoist.account}:back`).properties["due_at"]).toBe(
      "2026-10-25T01:30:00.000Z",
    );
    expect(marfa.row(`${todoist.account}:forward`).properties["due_at"]).toBe(
      "2026-03-29T01:30:00.000Z",
    );
  });
});

describe("an echo", () => {
  it("is not carried back: a push then a sync moves nothing, and a sync's write is read as the connector's own", async () => {
    todoist.put(todoist.task("seed"));
    const row = personsRow({ title: "Made in Marfa", status: "not_started" });
    await landed();
    expect(marfa.byId(row.id).properties["todoist_id"]).toBe("made-1");
    expect(marfa.byId(row.id).properties["url"]).toBe(
      "https://app.todoist.com/app/task/made-1",
    );
    expect(marfa.byId(row.id).properties["title"]).toBe("Made in Marfa");
    expect(marfa.byId(row.id).version).toBe(3);
    expect(summary()).toMatch(
      /^created 1, updated 1, .*pushed 1, its own writes 0, conflicts 0/,
    );

    await landed();
    expect(marfa.byId(row.id).version).toBe(3);
    expect(todoist.commands()).toHaveLength(1);
    expect(summary()).toMatch(/pushed 0, its own writes 2, conflicts 0/);

    await landed();
    expect(marfa.byId(row.id).version).toBe(3);
    expect(todoist.commands()).toHaveLength(1);
    expect(summary()).toMatch(/pushed 0, its own writes 0, conflicts 0/);
  });
});

describe("a conflict", () => {
  it("is won by Marfa when its change is later, and the row's value is carried to Todoist", async () => {
    const row = await synced("a");
    todoist.now = "2026-09-24T12:00:00.000000Z";
    todoist.edit("a", { content: "Task a, from Todoist" });
    marfa.edit(row.id, { title: "Task a, from Marfa" });
    await landed();
    expect(marfa.byId(row.id).properties["title"]).toBe("Task a, from Marfa");
    expect(todoist.tasks.get("a")?.content).toBe("Task a, from Marfa");
    expect(summary()).toMatch(/conflicts 1/);
    expect(summary()).toContain(
      `the change made in Marfa to title on ${row.id} is the later one, so the vendor's is not written and Marfa's is carried back`,
    );
  });

  it("is won by Todoist when its change is later, and nothing is carried back", async () => {
    const row = await synced("a");
    todoist.now = "2026-09-26T12:00:00.000000Z";
    todoist.edit("a", { content: "Task a, from Todoist" });
    marfa.edit(row.id, { title: "Task a, from Marfa" });
    await landed();
    expect(marfa.byId(row.id).properties["title"]).toBe("Task a, from Todoist");
    expect(todoist.tasks.get("a")?.content).toBe("Task a, from Todoist");
    expect(todoist.commands()).toEqual([]);
    expect(summary()).toMatch(/pushed 0, its own writes 1, conflicts 1/);
    expect(summary()).toContain(
      `the vendor's change to title on ${row.id} is the later one, so the change made in Marfa is not carried back`,
    );
  });

  it("keeps a description Marfa lost as a conflicted copy, and writes Todoist's", async () => {
    todoist.put(todoist.task("a", { description: "First" }));
    await landed();
    const row = marfa.row(`${todoist.account}:a`);
    todoist.now = "2026-09-26T12:00:00.000000Z";
    todoist.edit("a", { description: "Written in Todoist" });
    marfa.edit(row.id, { description: "Written in Marfa" });
    await landed();

    expect(marfa.byId(row.id).properties["description"]).toBe(
      "Written in Todoist",
    );
    expect(todoist.commands()).toEqual([]);
    expect(copies().map((copy) => copy.properties["description"])).toEqual([
      "Written in Marfa",
    ]);
    expect(summary()).toContain("conflicted copy");
  });

  it("keeps no copy of a description Todoist changed alone", async () => {
    todoist.put(todoist.task("a", { description: "First" }));
    await landed();
    const row = marfa.row(`${todoist.account}:a`);
    todoist.now = "2026-09-26T12:00:00.000000Z";
    todoist.edit("a", { description: "Written in Todoist" });
    await landed();

    expect(marfa.byId(row.id).properties["description"]).toBe(
      "Written in Todoist",
    );
    expect(copies()).toEqual([]);
  });
});

describe("a restore of a row whose task Todoist still has", () => {
  it("carries nothing over a later change in Todoist", async () => {
    const row = await synced("a");
    marfa.transition(row.id, "archived");
    await landed();
    marfa.transition(row.id, "active");
    todoist.now = "2026-09-26T12:00:00.000000Z";
    todoist.edit("a", { content: "Task a, later in Todoist" });
    await landed();
    expect(todoist.commands()).toEqual([]);
    expect(todoist.tasks.get("a")?.content).toBe("Task a, later in Todoist");
    expect(marfa.byId(row.id).properties["title"]).toBe(
      "Task a, later in Todoist",
    );
    expect(marfa.byId(row.id).state).toBe("active");
  });

  it("is decided by the conflict rule with an edit made with it, so a later change in Todoist wins", async () => {
    const row = await synced("a");
    marfa.transition(row.id, "archived");
    await landed();
    marfa.transition(row.id, "active");
    marfa.edit(row.id, { title: "Task a, back from Marfa" });
    todoist.now = "2026-09-26T12:00:00.000000Z";
    todoist.edit("a", { content: "Task a, later in Todoist" });
    await landed();
    expect(todoist.commands("item_add")).toEqual([]);
    expect(todoist.commands("item_update")).toEqual([]);
    expect(todoist.tasks.get("a")?.content).toBe("Task a, later in Todoist");
    expect(marfa.byId(row.id).properties["title"]).toBe(
      "Task a, later in Todoist",
    );
    expect(marfa.byId(row.id).state).toBe("active");
    expect(summary()).toMatch(/conflicts 1/);
  });
});

describe("Todoist's answers", () => {
  it("waits as a 429 asks and sends the command again", async () => {
    todoist.put(todoist.task("seed"));
    personsRow({ title: "Patient", status: "not_started" });
    todoist.refuseNext(429, {
      headers: { "Retry-After": "1" },
      when: (request) => request.commands !== undefined,
    });
    await landed();
    expect(todoist.commands("item_add")).toHaveLength(2);
    expect([...todoist.tasks.keys()]).toEqual(["seed", "made-1"]);
  });

  let limiting = false;
  it.each<[string, () => void]>([
    [
      "limits requests",
      () => {
        limiting = true;
        for (let at = 0; at < 20; at += 1)
          todoist.refuseNext(429, {
            headers: { "Retry-After": "1" },
            when: ({ commands }) => limiting && commands !== undefined,
          });
      },
    ],
    [
      "says nothing of the command",
      () => {
        todoist.answerNothing("item_close");
      },
    ],
  ])(
    "takes a completion there after one made in Marfa while Todoist %s, and undone",
    async (_, fails) => {
      const { id } = await synced("a");
      marfa.edit(id, { status: "completed" });
      fails();
      await landed();
      limiting = false;
      expect(todoist.tasks.get("a")?.checked).toBe(false);
      marfa.edit(id, { status: "not_started" });
      await landed();
      await landed();
      todoist.complete("a");
      await landed();
      expect(marfa.byId(id).properties["status"]).toBe("completed");
      expect(todoist.tasks.get("a")?.checked).toBe(true);
      expect(todoist.commands("item_uncomplete")).toEqual([]);
    },
  );

  it("tries again after a server error", async () => {
    todoist.put(todoist.task("seed"));
    personsRow({ title: "Patient", status: "not_started" });
    todoist.refuseNext(503, {
      when: (request) => request.commands !== undefined,
    });
    await landed();
    expect(todoist.commands("item_add")).toHaveLength(2);
    expect([...todoist.tasks.keys()]).toEqual(["seed", "made-1"]);
  });

  it("stops for the owner when the token is refused on a push, never prints it, and sends the change once a token works", async () => {
    todoist.put(todoist.task("seed"));
    personsRow({ title: "Refused", status: "not_started" });
    todoist.refuseNext(401, {
      when: (request) => request.commands !== undefined,
    });
    const { code, output } = await once();
    expect(code).toBe(4);
    expect(output).toContain("Todoist refused todoist_api_token (HTTP 401)");
    expect(output).not.toContain(token);
    expect(JSON.stringify(marfa.runs)).not.toContain(token);
    await landed();
    expect([...todoist.tasks.values()].map(({ content }) => content)).toEqual([
      todoist.tasks.get("seed")?.content,
      "Refused",
    ]);
  });

  it("keeps an edit Todoist refused, unsent and not taken back by the next read, until the row changes", async () => {
    const row = await synced("a");
    marfa.edit(row.id, { title: "Task a, renamed" });
    todoist.scriptCommand("item_update", {
      error_code: 20,
      error: "Invalid argument value",
      http_code: 400,
    });
    await landed();
    expect(summary()).toContain(
      `the change to ${row.id} was refused, so it waits until the row changes in Marfa: Todoist refused updating task a: Invalid argument value (20)`,
    );
    expect(todoist.tasks.get("a")?.content).toBe("Task a");
    todoist.edit("a", { description: "Edited in Todoist" });
    await landed();
    expect(todoist.commands("item_update")).toHaveLength(1);
    expect(marfa.byId(row.id).properties).toMatchObject({
      title: "Task a, renamed",
      description: "Edited in Todoist",
    });
    expect(summary()).not.toContain("conflicts 1");
    marfa.edit(row.id, { title: "Task a, renamed again" });
    await landed();
    expect(todoist.tasks.get("a")?.content).toBe("Task a, renamed again");
    expect(marfa.problems.get("todoist")).toEqual({});
  });

  it("takes a completion in Todoist that follows a refused cancel", async () => {
    const row = await synced("a");
    marfa.edit(row.id, { status: "canceled", title: "Refused" });
    todoist.scriptCommand("item_update", {
      error_code: 20,
      error: "Invalid argument value",
      http_code: 400,
    });
    await landed();
    expect(summary()).toContain("was refused");
    todoist.now = "2026-09-26T12:00:00.000000Z";
    todoist.complete("a");
    await landed();
    expect(marfa.byId(row.id).properties["status"]).toBe("completed");
  });

  it("keeps a trash Todoist refused, and deletes on the next run one it put off", async () => {
    const row = await synced("a");
    const other = await synced("b");
    marfa.trash(row.id);
    marfa.trash(other.id);
    todoist.scriptCommand(
      "item_delete",
      {
        error_code: 1,
        error: "Too many requests",
        http_code: 429,
        error_extra: { retry_after: 0 },
      },
      6,
    );
    await landed();
    expect(todoist.tasks.get("a")?.is_deleted).toBe(false);
    expect(summary()).toContain(
      "change waits: Todoist is not taking changes for now",
    );
    await landed();
    expect(todoist.tasks.get("a")?.is_deleted).toBe(true);
    expect(todoist.tasks.get("b")?.is_deleted).toBe(true);

    const third = await synced("c");
    marfa.trash(third.id);
    todoist.scriptCommand("item_delete", {
      error_code: 39,
      error: "Insufficient permissions",
      http_code: 403,
    });
    await landed();
    expect(todoist.tasks.get("c")?.is_deleted).toBe(false);
    expect(summary()).toContain(
      `the trash of ${third.id} was refused, so it waits until the row is restored in Marfa: Todoist refused deleting task c: Insufficient permissions (39)`,
    );
    expect(marfa.agreements.get(third.id)?.waiting).toBe(true);
  });
});

describe("the connector's state", () => {
  it("is kept on the instance beside each row's agreement", async () => {
    const row = await synced("a");
    const kept = (): Record<string, unknown> =>
      marfa.states.get("todoist") ?? {};
    expect(kept()["state"]).toMatchObject({ timezone: "Europe/London" });
    expect(kept()["cursor"]).toBe("0");
    expect(marfa.agreements.get(row.id)).toMatchObject({
      waiting: false,
      record: { state: "active", link: "a" },
    });
    await landed();
    expect(kept()["cursor"]).toBe(String(marfa.head));
  });
});

describe("a large batch of deletes", () => {
  function held(): string | undefined {
    return marfa.problems.get("todoist")?.["deletes-held"];
  }

  function confirmation(): string {
    const value = /^Set todoist_confirm_deletes=(\S+) for one run/.exec(
      held() ?? "",
    )?.[1];
    if (value === undefined) throw new Error(`no hold: ${String(held())}`);
    return value;
  }

  function put(
    count: number,
    project: string,
    overrides: Partial<ReturnType<TodoistStub["task"]>> = {},
  ): string[] {
    todoist.project(project);
    const ids = Array.from(
      { length: count },
      (_, n) =>
        `${project}-${overrides.checked === true ? "done-" : ""}${String(n)}`,
    );
    for (const id of ids)
      todoist.put(todoist.task(id, { project_id: project, ...overrides }));
    return ids;
  }

  function trash(ids: readonly string[]): void {
    for (const id of ids) marfa.trash(marfa.row(`${todoist.account}:${id}`).id);
  }

  function deleted(): string[] {
    return todoist
      .commands("item_delete")
      .map((c) => String(c.args["id"]))
      .sort();
  }

  it("holds trashes that would delete most of a project, deletes nothing in Todoist, and says what to set", async () => {
    const work = put(30, "work");
    put(100, "inbox");
    await landed();
    trash(work.slice(0, 25));

    expect((await once()).code).not.toBe(0);
    expect(todoist.commands()).toEqual([]);
    expect(held()).toContain("25 of the 30 tasks in work");
    expect(confirmation()).toMatch(/^25:[0-9a-f]{12}$/);
    for (const id of work)
      expect(todoist.tasks.get(id)?.is_deleted).toBe(false);
  });

  it("deletes a held batch for the one run its value is set, and the spent value releases no other", async () => {
    const work = put(30, "work");
    const home = put(30, "home");
    put(100, "inbox");
    await landed();
    trash(work.slice(0, 25));
    expect((await once()).code).not.toBe(0);
    const value = confirmation();

    const released = await once({ todoist_confirm_deletes: value });
    expect(released.code, released.output).toBe(0);
    expect(deleted()).toEqual(work.slice(0, 25).sort());
    expect(held()).toBeUndefined();

    trash(home.slice(0, 25));
    expect((await once({ todoist_confirm_deletes: value })).code).not.toBe(0);
    expect(deleted()).toEqual(work.slice(0, 25).sort());
    expect(held()).toContain("25 of the 30 tasks in home");
    expect(confirmation()).not.toBe(value);
  });

  it("sends a batch under the limits with no hold", async () => {
    const work = put(30, "work");
    await landed();
    trash(work.slice(0, 20));
    await landed();
    expect(deleted()).toEqual(work.slice(0, 20).sort());
    expect(held()).toBeUndefined();
  });

  it("does not count the trash of a row Todoist was never sent", async () => {
    put(10, "inbox");
    await landed();
    for (let n = 0; n < 21; n += 1)
      marfa.trash(personsRow({ title: `Never sent ${String(n)}` }).id);
    await landed();
    expect(todoist.commands()).toEqual([]);
    expect(held()).toBeUndefined();

    // The witness: as many trashes of tasks Todoist holds are held.
    const work = put(30, "work");
    await landed();
    trash(work.slice(0, 21));
    expect((await once()).code).not.toBe(0);
    expect(held()).toContain("21 of the 40 tasks in the account in Todoist");
  });

  it("counts the trash of a row whose create Todoist took without naming the task, since the trash deletes what it made", async () => {
    const work = put(30, "work");
    await landed();
    const unnamed = personsRow({ title: "Unnamed", status: "not_started" });
    todoist.scriptCommand("item_add", "ok");
    await landed();
    expect(marfa.byId(unnamed.id).properties["todoist_id"]).toBeUndefined();
    marfa.trash(unnamed.id);
    trash(work.slice(0, 20));

    expect((await once()).code).not.toBe(0);
    expect(todoist.commands("item_delete")).toEqual([]);
    expect(held()).toContain("21 of the 31 tasks in the account");
  });

  it("counts the subtasks Todoist deletes with a task", async () => {
    put(5, "work");
    todoist.put(todoist.task("parent", { project_id: "work" }));
    for (let n = 0; n < 24; n += 1)
      todoist.put(
        todoist.task(`child-${String(n)}`, {
          project_id: "work",
          parent_id: "parent",
        }),
      );
    await landed();
    trash(["parent"]);

    expect((await once()).code).not.toBe(0);
    expect(todoist.commands()).toEqual([]);
    expect(held()).toContain("25 of the 30 tasks in the account");
  });

  function subtasks(
    count: number,
    parent: string,
    overrides: Partial<ReturnType<TodoistStub["task"]>> = {},
  ): string[] {
    const ids = Array.from(
      { length: count },
      (_, n) =>
        `${parent}-${overrides.checked === true ? "done-" : ""}${String(n)}`,
    );
    for (const id of ids)
      todoist.put(
        todoist.task(id, {
          project_id: "work",
          parent_id: parent,
          ...overrides,
        }),
      );
    return ids;
  }

  const done = { checked: true, completed_at: completedAt };

  it("asks once for a task whose subtask was completed since the last run", async () => {
    todoist.put(todoist.task("parent", { project_id: "work" }));
    const [first = ""] = subtasks(24, "parent");
    await landed();
    todoist.edit(first, done);
    trash(["parent"]);

    await landed();
    expect(held()).toBeUndefined();
    expect(summary()).toContain(`its subtask ${first} is completed in Todoist`);
    expect((await once()).code).not.toBe(0);
    const released = await once({ todoist_confirm_deletes: confirmation() });
    expect(released.code, released.output).toBe(0);
    expect(deleted()).toEqual(["parent"]);
    await landed();
    expect(held()).toBeUndefined();
  });

  it("leaves out of the count a task that stays in Todoist, and counts all that goes with it once it is purged", async () => {
    const work = put(30, "work");
    todoist.put(todoist.task("parent", { project_id: "work" }));
    const [first = ""] = subtasks(3, "parent");
    todoist.edit(first, { deadline: { date: "2027-01-02" } });
    await landed();
    const { id } = marfa.row(`${todoist.account}:parent`);
    trash([...work.slice(0, 25), "parent"]);
    expect((await once()).code).not.toBe(0);
    expect(held()).toContain("25 of the 34 tasks");
    marfa.purgeById(id);
    expect((await once()).code).not.toBe(0);
    expect(held()).toContain("29 of the 34 tasks");
  });

  it("deletes no task that it left out of the count, though a move sent since frees it", async () => {
    const work = put(30, "work");
    todoist.project("home");
    todoist.put(todoist.task("parent", { project_id: "work" }));
    const [first = ""] = subtasks(1, "parent");
    todoist.edit(first, { deadline: { date: "2027-01-02" } });
    await landed();
    marfa.edit(marfa.row(`${todoist.account}:${first}`).id, {
      project_id: "home",
    });
    trash([...work.slice(0, 20), "parent"]);
    await landed();
    expect(todoist.tasks.get(first)?.project_id).toBe("home");
    expect(deleted()).toEqual(work.slice(0, 20).sort());
    expect(held()).toBeUndefined();
    await landed();
    expect(deleted()).toContain("parent");
    expect(todoist.tasks.get(first)?.is_deleted).toBe(false);
  });

  it("counts the completed subtasks Todoist deletes with an open task", async () => {
    put(29, "work");
    todoist.put(todoist.task("parent", { project_id: "work" }));
    subtasks(60, "parent", done);
    await landed();
    trash(["parent"]);

    expect((await once()).code).not.toBe(0);
    expect(todoist.commands()).toEqual([]);
    expect(held()).toContain("61 of the 90 tasks in the account");
    expect(confirmation()).toMatch(/^61:/);
  });

  it("counts the completed subtasks Todoist deletes with a completed task", async () => {
    put(30, "work");
    todoist.put(todoist.task("parent", { project_id: "work", ...done }));
    subtasks(30, "parent", done);
    await landed();
    trash(["parent"]);

    expect((await once()).code).not.toBe(0);
    expect(todoist.commands()).toEqual([]);
    expect(held()).toContain("31 of the 61 tasks in the account");
  });

  it("counts each subtask once, open or completed, trashed with its parent or not", async () => {
    put(5, "work");
    put(300, "inbox");
    todoist.put(todoist.task("parent", { project_id: "work" }));
    const open = subtasks(10, "parent");
    const closed = subtasks(15, "parent", done);
    todoist.put(
      todoist.task("grandchild", {
        project_id: "work",
        parent_id: closed[0] ?? "",
        ...done,
      }),
    );
    await landed();
    trash(["parent", ...open.slice(0, 3), ...closed.slice(0, 3)]);

    expect((await once()).code).not.toBe(0);
    expect(todoist.commands()).toEqual([]);
    expect(held()).toContain("27 of the 32 tasks in work");
  });

  it("counts completed tasks, which Todoist keeps", async () => {
    put(10, "work");
    put(100, "inbox");
    const done = put(25, "work", { checked: true, completed_at: completedAt });
    await landed();
    trash(done);

    expect((await once()).code).not.toBe(0);
    expect(todoist.commands()).toEqual([]);
    expect(held()).toContain("25 of the 35 tasks in work");
  });

  it("does not count the purges of tasks a released batch already deleted", async () => {
    const work = put(30, "work");
    await landed();
    const rows = work
      .slice(0, 25)
      .map((id) => marfa.row(`${todoist.account}:${id}`));
    trash(work.slice(0, 25));
    expect((await once()).code).not.toBe(0);
    const released = await once({ todoist_confirm_deletes: confirmation() });
    expect(released.code, released.output).toBe(0);

    for (const row of rows) marfa.purgeById(row.id);
    await landed();
    expect(held()).toBeUndefined();
    expect(todoist.commands("item_delete")).toHaveLength(50);
  });
});

describe("transitions over runs", () => {
  it("changes nothing more in Todoist when a trashed row is purged", async () => {
    const row = await synced("a");
    marfa.trash(row.id);
    await landed();
    marfa.purgeById(row.id);
    await landed();
    const deletes = todoist.commands("item_delete");
    expect(deletes.map((c) => c.args["id"])).toEqual(["a", "a"]);
    expect(deletes[0]?.uuid).toBe(deletes[1]?.uuid);
    expect(todoist.commands().map((c) => c.type)).toEqual([
      "item_delete",
      "item_delete",
    ]);
    expect(todoist.tasks.get("a")?.is_deleted).toBe(true);
  });

  it("deletes the task when a trash and a purge reach the connector together", async () => {
    const row = await synced("a");
    marfa.trash(row.id);
    marfa.purgeById(row.id);
    await landed();
    expect(todoist.commands().map((c) => [c.type, c.args["id"]])).toEqual([
      ["item_delete", "a"],
    ]);
    expect(todoist.tasks.get("a")?.is_deleted).toBe(true);
  });

  it("recreates the task when the row is restored after its trash deleted it, and links the row to it", async () => {
    const row = await synced("a", "Task a to come back");
    marfa.trash(row.id);
    await landed();
    expect(todoist.tasks.get("a")?.is_deleted).toBe(true);
    marfa.restore(row.id);
    await landed();
    expect(todoist.commands().map((c) => [c.type, c.args["id"]])).toEqual([
      ["item_delete", "a"],
      ["item_add", undefined],
    ]);
    expect(todoist.commands("item_add")[0]?.args["content"]).toBe(
      "Task a to come back",
    );
    const madeId = [...todoist.tasks.keys()].find((id) =>
      id.startsWith("made-"),
    );
    expect(madeId).toBeDefined();
    expect(todoist.tasks.get(madeId ?? "")?.is_deleted).toBe(false);
    expect(marfa.byId(row.id).properties["todoist_id"]).toBe(madeId);
    expect(marfa.byId(row.id).state).toBe("active");
    expect(summary()).toMatch(/conflicts 0/);

    await landed();
    expect(todoist.commands()).toHaveLength(2);
    expect(marfa.byId(row.id).state).toBe("active");
    expect(marfa.byId(row.id).properties["todoist_id"]).toBe(madeId);
  });

  it("makes the task again with the tags the row holds as its labels, and keeps those tags in Marfa", async () => {
    const row = await placed("a", { labels: ["Home", "Work"] });
    marfa.setTags(row.id, ["Home", "Work", "Mine", "favorite"]);
    await landed();
    marfa.trash(row.id);
    await landed();
    expect(todoist.tasks.get("a")?.is_deleted).toBe(true);
    marfa.restore(row.id);
    await landed();
    expect(
      [...(todoist.commands("item_add")[0]?.args["labels"] as string[])].sort(),
    ).toEqual(["Home", "Mine", "Work"]);
    const madeId = [...todoist.tasks.keys()].find((id) =>
      id.startsWith("made-"),
    );
    expect(todoist.tasks.get(madeId ?? "")?.labels).toEqual([
      "Home",
      "Mine",
      "Work",
    ]);
    expect([...(marfa.tags.get(row.id) ?? [])].sort()).toEqual([
      "Home",
      "Mine",
      "Work",
      "favorite",
    ]);
    await landed();
    expect([...(marfa.tags.get(row.id) ?? [])].sort()).toEqual([
      "Home",
      "Mine",
      "Work",
      "favorite",
    ]);
  });

  it("makes one task and keeps one row when a run fails between making the task again and linking it", async () => {
    const row = await synced("a");
    marfa.trash(row.id);
    await landed();
    marfa.restore(row.id);
    marfa.refuseNext(`PATCH /items/${row.id}`, 503, "unavailable");
    expect((await once()).code).not.toBe(0);
    await landed();
    const rows = marfa.rows.filter((r) => r.type === "todoist.task");
    expect(rows.map((r) => r.id)).toEqual([row.id]);
    const live = [...todoist.tasks.values()].filter((t) => !t.is_deleted);
    expect(live).toHaveLength(1);
    expect(marfa.byId(row.id).properties["todoist_id"]).toBe(live[0]?.id);
    expect(marfa.byId(row.id).state).toBe("active");
  });

  it("deletes a parent's subtasks with it, as Todoist does, and their rows are archived", async () => {
    todoist.put(todoist.task("p", { content: "Parent" }));
    todoist.put(todoist.task("c", { content: "Child", parent_id: "p" }));
    await landed();
    const parent = marfa.row(`${todoist.account}:p`);
    marfa.trash(parent.id);
    await landed();
    expect(todoist.commands().map((c) => [c.type, c.args["id"]])).toEqual([
      ["item_delete", "p"],
    ]);
    expect(todoist.tasks.get("c")?.is_deleted).toBe(true);
    await landed();
    expect(marfa.row(`${todoist.account}:c`).state).toBe("archived");
    expect(marfa.byId(parent.id).state).toBe("trashed");
  });

  it("takes a task Todoist does not have as deleted, with no condition", async () => {
    const row = await synced("a");
    todoist.tasks.delete("a");
    marfa.trash(row.id);
    await landed();
    expect(todoist.commands("item_delete").map((c) => c.args["id"])).toEqual([
      "a",
    ]);
    expect(summary()).not.toContain("refused");
  });

  it("declines bringing back a row whose project Todoist archived, naming the project, and leaves it as the person set it", async () => {
    todoist.put(todoist.task("a", { project_id: "p-work" }));
    todoist.project("p-work").name = "Work";
    await landed();
    const row = marfa.row(`${todoist.account}:a`);
    todoist.archiveProject("p-work");
    await landed();
    expect(marfa.byId(row.id).state).toBe("archived");
    marfa.transition(row.id, "active");
    await landed();
    expect(summary()).toContain(
      "Todoist's project Work is archived, so task a stays there; unarchive the project in Todoist to bring back its tasks",
    );
    expect(marfa.byId(row.id).state).toBe("active");
    await landed();
    expect(marfa.byId(row.id).state).toBe("active");
    expect(todoist.commands()).toEqual([]);
  });

  it("brings a row back when Todoist unarchives its project, and declines bringing back one whose project was deleted", async () => {
    todoist.put(
      todoist.task("a", { project_id: "p-work" }),
      todoist.task("b", { project_id: "p-home" }),
    );
    await landed();
    const a = marfa.row(`${todoist.account}:a`);
    const b = marfa.row(`${todoist.account}:b`);
    todoist.archiveProject("p-work");
    todoist.deleteProject("p-home");
    await landed();
    expect([marfa.byId(a.id).state, marfa.byId(b.id).state]).toEqual([
      "archived",
      "archived",
    ]);
    todoist.unarchiveProject("p-work");
    await landed();
    expect(marfa.byId(a.id).state).toBe("active");
    expect(
      todoist.received
        .filter((request) => request.syncToken !== undefined)
        .map((request) => request.resources),
    ).toContainEqual(["items", "projects", "user"]);
    marfa.transition(b.id, "active");
    await landed();
    expect(summary()).toContain(
      "Todoist no longer has project p-home, deleted or left by the account, so task b cannot be brought back",
    );
    expect(marfa.byId(b.id).state).toBe("active");
    expect(todoist.commands()).toEqual([]);
  });

  it("keeps a person's edit made with the restore of a row whose project Todoist archived, and names the project", async () => {
    todoist.put(todoist.task("a", { project_id: "p-work" }));
    todoist.project("p-work").name = "Work";
    await landed();
    const row = marfa.row(`${todoist.account}:a`);
    todoist.archiveProject("p-work");
    await landed();
    marfa.transition(row.id, "active");
    marfa.edit(row.id, { title: "Edited after restoring" });
    await landed();
    expect(summary()).toContain(
      "Todoist's project Work is archived, so task a stays there; unarchive the project in Todoist to bring back its tasks",
    );
    expect(marfa.byId(row.id).state).toBe("active");
    expect(marfa.byId(row.id).properties["title"]).toBe(
      "Edited after restoring",
    );
    await landed();
    expect(marfa.byId(row.id).properties["title"]).toBe(
      "Edited after restoring",
    );
    expect(todoist.commands()).toEqual([]);
  });

  it("keeps a person's edit made with the restore of a row whose project Todoist no longer has", async () => {
    todoist.put(todoist.task("b", { project_id: "p-home" }));
    await landed();
    const row = marfa.row(`${todoist.account}:b`);
    todoist.deleteProject("p-home");
    await landed();
    marfa.transition(row.id, "active");
    marfa.edit(row.id, { title: "Edited after restoring" });
    await landed();
    expect(summary()).toContain(
      "Todoist no longer has project p-home, deleted or left by the account, so task b cannot be brought back",
    );
    expect(marfa.byId(row.id).properties["title"]).toBe(
      "Edited after restoring",
    );
    expect(marfa.byId(row.id).state).toBe("active");
    expect(todoist.commands()).toEqual([]);
  });

  it("refuses making a task again in a project Todoist archived since it was deleted, naming the project", async () => {
    todoist.put(todoist.task("a", { project_id: "p-work" }));
    todoist.project("p-work").name = "Work";
    await landed();
    const row = marfa.row(`${todoist.account}:a`);
    todoist.delete("a");
    todoist.archiveProject("p-work");
    await landed();
    expect(marfa.byId(row.id).state).toBe("archived");
    marfa.transition(row.id, "active");
    await landed();
    expect(summary()).toContain(
      "Todoist's project Work is archived, so a task cannot be created in it; unarchive the project in Todoist, or move the row to another project",
    );
    expect(summary()).not.toContain("creating a task");
    expect(marfa.byId(row.id).state).toBe("active");
  });

  it("refuses making a row that names an archived project, naming the project", async () => {
    todoist.project("p-work").name = "Work";
    todoist.archiveProject("p-work");
    const row = personsRow({ title: "New", project_id: "p-work" });
    await landed();
    expect(summary()).toContain(
      "Todoist's project Work is archived, so a task cannot be created in it; unarchive the project in Todoist, or move the row to another project",
    );
    expect(summary()).not.toContain("creating a task");
    expect(marfa.byId(row.id).properties["todoist_id"]).toBeUndefined();
  });

  it("names the project by its id when Todoist refuses a create for an archived project it does not describe", async () => {
    todoist.scriptCommand("item_add", {
      error_code: 588,
      error: "Project is archived",
      error_tag: "PROJECT_ARCHIVED",
      http_code: 403,
    });
    personsRow({ title: "New", project_id: "p-lost" });
    await landed();
    expect(summary()).toContain(
      "Todoist's project p-lost is archived, so a task cannot be created in it",
    );
  });

  it("makes the task again when an archived row is brought back after Todoist deleted it", async () => {
    const row = await synced("a");
    todoist.delete("a");
    await landed();
    expect(marfa.byId(row.id).state).toBe("archived");
    marfa.transition(row.id, "active");
    await landed();
    expect(todoist.commands().map((c) => c.type)).toEqual(["item_add"]);
    const madeId = String(marfa.byId(row.id).properties["todoist_id"]);
    expect(madeId).not.toBe("a");
    expect(todoist.tasks.get(madeId)?.is_deleted).toBe(false);
  });

  it("never links a restored row to a task Todoist refused to make, and makes it once the row changes", async () => {
    const row = await synced("a");
    marfa.trash(row.id);
    await landed();
    marfa.restore(row.id);
    todoist.scriptCommand("item_add", {
      error_code: 20,
      error: "Invalid argument value",
      http_code: 400,
    });
    await landed();
    expect(summary()).toContain(
      `the change to ${row.id} was refused, so it waits until the row changes in Marfa: Todoist refused creating a task: Invalid argument value (20)`,
    );
    expect(marfa.agreements.get(row.id)?.record["state"]).toBe("trashed");
    await landed();
    expect(todoist.commands("item_add")).toHaveLength(1);
    marfa.edit(row.id, { title: "Task a, back" });
    await landed();
    const madeId = String(marfa.byId(row.id).properties["todoist_id"]);
    expect(madeId).not.toBe("a");
    expect(todoist.tasks.get(madeId)?.content).toBe("Task a, back");
    expect(marfa.agreements.get(row.id)?.record["state"]).toBe("active");
  });

  it("makes the task again at its project's root when its section is gone, as Todoist does", async () => {
    todoist.sections = new Map();
    todoist.put(
      todoist.task("a", { project_id: "p-work", section_id: "s-gone" }),
    );
    await landed();
    const row = marfa.row(`${todoist.account}:a`);
    marfa.trash(row.id);
    await landed();
    marfa.restore(row.id);
    await landed();
    expect(
      todoist.commands("item_add").map((c) => c.args["section_id"]),
    ).toEqual(["s-gone"]);
    const madeId = String(marfa.byId(row.id).properties["todoist_id"]);
    expect(todoist.tasks.get(madeId)).toMatchObject({
      project_id: "p-work",
      section_id: null,
    });
    expect(summary()).not.toContain("refused");
  });

  it("makes the task again in the Inbox when its project is gone", async () => {
    todoist.projects = new Set(["inbox"]);
    todoist.put(todoist.task("a", { content: "Orphaned", project_id: "gone" }));
    await landed();
    const row = marfa.row(`${todoist.account}:a`);
    marfa.trash(row.id);
    await landed();
    marfa.restore(row.id);
    await landed();
    const adds = todoist.commands("item_add");
    expect(adds.map((c) => c.args["project_id"])).toEqual(["gone", undefined]);
    const madeId = String(marfa.byId(row.id).properties["todoist_id"]);
    expect(todoist.tasks.get(madeId)?.project_id).toBe("inbox");
    expect(summary()).not.toContain("refused");
  });

  it("makes the task again when the row is restored and then edited before the next run", async () => {
    const row = await synced("a");
    marfa.trash(row.id);
    await landed();
    marfa.restore(row.id);
    marfa.edit(row.id, { title: "Task a, back and edited" });
    await landed();
    expect(todoist.commands().map((c) => c.type)).toEqual([
      "item_delete",
      "item_add",
    ]);
    const madeId = String(marfa.byId(row.id).properties["todoist_id"]);
    expect(todoist.tasks.get(madeId)?.content).toBe("Task a, back and edited");
    expect(marfa.byId(row.id).state).toBe("active");
    await landed();
    expect(marfa.byId(row.id).state).toBe("active");
  });

  it("makes the task again, closed, when the row is restored and then completed before the next run", async () => {
    const row = await synced("a");
    marfa.trash(row.id);
    await landed();
    marfa.restore(row.id);
    marfa.edit(row.id, {
      status: "completed",
      completed_at: completedAt,
    });
    await landed();
    expect(todoist.commands().map((c) => c.type)).toEqual([
      "item_delete",
      "item_add",
      "item_close",
    ]);
    const madeId = String(marfa.byId(row.id).properties["todoist_id"]);
    expect(todoist.tasks.get(madeId)?.checked).toBe(true);
  });

  it("recreates the task in its project and section", async () => {
    todoist.put(
      todoist.task("a", {
        content: "Filed away",
        project_id: "p-work",
        section_id: "s-later",
      }),
    );
    await landed();
    const row = marfa.row(`${todoist.account}:a`);
    marfa.trash(row.id);
    await landed();
    marfa.restore(row.id);
    await landed();
    const add = todoist.commands("item_add")[0];
    expect(add?.args).toMatchObject({
      content: "Filed away",
      project_id: "p-work",
      section_id: "s-later",
    });
    expect(add?.args).not.toHaveProperty("labels");
    const madeId = String(marfa.byId(row.id).properties["todoist_id"]);
    expect(todoist.tasks.get(madeId)).toMatchObject({
      project_id: "p-work",
      section_id: "s-later",
    });
  });

  it("recreates a completed row's task closed", async () => {
    const row = await synced("a");
    marfa.edit(row.id, {
      status: "completed",
      completed_at: completedAt,
    });
    await landed();
    marfa.trash(row.id);
    await landed();
    marfa.restore(row.id);
    await landed();
    expect(todoist.commands().map((c) => c.type)).toEqual([
      "item_close",
      "item_delete",
      "item_add",
      "item_complete",
    ]);
    const madeId = String(marfa.byId(row.id).properties["todoist_id"]);
    expect(todoist.tasks.get(madeId)?.checked).toBe(true);
  });

  it("recreates a task again after a second trash and restore, as a create of its own", async () => {
    const row = await synced("a");
    for (let round = 0; round < 2; round += 1) {
      marfa.trash(row.id);
      await landed();
      marfa.restore(row.id);
      await landed();
    }
    const adds = todoist.commands("item_add");
    expect(adds).toHaveLength(2);
    expect(adds[0]?.uuid).not.toBe(adds[1]?.uuid);
    const live = [...todoist.tasks.values()].filter((t) => !t.is_deleted);
    expect(live.map((t) => t.id)).toEqual([
      String(marfa.byId(row.id).properties["todoist_id"]),
    ]);
  });

  it("reopens the task when the row is restored after a completion, not a trash", async () => {
    const row = await synced("a");
    marfa.edit(row.id, {
      status: "completed",
      completed_at: completedAt,
    });
    await landed();
    marfa.edit(row.id, { status: "not_started", completed_at: null });
    await landed();
    expect(todoist.commands().map((c) => c.type)).toEqual([
      "item_close",
      "item_uncomplete",
    ]);
    expect(todoist.tasks.get("a")?.checked).toBe(false);
  });

  it("sends a second trash as a command of its own, since it deletes the task the restore made", async () => {
    const row = await synced("a");
    marfa.trash(row.id);
    await landed();
    marfa.restore(row.id);
    await landed();
    marfa.trash(row.id);
    await landed();
    const deletes = todoist.commands("item_delete");
    expect(deletes).toHaveLength(2);
    expect(deletes[0]?.uuid).not.toBe(deletes[1]?.uuid);
    expect(deletes.map((c) => c.args["id"])).toEqual([
      "a",
      marfa.byId(row.id).properties["todoist_id"],
    ]);
    expect(marfa.byId(row.id).state).toBe("trashed");
  });

  it("carries an edit to a completed row, since Todoist answers the completed task, and names one whose task is gone", async () => {
    const row = await synced("a");
    marfa.edit(row.id, {
      status: "completed",
      completed_at: completedAt,
    });
    await landed();
    marfa.edit(row.id, { title: "Task a, edited after completion" });
    await landed();
    expect(todoist.commands().map((c) => c.type)).toEqual([
      "item_close",
      "item_update",
    ]);
    expect(todoist.tasks.get("a")?.content).toBe(
      "Task a, edited after completion",
    );
    expect(todoist.tasks.get("a")?.checked).toBe(true);

    todoist.tasks.delete("a");
    marfa.edit(row.id, { title: "Task a, edited again" });
    await landed();
    expect(todoist.commands()).toHaveLength(2);
    expect(summary()).toContain(
      `the change to ${row.id} was refused, so it waits until the row changes in Marfa: Todoist does not answer task a for this token`,
    );
  });
});

describe("Todoist's answers, continued", () => {
  it("stops waiting on a 429 after five waits, and the run fails saying so", async () => {
    for (let wait = 0; wait < 6; wait += 1) {
      todoist.refuseNext(429, { headers: { "Retry-After": "0" } });
    }
    const { code, output } = await once();
    expect(code).not.toBe(0);
    expect(output).toContain("Todoist asked for a wait 6 times in a row");
    expect(todoist.received).toHaveLength(6);
  });

  it("waits as a command's own refusal asks and sends the command again", async () => {
    const row = await synced("a");
    marfa.edit(row.id, { title: "Task a, renamed" });
    todoist.scriptCommand("item_update", {
      error_code: 35,
      error: "Too many requests",
      http_code: 429,
      error_extra: { retry_after: 1 },
    });
    await landed();
    const updates = todoist.commands("item_update");
    expect(updates).toHaveLength(2);
    expect(updates[1]?.uuid).toBe(updates[0]?.uuid);
    const sends = todoist.received.filter((r) =>
      r.commands?.some((c) => c.type === "item_update"),
    );
    expect((sends[1]?.at ?? 0) - (sends[0]?.at ?? 0)).toBeGreaterThanOrEqual(
      950,
    );
    expect(todoist.tasks.get("a")?.content).toBe("Task a, renamed");
    expect(summary()).toMatch(/conflicts 0/);
    expect(summary()).not.toContain("refused");
  });

  it("waits as a 429 naming its wait in the body asks", async () => {
    todoist.put(todoist.task("seed"));
    personsRow({ title: "Patient", status: "not_started" });
    todoist.refuseNext(429, {
      body: { error: "Too many requests", error_extra: { retry_after: 1 } },
      when: (request) => request.commands !== undefined,
    });
    await landed();
    expect(todoist.commands("item_add")).toHaveLength(2);
    expect([...todoist.tasks.keys()]).toEqual(["seed", "made-1"]);
  });

  it("keeps a create through a server error past three more tries, and makes it on the next run", async () => {
    todoist.put(todoist.task("seed"));
    const unlucky = personsRow({ title: "Unlucky", status: "not_started" });
    for (let i = 0; i < 4; i += 1) {
      todoist.refuseNext(503, {
        when: (request) => request.commands !== undefined,
      });
    }
    await landed();
    expect(summary()).toContain(
      "1 change waits: Todoist is not taking changes for now: Todoist answered 503 to a request tried 4 times",
    );
    expect(todoist.commands("item_add")).toHaveLength(4);
    expect([...todoist.tasks.keys()]).toEqual(["seed"]);
    await landed();
    expect([...todoist.tasks.keys()]).toEqual(["seed", "made-1"]);
    expect(marfa.byId(unlucky.id).properties["todoist_id"]).toBe("made-1");
  }, 20_000);

  it("keeps an edit to a task the token cannot reach, unsent until the row changes, and the run lands", async () => {
    const row = await synced("a");
    marfa.edit(row.id, { title: "Task a, renamed" });
    todoist.refuseNext(403, {
      body: { error: "Forbidden" },
      when: (request) => request.method === "GET",
    });
    await landed();
    expect(todoist.commands()).toEqual([]);
    expect(summary()).toContain(
      `the change to ${row.id} was refused, so it waits until the row changes in Marfa: Todoist refuses access to task a`,
    );
    const asked = todoist.received.length;
    await landed();
    expect(
      todoist.received
        .slice(asked)
        .filter((request) => request.path === "/api/v1/tasks/a"),
    ).toEqual([]);
    expect(marfa.byId(row.id).properties["title"]).toBe("Task a, renamed");
    marfa.edit(row.id, { title: "Task a, renamed again" });
    await landed();
    expect(todoist.tasks.get("a")?.content).toBe("Task a, renamed again");
  });

  it("does not send a refused command again on the wait it names, unless the refusal is a rate limit", async () => {
    const row = await synced("a");
    marfa.edit(row.id, { title: "Task a, renamed" });
    todoist.scriptCommand(
      "item_update",
      {
        error_code: 22,
        error: "Item not found",
        http_code: 400,
        error_extra: { retry_after: 1 },
      },
      10,
    );
    await landed();
    expect(todoist.commands("item_update")).toHaveLength(1);
    expect(summary()).toContain(
      `the change to ${row.id} was refused, so it waits until the row changes in Marfa: Todoist refused updating task a: Item not found (22)`,
    );
  });

  it("keeps an edit through a rate limit that holds past every resend, and sends it on the next run", async () => {
    const row = await synced("a");
    marfa.edit(row.id, { title: "Task a, renamed" });
    todoist.scriptCommand(
      "item_update",
      {
        error_code: 35,
        error: "Too many requests",
        http_code: 429,
        error_extra: { retry_after: 0 },
      },
      6,
    );
    await landed();
    expect(todoist.commands("item_update")).toHaveLength(6);
    expect(summary()).toContain(
      "1 change waits: Todoist is not taking changes for now: Too many requests (35)",
    );
    expect(todoist.tasks.get("a")?.content).toBe("Task a");
    await landed();
    expect(todoist.commands("item_update")).toHaveLength(7);
    expect(todoist.tasks.get("a")?.content).toBe("Task a, renamed");
    expect(marfa.byId(row.id).properties["title"]).toBe("Task a, renamed");
  });

  it("waits at least the second a 429 or a server error asks for, and keeps a change whose wait is longer than a run holds", async () => {
    todoist.put(todoist.task("seed"));
    personsRow({ title: "Patient", status: "not_started" });
    todoist.refuseNext(429, {
      headers: { "Retry-After": "1" },
      when: (request) => request.commands !== undefined,
    });
    await landed();
    const sends = todoist.received.filter((r) => r.commands !== undefined);
    expect(sends).toHaveLength(2);
    expect((sends[1]?.at ?? 0) - (sends[0]?.at ?? 0)).toBeGreaterThanOrEqual(
      950,
    );

    personsRow({ title: "Patient too", status: "not_started" });
    todoist.refuseNext(503, {
      when: (request) => request.commands !== undefined,
    });
    await landed();
    const later = todoist.received.filter((r) => r.commands !== undefined);
    expect(later).toHaveLength(4);
    expect((later[3]?.at ?? 0) - (later[2]?.at ?? 0)).toBeGreaterThanOrEqual(
      950,
    );

    const patient = personsRow({ title: "Too patient", status: "not_started" });
    todoist.refuseNext(429, {
      headers: { "Retry-After": "120" },
      when: (request) => request.commands !== undefined,
    });
    await landed();
    expect(summary()).toContain("a wait of 120s, longer than a run holds");
    expect(marfa.byId(patient.id).properties["todoist_id"]).toBeUndefined();
    await landed();
    expect(marfa.byId(patient.id).properties["todoist_id"]).toBe("made-3");
  });

  it("records a create Todoist refused, and a command it did not answer", async () => {
    todoist.put(todoist.task("seed"));
    const refused = personsRow({ title: "Refused", status: "not_started" });
    todoist.scriptCommand("item_add", {
      error_code: 20,
      error: "Invalid argument value",
      http_code: 400,
    });
    await landed();
    expect(marfa.byId(refused.id).properties["todoist_id"]).toBeUndefined();
    expect(summary()).toContain(
      `the change to ${refused.id} was refused, so it waits until the row changes in Marfa: Todoist refused creating a task: Invalid argument value (20)`,
    );

    const row = await synced("a");
    marfa.edit(row.id, { title: "Task a, renamed" });
    todoist.answerNothing("item_update");
    await landed();
    expect(summary()).toContain(
      "1 change waits: Todoist is not taking changes for now: no answer for the command",
    );
    await landed();
    expect(todoist.tasks.get("a")?.content).toBe("Task a, renamed");
    expect(todoist.commands("item_add")).toHaveLength(1);
  });
});

describe("a create Todoist refused", () => {
  it("is sent again under ids of its own once the row changes", async () => {
    todoist.put(todoist.task("seed"));
    const refused = personsRow({ title: "Refused", status: "not_started" });
    todoist.scriptCommand("item_add", {
      error_code: 20,
      error: "Invalid argument value",
      http_code: 400,
    });
    await landed();
    marfa.edit(refused.id, { title: "Taken" });
    await landed();
    const adds = todoist.commands("item_add");
    expect(adds).toHaveLength(2);
    expect(adds[1]?.uuid).not.toBe(adds[0]?.uuid);
    expect(adds[1]?.temp_id).not.toBe(adds[0]?.temp_id);
    expect(marfa.byId(refused.id).properties["todoist_id"]).toBe("made-1");
  });
});

describe("what a person sets on a task before Todoist has it", () => {
  it.each([
    { when: "waits", edit: { priority: "high" }, held: { priority: 3 } },
    {
      when: "is under way",
      edit: { priority: "high" },
      held: { priority: 3 },
    },
    {
      when: "is under way",
      edit: { status: "completed" },
      held: { checked: true },
    },
  ])(
    "reaches Todoist, over what the task starts with there, where its create $when: $edit",
    async ({ edit, held, when }) => {
      const adds = ({ commands = [] }: { commands?: { type: string }[] }) =>
        commands.some(({ type }) => type === "item_add");
      todoist.put(todoist.task("seed"));
      // Behind this machine's, by which the task is made after the edit.
      marfa.advance(Date.now() - 60_000 - marfa.time);
      const { id } = personsRow({ title: "Mine" });
      if (when === "waits") {
        for (let tries = 0; tries < 10; tries += 1)
          todoist.refuseNext(503, { when: adds });
        await once();
        todoist.forgetRefusals();
        expect(todoist.tasks.get("made-1")).toBeUndefined();
        marfa.edit(id, edit);
      }
      todoist.before = (request) => {
        if (adds(request) && when === "is under way") marfa.edit(id, edit);
        todoist.now = new Date().toISOString();
      };
      await landed();
      todoist.before = undefined;
      expect(summary()).not.toContain(id);
      await landed();
      await landed();
      expect(todoist.tasks.size).toBe(2);
      expect(todoist.tasks.get("made-1")).toMatchObject(held);
      expect(marfa.byId(id).properties).toMatchObject(edit);
    },
  );
});

describe("one change, two commands", () => {
  it("sends an edit and a completion made in one change as two commands with their own ids", async () => {
    const row = await synced("a");
    marfa.edit(row.id, {
      title: "Task a, done and renamed",
      status: "completed",
      completed_at: completedAt,
    });
    await landed();
    const sent = todoist.commands();
    expect(sent.map((c) => c.type)).toEqual(["item_update", "item_close"]);
    expect(sent[0]?.uuid).not.toBe(sent[1]?.uuid);
    expect(todoist.tasks.get("a")?.content).toBe("Task a, done and renamed");
    expect(todoist.tasks.get("a")?.checked).toBe(true);
  });

  it("sends a reopen and the edit made with it", async () => {
    const row = await synced("a");
    marfa.edit(row.id, {
      status: "completed",
      completed_at: completedAt,
    });
    await landed();
    marfa.edit(row.id, {
      title: "Task a, back and renamed",
      status: "not_started",
      completed_at: null,
    });
    await landed();
    expect(todoist.commands().map((c) => c.type)).toEqual([
      "item_close",
      "item_update",
      "item_uncomplete",
    ]);
    expect(todoist.tasks.get("a")?.checked).toBe(false);
    expect(todoist.tasks.get("a")?.content).toBe("Task a, back and renamed");
  });

  it("carries an edit made after a failed create when the create is sent again, and makes one task", async () => {
    todoist.put(todoist.task("seed"));
    const one = personsRow({ title: "One", status: "not_started" });
    marfa.refuseNext(`PATCH /items/${one.id}`, 503, "unavailable");
    expect((await once()).code).not.toBe(0);
    marfa.edit(one.id, { title: "One, edited before the replay" });
    await landed();
    await landed();
    const adds = todoist.commands("item_add");
    expect(adds).toHaveLength(2);
    expect(adds[1]?.uuid).toBe(adds[0]?.uuid);
    expect([...todoist.tasks.keys()]).toEqual(["seed", "made-1"]);
    expect(marfa.byId(one.id).properties["todoist_id"]).toBe("made-1");
    expect(todoist.commands("item_update").map((c) => c.args)).toEqual([
      { id: "made-1", content: "One, edited before the replay" },
    ]);
    expect(todoist.tasks.get("made-1")?.content).toBe(
      "One, edited before the replay",
    );
  });
});

it("leaves a task that Todoist completed as it is when its kind comes back from a type that keeps the status as text", async () => {
  marfa.kindTypes = { task: "todoist.task" };
  marfa.types.set("my.text", {
    id: "my.text",
    fields: { title: { type: "string" }, progress: { type: "string" } },
  });
  const moveOnto = async (
    target_type: string,
    fields?: (typeof marfa.mapping.kinds)[string]["fields"],
  ): Promise<void> => {
    marfa.mapping.version += 1;
    marfa.mapping.kinds["task"] = {
      enabled: true,
      target_type,
      ...(fields !== undefined && { fields }),
    };
    marfa.saveMapping();
    marfa.mapping.rewrites.push({
      number: marfa.mapping.version,
      version: marfa.mapping.version,
      kinds: ["task"],
      requested_at: "2026-09-25T09:00:00.000Z",
    });
    await landed();
  };
  const { id } = await synced("a");
  await moveOnto("my.text", {
    title: { from: "title" },
    progress: { from: "status" },
  });
  todoist.complete("a");
  await landed();
  expect(marfa.byId(id)).toMatchObject({
    type: "my.text",
    properties: { progress: "completed" },
  });
  await moveOnto("todoist.task");
  await landed();
  expect(marfa.byId(id)).toMatchObject({
    type: "todoist.task",
    properties: { status: "completed" },
  });
  expect(todoist.tasks.get("a")?.checked).toBe(true);
  expect(todoist.commands()).toEqual([]);
});

describe("labels, project and section changed in Marfa", () => {
  beforeEach(() => {
    todoist.sections = new Map([
      ["s-later", "p-work"],
      ["s-home", "p-home"],
    ]);
  });

  it("keeps a task's labels when the owner keeps tags in the labels field", async () => {
    marfa.mapping.version = 1;
    marfa.mapping.kinds["task"] = {
      enabled: true,
      target_type: "todoist.task",
      tier: "feed",
      tags: { field: "labels" },
    };
    marfa.saveMapping();
    const row = await placed("a", { labels: ["home", "work"] });
    todoist.edit("a", { labels: ["home", "work", "errands"] });
    await landed();
    expect(todoist.tasks.get("a")?.labels).toEqual(["home", "work", "errands"]);
    expect(marfa.byId(row.id).properties["labels"]).toEqual([
      "home",
      "work",
      "errands",
    ]);
    marfa.edit(row.id, { labels: ["work", "errands"] });
    await landed();
    expect(todoist.tasks.get("a")?.labels).toEqual(["errands", "work"]);
  });

  it("applies the tags added and removed in Marfa to the labels the task holds now, one at a time", async () => {
    const row = await placed("a", { labels: ["Home"] });
    expect(marfa.tags.get(row.id)).toEqual(["Home"]);

    marfa.setTags(row.id, ["Home", "Work"]);
    await landed();
    expect(todoist.commands("item_update").map((c) => c.args)).toEqual([
      { id: "a", labels: ["Home", "Work"] },
    ]);
    expect(todoist.tasks.get("a")?.labels).toEqual(["Home", "Work"]);
    expect(todoist.commands("item_move")).toEqual([]);

    todoist.edit("a", { labels: ["Home", "Work", "Errand"] });
    marfa.setTags(row.id, ["Work"]);
    await landed();
    expect(todoist.commands("item_update").at(-1)?.args).toEqual({
      id: "a",
      labels: ["Work", "Errand"],
    });
    expect(todoist.tasks.get("a")?.labels).toEqual(["Errand", "Work"]);

    marfa.setTags(row.id, ["Work", "Errand", "Home"]);
    await landed();
    expect(todoist.tasks.get("a")?.labels).toEqual(["Errand", "Home", "Work"]);
    expect(todoist.commands("item_update")).toHaveLength(3);
    expect(summary()).not.toContain("put back");
  });

  it("empties the labels when Marfa removes every tag, and sends nothing where the task holds the result", async () => {
    const row = await placed("a", { labels: ["Home", "Work"] });
    marfa.setTags(row.id, []);
    await landed();
    expect(todoist.commands("item_update").at(-1)?.args).toEqual({
      id: "a",
      labels: [],
    });
    expect(todoist.tasks.get("a")?.labels).toEqual([]);

    const other = await placed("b", { labels: ["Home"] });
    todoist.edit("b", { labels: [] });
    marfa.setTags(other.id, []);
    const sent = todoist.commands("item_update").length;
    await landed();
    expect(todoist.commands("item_update")).toHaveLength(sent);
  });

  it("sends nothing for the order of the tags alone, and does not write labels from a row's old field", async () => {
    const row = await placed("a", { labels: ["Home", "Work"] });
    marfa.setTags(row.id, ["Work", "Home"]);
    await landed();
    expect(todoist.commands("item_update")).toEqual([]);
    marfa.edit(row.id, { labels: ["Elsewhere"] });
    await landed();
    expect(todoist.commands("item_update")).toEqual([]);
    expect(todoist.tasks.get("a")?.labels).toEqual(["Home", "Work"]);
  });

  it("leaves a label Marfa refuses as a tag at Todoist, with a condition, and keeps it when the others change", async () => {
    const row = await placed("a", { labels: ["favorite", "Home"] });
    expect(marfa.tags.get(row.id)).toEqual(["Home"]);
    expect(summary()).toContain("favorite");
    marfa.setTags(row.id, ["Home", "Work"]);
    await landed();
    expect(todoist.tasks.get("a")?.labels).toEqual([
      "Home",
      "Work",
      "favorite",
    ]);
  });

  it("carries no labels when the owner maps the task's tags to none", async () => {
    marfa.mapping.kinds["task"] = { tags: "none" };
    marfa.mapping.version += 1;
    const row = await placed("a", { labels: ["Home"] });
    expect(marfa.tags.get(row.id) ?? []).toEqual([]);
    marfa.setTags(row.id, ["Work"]);
    await landed();
    expect(todoist.commands("item_update")).toEqual([]);
    expect(todoist.tasks.get("a")?.labels).toEqual(["Home"]);
  });

  it("moves the task into the section the row names, whose project it takes", async () => {
    const row = await placed("a", { project_id: "p-home" });
    marfa.edit(row.id, { project_id: "p-work", section_id: "s-later" });
    await landed();
    expect(todoist.commands().map((c) => [c.type, c.args])).toEqual([
      ["item_move", { id: "a", section_id: "s-later" }],
    ]);
    expect(todoist.tasks.get("a")).toMatchObject({
      project_id: "p-work",
      section_id: "s-later",
    });
    await landed();
    expect(todoist.commands()).toHaveLength(1);
    expect(marfa.byId(row.id).properties).toMatchObject({
      project_id: "p-work",
      section_id: "s-later",
    });
    expect(summary()).not.toContain("put back");
  });

  it("moves the task to the project the row names, outside any section", async () => {
    const row = await placed("a", {
      project_id: "p-work",
      section_id: "s-later",
    });
    marfa.edit(row.id, { project_id: "p-home" });
    await landed();
    expect(todoist.commands().map((c) => [c.type, c.args])).toEqual([
      ["item_move", { id: "a", project_id: "p-home" }],
    ]);
    expect(todoist.tasks.get("a")).toMatchObject({
      project_id: "p-home",
      section_id: null,
    });
    await landed();
    expect(marfa.byId(row.id).properties["section_id"]).toBeUndefined();
    expect(marfa.byId(row.id).properties["project_id"]).toBe("p-home");
    expect(todoist.commands()).toHaveLength(1);
  });

  it("takes the task out of its section into its project's root when the row clears the section", async () => {
    const row = await placed("a", {
      project_id: "p-work",
      section_id: "s-later",
    });
    const { section_id, ...cleared } = marfa.byId(row.id).properties;
    expect(section_id).toBe("s-later");
    marfa.rewrite(`${todoist.account}:a`, cleared);
    await landed();
    expect(todoist.commands().map((c) => [c.type, c.args])).toEqual([
      ["item_move", { id: "a", project_id: "p-work" }],
    ]);
    expect(todoist.tasks.get("a")).toMatchObject({
      project_id: "p-work",
      section_id: null,
    });
  });

  it("sends the section, the more specific place, when a row changes its project and its section", async () => {
    const row = await placed("a", { project_id: "p-work" });
    marfa.edit(row.id, { project_id: "p-home", section_id: "s-home" });
    await landed();
    expect(todoist.commands().map((c) => [c.type, c.args])).toEqual([
      ["item_move", { id: "a", section_id: "s-home" }],
    ]);
    expect(todoist.tasks.get("a")).toMatchObject({
      project_id: "p-home",
      section_id: "s-home",
    });
  });

  it("sends an edit and a move made in one change as two commands with their own ids, the edit first", async () => {
    const row = await placed("a", { project_id: "p-work" });
    marfa.edit(row.id, {
      title: "Task a, filed",
      project_id: "p-home",
    });
    await landed();
    const sent = todoist.commands();
    expect(sent.map((c) => [c.type, c.args])).toEqual([
      ["item_update", { id: "a", content: "Task a, filed" }],
      ["item_move", { id: "a", project_id: "p-home" }],
    ]);
    expect(sent[0]?.uuid).not.toBe(sent[1]?.uuid);
  });

  it("leaves the task where it is when the row names no project, and when only another field changed", async () => {
    const row = await placed("a", {
      project_id: "p-work",
      section_id: "s-later",
      labels: ["Home"],
    });
    marfa.edit(row.id, { title: "Task a, renamed" });
    await landed();
    expect(todoist.commands().map((c) => c.type)).toEqual(["item_update"]);
    expect(todoist.commands("item_update")[0]?.args).toEqual({
      id: "a",
      content: "Task a, renamed",
    });

    const { project_id, ...unplaced } = marfa.byId(row.id).properties;
    expect(project_id).toBe("p-work");
    marfa.rewrite(`${todoist.account}:a`, unplaced);
    await landed();
    expect(todoist.commands()).toHaveLength(1);
    expect(todoist.tasks.get("a")).toMatchObject({
      project_id: "p-work",
      section_id: "s-later",
    });
  });

  it("does not undo a move made in Todoist after the connector last read the task, when the row changed something else", async () => {
    const row = await placed("a", {
      project_id: "p-work",
      section_id: "s-later",
      labels: ["Home"],
    });
    marfa.edit(row.id, { title: "Task a, renamed" });
    let moved = false;
    todoist.before = (request) => {
      if (moved || request.path !== "/api/v1/tasks/a") return;
      moved = true;
      todoist.edit("a", {
        project_id: "p-home",
        section_id: "s-home",
        labels: ["Work"],
      });
    };
    await landed();
    expect(moved).toBe(true);
    expect(todoist.commands().map((c) => [c.type, c.args])).toEqual([
      ["item_update", { id: "a", content: "Task a, renamed" }],
    ]);
    expect(todoist.tasks.get("a")).toMatchObject({
      content: "Task a, renamed",
      project_id: "p-home",
      section_id: "s-home",
      labels: ["Work"],
    });
    todoist.before = undefined;
    await landed();
    expect(marfa.byId(row.id).properties).toMatchObject({
      project_id: "p-home",
      section_id: "s-home",
    });
    expect(marfa.tags.get(row.id)).toEqual(["Work"]);
    expect(todoist.commands()).toHaveLength(1);
  });

  it("sends no edit over a title or a place that Todoist changed after the connector last read the task", async () => {
    const titled = await placed("a", { project_id: "p-work" });
    const moved = await placed("b", { project_id: "p-work" });
    marfa.edit(titled.id, { title: "From Marfa" });
    marfa.edit(moved.id, { project_id: "p-home" });
    todoist.before = ({ path }) => {
      if (path !== "/api/v1/tasks/a") return;
      todoist.before = undefined;
      const updated_at = "2027-01-01T00:00:00.000000Z";
      todoist.edit("a", { content: "From Todoist, later" }).updated_at =
        updated_at;
      todoist.edit("b", { project_id: "p-other" }).updated_at = updated_at;
    };
    await landed();
    expect(todoist.before).toBeUndefined();
    expect(todoist.commands()).toEqual([]);
    expect(marfa.byId(titled.id).properties["title"]).toBe(
      "From Todoist, later",
    );
    expect(marfa.byId(moved.id).properties["project_id"]).toBe("p-other");
  });

  it("makes a moved subtask a task of its own, and the next read leaves its row holding what Todoist holds", async () => {
    todoist.put(todoist.task("p", { project_id: "p-work" }));
    const child = await placed("c", {
      project_id: "p-work",
      parent_id: "p",
    });
    expect(marfa.byId(child.id).properties["parent_id"]).toBe("p");
    marfa.edit(child.id, { project_id: "p-home", section_id: "s-home" });
    await landed();
    expect(todoist.commands("item_move").map((c) => c.args)).toEqual([
      { id: "c", section_id: "s-home" },
    ]);
    expect(todoist.tasks.get("c")?.parent_id).toBeNull();
    await landed();
    expect(marfa.byId(child.id).properties["parent_id"]).toBeUndefined();
    expect(marfa.byId(child.id).properties).toMatchObject({
      project_id: "p-home",
      section_id: "s-home",
    });
    expect(summary()).not.toContain("put back");
    expect(todoist.commands()).toHaveLength(1);
  });

  it("is decided by the later change when a project is changed on both sides, and names the field that lost", async () => {
    const won = await placed("a", { project_id: "p-work" });
    todoist.now = "2026-09-24T12:00:00.000000Z";
    todoist.edit("a", { project_id: "p-other" });
    marfa.edit(won.id, { project_id: "p-home" });
    await landed();
    expect(todoist.commands("item_move").map((c) => c.args)).toEqual([
      { id: "a", project_id: "p-home" },
    ]);
    expect(todoist.tasks.get("a")?.project_id).toBe("p-home");
    expect(summary()).toContain(
      `the change made in Marfa to project_id on ${won.id} is the later one, so the vendor's is not written and Marfa's is carried back`,
    );

    const lost = await placed("b", { project_id: "p-work" });
    todoist.now = "2026-09-26T12:00:00.000000Z";
    todoist.edit("b", { project_id: "p-other" });
    marfa.edit(lost.id, { project_id: "p-home" });
    await landed();
    expect(todoist.commands("item_move")).toHaveLength(1);
    expect(todoist.tasks.get("b")?.project_id).toBe("p-other");
    expect(marfa.byId(lost.id).properties["project_id"]).toBe("p-other");
    expect(summary()).toContain(
      `the vendor's change to project_id on ${lost.id} is the later one, so the change made in Marfa is not carried back`,
    );
  });

  it("keeps a label added in Todoist and a tag added in Marfa, and drops one removed on either side, without naming a loser", async () => {
    const row = await placed("a", { labels: ["Home", "Old"] });
    todoist.now = "2026-09-24T12:00:00.000000Z";
    todoist.edit("a", { labels: ["Home", "Old", "Work"] });
    marfa.setTags(row.id, ["Old", "Errand"]);
    await landed();
    expect(todoist.commands("item_update").map((c) => c.args)).toEqual([
      { id: "a", labels: ["Old", "Work", "Errand"] },
    ]);
    expect(todoist.tasks.get("a")?.labels).toEqual(["Errand", "Old", "Work"]);
    await landed();
    expect([...(marfa.tags.get(row.id) ?? [])].sort()).toEqual([
      "Errand",
      "Old",
      "Work",
    ]);
    expect(summary()).not.toContain("is the later one");
    expect(todoist.commands("item_update")).toHaveLength(1);
  });

  it("is decided by the later change when a section is changed on both sides, and names the field that lost", async () => {
    todoist.sections?.set("s-other", "p-work");
    const won = await placed("a", {
      project_id: "p-work",
      section_id: "s-later",
    });
    todoist.now = "2026-09-24T12:00:00.000000Z";
    todoist.edit("a", { section_id: "s-other" });
    marfa.edit(won.id, { section_id: "s-home" });
    await landed();
    expect(todoist.commands("item_move").map((c) => c.args)).toEqual([
      { id: "a", section_id: "s-home" },
    ]);
    expect(todoist.tasks.get("a")?.section_id).toBe("s-home");
    expect(summary()).toContain(
      `the change made in Marfa to section_id on ${won.id} is the later one, so the vendor's is not written and Marfa's is carried back`,
    );

    const lost = await placed("b", {
      project_id: "p-work",
      section_id: "s-later",
    });
    todoist.now = "2026-09-26T12:00:00.000000Z";
    todoist.edit("b", { section_id: "s-other" });
    marfa.edit(lost.id, { section_id: "s-home" });
    await landed();
    expect(todoist.commands("item_move")).toHaveLength(1);
    expect(todoist.tasks.get("b")?.section_id).toBe("s-other");
    expect(marfa.byId(lost.id).properties["section_id"]).toBe("s-other");
    expect(summary()).toContain(
      `the vendor's change to section_id on ${lost.id} is the later one, so the change made in Marfa is not carried back`,
    );
  });

  it("sends the same move again, under the same id, after a run Todoist did not answer for", async () => {
    const row = await placed("a", { project_id: "p-work" });
    marfa.edit(row.id, { project_id: "p-home", title: "Task a, filed" });
    todoist.answerNothing("item_move");
    await landed();
    expect(summary()).toContain(
      "1 change waits: Todoist is not taking changes for now: no answer for the command",
    );
    expect(todoist.tasks.get("a")?.content).toBe("Task a, filed");
    expect(todoist.tasks.get("a")?.project_id).toBe("p-work");
    await landed();
    const moves = todoist.commands("item_move");
    expect(moves).toHaveLength(2);
    expect(moves[1]?.uuid).toBe(moves[0]?.uuid);
    expect(todoist.commands("item_update")).toHaveLength(1);
    expect(todoist.tasks.get("a")?.project_id).toBe("p-home");
  });

  it("names the row when Todoist has no project or section to move the task into, keeps the edit it made, and moves on the next change", async () => {
    todoist.projects = new Set(["p-work", "p-home"]);
    const row = await placed("a", { project_id: "p-work" });
    marfa.edit(row.id, { project_id: "p-gone", title: "Task a, filed" });
    await landed();
    expect(summary()).toContain(
      `the change to ${row.id} was refused, so it waits until the row changes in Marfa: Todoist has no project p-gone to move task a into`,
    );
    expect(todoist.tasks.get("a")).toMatchObject({
      project_id: "p-work",
      content: "Task a, filed",
    });
    // The edit is settled by now, so the change that remains is the move alone, tried once more; the refusal then stands.
    await landed();
    await landed();
    expect(todoist.commands("item_move")).toHaveLength(2);
    expect(todoist.commands("item_update")).toHaveLength(1);

    marfa.edit(row.id, { project_id: "p-work", section_id: "s-gone" });
    await landed();
    expect(summary()).toContain(
      `the change to ${row.id} was refused, so it waits until the row changes in Marfa: Todoist has no section s-gone to move task a into`,
    );

    marfa.edit(row.id, { project_id: "p-home", section_id: "s-home" });
    await landed();
    expect(todoist.tasks.get("a")).toMatchObject({
      project_id: "p-home",
      section_id: "s-home",
    });
    expect(marfa.problems.get("todoist")).toEqual({});
  });

  it("closes or reopens the task before it moves it", async () => {
    const closing = await placed("a", { project_id: "p-work" });
    marfa.edit(closing.id, {
      project_id: "p-home",
      status: "completed",
      completed_at: completedAt,
    });
    await landed();
    expect(todoist.commands().map((c) => c.type)).toEqual([
      "item_close",
      "item_move",
    ]);
    expect(todoist.tasks.get("a")).toMatchObject({
      checked: true,
      project_id: "p-home",
    });

    marfa.edit(closing.id, {
      project_id: "p-work",
      status: "not_started",
      completed_at: null,
    });
    await landed();
    expect(
      todoist
        .commands()
        .slice(2)
        .map((c) => c.type),
    ).toEqual(["item_uncomplete", "item_move"]);
    expect(todoist.tasks.get("a")).toMatchObject({
      checked: false,
      project_id: "p-work",
    });
  });

  it("closes the task when Todoist refuses the move made with it, and names the move", async () => {
    todoist.projects = new Set(["p-work", "p-home"]);
    const row = await placed("a", { project_id: "p-work" });
    marfa.edit(row.id, {
      project_id: "p-gone",
      status: "completed",
      completed_at: completedAt,
    });
    await landed();
    expect(todoist.commands().map((c) => c.type)).toEqual([
      "item_close",
      "item_move",
    ]);
    expect(todoist.tasks.get("a")).toMatchObject({
      checked: true,
      project_id: "p-work",
    });
    expect(summary()).toContain(
      `the change to ${row.id} was refused, so it waits until the row changes in Marfa: Todoist has no project p-gone to move task a into`,
    );
  });

  it("reopens the task when Todoist refuses the move made with it", async () => {
    todoist.projects = new Set(["p-work", "p-home"]);
    const row = await placed("a", {
      project_id: "p-work",
      checked: true,
      completed_at: completedAt,
    });
    marfa.edit(row.id, {
      project_id: "p-gone",
      status: "not_started",
      completed_at: null,
    });
    await landed();
    expect(todoist.tasks.get("a")?.checked).toBe(false);
    expect(summary()).toContain("Todoist has no project p-gone to move task a");
  });

  it("closes a task made in the Inbox on the run after a close nobody answered, without raising the project that is gone", async () => {
    todoist.projects = new Set(["inbox"]);
    const row = personsRow({
      title: "Filed away, done",
      project_id: "p-gone",
      section_id: "s-gone",
      status: "completed",
      completed_at: completedAt,
    });
    todoist.answerNothing("item_close");
    await landed();
    expect(summary()).toContain("no answer for the command");
    expect(todoist.tasks.get("made-1")).toMatchObject({
      project_id: "inbox",
      checked: false,
    });

    await landed();
    expect(todoist.commands("item_close")).toHaveLength(2);
    expect(todoist.tasks.get("made-1")).toMatchObject({
      project_id: "inbox",
      checked: true,
    });
    expect(summary()).not.toContain("refused");
    expect(marfa.problems.get("todoist")).toEqual({});
    expect(marfa.byId(row.id).properties["status"]).toBe("completed");
  });

  it("closes a task made at its project's root on the run after a close nobody answered, without raising the section that is gone", async () => {
    todoist.projects = new Set(["inbox", "p-work"]);
    personsRow({
      title: "Sectioned, done",
      project_id: "p-work",
      section_id: "s-gone",
      status: "completed",
      completed_at: completedAt,
    });
    todoist.answerNothing("item_close");
    await landed();
    await landed();
    expect(todoist.tasks.get("made-1")).toMatchObject({
      project_id: "p-work",
      section_id: null,
      checked: true,
    });
    expect(todoist.commands("item_move")).toEqual([]);
    expect(summary()).not.toContain("refused");
  });

  it("moves a task made and finished on a later run when its row changes project afterwards", async () => {
    todoist.projects = new Set(["inbox", "p-work", "p-home"]);
    const row = personsRow({
      title: "Filed, done",
      project_id: "p-work",
      status: "completed",
      completed_at: completedAt,
    });
    todoist.answerNothing("item_close");
    await landed();
    await landed();
    expect(todoist.tasks.get("made-1")).toMatchObject({
      project_id: "p-work",
      checked: true,
    });
    expect(todoist.commands("item_move")).toEqual([]);

    marfa.edit(row.id, { project_id: "p-home" });
    await landed();
    expect(todoist.tasks.get("made-1")?.project_id).toBe("p-home");
  });

  it("sends the title and the project a person changed between a create that did not finish and its retry", async () => {
    todoist.projects = new Set(["inbox", "p-work", "p-home"]);
    const row = personsRow({
      title: "Filed, done",
      project_id: "p-work",
      status: "completed",
      completed_at: completedAt,
    });
    todoist.answerNothing("item_close");
    await landed();
    expect(todoist.tasks.get("made-1")).toMatchObject({
      project_id: "p-work",
      checked: false,
    });

    marfa.edit(row.id, { project_id: "p-home", title: "Filed, renamed" });
    await landed();
    await landed();
    expect(todoist.tasks.get("made-1")).toMatchObject({
      project_id: "p-home",
      content: "Filed, renamed",
      checked: true,
    });
    expect(marfa.byId(row.id).properties).toMatchObject({
      project_id: "p-home",
      title: "Filed, renamed",
    });
  });

  it("sends the recurrence a person changed between a create that did not finish and its retry", async () => {
    const row = personsRow({
      title: "Water the plants, done",
      due_at: "2026-10-05",
      precision: "date",
      recurrence_text: "every day",
      status: "completed",
      completed_at: completedAt,
    });
    todoist.answerNothing("item_close");
    await landed();

    marfa.edit(row.id, { recurrence_text: "every week" });
    await landed();
    await landed();
    expect(todoist.tasks.get("made-1")?.due).toMatchObject({
      string: "every week",
      is_recurring: true,
    });
  });

  it("still names a project that is gone when the task sits in another project", async () => {
    todoist.projects = new Set(["inbox", "p-work"]);
    const row = await placed("a", { project_id: "p-work" });
    marfa.edit(row.id, { project_id: "p-gone" });
    await landed();
    expect(summary()).toContain("Todoist has no project p-gone to move task a");
  });

  it("names the row when Todoist refuses a label change, and sends no other command with it", async () => {
    const row = await placed("a", { project_id: "p-work" });
    marfa.setTags(row.id, ["Bad label"]);
    todoist.scriptCommand("item_update", {
      error_code: 20,
      error: "Invalid argument value",
      http_code: 400,
    });
    await landed();
    expect(summary()).toContain(
      `the change to the tags of ${row.id} was not taken, so it is not sent again while it stands: Todoist refused changing the labels of task a: Invalid argument value (20)`,
    );
    expect(todoist.commands("item_move")).toEqual([]);
    expect(todoist.tasks.get("a")?.labels).toEqual([]);
    await landed();
    expect(todoist.commands("item_update")).toHaveLength(1);
  });

  it("makes a row's task in the Inbox when its project is gone, and does not then try to move it", async () => {
    todoist.projects = new Set(["inbox"]);
    const row = personsRow({
      title: "Filed away",
      project_id: "p-gone",
      section_id: "s-later",
      status: "not_started",
    });
    marfa.setTags(row.id, ["Home"]);
    await landed();
    expect(todoist.commands("item_move")).toEqual([]);
    expect(todoist.commands("item_update")).toEqual([]);
    expect(
      todoist.tasks.get(String(marfa.byId(row.id).properties["todoist_id"])),
    ).toMatchObject({ project_id: "inbox", labels: ["Home"] });
    expect(summary()).not.toContain("refused");
  });
});

describe("a recurrence", () => {
  const daily = {
    date: "2026-10-05",
    timezone: null,
    string: "every day",
    lang: "en",
    is_recurring: true,
  };

  it("is read onto the row as Todoist words it, and cleared when the task stops repeating", async () => {
    const row = await placed("r", { due: daily });
    expect(marfa.byId(row.id).properties["recurrence_text"]).toBe("every day");
    todoist.edit("r", {
      due: { ...daily, string: "2026-10-05", is_recurring: false },
    });
    await landed();
    expect(marfa.byId(row.id).properties).not.toHaveProperty("recurrence_text");
    expect(todoist.commands()).toEqual([]);
  });

  it("comes back on a task made again after a trash and a restore, due on the row's date", async () => {
    const row = await placed("r", { content: "Water the plants", due: daily });
    marfa.trash(row.id);
    await landed();
    marfa.restore(row.id);
    await landed();
    expect(todoist.commands("item_add")[0]?.args["due"]).toEqual({
      string: "every day",
      lang: "en",
      date: "2026-10-05",
    });
    const made = todoist.tasks.get(
      String(marfa.byId(row.id).properties["todoist_id"]),
    );
    expect(made?.due).toMatchObject({
      date: "2026-10-05",
      string: "every day",
      is_recurring: true,
    });
    await landed();
    expect(marfa.byId(row.id).properties["recurrence_text"]).toBe("every day");
    expect(summary()).toMatch(/conflicts 0/);
  });

  it("is made with a row made in Marfa, dated by Todoist where the row names no date", async () => {
    todoist.put(todoist.task("seed"));
    await landed();
    const row = personsRow({
      title: "Stretch",
      status: "not_started",
      recurrence_text: "every day",
    });
    await landed();
    expect(todoist.commands("item_add").at(-1)?.args["due"]).toEqual({
      string: "every day",
      lang: "en",
    });
    const made = todoist.tasks.get(
      String(marfa.byId(row.id).properties["todoist_id"]),
    );
    expect(made?.due).toMatchObject({
      string: "every day",
      is_recurring: true,
    });
    expect(made?.due?.["date"]).toEqual(expect.any(String));
  });

  it("is set by the row in the account's language, on the date the task holds", async () => {
    todoist.lang = "de";
    const row = await placed("r", {
      due: { ...daily, string: "Oct 5", is_recurring: false },
    });
    marfa.edit(row.id, { recurrence_text: "every week" });
    await landed();
    expect(todoist.commands("item_update").map((c) => c.args)).toEqual([
      {
        id: "r",
        due: { string: "every week", lang: "de", date: "2026-10-05" },
      },
    ]);
    expect(todoist.tasks.get("r")?.due).toMatchObject({
      date: "2026-10-05",
      string: "every week",
      is_recurring: true,
    });
  });

  it("is changed with the date when the row changes both, keeping a floating time", async () => {
    const row = await placed("r", {
      due: { ...daily, date: "2026-10-05T10:00:00", string: "every day at 10" },
    });
    marfa.edit(row.id, {
      recurrence_text: "every weekday at 10",
      due_at: "2026-10-07T09:00:00.000Z",
      precision: "time",
    });
    await landed();
    expect(todoist.commands("item_update").map((c) => c.args)).toEqual([
      {
        id: "r",
        due: {
          string: "every weekday at 10",
          lang: "en",
          date: "2026-10-07T10:00:00",
        },
      },
    ]);
  });

  it("ends when the row clears it, leaving a task due once on its current date", async () => {
    const row = await placed("r", { due: daily });
    const { recurrence_text: recurrence, ...cleared } = marfa.byId(
      row.id,
    ).properties;
    expect(recurrence).toBe("every day");
    marfa.rewrite(`${todoist.account}:r`, cleared);
    await landed();
    expect(todoist.commands("item_update").map((c) => c.args)).toEqual([
      { id: "r", due: { date: "2026-10-05" } },
    ]);
    expect(todoist.tasks.get("r")?.due).toMatchObject({
      date: "2026-10-05",
      is_recurring: false,
    });
    await landed();
    expect(marfa.byId(row.id).properties).not.toHaveProperty("recurrence_text");
    expect(todoist.commands("item_update")).toHaveLength(1);
  });

  it("is kept on a row that does not hold it yet when another field changes", async () => {
    const row = await placed("r", {
      due: { ...daily, string: "Oct 5", is_recurring: false },
    });
    const task = todoist.tasks.get("r");
    if (task !== undefined) task.due = { ...daily };
    marfa.edit(row.id, { title: "Water the ferns" });
    await landed();
    expect(todoist.commands("item_update").map((c) => c.args)).toEqual([
      { id: "r", content: "Water the ferns" },
    ]);
    expect(todoist.tasks.get("r")?.due).toMatchObject({
      string: "every day",
      is_recurring: true,
    });
  });

  it("names the row when Todoist cannot read it, and still carries the other fields", async () => {
    const row = await placed("r", {
      due: { ...daily, string: "Oct 5", is_recurring: false },
    });
    marfa.edit(row.id, {
      title: "Water the ferns",
      recurrence_text: "zzqx blorp",
    });
    await landed();
    expect(todoist.commands("item_update").map((c) => c.args)).toEqual([
      {
        id: "r",
        content: "Water the ferns",
        due: { string: "zzqx blorp", lang: "en", date: "2026-10-05" },
      },
    ]);
    expect(todoist.tasks.get("r")).toMatchObject({
      content: "Water the ferns",
      due: { date: "2026-10-05", is_recurring: false },
    });
    expect(summary()).toContain(
      `the change to ${row.id} was refused, so it waits until the row changes in Marfa: Todoist could not read the recurrence "zzqx blorp", so task r is due once`,
    );
    // The next read brings the title it carried, which sends what still
    // differs once more under the same command id, which Todoist runs once.
    await landed();
    await landed();
    const updates = todoist.commands("item_update");
    expect(updates.map((c) => c.args)).toEqual([
      expect.objectContaining({ content: "Water the ferns" }),
      {
        id: "r",
        due: { string: "zzqx blorp", lang: "en", date: "2026-10-05" },
      },
    ]);
    expect(updates[1]?.uuid).toBe(updates[0]?.uuid);
    expect(summary()).toContain('could not read the recurrence "zzqx blorp"');
    expect(marfa.byId(row.id).properties["recurrence_text"]).toBe("zzqx blorp");
  });

  describe("in the language Todoist reads dates in", () => {
    // Todoist words the account's language and a due's language differently:
    // `pt_BR` is `pt` there, and a language it has no words for is left out.
    async function setIn(
      lang: string | null,
      dateistLang: string | null = null,
    ): Promise<unknown> {
      todoist.speak(lang, dateistLang);
      const row = await placed("r", {
        due: { ...daily, string: "Oct 5", is_recurring: false },
      });
      marfa.edit(row.id, { recurrence_text: "every week" });
      await landed();
      return todoist.commands("item_update").at(-1)?.args["due"];
    }

    it.each([
      ["en", "en"],
      ["de", "de"],
      ["pt_BR", "pt"],
      ["zh_CN", "zh"],
      ["zh_TW", "tw"],
    ])("sends %s as %s", async (lang, sent) => {
      expect(await setIn(lang)).toEqual({
        string: "every week",
        lang: sent,
        date: "2026-10-05",
      });
    });

    it("sends none for a language Todoist reads no dates in", async () => {
      expect(await setIn("tr")).toEqual({
        string: "every week",
        date: "2026-10-05",
      });
    });

    it("sends none for an account that names none", async () => {
      expect(await setIn(null)).toEqual({
        string: "every week",
        date: "2026-10-05",
      });
    });

    it("prefers the language the account sets for date recognition", async () => {
      expect(await setIn("en", "fr")).toMatchObject({ lang: "fr" });
    });

    it("sends the due language for a recognition language that Todoist words differently", async () => {
      expect(await setIn("en", "pt_BR")).toMatchObject({ lang: "pt" });
    });

    it("sends none where the language set for recognition has no words, not the account's", async () => {
      expect(await setIn("de", "tr")).toEqual({
        string: "every week",
        date: "2026-10-05",
      });
    });

    it("follows the account when it changes its language, and sends none after one with no words", async () => {
      todoist.speak("de");
      const row = await placed("r", {
        due: { ...daily, string: "Oct 5", is_recurring: false },
      });
      todoist.speak("tr");
      marfa.edit(row.id, { recurrence_text: "every week" });
      await landed();
      expect(todoist.commands("item_update").at(-1)?.args["due"]).toEqual({
        string: "every week",
        date: "2026-10-05",
      });
    });

    it("is made with a row in the account's language", async () => {
      todoist.speak("pt_BR");
      todoist.put(todoist.task("seed"));
      personsRow({
        title: "Stretch",
        status: "not_started",
        recurrence_text: "every day",
      });
      await landed();
      expect(todoist.commands("item_add").at(-1)?.args["due"]).toEqual({
        string: "every day",
        lang: "pt",
      });
    });

    it("asks Todoist once for the language and the zone when the state holds neither", async () => {
      todoist.speak("de");
      const row = await placed("r", {
        due: { ...daily, string: "Oct 5", is_recurring: false },
      });
      const stored = structuredClone(marfa.states.get("todoist") ?? {});
      const kept = stored["state"] as Record<string, unknown>;
      delete kept["lang"];
      delete kept["timezone"];
      marfa.states.set("todoist", stored);
      marfa.edit(row.id, { recurrence_text: "every week" });
      const before = todoist.received.length;
      await landed();
      const accounts = todoist.received
        .slice(before)
        .filter((request) => JSON.stringify(request.resources) === '["user"]');
      expect(accounts).toHaveLength(1);
      expect(todoist.commands("item_update").at(-1)?.args["due"]).toEqual({
        string: "every week",
        lang: "de",
        date: "2026-10-05",
      });
    });
  });

  it("goes back to what the task held when Todoist cannot read the row's recurrence", async () => {
    const row = await placed("r", { due: daily });
    marfa.edit(row.id, { recurrence_text: "zzqx blorp" });
    await landed();
    const updates = todoist.commands("item_update");
    expect(updates.map((c) => c.args)).toEqual([
      {
        id: "r",
        due: { string: "zzqx blorp", lang: "en", date: "2026-10-05" },
      },
      {
        id: "r",
        due: { string: "every day", lang: "en", date: "2026-10-05" },
      },
    ]);
    expect(updates[1]?.uuid).not.toBe(updates[0]?.uuid);
    expect(todoist.tasks.get("r")?.due).toMatchObject({
      date: "2026-10-05",
      string: "every day",
      is_recurring: true,
    });
    expect(summary()).toContain(
      `the change to ${row.id} was refused, so it waits until the row changes in Marfa: Todoist could not read the recurrence "zzqx blorp", so task r keeps repeating "every day"`,
    );
    await landed();
    await landed();
    expect(todoist.commands("item_update")).toHaveLength(2);
    expect(marfa.byId(row.id).properties["recurrence_text"]).toBe("zzqx blorp");
    expect(summary()).toContain('could not read the recurrence "zzqx blorp"');
  });

  it("goes back to a timed recurrence in its zone", async () => {
    const timed = {
      ...daily,
      date: "2026-10-05T13:00:00Z",
      timezone: "Europe/London",
      string: "every day at 2pm",
    };
    const row = await placed("r", { due: timed });
    marfa.edit(row.id, { recurrence_text: "zzqx blorp" });
    await landed();
    expect(todoist.commands("item_update").map((c) => c.args)).toEqual([
      {
        id: "r",
        due: {
          string: "zzqx blorp",
          lang: "en",
          date: "2026-10-05T13:00:00Z",
          timezone: "Europe/London",
        },
      },
      {
        id: "r",
        due: {
          string: "every day at 2pm",
          lang: "en",
          date: "2026-10-05T13:00:00Z",
          timezone: "Europe/London",
        },
      },
    ]);
    expect(todoist.tasks.get("r")?.due).toMatchObject({
      string: "every day at 2pm",
      is_recurring: true,
    });
  });

  it("goes back to the recurrence on the date the row moved the task to", async () => {
    const row = await placed("r", { due: daily });
    marfa.edit(row.id, {
      recurrence_text: "zzqx blorp",
      due_at: "2026-10-09T00:00:00.000Z",
      precision: "day",
    });
    await landed();
    expect(todoist.commands("item_update").at(-1)?.args).toEqual({
      id: "r",
      due: { string: "every day", lang: "en", date: "2026-10-09" },
    });
  });

  it("writes nothing back for a task that was not repeating", async () => {
    const row = await placed("r", {
      due: { ...daily, string: "Oct 5", is_recurring: false },
    });
    marfa.edit(row.id, { recurrence_text: "zzqx blorp" });
    await landed();
    expect(todoist.commands("item_update")).toHaveLength(1);
  });

  it("sends a date Todoist holds with fractions of a second without them", async () => {
    const row = await placed("r", {
      due: {
        date: "2026-10-05T13:00:00.000000Z",
        timezone: "Europe/London",
        string: "Oct 5 at 2pm",
        lang: "en",
        is_recurring: false,
      },
    });
    marfa.edit(row.id, { recurrence_text: "every day at 2pm" });
    await landed();
    expect(todoist.commands("item_update").map((c) => c.args)).toEqual([
      {
        id: "r",
        due: {
          string: "every day at 2pm",
          lang: "en",
          date: "2026-10-05T13:00:00Z",
          timezone: "Europe/London",
        },
      },
    ]);
  });

  it("is put back, and sends nothing, when the row clears only the date of a repeating task", async () => {
    const row = await placed("r", { due: daily });
    const { due_at, precision, ...cleared } = marfa.byId(row.id).properties;
    expect(due_at).toBe("2026-10-04T23:00:00.000Z");
    expect(precision).toBe("day");
    marfa.rewrite(`${todoist.account}:r`, cleared);
    await landed();
    expect(todoist.commands()).toEqual([]);
    expect(summary()).toContain(
      `A repeating task needs a date, so clearing the date of ${row.id} is not sent; clear its recurrence first`,
    );
    expect(marfa.byId(row.id).properties).toMatchObject({
      due_at: "2026-10-04T23:00:00.000Z",
      recurrence_text: "every day",
    });
  });

  it("carries an edit made with clearing the date of a repeating task, and keeps the date", async () => {
    const row = await placed("r", { due: daily });
    const { due_at, precision, ...cleared } = marfa.byId(row.id).properties;
    expect([due_at, precision]).toEqual(["2026-10-04T23:00:00.000Z", "day"]);
    marfa.rewrite(`${todoist.account}:r`, {
      ...cleared,
      title: "Water the plants",
    });
    await landed();
    expect(todoist.commands("item_update").map((c) => c.args)).toEqual([
      { id: "r", content: "Water the plants" },
    ]);
    expect(todoist.tasks.get("r")?.due?.["is_recurring"]).toBe(true);
    expect(marfa.byId(row.id).properties).toMatchObject({
      title: "Water the plants",
      recurrence_text: "every day",
    });
  });

  it("clears the date with the recurrence when the row clears both", async () => {
    const row = await placed("r", { due: daily });
    const {
      due_at,
      precision,
      recurrence_text: recurrence,
      ...cleared
    } = marfa.byId(row.id).properties;
    expect([due_at, precision, recurrence]).toEqual([
      "2026-10-04T23:00:00.000Z",
      "day",
      "every day",
    ]);
    marfa.rewrite(`${todoist.account}:r`, cleared);
    await landed();
    expect(todoist.commands("item_update").map((c) => c.args)).toEqual([
      { id: "r", due: null },
    ]);
    expect(todoist.tasks.get("r")?.due).toBeNull();
  });

  it("names the row when a task made with a date holds text Todoist cannot read, and links it", async () => {
    todoist.put(todoist.task("seed"));
    const row = personsRow({
      title: "Stretch",
      status: "not_started",
      recurrence_text: "zzqx blorp",
      due_at: "2026-10-07T00:00:00.000Z",
      precision: "day",
    });
    await landed();
    expect(todoist.commands("item_add").at(-1)?.args["due"]).toEqual({
      string: "zzqx blorp",
      lang: "en",
      date: "2026-10-07",
    });
    const made = String(marfa.byId(row.id).properties["todoist_id"]);
    expect(todoist.tasks.get(made)?.due).toMatchObject({
      date: "2026-10-07",
      is_recurring: false,
    });
    expect(summary()).toContain(
      `the change to ${row.id} was refused, so it waits until the row changes in Marfa: Todoist could not read the recurrence "zzqx blorp", so task ${made} is due once`,
    );
  });

  it("names the row and makes nothing when a task made without a date holds text Todoist cannot read", async () => {
    todoist.put(todoist.task("seed"));
    const row = personsRow({
      title: "Stretch",
      status: "not_started",
      recurrence_text: "zzqx blorp",
    });
    await landed();
    expect(todoist.commands("item_add")).toHaveLength(1);
    expect(marfa.byId(row.id).properties["todoist_id"]).toBeUndefined();
    expect(summary()).toContain(
      `the change to ${row.id} was refused, so it waits until the row changes in Marfa: Todoist refused creating a task: Date is invalid`,
    );
  });
});

describe("the account's zone", () => {
  it("is held from the sync, so a later create asks Todoist for nothing", async () => {
    todoist.put(todoist.task("seed"));
    await landed();
    personsRow({
      title: "Whole day",
      status: "not_started",
      due_at: "2026-09-29T23:00:00.000Z",
      precision: "day",
      timezone: "Europe/London",
    });
    const before = todoist.received.length;
    await landed();
    const since = todoist.received.slice(before);
    expect(since.filter((r) => r.syncToken === "*")).toEqual([]);
    expect(todoist.commands("item_add").at(-1)?.args["due"]).toEqual({
      date: "2026-09-30",
    });
  });

  it("is not kept by the carry, so the sync still reads every whole-day date anew when it first learns the zone", async () => {
    todoist.timezone = null;
    todoist.put(
      todoist.task("a", { content: "Whole day", due: { date: "2026-09-30" } }),
    );
    await landed();
    const row = marfa.row(`${todoist.account}:a`);
    expect(row.properties["due_at"]).toBe("2026-09-30T00:00:00.000Z");
    expect(summary()).toContain("named no timezone");

    todoist.renameZone("Europe/London");
    personsRow({
      title: "Made",
      status: "not_started",
      due_at: "2026-09-29T23:00:00.000Z",
      precision: "day",
      timezone: "Europe/London",
    });
    await landed();
    expect(todoist.commands("item_add").at(-1)?.args["due"]).toEqual({
      date: "2026-09-30",
    });
    const tokens = todoist.received
      .filter((r) => r.syncToken !== undefined)
      .map((r) => r.syncToken);
    expect(tokens.slice(-3)).toEqual(["*", "token-1", "*"]);
    expect(marfa.row(`${todoist.account}:a`).properties["due_at"]).toBe(
      "2026-09-29T23:00:00.000Z",
    );
  });

  it("raises the sync's own condition when a create finds no zone named", async () => {
    todoist.timezone = null;
    todoist.put(todoist.task("seed"));
    personsRow({
      title: "Whole day",
      status: "not_started",
      due_at: "2026-09-29T23:30:00.000Z",
      precision: "day",
    });
    await landed();
    expect(todoist.commands("item_add")[0]?.args["due"]).toEqual({
      date: "2026-09-29",
    });
    const conditions = summary().split("named no timezone").length - 1;
    expect(conditions).toBe(1);
  });
});

describe("a row made in Marfa", () => {
  it("is made in the project and section it names, with its tags as the task's labels", async () => {
    todoist.put(todoist.task("seed"));
    const row = personsRow({
      title: "Filed from Marfa",
      project_id: "p-work",
      section_id: "s-later",
      status: "not_started",
    });
    marfa.setTags(row.id, ["Home"]);
    await landed();
    const add = todoist.commands("item_add")[0];
    expect(add?.args).toMatchObject({
      content: "Filed from Marfa",
      project_id: "p-work",
      section_id: "s-later",
      labels: ["Home"],
    });
    const madeId = String(marfa.byId(row.id).properties["todoist_id"]);
    expect(todoist.tasks.get(madeId)?.labels).toEqual(["Home"]);
    await landed();
    await landed();
    expect(todoist.commands("item_update")).toEqual([]);
    expect(todoist.tasks.get(madeId)?.labels).toEqual(["Home"]);
    expect(marfa.tags.get(row.id)).toEqual(["Home"]);
    expect(marfa.byId(row.id).properties).toMatchObject({
      project_id: "p-work",
      section_id: "s-later",
    });
  });

  it("is not made in the Inbox when Todoist refuses it for anything but a project gone", async () => {
    todoist.put(todoist.task("seed"));
    const row = personsRow({
      title: "Refused",
      project_id: "p-work",
      status: "not_started",
    });
    todoist.scriptCommand("item_add", {
      error_code: 20,
      error: "Invalid argument value",
      http_code: 400,
    });
    await landed();
    expect(todoist.commands("item_add")).toHaveLength(1);
    expect(marfa.byId(row.id).properties["todoist_id"]).toBeUndefined();
    expect(summary()).toContain(
      `the change to ${row.id} was refused, so it waits until the row changes in Marfa: Todoist refused creating a task: Invalid argument value (20)`,
    );
  });
});

describe("a full sync", () => {
  it("archives a row whose task was deleted while the connector held no sync token, and reads one completed long ago", async () => {
    const gone = await synced("a");
    const old = await synced("b");
    const kept = await synced("c");
    todoist.delete("a");
    todoist.edit("b", {
      checked: true,
      completed_at: "2026-01-05T10:00:00.000000Z",
    });
    marfa.states.delete("todoist");
    await landed();
    expect(marfa.byId(gone.id).state).toBe("archived");
    expect(marfa.byId(old.id).properties).toMatchObject({
      status: "completed",
      completed_at: "2026-01-05T10:00:00.000Z",
    });
    expect(marfa.byId(old.id).state).toBe("active");
    expect(marfa.byId(kept.id).state).toBe("active");
    const looked = todoist.received
      .filter(
        (r) =>
          r.method === "GET" &&
          r.path.startsWith("/api/v1/tasks/") &&
          !r.path.includes("completed"),
      )
      .map((r) => r.path);
    expect(looked.sort()).toEqual(["/api/v1/tasks/a", "/api/v1/tasks/b"]);
  });

  it("leaves a row whose task Todoist answers 404 for, and says so", async () => {
    const row = await synced("a");
    todoist.tasks.delete("a");
    marfa.states.delete("todoist");
    await landed();
    expect(marfa.byId(row.id).state).toBe("active");
    expect(summary()).toContain(
      "Todoist does not answer task a for this token, so its row is left as it is",
    );
  });

  it("names a task Todoist does not answer on every run until it answers, and forgets one whose row is no longer open", async () => {
    const row = await synced("a");
    const other = await synced("b");
    todoist.tasks.delete("a");
    todoist.tasks.delete("b");
    marfa.states.delete("todoist");
    const named = (id: string): string =>
      `Todoist does not answer task ${id} for this token, so its row is left as it is`;
    const held = (): Record<string, string> =>
      marfa.problems.get("todoist") ?? {};
    await landed();
    expect(summary()).toContain(named("a"));
    expect(summary()).toContain(named("b"));
    await landed();
    await landed();
    expect(held()).toMatchObject({
      "task-unanswered:a": named("a"),
      "task-unanswered:b": named("b"),
    });
    marfa.transition(other.id, "archived");
    todoist.put(todoist.task("a", { content: "Answered again" }));
    await landed();
    expect(Object.keys(held())).not.toContain("task-unanswered:a");
    expect(Object.keys(held())).not.toContain("task-unanswered:b");
    expect(marfa.byId(row.id).properties["title"]).toBe("Answered again");
    expect(marfa.states.get("todoist")?.["state"]).not.toHaveProperty(
      "unanswered",
    );
  });

  it("holds at most two thousand rows to ask about, and names how many wait for the next full sync", async () => {
    const ids = Array.from({ length: 2205 }, (_, at) => `t${String(at)}`);
    todoist.put(...ids.map((id) => todoist.task(id)));
    await landed();
    for (const id of ids) todoist.delete(id);
    marfa.states.delete("todoist");
    await landed();
    const held = marfa.states.get("todoist")?.["state"] as Record<
      string,
      unknown
    >;
    expect(held["unasked"]).toHaveLength(2000);
    expect(summary()).toContain(
      "5 rows the full sync left out are not held to ask about, and wait for the next full sync",
    );
  });

  it("asks about at most two hundred rows a run, writing as it goes, and the rest on the runs after", async () => {
    const ids = Array.from({ length: 205 }, (_, at) => `t${String(at)}`);
    todoist.put(...ids.map((id) => todoist.task(id)));
    await landed();
    for (const id of ids) todoist.delete(id);
    marfa.states.delete("todoist");
    const before = todoist.received.length;
    await landed();
    const asked = (from: number): number =>
      todoist.received
        .slice(from)
        .filter(
          (r) => r.method === "GET" && r.path.startsWith("/api/v1/tasks/t"),
        ).length;
    expect(asked(before)).toBe(200);
    const archived = (): number =>
      ids.filter(
        (id) => marfa.row(`${todoist.account}:${id}`).state === "archived",
      ).length;
    expect(archived()).toBe(200);
    const next = todoist.received.length;
    await landed();
    expect(asked(next)).toBe(5);
    expect(archived()).toBe(205);
    const last = todoist.received.length;
    await landed();
    expect(asked(last)).toBe(0);
  });

  it("keeps what it has asked about when Todoist rate-limits the rest, and asks about the rest next run", async () => {
    const one = await synced("a");
    const two = await synced("b");
    todoist.delete("a");
    todoist.delete("b");
    marfa.states.delete("todoist");
    for (let wait = 0; wait < 6; wait += 1) {
      todoist.refuseNext(429, {
        headers: { "Retry-After": "0" },
        when: (r) => r.path === "/api/v1/tasks/b",
      });
    }
    await landed();
    expect(marfa.byId(one.id).state).toBe("archived");
    expect(marfa.byId(two.id).state).toBe("active");
    expect(summary()).toContain("Todoist asked for a wait 6 times in a row");
    await landed();
    expect(marfa.byId(two.id).state).toBe("archived");
  });
});

describe("read only", () => {
  it("reads no task while Read only keeps a lost create from being sent again, however long, and loses none once it is off", async () => {
    todoist.put(todoist.task("seed"));
    const one = personsRow({ title: "One", status: "not_started" });
    todoist.loseAnswer("item_add");
    await once();
    expect(todoist.tasks.has("made-1")).toBe(true);
    const reads = (): number =>
      todoist.received.filter((r) => r.resources?.includes("items")).length;
    const before = reads();

    for (const days of [0, 15]) {
      const { code, output } = await once({
        todoist_read_only: true,
        ...clockAhead(days),
      });
      expect(code, output).toBe(0);
      expect(reads()).toBe(before);
      expect(summary()).toContain("Read only keeps it from being sent again");
    }
    expect(todoist.commands("item_add")).toHaveLength(1);

    await landed();
    expect(todoist.commands("item_add")).toHaveLength(2);
    expect(marfa.byId(one.id).properties["todoist_id"]).toBe("made-1");
    expect(marfa.row(`${todoist.account}:seed`).properties["title"]).toBe(
      "Task seed",
    );
    expect(
      marfa.rows.filter((row) => row.type === "todoist.task"),
    ).toHaveLength(2);
  });

  it("carries nothing to Todoist, and puts back an edit made in Marfa", async () => {
    const row = await synced("a");
    marfa.edit(row.id, { title: "From Marfa" });
    personsRow({ title: "Made in Marfa", status: "not_started" });
    const { code, output } = await once({ todoist_read_only: true });
    expect(code, output).toBe(0);
    expect(todoist.commands()).toEqual([]);
    expect(marfa.byId(row.id).properties["title"]).toBe("Task a");
    expect(summary()).toContain("put back");
  });
});

async function looking(during: () => Promise<void>): Promise<void> {
  const child = spawn("node", [built, "--every", "1h", "--look-every", "1s"], {
    env: marfa.processEnv({
      PATH: process.env["PATH"],
      MARFA_API_URL: marfa.url,
      MARFA_API_KEY: marfa.key,
      todoist_api_token: token,
      todoist_api_url: todoist.url,
    }),
    stdio: "ignore",
  });
  const exited = new Promise((done) => child.once("exit", done));
  try {
    await during();
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
}

describe("a run a change in Marfa starts", () => {
  it("syncs in full when the state was lost, and leaves what was deleted to the schedule", async () => {
    const gone = await synced("a");
    const edited = await synced("b");
    await looking(async () => {
      const runs = marfa.runs.length;
      await eventually(() => marfa.runs.length === runs + 1);
      todoist.delete("a");
      marfa.states.delete("todoist");
      marfa.edit(edited.id, { title: "Task b, renamed" });
      await eventually(() => marfa.runs.length === runs + 2);
    });
    expect(todoist.tasks.get("b")?.content).toBe("Task b, renamed");
    expect(marfa.byId(gone.id).state).toBe("active");
    await landed();
    expect(marfa.byId(gone.id).state).toBe("archived");
  });

  it("leaves a row whose task Todoist answers 404 for, and says so", async () => {
    const row = await synced("a");
    await looking(async () => {
      const runs = marfa.runs.length;
      await eventually(() => marfa.runs.length === runs + 1);
      todoist.tasks.delete("a");
      marfa.edit(row.id, { title: "Task a, renamed" });
      await eventually(() => marfa.runs.length === runs + 2);
    });
    expect(marfa.byId(row.id).state).toBe("active");
    expect(marfa.runs.at(-1)?.summary ?? "").toContain(
      "Todoist does not answer task a for this token",
    );
  });
});

describe("a change made in Marfa between runs", () => {
  it("reaches Todoist within a look, with one sync of what changed", async () => {
    const row = await synced("a");
    const child = spawn(
      "node",
      [built, "--every", "1h", "--look-every", "1s"],
      {
        env: marfa.processEnv({
          PATH: process.env["PATH"],
          MARFA_API_URL: marfa.url,
          MARFA_API_KEY: marfa.key,
          todoist_api_token: token,
          todoist_api_url: todoist.url,
        }),
        stdio: "ignore",
      },
    );
    const exited = new Promise((done) => child.once("exit", done));
    try {
      const runs = marfa.runs.length;
      await eventually(() => marfa.runs.length === runs + 1);
      const syncs = todoist.received.filter((r) => r.syncToken !== undefined);
      marfa.edit(row.id, { title: "Task a, renamed" });
      await eventually(() => todoist.commands("item_update").length === 1);
      expect(todoist.tasks.get("a")?.content).toBe("Task a, renamed");
      expect(
        todoist.received.filter((r) => r.syncToken !== undefined),
      ).toHaveLength(syncs.length + 1);
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
  });
});

async function eventually(holds: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error("the condition never held");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
