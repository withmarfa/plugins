import { describe, expect, it, vi } from "vitest";
import type { Entry, Item } from "@withmarfa/connector";
import type { Picture } from "@withmarfa/connector/pictures";
import { drainContent } from "../src/content-queue.js";
import {
  admitPictures,
  drainPictures,
  pausePictures,
  PictureBudget,
  pictureListing,
} from "../src/content-pictures.js";
import {
  contentQueue,
  digest,
  enqueueContent,
  pictureAddresses,
  pictureResourceId,
  type ContentJob,
  type Resource,
} from "../src/content.js";
import type { ReaderDocument } from "../src/reader.js";

const png = (address: string): Picture => ({
  ok: true,
  bytes: new TextEncoder().encode(`png ${address}`),
  mime_type: "image/png",
  width: 10,
  height: 10,
  url: address,
});
const key = (id: string) => `sample:reader-document:${id}`;
const doc = (id: string, html: string): ReaderDocument => ({
  id,
  category: "article",
  title: "Article",
  updated_at: "2026-10-01T00:00:00Z",
  html_content: html,
});
const job = (id: string, revision = "r1"): ContentJob => ({
  id,
  canonical: key(id),
  type: "readwise.source",
  revision,
});
const pictureKey = (id: string, address: string) =>
  `${key(id)}:content:${pictureResourceId(address)}`;

// A connection a run names lands only when the run ends.
function marfa(documents: ReaderDocument[], tier: "feed" | "library" = "feed") {
  const rows = new Map<string, Item>();
  const landed = new Map<string, string[]>();
  const named = new Map<string, string[]>();
  const held = new Set<string>();
  const agreed = { reader: held, export: held };
  const uploads: string[] = [];
  const writes: string[] = [];
  const conditions: string[] = [];
  const manifests = new Map<string, Resource[]>();
  const kept = new Map<string, unknown>();
  const states = {
    reader: kept,
    export: kept,
  };
  const fetch = vi.fn((address: string) => Promise.resolve(png(address)));
  let clock = 0;
  for (const one of documents)
    rows.set(key(one.id), {
      id: key(one.id),
      type: "readwise.source",
      source_id: key(one.id),
      tier,
      properties: { account: "sample", canonical_key: key(one.id) },
      state: "active",
    } as unknown as Item);
  const reader = {
    calls: 0,
    failures: 0,
    page: ({ id }: { id?: string }) => {
      reader.calls++;
      if (reader.failures > 0) {
        reader.failures--;
        return Promise.reject(new Error("Reader is unavailable"));
      }
      const row = documents.find((one) => one.id === id);
      return Promise.resolve({
        results: row ? [row] : [],
        count: row ? 1 : 0,
        nextPageCursor: null,
      });
    },
    document: (id: string) =>
      Promise.resolve(documents.find((one) => one.id === id)),
  };
  const checkpoint = (who: keyof typeof states) => ({
    get: (name: string) => structuredClone(states[who].get(name)),
    checkpoint: (name: string, value: unknown) => {
      states[who].set(name, structuredClone(value));
      return Promise.resolve({ committed: true as const });
    },
  });
  const context = (who: keyof typeof agreed) => ({
    signal: new AbortController().signal,
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      condition: vi.fn((key: string) => conditions.push(key)),
      unreached: vi.fn(),
    },
    written: () => ["title"],
    known: (_type: string, keys: readonly string[]) =>
      Promise.resolve(new Set(keys.filter((one) => agreed[who].has(one)))),
    inspect: (_type: string, by: { links: readonly string[] }) =>
      Promise.resolve({
        items: by.links.flatMap((one) => rows.get(one) ?? []),
        tombstones: [],
      }),
    linked: (
      _type: string,
      _connection: string,
      target: { type: string; id: string },
    ) =>
      Promise.resolve({
        rows: [...rows.values()].filter(
          (row) =>
            row.state === "active" &&
            landed.get(row.source_id ?? "")?.includes(target.id),
        ),
        waiting: [],
      }),
    held: (type: string) =>
      Promise.resolve({
        rows: [...rows.values()].filter((row) => row.type === type),
        waiting: [],
      }),
    forScope: () => ({
      state: checkpoint(who),
      async upsert(type: string, entries: readonly Entry[]) {
        for (const value of entries) {
          const prior = rows.get(value.source_id);
          // Marfa keeps one row for a key in each type, so a write under
          // another type than the row's own would make a second row.
          if (prior !== undefined && prior.type !== type)
            throw new Error(
              `a second row ${value.source_id} was made as ${type}, held as ${prior.type}`,
            );
          writes.push(value.source_id);
          let blob = prior?.properties["blob_ref"];
          if (value.file && value.file.key !== prior?.properties["file_key"]) {
            const loaded = await value.file.load(new AbortController().signal);
            const bytes = new Uint8Array(
              await new Response(loaded.bytes).arrayBuffer(),
            );
            uploads.push(value.source_id);
            blob = `sha256:${digest(bytes)}`;
            if (value.source_id.endsWith(":content:manifest"))
              manifests.set(
                value.source_id,
                (
                  JSON.parse(new TextDecoder().decode(bytes)) as {
                    resources: Resource[];
                  }
                ).resources,
              );
          }
          agreed[who].add(value.source_id);
          const target = value.connections?.["attached-to"]?.map(
            (one) => one.id,
          );
          if (target) named.set(value.source_id, target);
          rows.set(value.source_id, {
            id: value.source_id,
            source_id: value.source_id,
            type,
            tier: prior?.tier ?? "feed",
            state: prior?.state ?? "active",
            properties: {
              ...value.properties,
              file_key: value.file?.key ?? prior?.properties["file_key"],
              blob_ref: blob,
            },
          } as unknown as Item);
        }
      },
    }),
  });
  const run = async (
    who: keyof typeof agreed,
    jobs: ContentJob[],
    options: {
      pictures?: true;
      limits?: ConstructorParameters<typeof PictureBudget>[1];
      land?: boolean;
    } = {},
  ) => {
    const ctx = context(who);
    const state = checkpoint(who);
    if (jobs.length) await enqueueContent(state, jobs);
    if (options.pictures && jobs.length)
      await admitPictures(state, jobs, ctx.log);
    await drainContent(ctx, reader, state, {
      now: () => clock,
      ...(options.pictures && {
        pictures: pictureListing(state),
      }),
    });
    if (options.pictures)
      await drainPictures(ctx, reader, state, {
        account: "sample",
        contentState: state,
        now: () => clock,
        fetch,
        budget: new PictureBudget(() => clock, options.limits),
      });
    if (options.land !== false)
      for (const [one, targets] of named) landed.set(one, targets);
    named.clear();
  };
  const picture = (id: string, address: string) =>
    manifests
      .get(`${key(id)}:content:manifest`)
      ?.find((one) => one.id === pictureResourceId(address));
  return {
    rows,
    uploads,
    writes,
    conditions,
    manifests,
    states,
    fetch,
    reader,
    run,
    picture,
    context,
    checkpoint,
    now: () => clock,
    tick: (ms: number) => (clock += ms),
  };
}

