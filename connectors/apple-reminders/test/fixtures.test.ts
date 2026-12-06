import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  alarmAt,
  AppleBridgeStub,
  keyBytes,
  requestSignature,
  stubKey,
  stubPlugin,
  type StubDue,
  type StubList,
} from "../../../scripts/proof/apple-bridge-stub.js";
import { answerOf } from "../src/answers.js";

// Each fixture of the bridge's write protocol, sent to the stub bridge, which
// must answer as the bridge does: the same status, the same shape and the
// values the case is about. The fixtures' `etag`s are the bridge's own hashes,
// so a request that the case means to match is sent with the stub's.

type Json = Record<string, unknown>;

interface Fixture {
  readonly about: string;
  readonly request: { method: string; target: string; body: Json };
  readonly answer: { status: number; body: Json };
}

const folder = join(import.meta.dirname, "fixtures", "reminders-writes");
const fixtures = readdirSync(folder)
  .filter((name) => name.endsWith(".json"))
  .sort()
  .map((name) => ({
    name: name.replace(/\.json$/, ""),
    fixture: JSON.parse(readFileSync(join(folder, name), "utf8")) as Fixture,
  }));

let stub: AppleBridgeStub;

beforeEach(async () => {
  stub = await new AppleBridgeStub().start();
});

afterEach(async () => {
  await stub.close();
});

async function send(
  target: string,
  body: Json,
): Promise<{ status: number; body: Json }> {
  const bytes = Buffer.from(JSON.stringify(body));
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("hex");
  const sig = requestSignature(keyBytes(stubKey), {
    method: "POST",
    target,
    ts,
    nonce,
    body: bytes,
  });
  const response = await fetch(
    `http://127.0.0.1:${String(stub.port)}${target}`,
    {
      method: "POST",
      headers: {
        Authorization: `MarfaBridge v1 plugin=${stubPlugin}, ts=${ts}, nonce=${nonce}, sig=${sig}`,
        "Content-Type": "application/json",
      },
      body: bytes,
    },
  );
  return { status: response.status, body: (await response.json()) as Json };
}

function objectsIn(body: Json, key: string): Json[] {
  const value = body[key];
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? [value as Json]
    : [];
}

function text(value: unknown, otherwise: string): string {
  return typeof value === "string" ? value : otherwise;
}

function seedList(given: Json): StubList {
  const id = String(given["id"]);
  const found = stub.lists.get(id);
  if (found !== undefined) return found;
  return stub.list(text(given["name"], "A list"), {
    id,
    account: text(given["account"], stub.accounts[0]?.id ?? ""),
    shared: given["shared"] === true,
    readOnly: given["readOnly"] === true,
    sections: (Array.isArray(given["sections"]) ? given["sections"] : []).map(
      (section) => ({
        id: String((section as Json)["id"]),
        name: (section as Json)["name"] as string | null,
      }),
    ),
  });
}

function targetId(target: string): string | undefined {
  return /\/([0-9A-F-]{36})\//.exec(target)?.[1];
}

// The state each case starts from, beyond the lists and reminder the
// fixture itself names.
const before: Record<string, (fixture: Fixture) => Promise<void> | void> = {
  "change-reminder-capability-off": () => {
    stub.capabilities["tags"] = false;
  },
  "change-reminder-no-access": () => {
    stub.access = false;
  },
  "change-reminder-not-found": (fixture) => {
    stub.deleteOnPhone(targetId(fixture.request.target) ?? "");
  },
  "change-reminder-outcome-unknown": () => {
    stub.loseNext = /\/change$/;
  },
  "change-reminder-outside-limit": () => {
    stub.writeLimit = [];
  },
  "change-reminder-part-not-applied": () => {
    stub.dropped.add("flagged");
  },
  "change-reminder-shared-list": (fixture) => {
    const into = String((fixture.request.body["set"] as Json)["list"]);
    const list = stub.lists.get(into);
    if (list !== undefined) list.shared = true;
  },
  "complete-occurrence": (fixture) => {
    repeating(fixture, fixture.request.body["occurrence"] as StubDue);
  },
  "complete-occurrence-gone": (fixture) => {
    const occurrence = fixture.request.body["occurrence"] as StubDue;
    repeating(fixture, { ...occurrence, date: "2031-03-15" });
  },
  "complete-repeating-needs-occurrence": (fixture) => {
    repeating(fixture, {
      date: "2031-03-14",
      time: "08:00",
      timeZone: "Europe/London",
    });
  },
  "create-reminder-again": async (fixture) => {
    await send(fixture.request.target, fixture.request.body);
  },
  "create-reminder-capability-off": () => {
    stub.capabilities["tags"] = false;
  },
  "create-reminder-since-deleted": async (fixture) => {
    const made = await send(fixture.request.target, fixture.request.body);
    stub.deleteOnPhone(String(made.body["id"]));
  },
  "delete-list-not-empty": (fixture) => {
    const list = stub.lists.get(targetId(fixture.request.target) ?? "");
    if (list !== undefined) stub.reminder("Inside", list);
  },
  "delete-reminder-unexpected-subtask": (fixture) => {
    const parent = stub.reminders.get(targetId(fixture.request.target) ?? "");
    const list = stub.lists.get(parent?.list ?? "");
    if (list !== undefined)
      stub.reminder("Another step", list, { parent: parent?.id ?? null });
  },
  "restore-reminder": (fixture) => {
    stub.deleteOnPhone(targetId(fixture.request.target) ?? "");
  },
};

