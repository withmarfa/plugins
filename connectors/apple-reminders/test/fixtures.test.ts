import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AppleBridgeStub,
  keyBytes,
  requestSignature,
  stubKey,
  stubPlugin,
  type StubReminder,
} from "../../../scripts/proof/apple-bridge-stub.js";
import { answerOf } from "../src/answers.js";

// Each fixture of the bridge's write protocol, sent to the stub bridge set up
// as the bridge's own fixture test sets up its fake (`WriteFixtureTests` in
// withmarfa/apple-bridge), must get the bridge's answer: the same status, the
// same fields and the values a connector reads. The fixtures' `etag`s are the
// bridge's own hashes, so a request that carries one the case means to match
// is sent with the stub's.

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

const account = "0F8E2B1C-6D4A-4E7B-9A3C-5D2E1F0A9B8C";
const errands = "6A2C9E4F-1B3D-4C5E-8F7A-9B0C1D2E3F4A";
const home = "B7D1A2C3-4E5F-4A6B-8C7D-0E1F2A3B4C5D";
const family = "C3E5A7B9-D1F2-4B3C-9D4E-5F6A7B8C9D0E";
const parcelId = "9C1D3E5F-7A9B-4C1D-8E3F-5A7B9C1D3E5F";
const childId = "4D0A6B8C-1E2F-4A3B-9C4D-5E6F7A8B9C0D";
const due = { date: "2031-03-14", time: "09:30", timeZone: "Europe/London" };

let stub: AppleBridgeStub;

beforeEach(async () => {
  stub = await new AppleBridgeStub().start();
  stub.accounts.push({
    id: account,
    name: "iCloud",
    active: true,
    kind: "icloud",
    type: 2,
  });
  stub.list("Errands", {
    id: errands,
    account,
    sections: [
      { id: "E5A7C9DB-F3B4-4D5E-9F6A-7B8C9D0E1F2A", name: "This week" },
      { id: "F6B8DAEC-A4C5-4E6F-8A7B-8C9D0E1F2A3B", name: "Later" },
    ],
  });
  stub.list("Home", { id: home, account });
  stub.list("Family", { id: family, account, shared: true });
  stub.defaultList = errands;
});

afterEach(async () => {
  await stub.close();
});

function list(id: string) {
  const found = stub.lists.get(id);
  if (found === undefined) throw new Error(`no list ${id}`);
  return found;
}

function parcel(edit: Partial<StubReminder> = {}): StubReminder {
  return stub.reminder("Collect the parcel", list(edit.list ?? errands), {
    id: parcelId,
    notes: "Bring the slip",
    due,
    start: { ...due },
    priority: 5,
    tags: ["someday"],
    alarms: [
      {
        copy: false,
        date: null,
        interval: 0,
        location: null,
        type: "interval",
        vehicleEvent: null,
      },
    ],
    ...edit,
  });
}

function child(): void {
  stub.reminder("Print the label", list(errands), {
    id: childId,
    parent: parcelId,
  });
}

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

const repeating = { repeat: [{ frequency: 0, interval: 1 }] };

// The state each case starts from, as the bridge's fixture test sets it up.
const cases: Record<string, (fixture: Fixture) => unknown> = {
  "create-reminder": () => undefined,
  "create-reminder-again": async (fixture) => {
    await send(fixture.request.target, fixture.request.body);
  },
  "create-reminder-since-deleted": async (fixture) => {
    const made = await send(fixture.request.target, fixture.request.body);
    stub.deleteOnPhone(String(made.body["id"]));
  },
  "create-reminder-default-list": () => undefined,
  "create-reminder-subtask": () => parcel(),
  "create-reminder-capability-off": () => {
    stub.capabilities["flag"] = false;
  },
  "change-reminder": () => parcel(),
  "change-reminder-new-section": () => parcel(),
  "change-reminder-move": () => parcel(),
  "change-reminder-conflict": () => parcel(),
  "change-reminder-not-found": () => undefined,
  "change-reminder-shared-list": () => parcel({ list: family }),
  "change-reminder-outside-limit": () => {
    parcel();
    stub.writeLimit = [errands];
  },
  "change-reminder-invalid-date": () => parcel(),
  "change-reminder-invalid-tag": () => parcel(),
  "change-reminder-no-access": () => {
    parcel();
    stub.access = false;
  },
  "change-reminder-part-not-saved": () => {
    parcel();
    stub.dropped.add("tags");
  },
  "change-reminder-part-not-shown": () => {
    parcel();
    stub.unshown.add("tags");
  },
  "change-reminder-moved-during-write": () => {
    parcel();
    stub.refusedInProcess.set("tags", "conflict");
  },
  "create-reminder-identifier-changed": () => {
    stub.savedIdentifier = childId;
  },
  "rename-list-not-shown": () => {
    stub.unshown.add("name");
  },
  "restore-reminder-not-shown": () => {
    stub.reminder("Collect the parcel", list(errands), { id: parcelId });
    stub.deleteOnPhone(parcelId);
    stub.unshown.add("restore");
  },
  "change-reminder-capability-off": () => {
    parcel();
    stub.capabilities["sections"] = false;
  },
  "change-reminder-url-in-attachment": () =>
    parcel({ url: "https://example.com/rich-link", urlSource: "attachment" }),
  "change-reminder-section-ambiguous": () => {
    parcel();
    list(errands).sections.push({
      id: "7E9F1A2B-3C4D-4E5F-8A6B-9C0D1E2F3A4B",
      name: "later",
    });
  },
  "change-reminder-parent-moves-with-subtasks": () => {
    parcel();
    child();
  },
  "change-reminder-outcome-unknown": () => {
    parcel();
    stub.loseNext = /\/change$/;
  },
  "complete-occurrence": () => parcel(repeating),
  "complete-occurrence-gone": () => parcel(repeating),
  "complete-repeating-needs-occurrence": () => parcel(repeating),
  "delete-reminder": () => {
    parcel();
    child();
  },
  "delete-reminder-unexpected-subtask": () => {
    parcel();
    child();
  },
  // The bridge's fake holds a deleted reminder with nothing but its title.
  "restore-reminder": () => {
    stub.reminder("Collect the parcel", list(errands), { id: parcelId });
    stub.deleteOnPhone(parcelId);
  },
  "restore-reminder-already": () => parcel(),
  "create-list": () => undefined,
  "rename-list": () => undefined,
  "rename-list-conflict": () => undefined,
  "delete-list": () => undefined,
  "delete-list-not-empty": () => parcel(),
};