const a = "https://cdn.example.com/a.png?w=1&h=2";
const day = 24 * 60 * 60_000;
const thirdParty = doc(
  "one",
  '<p><img src="https://cdn.example.com/a.png?w=1&amp;h=2"></p>',
);

describe("Reader pictures on other websites", () => {
  it("plans, writes and lists them as before while the picture kind is off", async () => {
    const m = marfa([thirdParty]);
    await m.run("reader", [job("one")]);
    expect(m.manifests.get(`${key("one")}:content:manifest`)).toEqual([
      {
        id: "html",
        kind: "html",
        status: "kept",
        fileKey: `${key("one")}:content:html`,
      },
      {
        id: "original",
        kind: "original",
        status: "unavailable",
        reason: "not-provided",
      },
      {
        id: `image:${digest("https://cdn.example.com/a.png")}`,
        kind: "image",
        status: "deliberately-unkept",
        reason: "third-party",
      },
    ]);
    expect(m.uploads).toEqual([
      `${key("one")}:content:html`,
      `${key("one")}:content:manifest`,
    ]);
    expect(m.fetch).not.toHaveBeenCalled();
    expect(m.states.reader.has("pictures")).toBe(false);

    const witness = marfa([thirdParty]);
    await witness.run("reader", [job("one")], { pictures: true });
    expect(witness.fetch).toHaveBeenCalledWith(a, expect.anything());
  });

  it("saves a picture as a readwise.picture row attached to its document, and no file row", async () => {
    const m = marfa([thirdParty]);
    await m.run("reader", [job("one")], { pictures: true });
    const saved = [...m.rows.values()].filter(
      (row) => row.properties["resource_kind"] === "picture",
    );
    expect(saved.map((row) => row.type)).toEqual(["readwise.picture"]);
    expect(saved[0]?.source_id).toBe(pictureKey("one", a));
    await m.run("export", [job("one", "r2")]);
    expect(m.picture("one", a)).toMatchObject({
      kind: "picture",
      status: "kept",
    });
  });

  it.each([
    ["off", undefined],
    ["on", true as const],
  ])(
    "still counts a picture an earlier release saved as a readwise.file row, with the picture kind %s",
    async (_, pictures) => {
      const m = marfa([thirdParty]);
      await m.run("reader", [job("one")], { pictures: true });
      const row = m.rows.get(pictureKey("one", a));
      if (row === undefined) throw new Error("picture row missing");
      (row as { type: string }).type = "readwise.file";
      const before = m.fetch.mock.calls.length;
      await m.run("reader", [job("one", "r2")], pictures && { pictures });
      expect(m.fetch.mock.calls).toHaveLength(before);
      expect(m.picture("one", a)).toMatchObject({
        kind: "picture",
        status: "kept",
      });
      expect(m.rows.get(pictureKey("one", a))?.type).toBe("readwise.file");
    },
  );

  it("lists a picture Reader saved as kept when a run with Reader off writes the manifest", async () => {
    const m = marfa([thirdParty]);
    await m.run("reader", [job("one")], { pictures: true });
    await m.run("export", [job("one", "r2")]);
    expect(m.picture("one", a)).toMatchObject({
      kind: "picture",
      status: "kept",
    });
    expect(m.fetch).toHaveBeenCalledTimes(1);
  });

  it("leaves the manifest stable when runs with Reader on and off alternate, fetching nothing again", async () => {
    const html = [
      '<img src="https://cdn.example.com/a.png?w=1&amp;h=2">',
      '<img src="https://cdn.example.com/gone.png">',
      '<img src="https://cdn.example.com/busy.png">',
    ].join("");
    const m = marfa([doc("one", html)]);
    m.fetch.mockImplementation((address: string) =>
      Promise.resolve<Picture>(
        address.endsWith("gone.png")
          ? { ok: false, reason: "bad_status", status: 404 }
          : address.endsWith("busy.png")
            ? { ok: false, reason: "bad_status", status: 503 }
            : png(address),
      ),
    );
    for (let round = 0; round < 4; round++) {
      await m.run("reader", round === 0 ? [job("one")] : [], {
        pictures: true,
      });
      await m.run("export", [job("one")]);
    }
    const manifests = () =>
      m.uploads.filter((one) => one.endsWith(":manifest"));
    const settled = manifests().length;
    await m.run("reader", [job("one")], { pictures: true });
    await m.run("export", [job("one")]);
    expect(manifests()).toHaveLength(settled);
    expect(m.fetch.mock.calls.map(([address]) => address)).toEqual([
      a,
      "https://cdn.example.com/gone.png",
      "https://cdn.example.com/busy.png",
      "https://cdn.example.com/busy.png",
      "https://cdn.example.com/busy.png",
    ]);
    expect(m.picture("one", a)?.status).toBe("kept");
    expect(m.picture("one", "https://cdn.example.com/gone.png")).toMatchObject({
      status: "unavailable",
      reason: "bad_status",
      httpStatus: 404,
    });
    expect(m.picture("one", "https://cdn.example.com/busy.png")).toMatchObject({
      status: "unavailable",
      httpStatus: 503,
    });
    expect(
      m.rows.get(`${key("one")}:content:manifest`)?.properties,
    ).toMatchObject({
      reader_revision: "r1",
      preservation: "accounted",
    });
  });

  it("repairs a saved picture that lacks its link and lists it as kept only once it has one", async () => {
    const m = marfa([thirdParty]);
    await m.run("reader", [job("one")], { pictures: true, land: false });
    await m.run("reader", [], { pictures: true });
    expect(m.picture("one", a)?.status).not.toBe("kept");
    m.tick(day);
    await m.run("reader", [], { pictures: true });
    expect(m.picture("one", a)?.status).toBe("kept");
    expect(m.fetch).toHaveBeenCalledTimes(1);
  });

  it("starts the picture time limit at the first fetch, not with the run", async () => {
    const m = marfa([thirdParty]);
    const budget = new PictureBudget(m.now);
    m.tick(11 * 60_000);
    const state = m.checkpoint("reader");
    const ctx = m.context("reader");
    await enqueueContent(state, [job("one")]);
    await admitPictures(state, [job("one")], ctx.log);
    await drainContent(ctx, m.reader, state);
    await drainPictures(ctx, m.reader, state, {
      account: "sample",
      contentState: state,
      fetch: m.fetch,
      budget,
    });
    expect(m.fetch).toHaveBeenCalledTimes(1);
  });

  it("lets a new document be listed and preserved while a backfill waits past a run's limit", async () => {
    const old = ["b", "c", "d"].map((id) =>
      doc(
        id,
        `<img src="https://cdn.example.com/${id}1.png"><img src="https://cdn.example.com/${id}2.png">`,
      ),
    );
    const fresh = doc("e", '<img src="https://cdn.example.com/e.png">');
    const m = marfa([...old, fresh]);
    await m.run(
      "reader",
      old.map((one) => job(one.id)),
    );
    const limits = { pictures: 2, bytes: 1024, ms: 60_000 };
    await m.run("reader", [], { pictures: true, limits });
    expect(m.fetch).toHaveBeenCalledTimes(2);
    const calls = m.reader.calls;

    m.rows.set(key("e"), {
      ...m.rows.get(key("b")),
      id: key("e"),
      source_id: key("e"),
      properties: { account: "sample", canonical_key: key("e") },
    } as Item);
    await m.run("reader", [job("e")], { pictures: true, limits });
    expect(
      m.rows.get(`${key("e")}:content:manifest`)?.properties["preservation"],
    ).toBe("accounted");
    expect(contentQueue(m.checkpoint("reader"))).toEqual([]);
    expect(m.fetch).toHaveBeenCalledTimes(4);
    // Once the run's limit is reached, no document waiting for pictures is asked for.
    expect(m.reader.calls - calls).toBeLessThanOrEqual(3);
  });

  it("saves the pictures of a document in the feed as of one in the library", async () => {
    for (const tier of ["feed", "library"] as const) {
      const held = marfa([thirdParty], tier);
      await held.run("reader", [job("one")], { pictures: true });
      expect(held.fetch).toHaveBeenCalledTimes(1);
      expect(held.rows.get(pictureKey("one", a))).toBeDefined();
    }
  });

  it("takes each img address once and saves at most 50 pictures of a document", async () => {
    const html = [
      '<img src="https://p.test/a.png?x=1&amp;y=2"><img src="https://p.test/a.png?x=1&y=2">',
      '<img src="https://p.test/a.png?x=2"><img data-src="https://p.test/lazy.png">',
      '<img srcset="https://p.test/s.png 2x"><img src="/relative.png">',
      '<img src="data:image/png;base64,AA"><img src="http://p.test/plain.png">',
      '<img src="https://readwise-assets.s3.amazonaws.com/own.png">',
    ].join("");
    expect(pictureAddresses(html, "https://p.test/cover.png")).toEqual([
      "https://p.test/a.png?x=1&y=2",
      "https://p.test/a.png?x=2",
      "https://p.test/lazy.png",
      "http://p.test/plain.png",
      "https://p.test/cover.png",
    ]);
    const many = Array.from(
      { length: 51 },
      (_, at) => `<img src="https://p.test/${String(at)}.png">`,
    ).join("");
    const m = marfa([doc("one", many)]);
    await m.run("reader", [job("one")], { pictures: true });
    expect(m.fetch).toHaveBeenCalledTimes(50);
    expect(m.picture("one", "https://p.test/50.png")).toMatchObject({
      status: "deliberately-unkept",
      reason: "over-document-limit",
    });
  });

  it("hands an http address to the fetch as it is, and keeps what the fetch says of it", async () => {
    const plain = "http://p.test/plain.png";
    const ported = "http://p.test:8080/ported.png";
    const m = marfa([doc("one", `<img src="${plain}"><img src="${ported}">`)]);
    m.fetch.mockImplementation((address: string) =>
      Promise.resolve(
        address === ported
          ? ({ ok: false, reason: "not_https" } as const)
          : png(address),
      ),
    );
    await m.run("reader", [job("one")], { pictures: true });
    expect(m.fetch.mock.calls.map(([address]) => address)).toEqual([
      plain,
      ported,
    ]);
    expect(m.rows.get(pictureKey("one", plain))).toBeDefined();
    expect(m.rows.get(pictureKey("one", ported))).toBeUndefined();
    m.tick(day);
    await m.run("reader", [], { pictures: true });
    expect(m.picture("one", ported)).toMatchObject({
      status: "unavailable",
      reason: "not_https",
    });
  });

  it("tries a picture again when its http address has no https form yet, and gives up after the usual attempts", async () => {
    const plain = "http://p.test/plain.png";
    const m = marfa([doc("one", `<img src="${plain}">`)]);
    m.fetch.mockResolvedValue({ ok: false, reason: "https_unavailable" });
    await m.run("reader", [job("one")], { pictures: true });
    for (let round = 0; round < 4; round++) {
      m.tick(day);
      await m.run("reader", [], { pictures: true });
    }
    expect(m.fetch).toHaveBeenCalledTimes(3);
    expect(m.picture("one", plain)).toMatchObject({
      status: "unavailable",
      reason: "https_unavailable",
    });
  });

  it("backs off a document whose picture work fails and saves its pictures once it passes", async () => {
    const m = marfa([thirdParty]);
    await m.run("reader", [job("one")]);
    m.reader.failures = 3;
    await m.run("reader", [], { pictures: true });
    await m.run("reader", [], { pictures: true });
    expect(m.reader.failures).toBe(2);
    for (let run = 0; run < 3; run++) {
      m.tick(day);
      await m.run("reader", [], { pictures: true });
    }
    expect(m.reader.failures).toBe(0);
    m.tick(day);
    await m.run("reader", [], { pictures: true });
    expect(m.picture("one", a)?.status).toBe("kept");
  });

  it("repairs an unattached picture an earlier release saved as a readwise.file row under that type, making no second row", async () => {
    const m = marfa([thirdParty]);
    await m.run("reader", [job("one")], { pictures: true, land: false });
    const row = m.rows.get(pictureKey("one", a));
    if (row === undefined) throw new Error("picture row missing");
    (row as { type: string }).type = "readwise.file";
    const before = m.writes.length;
    m.tick(day);
    await m.run("reader", [], { pictures: true });
    expect(m.writes.slice(before)).toContain(pictureKey("one", a));
    expect(m.rows.get(pictureKey("one", a))?.type).toBe("readwise.file");
    m.tick(day);
    await m.run("reader", [], { pictures: true });
    expect(m.picture("one", a)?.status).toBe("kept");
  });

  it("stops repairing a picture whose link never lands, saying why", async () => {
    const m = marfa([thirdParty]);
    const repairs = () =>
      m.writes.filter((one) => one === pictureKey("one", a)).length;
    await m.run("reader", [job("one")], { pictures: true, land: false });
    for (let run = 0; run < 10; run++) {
      m.tick(day);
      await m.run("reader", [], { pictures: true, land: false });
    }
    expect(repairs()).toBe(1 + 5);
    expect(m.conditions).toContain(
      `readwise:pictures-repair:${digest(key("one"))}`,
    );
    expect(m.picture("one", a)?.status).toBe("deliberately-unkept");
    expect(m.checkpoint("reader").get("pictures")).toMatchObject({
      queue: [],
    });
  });

  it("clears unreadable picture progress while the picture kind is off", async () => {
    const m = marfa([thirdParty]);
    m.states.reader.set("pictures", { on: true, queue: "garbage" });
    await pausePictures(m.checkpoint("reader"));
    expect(m.states.reader.get("pictures")).toEqual({
      on: false,
      queue: [],
      refused: {},
    });
  });

  it("starts again from an empty queue when picture progress is unreadable, so the listing goes on", async () => {
    const m = marfa([thirdParty]);
    m.states.reader.set("pictures", "garbage");
    await m.run("reader", [job("one")], { pictures: true });
    expect(m.conditions).toContain("readwise:reader-pictures-invalid");
    await m.run("reader", [], { pictures: true });
    expect(m.picture("one", a)?.status).toBe("kept");
  });
});
