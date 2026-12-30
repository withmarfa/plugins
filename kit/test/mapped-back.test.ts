import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry } from "../src/define.js";
import type { FieldSource } from "../src/mapping.js";
import {
  Harness,
  linkedType,
  testFields,
  vendor,
  type Vendor,
} from "./harness.js";
import type { Row } from "./scripted-server.js";

const own = linkedType.id;
const mine = "my.entry";
const words = (...values: [string, string][]) => ({
  type: "status" as const,
  status_values: values.map(([value, group]) => ({ value, group })),
});
const kindType = {
  ...linkedType,
  fields: {
    ...linkedType.fields,
    status: words(
      ["open", "not_started"],
      ["done", "completed"],
      ["dropped", "completed"],
    ) as never,
  },
};

let harness: Harness;
let held: Vendor;
async function fresh(): Promise<void> {
  harness = await Harness.create();
  held = vendor([
    {
      source_id: "a:1",
      properties: {
        title: "One",
        note: "first",
        link: "https://a.example/1",
        vendor_id: "v1",
        status: "open",
      },
    },
  ]);
  held.kindType = kindType;
  held.kindFields = [...testFields, "status"];
  harness.server.types.set(own, {
    ...kindType,
    fields: { ...kindType.fields, extra: { type: "string" } },
  });
  harness.server.installType({
    id: mine,
    fields: {
      title: { type: "string" },
      note: { type: "string" },
      summary: { type: "string" },
      status: words(["open", "not_started"], ["done", "completed"]),
    },
  });
}
beforeEach(fresh);
afterEach(async () => {
  await harness.close();
});

const rows = (): Row[] =>
  harness.server.rows.filter(({ type }) => [own, mine].includes(type));
const row = (): Row => {
  const [one, ...others] = rows();
  expect(others).toEqual([]);
  if (one === undefined) throw new Error("no item");
  return one;
};
const sent = (): string[] =>
  held.changes.map(({ kind, changed }) => [kind, ...changed].join(" "));

function ask(): void {
  const { mapping } = harness.server;
  mapping.rewrites = [
    {
      number: mapping.version,
      version: mapping.version,
      kinds: ["entry"],
      requested_at: "2026-09-25T09:00:00.000Z",
    },
  ];
}
function carry(type: string, fields?: Record<string, FieldSource>): void {
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds["entry"] = {
    enabled: true,
    target_type: type,
    ...(fields !== undefined && { fields }),
  };
  harness.server.saveMapping();
}
async function ran(times = 1): Promise<void> {
  for (let at = 0; at < times; at += 1) {
    harness.server.advance(60_000);
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  }
}
async function movedOnto(...to: Parameters<typeof carry>): Promise<void> {
  carry(...to);
  ask();
  await ran();
  expect(row().type).toBe(to[0]);
}
// The service's user sets these.
function serviceSets(properties: Entry["properties"]): void {
  held.entries = held.entries.map((entry) => ({
    ...entry,
    properties: { ...entry.properties, ...properties },
  }));
}

const all = {
  title: { from: "title" },
  note: { from: "note" },
  status: { from: "status" },
};

