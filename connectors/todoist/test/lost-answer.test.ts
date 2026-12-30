import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  coreTask,
  ScriptedServer,
  type Row,
} from "../../../kit/test/scripted-server.js";
import { TodoistStub } from "../../../scripts/proof/todoist-stub.js";
import { readShape, syncResources, taskFields } from "../src/todoist.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");
const token = "todoist-test-token-value";

let marfa: ScriptedServer;
let todoist: TodoistStub;

beforeEach(async () => {
  marfa = await new ScriptedServer("todoist", {
    types: ["todoist.task"],
  }).start();
  todoist = await new TodoistStub(token).start();
  minute = 0;
});

afterEach(async () => {
  await marfa.stop();
  await todoist.close();
});

async function once(): Promise<void> {
  await run("node", [built, "--once"], {
    env: marfa.processEnv({
      PATH: process.env["PATH"],
      MARFA_API_URL: marfa.url,
      MARFA_API_KEY: marfa.key,
      todoist_api_token: token,
      todoist_api_url: todoist.url,
    }),
  });
}

const rowOf = (id: string): Row => marfa.row(`${todoist.account}:${id}`);
const valueOf = (id: string, field: string): unknown =>
  rowOf(id).properties[field];
const problems = () => marfa.problems.get("todoist") ?? {};
const dateOf = (id: string): unknown => todoist.tasks.get(id)?.due?.["date"];
const copies = (): Row[] =>
  marfa.rows.filter((row) =>
    (marfa.tags.get(row.id) ?? []).includes("conflicted-copy"),
  );

const daily = (date: string, string = "every day") => ({
  date,
  string,
  lang: "en",
  timezone: null,
  is_recurring: true,
});

// Todoist's clock, moved on so that a change there is later than the last.
let minute: number;
const later = (): void => {
  minute += 1;
  todoist.now = `2026-09-26T12:${String(minute).padStart(2, "0")}:00.000000Z`;
};

const done = {
  status: "completed",
  completed_at: "2026-09-25T10:00:00.000Z",
};

async function repeating(id = "r", due = daily("2026-10-05")): Promise<Row> {
  todoist.projects = new Set(["inbox", "p-home"]);
  todoist.put(todoist.task(id, { due }));
  await once();
  return rowOf(id);
}

function openOn(id: string, day: string): void {
  expect(dateOf(id)).toBe(day);
  expect(rowOf(id).properties).toMatchObject({
    status: "not_started",
    due_at: new Date(`${day}T00:00:00+01:00`).toISOString(),
  });
  expect(rowOf(id).properties).not.toHaveProperty("completed_at");
  expect(copies()).toEqual([]);
}

describe("one date of a repeating task completed in Marfa", () => {
  it("moves the task on by one date, and the next date after it", async () => {
    const row = await repeating();
    marfa.edit(row.id, done);
    await once();
    await once();
    openOn("r", "2026-10-06");
    marfa.edit(row.id, done);
    await once();
    await once();
    openOn("r", "2026-10-07");
    expect(problems()).toEqual({});
  });

  it("is not completed again where Todoist completed it as well", async () => {
    const row = await repeating();
    later();
    todoist.edit("r", { due: daily("2026-10-06") });
    marfa.edit(row.id, done);
    await once();
    openOn("r", "2026-10-06");
    await once();
    openOn("r", "2026-10-06");
    expect(todoist.commands("item_close")).toEqual([]);
    expect(problems()).toEqual({});

    marfa.edit(row.id, done);
    await once();
    await once();
    openOn("r", "2026-10-07");
  });

  it("is not completed again once Todoist's answer is lost", async () => {
    const row = await repeating();
    marfa.edit(row.id, done);
    later();
    todoist.loseAnswer("item_close");
    await once();
    await once();
    await once();
    openOn("r", "2026-10-06");
    expect(problems()).toEqual({});

    marfa.edit(row.id, done);
    await once();
    await once();
    openOn("r", "2026-10-07");
  });

  it("is not completed again once a move sent with it gets no answer", async () => {
    const row = await repeating();
    marfa.edit(row.id, { ...done, project_id: "p-home" });
    later();
    todoist.loseAnswer("item_move");
    await once();
    await once();
    await once();
    openOn("r", "2026-10-06");
    expect(todoist.tasks.get("r")?.project_id).toBe("p-home");
    expect(valueOf("r", "project_id")).toBe("p-home");
  });

  it("is not completed again once Todoist refuses a move sent with it", async () => {
    const row = await repeating();
    marfa.edit(row.id, { ...done, project_id: "p-gone" });
    later();
    await once();
    expect(marfa.runs.at(-1)?.summary).toContain("no project p-gone");
    await once();
    openOn("r", "2026-10-06");
    marfa.edit(row.id, { project_id: "p-home" });
    await once();
    await once();
    openOn("r", "2026-10-06");
    expect(todoist.tasks.get("r")?.project_id).toBe("p-home");
  });
});

