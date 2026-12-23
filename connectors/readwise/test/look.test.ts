import { afterEach, beforeEach, expect, it, vi } from "vitest";
// The built kit, the same one the connector imports, so a run with hints
// refuses a checkpoint as it does for an owner.
import { start } from "../../../kit/dist/main.js";
import { defaultLookMs } from "../../../kit/dist/schedule.js";
import { Harness } from "../../../kit/test/harness.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { readwiseVendor } from "../../../scripts/proof/readwise-vendor.js";
import { connector } from "../src/definition.js";
import { granted } from "./support.js";

let server: ScriptedServer;
let harness: Harness;
// How often a connector that carries changes back looks between runs, which
// the host leaves at the kit default: `--look-every` is refused here, since the
// check reads the settings' defaults and Reader is off by default.
const look = defaultLookMs;
let vendor: Awaited<ReturnType<typeof readwiseVendor>>;
// Reader's request budget is kept per token for the whole process, so each
// test holds a token of its own.
let token = "";
let tokens = 0;

beforeEach(async () => {
  token = `reader-fixture-token-${String(++tokens)}`;
  server = await new ScriptedServer("readwise", granted).start();
  harness = new Harness(server);
  vendor = await readwiseVendor({ token });
  vendor.sources.push({
    user_book_id: 1,
    source: "reader",
    external_id: "doc-1",
    title: "Export title",
    highlights: [
      { id: 11, external_id: "hi-1", text: "Export passage", note: "Note" },
    ],
  });
  vendor.documents.set("doc-1", {
    id: "doc-1",
    category: "article",
    title: "Reader title",
    location: "new",
    html_content: "<article><p>Retained</p></article>",
  });
  vendor.documents.set("hi-1", {
    id: "hi-1",
    category: "highlight",
    parent_id: "doc-1",
    content: "Reader passage",
    notes: "Note",
  });
});

afterEach(async () => {
  await server.stop();
  await vendor.close();
});

const settings = () => ({
  readwise_account: "primary",
  readwise_access_token: token,
  readwise_api_url: `${vendor.base}/v2/`,
  readwise_reader_api_url: `${vendor.base}/v3/`,
  readwise_reader: true,
});

async function adopted(extra: Record<string, unknown> = {}): Promise<void> {
  const built = connector();
  server.install(built);
  for (let at = 0; at < 2; at++)
    expect(
      await start(
        built,
        harness.runtime(["--once"], { ...settings(), ...extra }),
      ),
      harness.lines.join("\n"),
    ).toBe(0);
}

async function looked(
  change: () => void,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const exit = start(
    connector(),
    harness.runtime(["--every", "1h"], { ...settings(), ...extra }),
  );
  await harness.clock.sleeping(look);
  const runs = server.runs.length;
  change();
  await harness.clock.wake(look);
  // A failed run waits for the schedule instead of looking again, so what is
  // awaited is the report.
  await vi.waitFor(() => {
    expect(server.runs.at(runs)?.outcome).toBeDefined();
  }, 10_000);
  expect(harness.lastRun(), JSON.stringify(harness.lastRun())).toMatchObject({
    outcome: "succeeded",
  });
  harness.stop();
  expect(await exit).toBe(0);
}

it("sends an edit made in Marfa within a look, which succeeds and keeps no read progress", async () => {
  await adopted();
  const progress = (): string =>
    JSON.stringify(server.states.get("readwise")?.["state"]);
  let before = "";
  let requests = 0;

  await looked(() => {
    before = progress();
    requests = vendor.requests.length;
    // Something new in Reader, so a saved listing would differ.
    vendor.documents.set("doc-2", {
      id: "doc-2",
      category: "article",
      title: "Later article",
      location: "new",
    });
    server.edit(server.row("primary:source:1").id, { title: "Marfa title" });
  });

  expect(vendor.writes).toEqual([
    {
      method: "PATCH",
      path: "/v3/update/doc-1/",
      body: { title: "Marfa title" },
    },
  ]);
  expect(vendor.documents.get("doc-1")?.title).toBe("Marfa title");
  expect(progress()).toBe(before);
  // A look reads what it will send over, never the listing, so a document
  // new in Reader waits for the scheduled run.
  expect(
    vendor.requests
      .slice(requests)
      .filter(
        (line) => line.startsWith("GET /v3/list/") && !line.includes("id="),
      ),
  ).toEqual([]);
  const imported = () =>
    server.rows.some((row) => row.source_id?.includes("doc-2") === true);
  expect(imported()).toBe(false);
  expect(
    await start(connector(), harness.runtime(["--once"], settings())),
    harness.lines.join("\n"),
  ).toBe(0);
  expect(imported()).toBe(true);
});