describe("a field on the way back to the kind's own type", () => {
  it.each([
    ["the service", "note"],
    ["Marfa", "note"],
    ["the service", "summary"],
    ["Marfa", "summary"],
  ])("stays empty where %s cleared it (in %s)", async (side, place) => {
    await ran();
    const { note, ...rest } = all;
    await movedOnto(mine, { ...rest, [place]: note });
    if (side === "Marfa") {
      harness.server.edit(row().id, { [place]: undefined });
      await ran();
      expect(sent()).toEqual(["updated note"]);
    }
    serviceSets({ note: null });
    await ran();
    const before = sent();
    await movedOnto(own);
    await ran();
    expect(row().properties["note"]).toBeUndefined();
    expect(sent()).toEqual(before);
  });

  it("stays an empty text where a person emptied one made on the other type", async () => {
    carry(mine, all);
    await ran();
    harness.server.edit(row().id, { note: "" });
    serviceSets({ note: null });
    await ran();
    await movedOnto(own);
    expect(row().properties["note"]).toBe("");
  });

  it("holds the service's value where the other type had no place for it, and the owner's own", async () => {
    await ran();
    harness.server.edit(row().id, { extra: "the owner's" });
    await movedOnto(mine, all);
    await movedOnto(own);
    expect(row().properties).toMatchObject({
      link: "https://a.example/1",
      extra: "the owner's",
    });
    expect(sent()).toEqual([]);
  });

  it("holds and sends what a person wrote on the other type into one agreed empty", async () => {
    await ran();
    await movedOnto(mine, all);
    serviceSets({ note: null });
    await ran();
    harness.server.edit(row().id, { note: "typed" });
    await movedOnto(own);
    expect(row().properties["note"]).toBe("typed");
    expect(sent()).toEqual(["updated note"]);
  });

  it("keeps its last value where no entry has said what the service holds", async () => {
    await ran();
    const { note, ...rest } = all;
    await movedOnto(mine, rest);
    held.twoWayRead = () => Promise.resolve();
    carry(mine, { ...rest, summary: note });
    await ran();
    expect(row().properties["summary"]).toBeUndefined();
    await movedOnto(own);
    expect(row().properties["note"]).toBe("first");
  });

  it("keeps its last value where each entry since says that it doesn't have it", async () => {
    await ran();
    const { note, ...rest } = all;
    await movedOnto(mine, rest);
    lacksNote();
    carry(mine, { ...rest, summary: note });
    await ran();
    await movedOnto(own);
    await ran();
    expect(row().properties["note"]).toBe("first");
  });

  it("keeps its last value where no entry came and the mapping then moved another field", async () => {
    await ran();
    const { note, title, status } = all;
    await movedOnto(mine, { title, status });
    held.entries = [];
    carry(mine, { title, status, summary: note });
    await ran();
    carry(mine, { status, summary: note, note: title });
    await ran();
    await movedOnto(own);
    await ran();
    expect(row().properties["note"]).toBe("first");
  });

  const nothing = (): void => undefined;
  const lacksNote = (): void => {
    serviceSets({ note: undefined });
    held.entries = held.entries.map((entry) => ({ ...entry, keep: ["note"] }));
  };
  const isMappedAnew = (): void => {
    held.entries = [];
    const { title, ...rest } = all;
    carry(mine, { ...rest, summary: title });
  };
  it.each([
    ["nothing", 0, nothing, "first"],
    ["an entry that has it", 1, nothing, undefined],
    ["an entry that doesn't have it", 1, lacksNote, "first"],
    ["another mapping with no entry", 1, isMappedAnew, "first"],
  ])(
    "goes by what came since, where the agreement doesn't say what was heard: %s",
    async (_, runs, comes, note) => {
      await ran();
      await movedOnto(mine, all);
      serviceSets({ note: null });
      await ran();
      const { carriedAs } = harness.agreement(row().id) as {
        carriedAs: { unheard?: string[] };
      };
      delete carriedAs.unheard;
      comes();
      await ran(runs);
      await movedOnto(own);
      expect(row().properties["note"]).toBe(note);
    },
  );
});

describe("a status that landed on another word of its group", () => {
  it("comes back as the service's own word", async () => {
    serviceSets({ status: "dropped" });
    await ran();
    await movedOnto(mine, all);
    expect(row().properties["status"]).toBe("done");
    await movedOnto(own);
    await ran();
    expect(row().properties["status"]).toBe("dropped");
    expect(sent()).toEqual([]);
  });

  it("comes back as a person changed it there", async () => {
    serviceSets({ status: "dropped" });
    await ran();
    await movedOnto(mine, all);
    harness.server.edit(row().id, { status: "open" });
    await movedOnto(own);
    expect(row().properties["status"]).toBe("open");
    expect(sent()).toEqual(["updated status"]);
  });
});