// As if the run had been killed once Todoist took the command.
function killOnce(type: string): void {
  todoist.before = ({ commands = [] }) => {
    if (!commands.some((command) => command.type === type)) return;
    todoist.before = undefined;
    marfa.beforeAnswer = ({ method, path }) => {
      // A hold not let go keeps the next run from starting.
      if (path.endsWith("/hold")) return;
      marfa.refuseWhere(`${method} ${path}`, () => true, 503, "unavailable");
    };
  };
}

function revive(): void {
  marfa.beforeAnswer = undefined;
  marfa.stopRefusing();
}

describe("a repeating task completed in Marfa when something else goes wrong or changes", () => {
  const completes = (): number => todoist.commands("item_close").length;
  const said = (): string => String(marfa.runs.at(-1)?.summary);

  it("moves on by one date once the run is killed after the close", async () => {
    const row = await repeating();
    marfa.edit(row.id, done);
    later();
    killOnce("item_close");
    await expect(once()).rejects.toThrow();
    expect(dateOf("r")).toBe("2026-10-06");
    revive();
    await once();
    await once();
    openOn("r", "2026-10-06");
  });

  it.each([429, 503])(
    "is completed by a later run where Todoist answered %i",
    async (status) => {
      const row = await repeating();
      marfa.edit(row.id, done);
      const closing = {
        when: ({ commands = [] }: { commands?: { type: string }[] }) =>
          commands.some(({ type }) => type === "item_close"),
        headers: { "retry-after": "0" },
      };
      for (let times = 0; times < 20; times += 1)
        todoist.refuseNext(status, closing);
      await once();
      expect(dateOf("r")).toBe("2026-10-05");
      expect(rowOf("r").properties["status"]).toBe("completed");
      todoist.forgetRefusals();
      await once();
      await once();
      openOn("r", "2026-10-06");
      expect(
        new Set(todoist.commands("item_close").map((c) => c.uuid)).size,
      ).toBe(1);
    },
  );

  it("moves on by one date where the answer is lost twice, the first time before Todoist took it", async () => {
    const row = await repeating();
    marfa.edit(row.id, done);
    todoist.answerNothing("item_close");
    await once();
    expect(dateOf("r")).toBe("2026-10-05");
    later();
    todoist.loseAnswer("item_close");
    await once();
    await once();
    await once();
    openOn("r", "2026-10-06");
    expect(completes()).toBe(2);
  });

  it.each([
    ["", false],
    [", though the close got no answer", true],
  ])(
    "moves on once from the date a person gave it with the tick%s",
    async (_what, loses) => {
      const row = await repeating();
      marfa.edit(row.id, { ...done, due_at: "2026-10-09" });
      later();
      if (loses) todoist.loseAnswer("item_close");
      await once();
      await once();
      await once();
      openOn("r", "2026-10-10");
      expect(completes()).toBe(1);
      expect(problems()).toEqual({});
    },
  );

  it("is completed on the date a person gave it, though the date was sent without the close", async () => {
    const row = await repeating();
    marfa.edit(row.id, { ...done, due_at: "2026-10-09" });
    later();
    todoist.answerNothing("item_close");
    await once();
    expect(dateOf("r")).toBe("2026-10-09");
    await once();
    await once();
    openOn("r", "2026-10-10");
  });

  it("is completed on the date a person gave it before the tick, though no run has read that date", async () => {
    const row = await repeating();
    marfa.edit(row.id, { due_at: "2026-10-09" });
    later();
    await once();
    marfa.edit(row.id, done);
    await once();
    await once();
    openOn("r", "2026-10-10");
  });

  it.each([
    ["", []],
    [", which got no answer", ["item_update"]],
  ])(
    "is completed on the last date that a person gave it, though the one before was sent%s",
    async (_what, lost) => {
      const row = await repeating();
      marfa.edit(row.id, { due_at: "2026-10-09" });
      later();
      for (const type of lost) todoist.loseAnswer(type);
      await once();
      expect(dateOf("r")).toBe("2026-10-09");
      marfa.edit(row.id, { due_at: "2026-10-12" });
      marfa.edit(row.id, done);
      later();
      await once();
      await once();
      openOn("r", "2026-10-13");
      expect(completes()).toBe(1);
      expect(said()).not.toContain("was completed in Marfa");
    },
  );

  it("is completed on the last date, though the one before took its time zone away", async () => {
    const row = await repeating("r", {
      ...daily("2026-10-05T07:00:00Z"),
      timezone: "Europe/Paris",
    } as never);
    for (const values of [{}, done]) {
      const day = values === done ? "2026-10-12" : "2026-10-09";
      marfa.edit(row.id, { due_at: day, precision: "day", ...values });
      later();
      await once();
    }
    await once();
    openOn("r", "2026-10-13");
    expect(completes()).toBe(1);
  });

  it.each([
    ["in the edit that ticks it", false],
    ["before, in an edit that waited while Todoist was down", true],
  ])(
    "keeps the date that a person set %s as a copy, where the phone completed it",
    async (_what, waits) => {
      const row = await repeating();
      if (waits) {
        todoist.scriptCommand("item_update", { http_code: 503 }, 9);
        marfa.edit(row.id, { due_at: "2026-10-20" });
        await once();
        todoist.scriptCommand("item_update", "ok", 0);
      }
      later();
      todoist.edit("r", { due: daily("2026-10-06") });
      marfa.edit(row.id, { ...done, ...(!waits && { due_at: "2026-10-20" }) });
      await once();
      await once();
      expect(dateOf("r")).toBe("2026-10-06");
      expect(valueOf("r", "status")).toBe("not_started");
      expect(copies().map(({ properties }) => properties["due_at"])).toEqual([
        "2026-10-20",
      ]);
      expect(completes()).toBe(0);
    },
  );

  it.each([
    ["completed it", "2026-10-06"],
    ["moved it to an earlier date", "2026-10-03"],
    ["gave it a time on the same day", "2026-10-05T09:00:00"],
  ])(
    "is not completed, and the run says so, where the phone %s",
    async (_what, date) => {
      const row = await repeating();
      later();
      todoist.edit("r", { due: daily(date) });
      marfa.edit(row.id, done);
      await once();
      expect(said()).toContain(
        `${row.id} was completed in Marfa for 2026-10-05, but the vendor has it at ${date}, so no completion is sent now`,
      );
      await once();
      expect(said()).not.toContain("was completed in Marfa");
      expect(problems()).toEqual({});
      expect(dateOf("r")).toBe(date);
      expect(valueOf("r", "status")).toBe("not_started");
      expect(completes()).toBe(0);
    },
  );

  it("leaves what its report has no room for to the log, where the phone completed many", async () => {
    const ids = Array.from({ length: 20 }, (_, at) => `r${String(at)}`);
    for (const id of ids)
      todoist.put(todoist.task(id, { due: daily("2026-10-05") }));
    await once();
    later();
    for (const id of ids) {
      todoist.edit(id, { due: daily("2026-10-06") });
      marfa.edit(rowOf(id).id, done);
    }
    await once();
    const named = said().split("was completed in Marfa for").length - 1;
    expect(named).toBeGreaterThan(5);
    expect(said()).toMatch(
      new RegExp(
        `\\. ${String(ids.length - named)} more notes are in the connector's log$`,
      ),
    );
    expect(completes()).toBe(0);
  });

  it("keeps its date in Todoist where it was reopened before the run", async () => {
    const row = await repeating();
    marfa.edit(row.id, done);
    marfa.edit(row.id, { status: "not_started", completed_at: null });
    await once();
    await once();
    openOn("r", "2026-10-05");
    expect(completes()).toBe(0);
  });

  it("stays on the next date where it was reopened after the answer was lost", async () => {
    const row = await repeating();
    marfa.edit(row.id, done);
    later();
    todoist.loseAnswer("item_close");
    await once();
    marfa.edit(row.id, { status: "not_started", completed_at: null });
    await once();
    await once();
    openOn("r", "2026-10-06");
    expect(completes()).toBe(1);
  });

  it("moves on once where its next date counts from the completion and comes before the last", async () => {
    const row = await repeating("r", daily("2026-10-05", "every! day"));
    marfa.edit(row.id, done);
    later();
    todoist.loseAnswer("item_close");
    await once();
    await once();
    await once();
    openOn("r", "2026-09-27");
    expect(completes()).toBe(1);
    // Ticked again on the same day, which leaves the date as it is.
    marfa.edit(row.id, done);
    later();
    await once();
    await once();
    openOn("r", "2026-09-27");
    expect(completes()).toBe(2);
  });

  it("is not completed again where Todoist completes it once the run has read it", async () => {
    const row = await repeating();
    marfa.edit(row.id, { ...done, title: "Renamed" });
    later();
    // The run reads the task by its id right before it writes.
    todoist.before = ({ path }) => {
      if (!path.endsWith("/tasks/r")) return;
      todoist.before = undefined;
      todoist.edit("r", { due: daily("2026-10-06") });
    };
    await once();
    await once();
    openOn("r", "2026-10-06");
    expect(completes()).toBe(0);
    expect(todoist.tasks.get("r")?.content).toBe("Renamed");
  });

  it("is not completed again where Todoist completes it between the edit sent with it and the close", async () => {
    const row = await repeating();
    marfa.edit(row.id, { ...done, title: "Renamed" });
    later();
    todoist.before = ({ commands = [] }) => {
      if (!commands.some(({ type }) => type === "item_update")) return;
      todoist.before = undefined;
      todoist.edit("r", { due: daily("2026-10-06") });
    };
    await once();
    await once();
    openOn("r", "2026-10-06");
    expect(completes()).toBe(0);
    expect(todoist.tasks.get("r")?.content).toBe("Renamed");
  });

  it("keeps a tick made in Marfa while the run writes the next date onto the row", async () => {
    const row = await repeating();
    later();
    todoist.edit("r", { due: daily("2026-10-06") });
    marfa.beforeAnswer = ({ method, path }) => {
      if (method !== "PATCH" || !path.endsWith(row.id)) return;
      marfa.beforeAnswer = undefined;
      marfa.edit(row.id, done);
    };
    await once();
    await once();
    openOn("r", "2026-10-06");
    expect(completes()).toBe(0);
  });

  it("stays on its date where the account moves to another time zone", async () => {
    const row = await repeating();
    marfa.edit(row.id, done);
    todoist.renameZone("America/New_York");
    await once();
    await once();
    expect(dateOf("r")).toBe("2026-10-06");
    expect(completes()).toBe(1);
  });

  it("is completed by a person's tick alone where Todoist changed only its title", async () => {
    const row = await repeating();
    later();
    todoist.edit("r", { content: "Renamed there" });
    marfa.edit(row.id, done);
    await once();
    await once();
    openOn("r", "2026-10-06");
    expect(rowOf("r").properties["title"]).toBe("Renamed there");
  });

  it("completes once each of several dates, however the runs fall", async () => {
    const row = await repeating();
    for (const day of ["2026-10-06", "2026-10-07", "2026-10-08"]) {
      marfa.edit(row.id, done);
      later();
      todoist.loseAnswer("item_close");
      await once();
      await once();
      openOn("r", day);
    }
    expect(completes()).toBe(3);
  });
});