// The fields an answer holds, and the fields of its reminder and list, as the
// protocol names them. A start date and alarms, which the bridge's fake fills
// its own way and a connector doesn't carry, are compared only as fields.
function shape(body: Json): unknown {
  const keys = (value: unknown): unknown =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.keys(value).sort()
      : value === null
        ? null
        : typeof value;
  return Object.fromEntries(
    Object.keys(body)
      .sort()
      .map((key) => [key, keys(body[key])]),
  );
}

// What a connector reads from an answer. A section is compared by its name,
// and a list a create made by its name, since the ids are each bridge's own.
function read(body: Json, made: boolean): unknown {
  const reminder = body["reminder"] as Json | null | undefined;
  const list = body["list"] as Json | null | undefined;
  const sections = (list?.["sections"] ?? []) as Json[];
  return {
    // What an unknown outcome says, and the identifier a create's holds.
    unknown:
      body["error"] === "outcome_unknown"
        ? [body["id"] ?? null, body["message"]]
        : null,
    code: body["code"] ?? null,
    error: body["error"] ?? null,
    reason: body["reason"] ?? null,
    made: body["made"] ?? null,
    restored: body["restored"] ?? null,
    deleted: body["deleted"] ?? null,
    notApplied: ((body["notApplied"] ?? []) as Json[]).map((one) => [
      one["part"],
      one["code"],
    ]),
    reminder:
      reminder === null || reminder === undefined
        ? null
        : {
            title: reminder["title"],
            notes: reminder["notes"],
            list: reminder["list"],
            parent: reminder["parent"],
            due: reminder["due"],
            completed: reminder["completed"],
            priority: reminder["priority"],
            flagged: reminder["flagged"],
            url: reminder["url"],
            urlSource: reminder["urlSource"],
            tags: reminder["tags"],
            section:
              sections.find((one) => one["id"] === reminder["section"])?.[
                "name"
              ] ?? null,
          },
    list:
      list === null || list === undefined
        ? null
        : {
            id: made ? "made" : list["id"],
            name: list["name"],
            sections: sections.map((one) => one["name"]),
          },
  };
}

describe("the stub bridge answers each fixture of the write protocol as the bridge does", () => {
  it("has a case for every fixture", () => {
    expect(fixtures.map(({ name }) => name).sort()).toEqual(
      Object.keys(cases).sort(),
    );
  });

  for (const { name, fixture } of fixtures) {
    it(`${name}: ${fixture.about}`, async () => {
      await cases[name]?.(fixture);
      const body = { ...fixture.request.body };
      const id = /\/([0-9A-F-]{36})\//.exec(fixture.request.target)?.[1];
      if (body["etag"] !== "an-etag-read-earlier" && id !== undefined) {
        const reminder = stub.reminders.get(id);
        const held = stub.lists.get(id);
        if (reminder !== undefined) body["etag"] = stub.etagOf(reminder);
        else if (held !== undefined)
          body["etag"] = stub.servedList(held)["etag"];
      }
      const answer = await send(fixture.request.target, body);
      const made = fixture.request.target === "/v1/reminders/lists";
      expect(answer.status).toBe(fixture.answer.status);
      expect(shape(answer.body)).toEqual(shape(fixture.answer.body));
      expect(read(answer.body, made)).toEqual(read(fixture.answer.body, made));
      // The connector reads every answer the bridge gives a write.
      if (fixture.answer.status === 200)
        expect(() => answerOf(fixture.answer.body)).not.toThrow();
    });
  }
});