describe("a template on a type that the rewrite reaches later", () => {
  const titled = { title: { template: "{{ title }}: {{ note }}" } };
  let given: Map<string, string>;
  let whole: number;
  // Reads only what changed, but for a new marker.
  const byDelta = (): void => {
    given = new Map();
    whole = 0;
    let marker = "";
    held.twoWayRead = async (context) => {
      const now = context.written(own).join();
      if (now !== marker) {
        given.clear();
        whole += 1;
      }
      await context.upsert(
        own,
        held.entries.filter(
          ({ source_id: key, properties }) =>
            given.get(key) !== JSON.stringify(properties),
        ),
      );
      marker = now;
      for (const { source_id: key, properties } of held.entries)
        given.set(key, JSON.stringify(properties));
    };
  };

  it.each([
    ["new", "One: new"],
    [null, "One: "],
  ])(
    "shows what the service changed meanwhile (to %s)",
    async (note, title) => {
      byDelta();
      await ran();
      carry(mine, titled);
      await ran();
      serviceSets({ note });
      await ran();
      ask();
      await ran(2);
      expect(row()).toMatchObject({ type: mine, properties: { title } });
    },
  );

  it("shows it whichever request the run is cut off at", async () => {
    for (let at = 1; ; at += 1) {
      await harness.close();
      await fresh();
      byDelta();
      await ran();
      carry(mine, titled);
      await ran();
      serviceSets({ note: "new" });
      await ran();
      ask();
      let asked = 0;
      const code = await harness.cutOff(held, () => (asked += 1) === at);
      await ran(2);
      expect(row(), `cut off at ${String(at)}`).toMatchObject({
        type: mine,
        properties: { title: "One: new" },
      });
      if (code === 0) break;
    }
  });

  it.each([true, false])(
    "has nothing read in full where no row missed a change (still listed: %s)",
    async (isListed) => {
      byDelta();
      await ran();
      if (!isListed) held.entries = [];
      carry(mine, titled);
      await ran();
      expect(whole).toBe(2);
      ask();
      await ran(2);
      expect(row().properties["title"]).toBe("One: first");
      expect(whole).toBe(2);
    },
  );
});

describe("a purge of an item that got a new ID on the owner's type", () => {
  const time = (): string => new Date(harness.server.time).toISOString();
  const moved = (): void => {
    held.entries = held.entries.map((entry) => ({
      ...entry,
      source_id: "a:9",
      movedFrom: "v1",
      changed_at: time(),
      properties: { ...entry.properties, vendor_id: "v9" },
    }));
  };
  // Closes the item, and lists it still.
  const closing = (): void => {
    held.answer = ({ kind }) => {
      if (kind !== "trashed" && kind !== "purged") return undefined;
      harness.server.advance(1000);
      held.entries = held.entries.map((entry) => ({
        ...entry,
        changed_at: time(),
      }));
      return held.entries[0];
    };
  };
  beforeEach(async () => {
    closing();
    await ran();
    await movedOnto(mine, all);
    moved();
    await ran(2);
    expect(row()).toMatchObject({
      source_id: "a:1",
      properties: { vendor_id: "v9" },
    });
  });

  it.each([
    ["at once", 0],
    ["once it was in the bin for a run", 1],
  ])("is sent, and it stays gone (%s)", async (_, runs) => {
    const { id } = row();
    harness.server.trash(id);
    await ran(runs);
    harness.server.advance(60_000);
    harness.server.purgeById(id);
    await ran(2);
    expect(sent().at(-1)).toBe("purged");
    expect(rows()).toEqual([]);
    carry(own);
    ask();
    await ran(2);
    expect(rows()).toEqual([]);
  });

  it.each([own, "my.other"])(
    "stays gone where the kind is then mapped onto %s with no rewrite",
    async (to) => {
      harness.server.installType({
        ...harness.server.types.get(mine),
        id: "my.other",
      });
      harness.server.purgeById(row().id);
      await ran(2);
      expect(sent()).toEqual(["purged"]);
      carry(to, to === own ? undefined : all);
      await ran(2);
      expect(
        harness.server.rows.filter(({ source }) => source === "test"),
      ).toEqual([]);
    },
  );

  it("lets it back in once the service changes it", async () => {
    harness.server.purgeById(row().id);
    await ran(2);
    expect(rows()).toEqual([]);
    harness.server.advance(60_000);
    held.entries = held.entries.map((entry) => ({
      ...entry,
      changed_at: time(),
    }));
    await ran();
    expect(row()).toMatchObject({ type: mine, source_id: "a:9" });
  });
});