const kept = (): Row => {
  const found = marfa.rows.find(({ type }) => type === coreTask.id);
  if (found === undefined) throw new Error("no row");
  return found;
};

async function mapped(fields: readonly string[]): Promise<Row> {
  marfa.store(coreTask);
  marfa.mapping.version = 1;
  marfa.mapping.kinds["task"] = {
    enabled: true,
    target_type: coreTask.id,
    tier: "feed",
    fields: Object.fromEntries(fields.map((one) => [one, { from: one }])),
  };
  marfa.saveMapping();
  todoist.put(todoist.task("r", { due: daily("2026-10-05") }));
  await once();
  return kept();
}

describe("a task due once", () => {
  const onDay = (date: string) => ({
    ...daily(date, date),
    is_recurring: false,
  });

  it("isn't taken for one that repeats at a restore, though a person gave the row a repeat", async () => {
    const row = await repeating("r", onDay("2026-10-05"));
    later();
    todoist.edit("r", { due: onDay("2026-10-09") });
    later();
    todoist.complete("r");
    marfa.edit(row.id, { ...done, recurrence_text: "every day" });
    marfa.trash(row.id);
    await once();
    marfa.restore(row.id);
    await once();
    expect(todoist.commands().map(({ type }) => type)).toContain("item_add");
    expect(marfa.runs.map(({ summary }) => summary).join("\n")).not.toContain(
      "was completed in Marfa",
    );
  });
});

