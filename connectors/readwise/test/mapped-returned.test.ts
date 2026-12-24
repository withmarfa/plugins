import { describe, expect, it } from "vitest";
import {
  first,
  library,
  linkedId,
  problems,
  type Library,
  type Shape,
} from "./returned-library.js";

const target = "core.highlight";
const string = { type: "string" };
const holding = { text: string, note: string, color: string };

/** A small library whose highlights are on another type, with their rows by the ID each first had. */
async function mapped(
  shape: Shape = {},
  fields: Record<string, { type: string }> = holding,
) {
  const run = await library({ sources: 1, each: 5, ...shape });
  const { marfa } = run;
  marfa.types.set(target, { id: target, fields });
  marfa.mapping.version = 1;
  marfa.mapping.kinds["highlight"] = {
    enabled: true,
    target_type: target,
    tier: "feed",
  };
  marfa.saveMapping();
  await run.walk();
  const ids = new Map(
    run.rows(target).map((row) => [linkedId(row.properties), row.id]),
  );
  return {
    ...run,
    held: (highlight: number) => marfa.byId(ids.get(highlight) ?? ""),
    active: () => run.rows(target).filter(({ state }) => state === "active"),
    returns: async () => {
      run.vendor.deleteSent(true);
      const live = run.vendor.sendAgain();
      run.nextDay();
      await run.walk();
      return live;
    },
  };
}

/** Has Readwise say no more of a deleted highlight than that it's gone, except of one that it alone still knows. */
function stripDeleted({ vendor }: Library, purged?: string): void {
  for (const { highlights } of vendor.sources)
    for (const one of highlights)
      if (one.is_deleted === true && one.text !== purged)
        for (const field of Object.keys(one))
          if (!["id", "is_deleted", "updated_at"].includes(field))
            Reflect.deleteProperty(one, field);
}

describe.each([
  ["with addresses of their own", {}],
  ["with a place and a time alone", { addresses: false }],
  ["on one web page", { addresses: "shared" }],
] as const)(
  "highlights on another type, sent again %s",
  (_looks, shape: Shape) => {
    it("keep the owner's text, note and tags, and stay where the owner put them, each time", async () => {
      const run = await mapped(shape);
      const { marfa, vendor } = run;
      marfa.edit(run.held(1_000).id, { text: "Cleaned", note: "My note" });
      marfa.setTags(run.held(1_000).id, ["mine"]);
      marfa.trash(run.held(1_001).id);
      const purged = run.held(1_002).id;
      marfa.purgeById(purged);
      await run.once();
      await run.once();
      marfa.edit(run.held(1_000).id, { text: "Cleaned twice" });
      await run.once();
      for (let time = 0; time < 2; time++) {
        vendor.deleteSent(true);
        stripDeleted(run, first(1_002));
        const live = vendor.sendAgain();
        run.nextDay();
        await run.walk();
        await run.once();
        expect(run.held(1_000)).toMatchObject({
          state: "active",
          properties: { text: "Cleaned twice", note: "My note" },
        });
        expect([...(marfa.tags.get(run.held(1_000).id) ?? [])]).toEqual([
          "mine",
        ]);
        expect(live).toContain(linkedId(run.held(1_000).properties));
        expect(run.held(1_001).state).toBe("trashed");
        expect(run.active().map(({ id }) => id)).toEqual(
          [1_000, 1_003, 1_004].map((id) => run.held(id).id),
        );
      }
      expect(problems(run)).toEqual(["readwise:returned"]);
    });
  },
);

it("keeps the owner's text on another type where Readwise gives the same highlight its first words again", async () => {
  const run = await mapped();
  const { marfa } = run;
  marfa.edit(run.held(1_000).id, { text: "Cleaned" });
  await run.once();
  const one = run.live(1_000);
  if (one === undefined) throw new Error("no highlight");
  expect(one.text).toBe("Cleaned");
  Object.assign(one, {
    text: first(1_000),
    updated_at: new Date(Date.now() + 60_000).toISOString(),
  });
  run.nextDay();
  await run.walk();
  expect(run.held(1_000).properties["text"]).toBe("Cleaned");
});

