import { expect, it } from "vitest";
import { fixture, readerOn } from "../support.js";

const old = "2026-10-01T00:00:00.000Z";

/** A document with its highlight, both taken over by Reader, whose export has nothing new to say from then on. */
async function library() {
  const run = await fixture(readerOn, true);
  const { vendor, marfa } = run;
  vendor.documents.set("doc-2", {
    id: "doc-2",
    category: "article",
    title: "Another document",
    location: "new",
  });
  for (const one of [
    ...vendor.documents.values(),
    ...vendor.sources,
    ...vendor.sources.flatMap(({ highlights }) => highlights),
  ])
    one.updated_at = old;
  await run.once();
  await run.once();
  const held = (link: string) =>
    marfa.rows.find(({ properties }) => properties["canonical_key"] === link);
  return {
    ...run,
    /** Reader changes a document, which it lists in the run this starts. */
    change: async (id: string, change: Record<string, unknown>) => {
      const document = vendor.documents.get(id);
      if (!document) throw new Error(`no ${id}`);
      Object.assign(document, change, { updated_at: new Date().toISOString() });
      await run.once();
    },
    /** The next run reads everything again, as it does once a day. */
    nextDay: async () => {
      const state = marfa.connectorState?.["state"] as Record<
        string,
        Record<string, string>
      >;
      for (const [part, time] of [
        ["export", "fullAt"],
        ["listing", "fullAt"],
        ["identities", "start"],
      ] as const)
        if (state[part]?.[time] !== undefined) state[part][time] = old;
      await run.once();
    },
    document: () => held("primary:reader-document:doc-1"),
    highlight: () => held("primary:reader-highlight:hi-1"),
    problems: () => Object.keys(marfa.problems.get("readwise") ?? {}),
  };
}

it("follows a document that Reader moved to its feed, which is left out, and its highlight, and takes in nothing else from there", async () => {
  const run = await library();
  await run.change("doc-1", { location: "feed", title: "Renamed" });
  await run.change("hi-1", { tags: { later: { name: "later" } } });
  await run.change("doc-2", { title: "Never here", location: "feed" });
  run.vendor.documents.set("doc-3", {
    id: "doc-3",
    category: "rss",
    title: "A post",
    location: "feed",
    updated_at: new Date().toISOString(),
  });
  await run.once();
  expect(run.document()?.properties).toMatchObject({
    title: "Renamed",
    reader_location: "feed",
  });
  expect([...(run.marfa.tags.get(run.highlight()?.id ?? "") ?? [])]).toEqual([
    "later",
  ]);
  expect(run.problems()).toEqual([]);
  expect(
    run
      .rows("readwise.source")
      .map(({ properties }) => properties["title"])
      .sort(),
  ).toEqual(["Book", "Never here", "Renamed"]);
});

it.each(["Reader", "Marfa"])(
  "archives a document and its highlight that Reader deletes after %s moved them to its feed, which is left out",
  async (by) => {
    const run = await library();
    if (by === "Reader") await run.change("doc-1", { location: "feed" });
    else {
      run.marfa.edit(run.document()?.id ?? "", { reader_location: "feed" });
      await run.once();
      expect(run.vendor.documents.get("doc-1")?.location).toBe("feed");
    }
    run.marfa.edit(run.document()?.id ?? "", { title: "Mine" });
    await run.once();
    expect(run.vendor.documents.get("doc-1")?.title).toBe("Mine");
    await run.nextDay();
    expect(run.document()?.state).toBe("active");
    run.vendor.documents.delete("hi-1");
    await run.nextDay();
    expect(run.highlight()?.state).toBe("archived");
    expect(run.document()?.state).toBe("active");
    run.vendor.documents.delete("doc-1");
    await run.nextDay();
    expect(run.document()?.state).toBe("archived");
  },
);

it.each([undefined, "new"])(
  "archives a highlight that Reader lists in its feed, which is left out, once Reader deletes it, with %s as its place before",
  async (location) => {
    const run = await library();
    if (location !== undefined) await run.change("hi-1", { location });
    await run.change("doc-1", { location: "feed" });
    await run.change("hi-1", { location: "feed" });
    await run.nextDay();
    expect(run.highlight()?.state).toBe("active");
    run.vendor.documents.delete("hi-1");
    await run.nextDay();
    expect(run.highlight()?.state).toBe("archived");
    expect(run.document()?.state).toBe("active");
  },
);

it("leaves active what came in from the feed and Reader deleted once the feed is left out", async () => {
  const run = await fixture(readerOn, true);
  const fed = { readwise_reader_include_feed: true };
  const post = run.vendor.documents.get("doc-1");
  if (!post) throw new Error("no document");
  post.location = "feed";
  await run.once(fed);
  await run.once();
  Object.assign(post, {
    title: "Renamed",
    updated_at: new Date().toISOString(),
  });
  await run.once();
  run.vendor.documents.delete("doc-1");
  const states = run.marfa.connectorState?.["state"] as {
    listing: Record<string, unknown>;
  };
  delete states.listing["fullAt"];
  await run.once();
  const row = () =>
    run.marfa.rows.find(
      ({ properties }) => properties["reader_id"] === "doc-1",
    );
  expect(row()?.properties["title"]).toBe("Renamed");
  expect(row()?.state).toBe("active");
  await run.once(fed);
  expect(row()?.state).toBe("archived");
});

it("asks Reader each day for a row its listing can't import, though the export says nothing new", async () => {
  const run = await library();
  await run.change("hi-1", { parent_id: "doc-2" });
  expect(run.problems()).toContain("readwise:reader-import:hi-1");
  await run.change("hi-1", { notes: "Later" });
  await run.nextDay();
  expect(run.highlight()?.properties["note"]).toBe("Later");
});