describe("a due date changed in Todoist", () => {
  it.each([
    ["a task that repeats", daily("2026-10-05T09:00:00")],
    [
      "a task due once",
      { ...daily("2026-10-05T09:00:00", "5 Oct 9:00"), is_recurring: false },
    ],
  ])(
    "loses its time on the row too, and gets it back, on %s",
    async (_what, due) => {
      const row = await repeating("r", due);
      const timed = { due_at: "2026-10-05T08:00:00.000Z", precision: "time" };
      expect(row.properties).toMatchObject(timed);
      later();
      todoist.edit("r", { due: { ...due, date: "2026-10-05" } });
      await once();
      expect(rowOf("r").properties).toMatchObject({
        due_at: "2026-10-04T23:00:00.000Z",
        precision: "day",
      });
      later();
      todoist.edit("r", { due });
      await once();
      expect(rowOf("r").properties).toMatchObject(timed);
      expect(todoist.commands()).toEqual([]);
    },
  );
});

describe("a repeating task on another type of the owner's", () => {
  const dated = [
    ["with the repeat left out", ["title", "status", "due_at", "precision"]],
    [
      "with its zone left out",
      ["title", "status", "due_at", "recurrence_text"],
    ],
    ["with only its date", ["title", "status", "due_at"]],
  ] as const;
  const places = [
    ["with the date left out", ["title", "status"]],
    ...dated,
  ] as const;
  it.each(places)("uses up one date %s", async (_what, fields) => {
    const row = await mapped(fields);
    later();
    todoist.edit("r", { due: daily("2026-10-06") });
    marfa.edit(row.id, { status: "completed" });
    await once();
    await once();
    expect(dateOf("r")).toBe("2026-10-06");
    expect(kept().properties["status"]).toBe("not_started");

    marfa.edit(row.id, { status: "completed" });
    later();
    todoist.loseAnswer("item_close");
    await once();
    await once();
    await once();
    expect(dateOf("r")).toBe("2026-10-07");
    expect(kept().properties["status"]).toBe("not_started");
  });

  it("isn't completed by the next tick where only its title was settled with Todoist since, with the date left out", async () => {
    const row = await mapped(["title", "status"]);
    marfa.edit(row.id, { title: "Mine" });
    todoist.before = ({ path }) => {
      if (!path.endsWith("/tasks/r")) return;
      todoist.before = undefined;
      // Later than the edit in Marfa, so that its title is settled.
      todoist.now = "2099-01-01T00:00:00.000000Z";
      todoist.edit("r", { content: "Theirs", due: daily("2026-10-06") });
    };
    await once();
    expect(kept().properties["title"]).toBe("Theirs");
    marfa.edit(row.id, { status: "completed" });
    await once();
    await once();
    expect(dateOf("r")).toBe("2026-10-06");
    expect(kept().properties["status"]).toBe("not_started");
  });

  it.each(dated)(
    "is completed on the last of two dates given there %s",
    async (_what, fields) => {
      const row = await mapped(fields);
      marfa.edit(row.id, { due_at: "2026-10-09" });
      await once();
      marfa.edit(row.id, { due_at: "2026-10-12", status: "completed" });
      await once();
      await once();
      expect(dateOf("r")).toBe("2026-10-13");
      expect(kept().properties["status"]).toBe("not_started");
      expect(copies()).toEqual([]);
    },
  );
});