function repeating(fixture: Fixture, due: StubDue): void {
  const reminder = stub.reminders.get(targetId(fixture.request.target) ?? "");
  if (reminder === undefined) throw new Error("no reminder to repeat");
  Object.assign(reminder, {
    due,
    start: { ...due },
    repeat: [{ frequency: 0, interval: 1 }],
    alarms: alarmAt(due),
  });
}

async function seed(name: string, fixture: Fixture): Promise<void> {
  const { body: request, target } = fixture.request;
  const answer = fixture.answer.body;
  const lists = [...objectsIn(answer, "list")];
  const shown = [...objectsIn(answer, "reminder")];
  const account = text(
    lists[0]?.["account"],
    "0F8E2B1C-6D4A-4E7B-9A3C-5D2E1F0A9B8C",
  );
  stub.accounts.push({
    id: account,
    name: "iCloud",
    active: true,
    kind: "icloud",
    type: 2,
  });
  for (const list of lists) seedList(list);
  const home =
    stub.lists.get(text(request["list"], text(lists[0]?.["id"], ""))) ??
    seedList({
      id: request["list"] ?? "6A2C9E4F-1B3D-4C5E-8F7A-9B0C1D2E3F4A",
      name: "Errands",
      account,
    });
  const set = (request["set"] ?? {}) as Json;
  if (typeof set["list"] === "string")
    seedList({ id: set["list"], name: "Elsewhere", account });
  stub.defaultList = text(lists[0]?.["id"], home.id);
  if (typeof request["parent"] === "string")
    stub.reminder("The parent", home, { id: request["parent"] });
  const id = targetId(target);
  if (id !== undefined && target.startsWith("/v1/reminders/reminders/")) {
    const was = shown[0] ?? {};
    stub.reminder(
      text(was["title"], "A reminder"),
      stub.lists.get(text(was["list"], "")) ?? home,
      {
        id,
        ...(typeof was["notes"] === "string" && { notes: was["notes"] }),
      },
    );
    for (const subtask of Array.isArray(request["subtasks"])
      ? request["subtasks"]
      : [])
      stub.reminder("A step", home, { id: String(subtask), parent: id });
  }
  if (id !== undefined && target.startsWith("/v1/reminders/lists/"))
    seedList({ id, name: "Marfa", account });
  await before[name]?.(fixture);
}

// The shape of a value: its keys, each key's shape and an array's items, with
// every scalar alike, since a field may hold null on one side and a value on
// the other in the same case.
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shape);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, shape((value as Json)[key])]),
    );
  return "value";
}

// A list a create made has an id of the bridge's own.
const what = (body: Json, made: boolean): unknown => {
  const reminder = body["reminder"] as Json | null | undefined;
  const list = body["list"] as Json | null | undefined;
  return {
    code: body["code"] ?? null,
    error: body["error"] ?? null,
    reason: body["reason"] ?? null,
    made: body["made"] ?? null,
    restored: body["restored"] ?? null,
    deleted: body["deleted"] ?? null,
    notApplied: (Array.isArray(body["notApplied"])
      ? body["notApplied"]
      : []
    ).map((one) => [(one as Json)["part"], (one as Json)["code"]]),
    reminder:
      reminder === null || reminder === undefined
        ? null
        : {
            title: reminder["title"],
            list: reminder["list"],
            parent: reminder["parent"],
            due: reminder["due"],
            completed: reminder["completed"],
            flagged: reminder["flagged"],
            tags: reminder["tags"],
            section: reminder["section"],
          },
    list:
      list === null || list === undefined
        ? null
        : { id: made ? "made" : list["id"], name: list["name"] },
  };
};

describe("the stub bridge answers each fixture of the write protocol as the bridge does", () => {
  for (const { name, fixture } of fixtures) {
    it(`${name}: ${fixture.about}`, async () => {
      await seed(name, fixture);
      const body = { ...fixture.request.body };
      const id = targetId(fixture.request.target);
      const conflict =
        fixture.answer.status === 409 &&
        fixture.answer.body["error"] === "conflict";
      if (typeof body["etag"] === "string" && id !== undefined && !conflict) {
        const reminder = stub.reminders.get(id);
        const list = stub.lists.get(id);
        if (reminder !== undefined) body["etag"] = stub.etagOf(reminder);
        else if (list !== undefined)
          body["etag"] = stub.servedList(list)["etag"];
      }
      const answer = await send(fixture.request.target, body);
      expect(answer.status).toBe(fixture.answer.status);
      expect(shape(answer.body)).toEqual(shape(fixture.answer.body));
      const made = fixture.request.target === "/v1/reminders/lists";
      expect(what(answer.body, made)).toEqual(what(fixture.answer.body, made));
      // The connector reads every answer the bridge gives a write.
      if (fixture.answer.status === 200)
        expect(() => answerOf(fixture.answer.body)).not.toThrow();
    });
  }
});