it("knows a returned highlight on a type that has no place for its words", async () => {
  const run = await mapped({}, { note: string });
  run.vendor.deleteSent(true);
  stripDeleted(run);
  run.vendor.sendAgain();
  run.nextDay();
  await run.walk();
  expect(run.active().map(({ id }) => id)).toEqual(
    [1_000, 1_001, 1_002, 1_003, 1_004].map((id) => run.held(id).id),
  );
});

describe("highlights on another type since before their looks were noted", () => {
  const before = async () => {
    const run = await mapped();
    run.marfa.edit(run.held(1_000).id, { text: "Cleaned" });
    run.marfa.trash(run.held(1_001).id);
    await run.once();
    for (const { record } of run.marfa.agreements.values())
      Reflect.deleteProperty(record, "beside");
    const saved = run.progress();
    if (saved === undefined) throw new Error("no progress");
    saved["shape"] = "released";
    return run;
  };

  it("are known again once Readwise has been read whole", async () => {
    const run = await before();
    await run.walk();
    run.vendor.deleteSent(true);
    stripDeleted(run);
    run.vendor.sendAgain();
    run.nextDay();
    await run.walk();
    expect(run.held(1_000)).toMatchObject({
      state: "active",
      properties: { text: "Cleaned" },
    });
    expect(run.held(1_003).state).toBe("active");
  });

  it("are known by what Readwise still says of the ones deleted before that", async () => {
    const run = await before();
    run.vendor.deleteSent(true);
    run.vendor.sendAgain();
    await run.walk();
    expect(run.held(1_000)).toMatchObject({
      state: "active",
      properties: { text: "Cleaned" },
    });
    expect(run.held(1_001).state).toBe("trashed");
    expect(run.active()).toHaveLength(4);
    expect(problems(run)).toEqual(["readwise:returned"]);
  });

  it("are archived only in a run after the one that says their copies can't be known", async () => {
    const run = await before();
    run.vendor.deleteSent(true);
    stripDeleted(run);
    run.vendor.sendAgain();
    await run.walk();
    expect(problems(run)).toContain("readwise:returned-unknown");
    expect(run.held(1_000)).toMatchObject({
      state: "active",
      properties: { text: "Cleaned" },
    });
    await run.once();
    expect(run.held(1_000)).toMatchObject({
      state: "archived",
      properties: { text: "Cleaned" },
    });
    expect(run.active().map(({ properties }) => properties["text"])).toEqual(
      [1_000, 1_001, 1_002, 1_003, 1_004].map(first),
    );
  });
});

it("knows a returned highlight that was on another type and came back before its look was noted", async () => {
  const run = await mapped();
  const { marfa } = run;
  marfa.edit(run.held(1_000).id, { text: "Cleaned" });
  await run.once();
  marfa.mapping.kinds["highlight"] = { enabled: true };
  marfa.saveMapping();
  const { version } = marfa.mapping;
  marfa.mapping.rewrites = [
    {
      number: version,
      version,
      kinds: ["highlight"],
      requested_at: "2026-09-25T09:00:00.000Z",
    },
  ];
  await run.walk();
  expect(run.held(1_000).type).toBe("readwise.highlight");
  for (const { record } of marfa.agreements.values()) {
    const { beside, carriedAs } = record as Record<
      string,
      Record<string, unknown> | undefined
    >;
    for (const field of ["url", "location", "location_type", "highlighted_at"])
      Reflect.deleteProperty(beside ?? {}, field);
    Reflect.deleteProperty(carriedAs ?? {}, "entered");
  }
  run.vendor.deleteSent(true);
  stripDeleted(run);
  run.vendor.sendAgain();
  run.nextDay();
  await run.walk();
  expect(run.held(1_000)).toMatchObject({
    state: "active",
    properties: { text: "Cleaned" },
  });
  expect(
    run.rows("readwise.highlight").filter(({ state }) => state === "active"),
  ).toHaveLength(5);
});