describe("a repeating task whose create got no answer", () => {
  const made = () => [...todoist.tasks.values()];
  const create = (dated = { due_at: "2026-10-05", precision: "day" }): Row =>
    marfa.insert(
      undefined,
      {
        title: "Water the plants",
        ...dated,
        recurrence_text: "every day",
        ...done,
      },
      "todoist.task",
      "person",
    );

  it.each(["item_add", "item_close"])(
    "is made once and completed once where %s loses its answer",
    async (type) => {
      const row = create();
      todoist.loseAnswer(type);
      for (let runs = 0; runs < 4; runs += 1) {
        await once();
        later();
      }
      expect(made()).toHaveLength(1);
      expect(made()[0]?.due?.["date"]).toBe("2026-10-06");
      expect(marfa.byId(row.id).properties).toMatchObject({
        status: "not_started",
      });
    },
  );

  it("is completed once where only Todoist gave it a date", async () => {
    create({} as never);
    todoist.loseAnswer("item_close");
    await once();
    const next = dateOf("made-1");
    for (let runs = 0; runs < 3; runs += 1) await once();
    expect(todoist.commands("item_close").length).toBeGreaterThan(1);
    expect(dateOf("made-1")).toBe(next);
  });

  it("is not completed again where somebody completed it in Todoist before the next run", async () => {
    create();
    todoist.loseAnswer("item_add");
    await once();
    later();
    todoist.edit("made-1", { due: daily("2026-10-06") });
    for (let runs = 0; runs < 3; runs += 1) await once();
    expect(made()).toHaveLength(1);
    expect(dateOf("made-1")).toBe("2026-10-06");
  });
});

describe("a repeating task that a person completes while it is made", () => {
  const ways = [
    ["is under way", false, 1],
    ["waits for an answer", false, 1],
    ["waits for an answer, though somebody completed it in Todoist", true, 0],
  ] as const;

  it.each(ways)(
    "is completed once, on the date it had, where its create %s",
    async (when, isDoneThere, closes) => {
      const row = marfa.insert(
        undefined,
        {
          title: "Water",
          due_at: "2026-10-05",
          precision: "day",
          recurrence_text: "every day",
          status: "not_started",
        },
        "todoist.task",
        "person",
      );
      if (when === "is under way")
        todoist.before = ({ commands = [] }) => {
          if (!commands.some(({ type }) => type === "item_add")) return;
          todoist.before = undefined;
          marfa.edit(row.id, done);
        };
      else todoist.loseAnswer("item_add");
      await once();
      later();
      if (when !== "is under way") marfa.edit(row.id, done);
      if (isDoneThere) todoist.edit("made-1", { due: daily("2026-10-06") });
      for (let runs = 0; runs < 3; runs += 1) {
        await once();
        later();
      }
      expect([...todoist.tasks.values()]).toHaveLength(1);
      expect(todoist.commands("item_close")).toHaveLength(closes);
      expect(dateOf("made-1")).toBe("2026-10-06");
      expect(marfa.byId(row.id).properties["status"]).toBe("not_started");
      expect(problems()).toEqual({});
    },
  );
});

it("a task is completed again after it was reopened, though Todoist gives both changes one time", async () => {
  todoist.put(todoist.task("a", { updated_at: todoist.now }));
  await once();
  for (const status of ["completed", "not_started", "completed"]) {
    marfa.edit(rowOf("a").id, { status });
    await once();
    expect(todoist.tasks.get("a")?.checked).toBe(status === "completed");
  }
});

it("a task made completed ends completed, though it was reopened since and neither answer came", async () => {
  const row = marfa.insert(
    undefined,
    { title: "Call the bank", ...done },
    "todoist.task",
    "person",
  );
  for (const [status, type] of [
    ["not_started", "item_close"],
    ["completed", "item_uncomplete"],
  ] as const) {
    later();
    todoist.loseAnswer(type);
    await once();
    marfa.edit(row.id, { status });
  }
  later();
  await once();
  await once();
  expect([...todoist.tasks.values()]).toMatchObject([{ checked: true }]);
  expect(marfa.byId(row.id).properties["status"]).toBe("completed");
});