it("sends a Reader highlight's note and tags within a look", async () => {
  await adopted();
  const progress = (): string =>
    JSON.stringify(server.states.get("readwise")?.["state"]);
  let before = "";

  await looked(() => {
    before = progress();
    server.edit(server.row("primary:highlight:11").id, {
      note: "Marfa note",
    });
    server.setTags(server.row("primary:highlight:11").id, ["marfa"]);
  });

  expect(vendor.writes).toEqual([
    {
      method: "PATCH",
      path: "/v3/update/hi-1/",
      body: { notes: "Marfa note" },
    },
    {
      method: "PATCH",
      path: "/v3/update/hi-1/",
      body: { tags: ["marfa"] },
    },
  ]);
  expect(progress()).toBe(before);
});

it.each([true, false])(
  "sends what changed on rows from the export within a look, Reader on: %s",
  async (reader) => {
    const extra = { readwise_reader: reader };
    vendor.sources.push({
      user_book_id: 2,
      source: "kindle",
      title: "Book",
      highlights: [
        { id: 21, text: "Kindle passage" },
        { id: 22, text: "Another" },
      ],
    });
    await adopted(extra);
    const progress = (): string =>
      JSON.stringify(server.states.get("readwise")?.["state"]);
    let before = "";
    let requests = 0;

    await looked(() => {
      before = progress();
      requests = vendor.requests.length;
      server.edit(server.row("primary:source:2").id, { title: "Renamed" });
      server.edit(server.row("primary:highlight:21").id, { note: "Mine" });
      server.edit(server.row("primary:highlight:11").id, { note: "Also mine" });
    }, extra);

    expect(vendor.writes.map(({ path, body }) => [path, body]).sort()).toEqual([
      ["/v2/books/2/", { title_override: "Renamed" }],
      ["/v2/highlights/21/", { note: "Mine" }],
      ["/v3/update/hi-1/", { notes: "Also mine" }],
    ]);
    expect(progress()).toBe(before);
    expect(
      vendor.requests
        .slice(requests)
        .filter(
          (line) =>
            line.startsWith("GET /v2/export/") && !line.includes("ids="),
        ),
    ).toEqual([]);
  },
);

it("sends the edits of a look in which Marfa refuses both rows Readwise changed", async () => {
  const extra = { readwise_reader: false };
  const book = (id: number, highlights: number[]) => ({
    user_book_id: id,
    source: "kindle",
    title: `Book ${String(id)}`,
    highlights: highlights.map((one) => ({
      id: one,
      text: `Passage ${String(one)}`,
    })),
  });
  const changed = book(2, [21, 22]);
  vendor.sources.push(changed, book(3, [31]));
  await adopted(extra);
  await looked(() => {
    for (const highlight of changed.highlights)
      highlight.text = `Changed ${String(highlight.id)}`;
    for (const id of [21, 22, 31]) {
      const row = server.row(`primary:highlight:${String(id)}`);
      server.edit(row.id, { note: `Mine ${String(id)}` });
      if (id < 30)
        server.refuseNext(`PATCH /items/${row.id}`, 400, "validation_error");
    }
  }, extra);
  expect(vendor.writes.map(({ path, body }) => [path, body]).sort()).toEqual(
    [21, 22, 31].map((id) => [
      `/v2/highlights/${String(id)}/`,
      { note: `Mine ${String(id)}` },
    ]),
  );
  expect(Object.keys(server.problems.get("readwise") ?? {})).toEqual(
    expect.arrayContaining(
      [21, 22].map((id) => `refused:primary:highlight:${String(id)}`),
    ),
  );
});

it("leaves a change to a mapped highlight to the next scheduled run, with Reader off again", async () => {
  const built = connector();
  server.install(built);
  server.types.set("core.highlight", {
    id: "core.highlight",
    fields: { text: { type: "string" }, note: { type: "string" } },
  });
  server.mapping.version += 1;
  server.mapping.kinds["highlight"] = {
    enabled: true,
    target_type: "core.highlight",
    tier: "feed",
  };
  server.saveMapping();
  const once = async (readwise_reader: boolean) => {
    expect(
      await start(
        built,
        harness.runtime(["--once"], { ...settings(), readwise_reader }),
      ),
      harness.lines.join("\n"),
    ).toBe(0);
  };
  await once(true);
  await looked(
    () => {
      server.edit(server.row("primary:highlight:11").id, { note: "Mine" });
    },
    { readwise_reader: false },
  );
  expect(vendor.writes).toEqual([]);
  expect(
    [...server.problems.values()].flatMap((held) => Object.keys(held)),
  ).toContain("readwise:missing:primary:reader-highlight:hi-1");
  await once(false);
  expect(vendor.documents.get("hi-1")?.notes).toBe("Mine");
});
