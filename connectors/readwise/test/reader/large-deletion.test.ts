import { Pacer } from "@withmarfa/connector/pacer";
import { expect, it, vi } from "vitest";
import { fixture, readerOn } from "../support.js";

// Confirming the deletions asks Reader for each document, past its 20 a minute.
vi.mock("../../src/pacing.js", () => {
  const pacer = new Pacer({ perMinute: 1_000_000 });
  return { pacerFor: () => pacer };
});

const id = (at: number) => `doc-${String(at + 10)}`;

type Marfa = Awaited<ReturnType<typeof fixture>>["marfa"];
const listingOf = (marfa: Marfa): Record<string, unknown> =>
  (marfa.connectorState?.["state"] as Record<string, unknown>)[
    "listing"
  ] as Record<string, unknown>;

async function deleted(count: number, feed = 0) {
  const run = await fixture(readerOn);
  const { marfa, vendor, once } = run;
  const save = (
    at: number,
    updated_at = "2026-01-01T00:00:00Z",
    location = "new",
  ) =>
    vendor.documents.set(id(at), {
      id: id(at),
      category: "article",
      title: id(at),
      updated_at,
      location,
    });
  for (let at = count; at < count + feed; at++)
    save(at, "2026-01-01T00:00:00Z", "feed");
  for (let at = 0; at < count; at++) save(at);
  await once();
  if (feed > 0) await once();
  for (let at = 0; at < count; at++) vendor.documents.delete(id(at));
  const listing = () => listingOf(marfa);
  return {
    ...run,
    save,
    listing,
    // Runs with the daily read of everything due.
    daily: async (): Promise<void> => {
      delete listing()["fullAt"];
      await once();
    },
    // How often Reader was asked whether it still has one of these.
    lookups: () =>
      vendor.requests.filter((line) =>
        /^GET \/v3\/list\/\?id=doc-\d\d$/.test(line),
      ).length,
    value: (): string | undefined =>
      /readwise_confirm_archives=(\S+) for one run/.exec(
        marfa.problems.get("readwise")?.["archives-held"] ?? "",
      )?.[1],
    archived: () => marfa.rows.filter((row) => row.state === "archived"),
    state: (at: number) => marfa.row(`primary:reader-document:${id(at)}`).state,
  };
}

it("holds a large deletion in Reader until readwise_confirm_archives names it", async () => {
  const run = await deleted(30);
  await run.daily();
  const first = run.value();
  expect(first).toMatch(/^30:/);
  expect(run.state(0)).toBe("active");

  const read = run.listing()["fullAt"];
  await run.once();
  expect(run.listing()["fullAt"]).toBe(read);
  expect(run.value()).toBe(first);

  // One comes back while the batch is held.
  run.save(0, new Date().toISOString());
  await run.once();
  const second = run.value();
  expect(second).toMatch(/^29:/);
  await run.once({ readwise_confirm_archives: first });
  expect(run.state(1)).toBe("active");

  await run.once({ readwise_confirm_archives: second });
  expect(run.state(0)).toBe("active");
  expect(run.state(1)).toBe("archived");
  expect(run.state(29)).toBe("archived");
  expect(run.value()).toBeUndefined();
});

it("takes out of a held batch what comes back in the feed, which is left out", async () => {
  const run = await deleted(30);
  await run.daily();
  const first = run.value();
  const asked = run.lookups();
  expect(asked).toBe(30);
  await run.daily();
  expect(run.lookups()).toBe(asked);
  expect(run.value()).toBe(first);

  run.save(0, new Date().toISOString(), "feed");
  await run.once({ readwise_confirm_archives: first });
  const second = run.value();
  expect(second).toMatch(/^29:/);
  expect(run.state(1)).toBe("active");
  await run.once({ readwise_confirm_archives: second });
  expect(run.state(0)).toBe("active");
  expect(run.state(1)).toBe("archived");
  expect(run.value()).toBeUndefined();
});

it("archives nothing Reader has again while a listing of it takes two runs", async () => {
  // A run lists 15 pages of 100, so the first ends 12 short of the last.
  const run = await deleted(30, 1480);
  await run.daily();
  expect(run.value()).toMatch(/^30:/);

  for (let at = 0; at < 30; at++) run.save(at);
  await run.daily();
  expect(run.value()).toMatch(/^12:/);
  expect(run.archived()).toEqual([]);

  await run.once();
  expect(run.value()).toBeUndefined();
  expect(run.archived()).toEqual([]);
});

it("brings an archived document back from the feed in a run that lists nothing else", async () => {
  const at = "2026-01-01T00:00:00Z";
  const run = await fixture(readerOn, true);
  const { marfa, vendor, once } = run;
  for (const source of vendor.sources) {
    source.updated_at = at;
    for (const highlight of source.highlights) highlight.updated_at = at;
  }
  for (const document of vendor.documents.values()) document.updated_at = at;
  const document = {
    id: id(0),
    category: "article",
    title: id(0),
    updated_at: at,
    location: "new",
  };
  vendor.documents.set(id(0), document);
  await once();
  vendor.documents.delete(id(0));
  delete listingOf(marfa)["fullAt"];
  await once();
  const state = () => marfa.row(`primary:reader-document:${id(0)}`).state;
  expect(state()).toBe("archived");
  vendor.documents.set(id(0), {
    ...document,
    location: "feed",
    updated_at: new Date().toISOString(),
  });
  await once();
  expect(state()).toBe("active");
});

it("brings an archived document back when it returns in the feed, and archives it once it is deleted again", async () => {
  const run = await deleted(3);
  await run.daily();
  expect(run.state(0)).toBe("archived");
  run.save(0, new Date().toISOString(), "feed");
  await run.once();
  expect(run.state(0)).toBe("active");
  expect(run.state(1)).toBe("archived");
  // Each read of it since tells of the feed again.
  await run.once();
  await run.daily();
  expect(run.state(0)).toBe("active");
  run.vendor.documents.delete(id(0));
  await run.daily();
  expect(run.state(0)).toBe("archived");
});

it("asks for a new value where more is deleted while a batch is held", async () => {
  const run = await deleted(30);
  for (let at = 30; at < 35; at++) run.save(at, new Date().toISOString());
  await run.daily();
  const first = run.value();
  expect(first).toMatch(/^30:/);
  for (let at = 30; at < 35; at++) run.vendor.documents.delete(id(at));
  delete run.listing()["fullAt"];
  await run.once({ readwise_confirm_archives: first });
  expect(run.state(0)).toBe("active");
  const second = run.value();
  expect(second).toMatch(/^35:/);
  await run.once({ readwise_confirm_archives: second });
  expect(run.state(0)).toBe("archived");
  expect(run.state(34)).toBe("archived");
});

it("clears the condition of content that was not saved once Reader no longer has the document", async () => {
  const first = await fixture(readerOn);
  await first.once();
  const listings = first.vendor.requests.filter((line) =>
    line.startsWith("GET /v3/list/"),
  );
  const run = await fixture(readerOn);
  run.vendor.fail(
    "garbled",
    /^GET \/v3\/list\//,
    listings.findIndex((line) => line.includes("withHtmlContent=true")),
  );
  const conditions = () =>
    Object.keys(run.marfa.problems.get("readwise") ?? {}).filter((key) =>
      key.startsWith("readwise:content:"),
    );
  await run.once();
  expect(conditions()).toHaveLength(1);
  run.vendor.documents.clear();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60 * 60_000 });
  try {
    await run.once();
  } finally {
    vi.useRealTimers();
  }
  expect(conditions()).toEqual([]);
});