describe("a completion sent with a repeat that Todoist can't read", () => {
  const unread = { ...done, recurrence_text: "zzqx blorp" };
  const sent = (): string[] => todoist.commands().map(({ type }) => type);

  it.each([
    ["answered", undefined],
    ["without an answer", "item_close"],
  ])(
    "moves the task on by one date and keeps its repeat, %s",
    async (_what, loses) => {
      const row = await repeating();
      marfa.edit(row.id, unread);
      later();
      if (loses !== undefined) todoist.loseAnswer(loses);
      await once();
      expect(sent()).toEqual(["item_update", "item_update", "item_close"]);
      await once();
      await once();
      openOn("r", "2026-10-06");
      expect(todoist.tasks.get("r")?.due).toMatchObject({
        string: "every day",
        is_recurring: true,
      });
      expect(todoist.commands("item_close")).toHaveLength(1);
      expect(problems()[`change-refused:${row.id}`]).toContain(
        "could not read the words in recurrence_text, so task r keeps its old repeat",
      );
    },
  );

  it("leaves a task that didn't repeat open, until the words are corrected", async () => {
    const row = await repeating("r", {
      ...daily("2026-10-05", "5 Oct"),
      is_recurring: false,
    });
    marfa.edit(row.id, unread);
    later();
    await once();
    await once();
    expect(todoist.tasks.get("r")?.checked).toBe(false);
    expect(todoist.commands("item_close")).toEqual([]);
    expect(problems()[`change-refused:${row.id}`]).toContain(
      "so task r is due once and isn't completed",
    );
    marfa.edit(row.id, { recurrence_text: "every week" });
    later();
    await once();
    await once();
    openOn("r", "2026-10-06");
    expect(todoist.commands("item_close")).toHaveLength(1);
    expect(problems()).toEqual({});
  });

  it("leaves a task that it makes open", async () => {
    const row = marfa.insert(
      undefined,
      { title: "Water", due_at: "2026-10-05", precision: "day", ...unread },
      "todoist.task",
      "person",
    );
    await once();
    expect(sent()).toEqual(["item_add"]);
    expect([...todoist.tasks.values()]).toMatchObject([{ checked: false }]);
    expect(problems()[`change-refused:${row.id}`]).toContain(
      "is due once and isn't completed",
    );
  });
});

describe("a repeat that Todoist can't read, sent with no answer", () => {
  const words = "zzqx blorp";
  const kept =
    "could not read the words in recurrence_text, so task r keeps its old repeat";
  const refusal = (id: string) => problems()[`change-refused:${id}`];
  const lost = async (due?: ReturnType<typeof daily>): Promise<Row> => {
    const row = await repeating("r", due);
    marfa.edit(row.id, { recurrence_text: words });
    later();
    todoist.loseAnswer("item_update");
    await once();
    expect(todoist.tasks.get("r")?.due).toMatchObject({
      string: words,
      is_recurring: false,
    });
    later();
    return row;
  };

  it.each([
    ["", undefined],
    [", and again with none", "loseAnswer"],
    [", and again, never reaching it", "answerNothing"],
  ] as const)(
    "gives the task its old repeat again%s, and says so",
    async (_what, fails) => {
      const { id } = await lost();
      if (fails !== undefined) {
        todoist[fails]("item_update");
        await once();
        later();
      }
      await once();
      expect(todoist.tasks.get("r")?.due).toEqual(daily("2026-10-05"));
      expect(refusal(id)).toContain(kept);
      const sent = todoist.commands().length;
      await once();
      expect(todoist.commands()).toHaveLength(sent);
      expect(refusal(id)).toContain(kept);
      expect(valueOf("r", "recurrence_text")).toBe(words);
      expect(copies()).toEqual([]);
    },
  );

  it.each([
    ["", false],
    [", though giving its repeat back got no answer", true],
  ])(
    "moves on by one date where it's completed in Marfa meanwhile%s",
    async (_what, isLostAgain) => {
      const { id } = await lost();
      marfa.edit(id, done);
      if (isLostAgain) {
        todoist.loseAnswer("item_update");
        await once();
        later();
      }
      for (let runs = 0; runs < 3; runs += 1) await once();
      openOn("r", "2026-10-06");
      expect(todoist.tasks.get("r")?.due).toEqual(daily("2026-10-06"));
      expect(todoist.commands("item_close")).toHaveLength(1);
      expect(refusal(id)).toContain(kept);
    },
  );

  it("keeps the date that a person gave the task in Todoist, where the words stayed", async () => {
    const { id } = await lost();
    const { due } = todoist.tasks.get("r") ?? {};
    todoist.edit("r", { due: { ...due, date: "2026-10-09" } });
    await once();
    expect(todoist.tasks.get("r")?.due).toEqual(daily("2026-10-09"));
    expect(refusal(id)).toContain(kept);
  });

  it("leaves a date that a person picked in Todoist in place of the words", async () => {
    const { id } = await lost();
    const due = { ...daily("2026-10-09", "9 Oct"), is_recurring: false };
    todoist.edit("r", { due });
    await once();
    expect(problems()[`conflict-lost:${id}`]).toContain("recurrence_text");
    await once();
    expect(todoist.tasks.get("r")?.due).toEqual(due);
  });

  it("says that the task is completed where a person completed it in Todoist, and repeats once it's reopened", async () => {
    const { id } = await lost();
    todoist.complete("r");
    await once();
    expect(refusal(id)).toContain(`${kept}, but it's completed`);
    marfa.edit(id, { status: "not_started", completed_at: null });
    later();
    await once();
    await once();
    openOn("r", "2026-10-05");
    expect(todoist.tasks.get("r")?.due).toEqual(daily("2026-10-05"));
  });

  it("gives it back where the run reads only what changed in Marfa, since a create got no answer", async () => {
    const { id } = await lost();
    marfa.insert(undefined, { title: "New" }, "todoist.task", "person");
    todoist.answerNothing("item_add");
    todoist.answerNothing("item_update");
    await once();
    later();
    await once();
    expect(todoist.tasks.get("r")?.due).toEqual(daily("2026-10-05"));
    expect(refusal(id)).toContain(kept);
    expect(copies()).toEqual([]);
  });

  it("gives it back in the language that Todoist holds the words in", async () => {
    todoist.speak("de");
    await lost({ ...daily("2026-10-05"), lang: "de" });
    todoist.speak("en");
    await once();
    expect(todoist.tasks.get("r")?.due).toEqual({
      ...daily("2026-10-05"),
      lang: "de",
    });
  });
});

