import { expect, it } from "vitest";
import { fixture } from "./support.js";

const refusal = {
  status: 400,
  code: "invalid_properties",
  message: "too long",
};
const passage = "primary:highlight:11";

it("leaves a waiting document out once Reader's feed is left out", async () => {
  const f = await fixture({
    readwise_reader: true,
    readwise_reader_include_feed: true,
  });
  const id = "primary:reader-document:doc-x";
  f.vendor.documents.set("doc-x", {
    id: "doc-x",
    category: "article",
    title: "From the feed",
    location: "feed",
  });
  f.marfa.entryRefusals.set(id, refusal);
  await f.once();
  expect(f.marfa.connectorState?.["waitingRows"]).toHaveLength(1);
  f.marfa.entryRefusals.clear();
  await f.once({ readwise_reader_include_feed: false });
  expect(f.marfa.rows.some((row) => row.source_id === id)).toBe(false);
  await f.once();
  expect(f.marfa.row(id).state).toBe("active");
});

it.each(["before", "after"])(
  "loses no refused row where a run is killed %s the save of its page",
  async (when) => {
    const f = await fixture({}, false, 1);
    f.marfa.entryRefusals.set(passage, refusal);
    const saved = () => f.marfa.connectorState?.["waitingRows"] !== undefined;
    await f.killed("Marfa", () => {
      const request = f.marfa.requests.at(-1);
      return when === "after"
        ? saved()
        : request?.method === "PUT" &&
            request.path.endsWith("/state") &&
            JSON.stringify(request.body).includes("waitingRows");
    });
    expect(saved()).toBe(when === "after");
    f.restart();
    f.marfa.entryRefusals.clear();
    await f.once();
    expect(f.marfa.row(passage).state).toBe("active");
  },
);

it("goes on once Marfa takes the first of two highlights too long to wait together", async () => {
  const f = await fixture({}, false, 1);
  for (const source of f.vendor.sources) {
    const [highlight] = source.highlights;
    if (highlight === undefined) throw new Error("a source has no highlight");
    highlight.text = "abc".repeat(12_000);
    f.marfa.entryRefusals.set(
      `primary:highlight:${String(highlight.id)}`,
      refusal,
    );
  }
  const conditions = () => Object.keys(f.marfa.problems.get("readwise") ?? {});
  await f.once();
  expect(conditions()).toContain("readwise:progress-held");
  f.marfa.entryRefusals.delete(passage);
  for (let runs = 0; runs < 2; runs += 1) await f.once();
  expect(f.marfa.row(passage).state).toBe("active");
  expect(conditions()).not.toContain("readwise:progress-held");
  expect(f.marfa.connectorState?.["waitingRows"]).toHaveLength(1);
});
