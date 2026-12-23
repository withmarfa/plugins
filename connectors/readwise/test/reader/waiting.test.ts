import { describe, expect, it } from "vitest";
import { fixture, readerOn } from "../support.js";

async function reading() {
  const run = await fixture(readerOn);
  return {
    ...run,
    waits: () =>
      run.marfa.problems.get("readwise")?.["readwise:reader-waiting"],
  };
}

it("says a Reader note with no parent waits, until Reader no longer has it", async () => {
  const { vendor, once, waits } = await reading();
  vendor.documents.set("lone", {
    id: "lone",
    category: "note",
    content: "Alone",
  });
  for (let run = 0; run < 2; run++) {
    await once();
    expect(waits()).toBe(
      "1 Reader document waits for the next scheduled run, which reads it again: lone",
    );
  }
  vendor.documents.delete("lone");
  await once();
  expect(waits()).toBeUndefined();
});

it("says a document Marfa holds two rows for waits, and brings the others", async () => {
  const { marfa, vendor, once, waits } = await reading();
  vendor.documents.set("doc-2", {
    id: "doc-2",
    category: "article",
    title: "Second",
    location: "new",
  });
  const link = "primary:reader-document:doc-2";
  marfa.insert("other", { title: "A", canonical_key: link }, "readwise.source");
  marfa.insert(link, { title: "B" }, "readwise.source");
  await once();
  expect(waits()).toContain("1 Reader document waits");
  expect(waits()).toContain("doc-2");
  expect(marfa.row("primary:source:1").properties["title"]).toBe(
    "Reader title",
  );
  marfa.purge("other");
  marfa.tombstones.clear();
  await once();
  expect(waits()).toBeUndefined();
  expect(marfa.row(link).properties["reader_id"]).toBe("doc-2");
});

describe("a note whose highlight waits with it", () => {
  const link = "primary:reader-highlight:hi-9";
  const waitingPair = async () => {
    const run = await reading();
    run.vendor.documents.set("hi-9", {
      id: "hi-9",
      category: "highlight",
      parent_id: "doc-1",
      content: "Ninth",
    });
    run.vendor.documents.set("note-9", {
      id: "note-9",
      category: "note",
      parent_id: "hi-9",
      content: "A word",
    });
    run.marfa.insert(
      "other",
      { text: "A", canonical_key: link },
      "readwise.highlight",
    );
    run.marfa.insert(link, { text: "B" }, "readwise.highlight");
    await run.once();
    expect(run.waits()).toContain("2 Reader documents wait");
    return run;
  };

  it("no longer waits once the highlight was purged in Marfa", async () => {
    const { marfa, once, waits } = await waitingPair();
    marfa.purge("other");
    marfa.purge(link);
    await once();
    expect(waits()).toBeUndefined();
  });

  it("no longer waits once the document moved to the feed", async () => {
    const { vendor, once, waits } = await waitingPair();
    const document = vendor.documents.get("doc-1");
    if (document === undefined) throw new Error("no document");
    document.location = "feed";
    await once();
    expect(waits()).toBeUndefined();
  });
});