describe("a repeating task made completed, whose create got no answer", () => {
  it.each([
    ["is completed on its date", false, "2026-10-06"],
    [
      "is not completed once somebody completed it in Todoist",
      true,
      "2026-10-06",
    ],
  ])("%s", async (_what, isDoneThere, ends) => {
    const row = marfa.insert(
      undefined,
      {
        title: "Water",
        due_at: "2026-10-05",
        precision: "day",
        recurrence_text: "every day",
        ...done,
      },
      "todoist.task",
      "person",
    );
    todoist.loseAnswer("item_add");
    await once();
    later();
    if (isDoneThere) todoist.edit("made-1", { due: daily("2026-10-06") });
    await once();
    const said = String(marfa.runs.at(-1)?.summary);
    const note = `${row.id} was completed in Marfa for 2026-10-05, but Todoist has it at 2026-10-06, so no completion is sent now`;
    if (isDoneThere) expect(said).toContain(note);
    else expect(said).not.toContain("was completed in Marfa");
    await once();
    expect(todoist.commands("item_close")).toHaveLength(isDoneThere ? 0 : 1);
    expect(dateOf("made-1")).toBe(ends);
    expect(marfa.byId(row.id).properties["status"]).toBe("not_started");
    expect(problems()).toEqual({});
  });
});

it("a repeating task made again completed is not completed on the date that somebody took it to", async () => {
  const row = await repeating();
  marfa.trash(row.id);
  later();
  await once();
  marfa.restore(row.id);
  marfa.edit(row.id, { status: "completed" });
  later();
  todoist.loseAnswer("item_add");
  await once();
  later();
  todoist.edit("made-1", { due: daily("2026-10-06") });
  await once();
  expect(marfa.runs.at(-1)?.summary).toContain(
    "was completed in Marfa for 2026-10-05, but Todoist has it at 2026-10-06",
  );
  await once();
  expect(todoist.commands("item_close")).toEqual([]);
  expect(dateOf("made-1")).toBe("2026-10-06");
  expect(marfa.byId(row.id).properties["status"]).toBe("not_started");
});

describe("what the connector's last release saved", () => {
  // It kept no occurrence, and what it read had another shape.
  const asReleased = (): void => {
    for (const { record } of marfa.agreements.values())
      delete record["occurrence"];
    const state = marfa.connectorState?.["state"] as Record<string, unknown>;
    state["read_shape"] = "of the last release";
  };

  it("has another shape for the same fields, so the first run reads every task", () => {
    const released = createHash("sha256")
      .update(JSON.stringify({ fields: taskFields, resources: syncResources }))
      .digest("hex");
    expect(released.startsWith(readShape(taskFields))).toBe(false);
  });

  it("completes a task on its date once, before a new run has read it", async () => {
    const row = await repeating();
    asReleased();
    marfa.edit(row.id, done);
    await once();
    await once();
    openOn("r", "2026-10-06");
  });

  it("completes a task whose close never reached Todoist, though its row was edited since", async () => {
    const row = await repeating();
    marfa.edit(row.id, done);
    todoist.answerNothing("item_close");
    await once();
    asReleased();
    marfa.edit(row.id, { title: "Newer" });
    await once();
    await once();
    openOn("r", "2026-10-06");
    expect(todoist.tasks.get("r")?.content).toBe("Newer");
  });

  it("completes no date twice once a run has read each task again, though the mapping leaves the date out", async () => {
    const row = await mapped(["title", "status"]);
    asReleased();
    await once();
    later();
    todoist.edit("r", { due: daily("2026-10-06") });
    marfa.edit(row.id, { status: "completed" });
    await once();
    await once();
    expect(dateOf("r")).toBe("2026-10-06");
    expect(kept().properties["status"]).toBe("not_started");
  });

  it.each([
    ["somebody completed in Todoist too", false],
    ["whose close got no answer", true],
  ])("completes no date after one %s", async (_what, loses) => {
    const row = await repeating();
    marfa.edit(row.id, done);
    later();
    if (loses) {
      todoist.loseAnswer("item_close");
      await once();
    } else todoist.edit("r", { due: daily("2026-10-06") });
    asReleased();
    await once();
    await once();
    openOn("r", "2026-10-06");
  });
});

