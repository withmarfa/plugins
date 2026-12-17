import { expect, it } from "vitest";
import { contentQueueKey } from "../../src/content.js";
import { problems } from "../returned-library.js";
import { fixture } from "../support.js";

const sourceType = "readwise.source";
const old = "2026-01-01T00:00:00Z";
const doc = (at: number) => `saved-${String(at)}`;
const each = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, at) => from + at);

/** Documents the export brought in with Reader off, then with Reader on. */
async function saved(count: number, settings: Record<string, unknown> = {}) {
  // A read of every source asks Reader for each document it manages, 20 a minute.
  const run = await fixture(settings, true);
  const { marfa, vendor } = run;
  vendor.sources.splice(0, Infinity);
  vendor.documents.clear();
  for (const at of each(0, count)) {
    vendor.sources.push({
      user_book_id: 1_000 + at,
      source: "reader",
      external_id: doc(at),
      title: `Document ${String(at)}`,
      updated_at: old,
      highlights: [
        { id: 5_000 + at, text: `Passage ${String(at)}`, updated_at: old },
      ],
    });
    vendor.documents.set(doc(at), {
      id: doc(at),
      category: "article",
      title: `Document ${String(at)}`,
      location: "new",
    });
  }
  await run.once();
  const rows = run.rows(sourceType);
  const ids = new Map(
    rows.map(({ id, source_id }) => [
      Number(source_id?.split(":").at(-1)) - 1_000,
      id,
    ]),
  );
  const row = (at: number) => marfa.byId(ids.get(at) ?? "");
  return {
    ...run,
    row,
    /** Runs until Reader is listed whole, each time as though the content of the documents read so far were saved, which its limits pace over minutes. */
    listed: async (): Promise<number> => {
      for (let runs = 1; runs < 9; runs++) {
        await run.once();
        const state = marfa.connectorState?.["state"] as
          Record<string, Record<string, unknown> | undefined> | undefined;
        Reflect.deleteProperty(state ?? {}, contentQueueKey);
        if (state?.["listing"] && state["listing"]["walk"] === undefined)
          return runs;
      }
      throw new Error("Reader was never listed whole");
    },
    states: (from: number, to: number) => [
      ...new Set(each(from, to).map((at) => row(at).state)),
    ],
    move: (from: number, to: number, location: string) => {
      for (const at of each(from, to)) {
        const document = vendor.documents.get(doc(at));
        if (document !== undefined)
          Object.assign(document, {
            location,
            updated_at: new Date().toISOString(),
          });
      }
    },
  };
}

it("archives every document Reader has in its archive on a first Reader run, held back by nothing", async () => {
  const settings: Record<string, unknown> = {};
  const run = await saved(160, settings);
  run.move(0, 150, "archive");
  settings["readwise_reader"] = true;
  expect(await run.listed()).toBeGreaterThan(1);
  expect(run.states(0, 150)).toEqual(["archived"]);
  expect(run.states(150, 160)).toEqual(["active"]);
  expect(problems(run)).not.toContain("archives-held");

  run.move(0, 1, "later");
  await run.listed();
  expect(run.states(0, 1)).toEqual(["active"]);
  expect(run.states(1, 150)).toEqual(["archived"]);
  expect(problems(run)).not.toContain("archives-held");
});

it("still holds the archives of sources found deleted, under one value, while Reader archives others", async () => {
  const settings: Record<string, unknown> = {};
  const run = await saved(400, settings);
  for (const source of run.vendor.sources.slice(0, 150)) {
    for (const one of [source, ...source.highlights])
      Object.assign(one, {
        is_deleted: true,
        updated_at: new Date().toISOString(),
      });
    run.vendor.documents.delete(String(source.external_id));
  }
  await run.once();
  const held = () => run.marfa.problems.get("readwise")?.["archives-held"];
  const value = () =>
    /readwise_confirm_archives=(\S+) for one run/.exec(held() ?? "")?.[1];
  const first = value();
  expect(held()).toContain("150 of the 400");
  expect(run.states(0, 150)).toEqual(["active"]);

  settings["readwise_reader"] = true;
  for (const to of [270, 300]) {
    run.move(150, to, "archive");
    await run.listed();
    expect(run.states(150, to)).toEqual(["archived"]);
    expect(run.states(0, 150)).toEqual(["active"]);
    expect(value()).toBe(first);
  }
  await run.once({ readwise_confirm_archives: first });
  expect(run.states(0, 150)).toEqual(["archived"]);
  expect(run.states(300, 400)).toEqual(["active"]);
  expect(held()).toBeUndefined();
});

it("leaves a document a person archived in Marfa as it is", async () => {
  const settings: Record<string, unknown> = {
    readwise_reader_inbound_only: true,
  };
  const run = await saved(30, settings);
  settings["readwise_reader"] = true;
  await run.listed();
  run.marfa.transition(run.row(0).id, "archived");
  run.move(0, 1, "later");
  await run.listed();
  expect(run.states(0, 1)).toEqual(["archived"]);
  expect(run.states(1, 30)).toEqual(["active"]);
  expect(run.vendor.writes).toEqual([]);
});