describe("a change that Todoist took without an answer, undone there", () => {
  it.each([
    ["a title", "item_update", "title", "New", { content: "Old" }],
    ["a completion", "item_close", "status", "completed", { checked: false }],
    ["a move", "item_move", "project_id", "p-home", { project_id: "inbox" }],
  ])("leaves %s alike on both sides", async (_what, type, field, to, back) => {
    todoist.projects = new Set(["inbox", "p-home"]);
    todoist.put(todoist.task("a", { content: "Old" }));
    await once();
    marfa.edit(rowOf("a").id, { [field]: to });
    later();
    todoist.loseAnswer(type);
    await once();
    later();
    todoist.edit("a", back);
    await once();
    await once();
    const held = todoist.tasks.get("a");
    const there = {
      title: held?.content,
      status: held?.checked === true ? "completed" : "not_started",
      project_id: held?.project_id,
    };
    expect(rowOf("a").properties).toMatchObject(there);
    // Todoist shows another value than the one sent, so Marfa's stands.
    expect(there).toMatchObject({ [field]: to });
    expect(todoist.commands(type)).toHaveLength(2);
  });
});

describe("a text emptied in Marfa", () => {
  it.each([[""], [null]])(
    "as %j gives way to the one typed while a run sends it",
    async (emptied) => {
      todoist.put(todoist.task("a", { description: "Words" }));
      await once();
      await once();
      marfa.advance(Math.max(0, Date.now() - marfa.time));
      marfa.edit(rowOf("a").id, { description: emptied });
      marfa.advance(1000);
      todoist.before = ({ commands }) => {
        if (commands === undefined) return;
        todoist.before = undefined;
        const typed = marfa.edit(rowOf("a").id, {
          description: "The new text",
        }).updated_at;
        // Todoist takes the command a second later.
        todoist.now = new Date(Date.parse(typed) + 1000)
          .toISOString()
          .replace("Z", "000Z");
      };
      await once();
      await once();
      expect(valueOf("a", "description")).toBe("The new text");
      expect(todoist.tasks.get("a")?.description).toBe("The new text");
      expect(copies()).toEqual([]);
    },
  );
});

describe("a change without an answer that a person takes back in Marfa", () => {
  it.each([
    ["title", "New", "Old", "item_update"],
    ["description", "", "Words", "item_update"],
    ["description", null, "Words", "item_update"],
    ["status", "completed", "not_started", "item_close"],
    ["project_id", "p-home", "inbox", "item_move"],
  ])(
    "leaves %s, set to %j, as %j on both sides",
    async (field, to, back, type) => {
      todoist.projects = new Set(["inbox", "p-home"]);
      todoist.put(todoist.task("a", { content: "Old", description: "Words" }));
      await once();
      marfa.edit(rowOf("a").id, { [field]: to });
      later();
      todoist.loseAnswer(type);
      await once();
      marfa.edit(rowOf("a").id, { [field]: back });
      later();
      await once();
      await once();
      const held = todoist.tasks.get("a");
      const there: Record<string, unknown> = {
        title: held?.content,
        description: held?.description,
        status: held?.checked === true ? "completed" : "not_started",
        project_id: held?.project_id,
      };
      expect(there[field]).toBe(back);
      expect(valueOf("a", field)).toBe(back);
      expect(copies()).toEqual([]);
      expect(problems()).toEqual({});
    },
  );
});

describe("fields emptied in both ways in one edit", () => {
  it("end empty on both sides after a lost answer, with no conflict", async () => {
    todoist.put(
      todoist.task("a", {
        description: "Words",
        due: { ...daily("2026-10-05"), string: "5 Oct", is_recurring: false },
      }),
    );
    await once();
    marfa.edit(rowOf("a").id, { description: "", due_at: null });
    later();
    todoist.loseAnswer("item_update");
    await once();
    await once();
    await once();
    expect(todoist.tasks.get("a")).toMatchObject({
      description: "",
      due: null,
    });
    expect(valueOf("a", "description") ?? "").toBe("");
    expect(valueOf("a", "due_at")).toBeUndefined();
    expect(todoist.commands("item_update")).toHaveLength(1);
    expect(copies()).toEqual([]);
    expect(problems()).toEqual({});
  });
});

it.each(["got no answer", "was put off by a rate limit"])(
  "a repeating task that a person made completed and reopened stays on its date, where its create %s",
  async (when) => {
    const { id } = marfa.insert(
      undefined,
      {
        title: "Water",
        due_at: "2026-10-05",
        precision: "day",
        recurrence_text: "every day",
        ...done,
      },
      "todoist.task",
      "person",
    );
    if (when === "got no answer") todoist.loseAnswer("item_add");
    else
      todoist.refuseNext(429, {
        when: ({ commands = [] }) =>
          commands.some(({ type }) => type === "item_add"),
      });
    await once();
    later();
    marfa.edit(id, { status: "not_started", completed_at: null });
    for (let runs = 0; runs < 4; runs += 1) {
      later();
      await once();
    }
    expect(todoist.commands("item_close")).toEqual([]);
    expect([...todoist.tasks.values()]).toMatchObject([
      { checked: false, due: { date: "2026-10-05" } },
    ]);
    expect(marfa.byId(id).properties).toMatchObject({
      status: "not_started",
      due_at: "2026-10-05",
    });
  },
);
