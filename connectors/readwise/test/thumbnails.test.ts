import type { Entry } from "@withmarfa/connector";
import {
  maxThumbnailRefusals,
  thumbnailFailureRetryMs,
  thumbnailKey,
  thumbnailRefusalKey,
  type ThumbnailRefusals,
} from "@withmarfa/connector/thumbnails";
import { describe, expect, it } from "vitest";
import {
  carrying,
  makeThumbnails,
  maxThumbnailsPerRun,
  thumbnailRows,
  withThumbnail,
} from "../src/thumbnails.js";
import { thumbnailFrom } from "../../../kit/test/picture-fixtures.js";
import { sourceType } from "../src/types.js";
import { fixture, readerOn } from "./support.js";

type Make = NonNullable<Parameters<typeof makeThumbnails>[1]["make"]>;
type Held = Parameters<typeof thumbnailRows>[0];

const uri = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64")}`;

const cover = "https://127.0.0.1:9/cover.jpg";
const from: Record<string, string> = Object.fromEntries(
  await Promise.all(
    [
      "https://a.test/1.jpg",
      "https://a.test/2.jpg",
      "https://a.test/kept.jpg",
      "https://a.test/a.jpg",
      cover,
    ].map(async (address): Promise<[string, string]> => [
      address,
      await thumbnailFrom(address),
    ]),
  ),
);

function row(
  id: string,
  properties: Record<string, unknown>,
  state = "active",
): Held[number] {
  return {
    id: `row-${id}`,
    source_id: `primary:source:${id}`,
    state,
    properties,
  } as unknown as Held[number];
}

function pass(rows: Held, make: Make) {
  const derived: { keys: readonly string[]; values: unknown }[] = [];
  const context = {
    derive: (_type: string, keys: readonly string[], values: unknown) => {
      derived.push({ keys, values });
      return Promise.resolve();
    },
    signal: new AbortController().signal,
  };
  const sources = thumbnailRows(rows);
  return { context, derived, make, sources };
}

describe("the thumbnail pass", () => {
  it("makes one for each active source with an image and none, from public hosts only", async () => {
    const asked: { address: string; hosts: number }[] = [];
    const make: Make = (address, options) => {
      asked.push({
        address,
        hosts: [...(options?.picture?.privateHosts ?? [])].length,
      });
      return Promise.resolve({
        ok: true,
        changed: true as const,
        key: "k",
        url: address,
        uri,
        mime_type: "image/jpeg",
        byte_length: 3,
        width: 4,
        height: 3,
      });
    };
    const { context, derived, sources } = pass(
      [
        row("1", { image_url: "https://a.test/1.jpg" }),
        row("2", {
          image_url: "https://a.test/2.jpg",
          thumbnail: from["https://a.test/2.jpg"],
        }),
        row("3", {}),
        row("4", { image_url: "https://a.test/4.jpg" }, "trashed"),
        row("5", { image_url: "https://a.test/5.jpg" }, "archived"),
      ],
      make,
    );
    const done = await makeThumbnails(context, {
      type: sourceType.id,
      rows: sources,
      refusals: {},
      make,
    });
    expect(done).toEqual({
      made: 1,
      refused: 0,
      left: 0,
      refusals: {},
      cursor: "primary:source:1",
    });
    expect(asked).toEqual([{ address: "https://a.test/1.jpg", hosts: 0 }]);
    expect(derived).toEqual([
      { keys: ["primary:source:1"], values: { thumbnail: uri } },
    ]);
  });

  it("remembers a refusal that recurs until the address changes, and a failure that may pass for a short while", async () => {
    const reasons: Record<string, unknown> = {
      "https://a.test/svg": { ok: false, reason: "svg" },
      "https://a.test/gone": { ok: false, reason: "bad_status", status: 404 },
      "https://a.test/busy": { ok: false, reason: "bad_status", status: 503 },
      "https://a.test/drop": { ok: false, reason: "fetch_failed" },
      "https://a.test/other": { ok: false, reason: "svg" },
    };
    const asked: string[] = [];
    const make: Make = (address) => {
      asked.push(address);
      return Promise.resolve(reasons[address] as never);
    };
    const rows = [
      row("1", { image_url: "https://a.test/svg" }),
      row("2", { image_url: "https://a.test/gone" }),
      row("3", { image_url: "https://a.test/busy" }),
      row("4", { image_url: "https://a.test/drop" }),
    ];
    const first = pass(rows, make);
    const clock = Date.parse("2026-12-01T10:00:00Z");
    const done = await makeThumbnails(first.context, {
      type: sourceType.id,
      rows: first.sources,
      refusals: {},
      make,
      now: () => clock,
    });
    expect(done.made).toBe(0);
    expect(done.refused).toBe(2);
    expect(Object.keys(done.refusals).sort()).toEqual([
      "primary:source:1",
      "primary:source:2",
      "primary:source:3",
      "primary:source:4",
    ]);
    // A host's answer about the picture is kept for a week, a failure that may
    // pass for half an hour, a refusal of the picture itself until the
    // address changes.
    expect(done.refusals["primary:source:1"]?.key).toBe(
      thumbnailRefusalKey("https://a.test/svg"),
    );
    expect(done.refusals["primary:source:1"]).not.toHaveProperty("until");
    expect(done.refusals["primary:source:2"]?.until).toBeTypeOf("string");
    expect(done.refusals["primary:source:3"]?.until).toBe(
      new Date(clock + thumbnailFailureRetryMs).toISOString(),
    );
    expect(first.derived).toEqual([]);

    // The next run asks again for none of them.
    asked.length = 0;
    const second = pass(rows, make);
    const next = await makeThumbnails(second.context, {
      type: sourceType.id,
      rows: second.sources,
      refusals: done.refusals,
      make,
      now: () => clock + 60_000,
    });
    expect(asked).toEqual([]);
    expect(next.refused).toBe(4);

    // After the wait it asks again only for those that may pass.
    const third = pass(rows, make);
    await makeThumbnails(third.context, {
      type: sourceType.id,
      rows: third.sources,
      refusals: done.refusals,
      make,
      now: () => clock + thumbnailFailureRetryMs + 1,
    });
    expect(asked.sort()).toEqual([
      "https://a.test/busy",
      "https://a.test/drop",
    ]);

    asked.length = 0;
    const other = pass(
      [row("1", { image_url: "https://a.test/other" }), ...rows.slice(1)],
      make,
    );
    await makeThumbnails(other.context, {
      type: sourceType.id,
      rows: other.sources,
      refusals: done.refusals,
      make,
      now: () => clock + 60_000,
    });
    expect(asked).toContain("https://a.test/other");
  });

  it("does not let sources that keep failing hold back the rest", async () => {
    const failing = maxThumbnailsPerRun;
    const make: Make = (address) =>
      Promise.resolve(
        address.includes("/bad")
          ? { ok: false as const, reason: "fetch_failed" as const }
          : {
              ok: true as const,
              changed: true as const,
              key: "k",
              url: address,
              uri,
              mime_type: "image/jpeg",
              byte_length: 3,
              width: 4,
              height: 3,
            },
      );
    const rows = [
      ...Array.from({ length: failing }, (_, n) =>
        row(`bad${String(n)}`, {
          image_url: `https://a.test/bad${String(n)}.jpg`,
        }),
      ),
      row("good", { image_url: "https://a.test/good.jpg" }),
    ];
    const clock = Date.parse("2026-12-01T10:00:00Z");
    const first = pass(rows, make);
    const done = await makeThumbnails(first.context, {
      type: sourceType.id,
      rows: first.sources,
      refusals: {},
      make,
      now: () => clock,
    });
    expect(done.made).toBe(0);
    expect(done.left).toBe(1);
    const second = pass(rows, make);
    const next = await makeThumbnails(second.context, {
      type: sourceType.id,
      rows: second.sources,
      refusals: done.refusals,
      make,
      now: () => clock + 60_000,
    });
    expect(next.made).toBe(1);
    expect(second.derived).toEqual([
      { keys: ["primary:source:good"], values: { thumbnail: uri } },
    ]);
  });

  it("keeps the refusals within a cap, however many sources are refused", async () => {
    const make: Make = () =>
      Promise.resolve({ ok: false as const, reason: "svg" as const });
    const rows = Array.from({ length: maxThumbnailRefusals + 30 }, (_, n) =>
      row(String(n), { image_url: `https://a.test/${String(n)}.svg` }),
    );
    let clock = Date.parse("2026-12-01T10:00:00Z");
    let refusals = {};
    for (let start = 0; start < rows.length; start += maxThumbnailsPerRun) {
      clock += 1000;
      const run = pass(rows, make);
      const done = await makeThumbnails(run.context, {
        type: sourceType.id,
        rows: run.sources,
        refusals,
        make,
        now: () => clock,
      });
      refusals = done.refusals;
      expect(Object.keys(refusals).length).toBeLessThanOrEqual(
        maxThumbnailRefusals,
      );
    }
    expect(Object.keys(refusals)).toHaveLength(maxThumbnailRefusals);
  });

  it("drops the refusal of a source that has its thumbnail now, or is gone", async () => {
    const make: Make = () => Promise.reject(new Error("not asked"));
    const run = pass(
      [
        row("1", {
          image_url: "https://a.test/1.jpg",
          thumbnail: from["https://a.test/1.jpg"],
        }),
      ],
      make,
    );
    const done = await makeThumbnails(run.context, {
      type: sourceType.id,
      rows: run.sources,
      refusals: {
        "primary:source:1": {
          key: thumbnailRefusalKey("https://a.test/1.jpg"),
        },
        "primary:source:gone": {
          key: thumbnailRefusalKey("https://a.test/g.jpg"),
        },
      },
      make,
    });
    expect(done.refusals).toEqual({});
  });

  it("makes at most a set number in a run, and counts the rest", async () => {
    const make: Make = () =>
      Promise.resolve({
        ok: true,
        changed: true as const,
        key: "k",
        url: "https://a.test/x.jpg",
        uri,
        mime_type: "image/jpeg",
        byte_length: 3,
        width: 4,
        height: 3,
      });
    const rows = Array.from({ length: maxThumbnailsPerRun + 4 }, (_, n) =>
      row(String(n), { image_url: `https://a.test/${String(n)}.jpg` }),
    );
    const { context, derived, sources } = pass(rows, make);
    const done = await makeThumbnails(context, {
      type: sourceType.id,
      rows: sources,
      refusals: {},
      make,
    });
    expect(done.made).toBe(maxThumbnailsPerRun);
    expect(done.left).toBe(4);
    expect(derived).toHaveLength(maxThumbnailsPerRun);
  });
});

describe("carrying a thumbnail in a write of the source", () => {
  const rows = [
    row("1", {
      image_url: "https://a.test/1.jpg",
      thumbnail: from["https://a.test/1.jpg"],
    }),
    row("2", {
      image_url: "https://a.test/2.jpg",
      thumbnail: from["https://a.test/2.jpg"],
      canonical_key: "primary:reader-document:doc",
    }),
    row("3", { image_url: "https://a.test/3.jpg" }),
  ];
  const write = (
    kept: ReturnType<typeof thumbnailRows>,
    sourceId: string,
    properties: Record<string, unknown>,
  ): Record<string, unknown> =>
    withThumbnail({ source_id: sourceId, properties }, kept).properties;
  it("carries it only while the image is the address it was made from", () => {
    const kept = thumbnailRows(rows);
    expect(
      write(kept, "primary:source:1", { image_url: "https://a.test/1.jpg" })[
        "thumbnail"
      ],
    ).toBe(from["https://a.test/1.jpg"]);
    expect(
      write(kept, "primary:source:1", { image_url: "https://a.test/new.jpg" }),
    ).not.toHaveProperty("thumbnail");
    expect(write(kept, "primary:source:1", {})).not.toHaveProperty("thumbnail");
    expect(
      write(kept, "primary:source:3", { image_url: "https://a.test/3.jpg" }),
    ).not.toHaveProperty("thumbnail");
  });
  it("finds the row by its canonical key too", () => {
    const kept = thumbnailRows(rows);
    expect(
      write(kept, "primary:reader-document:other", {
        canonical_key: "primary:reader-document:doc",
        image_url: "https://a.test/2.jpg",
      })["thumbnail"],
    ).toBe(from["https://a.test/2.jpg"]);
  });
});

describe("the rows a run keeps true for the thumbnail pass", () => {
  const make: Make = (address) =>
    Promise.resolve({
      ok: true,
      changed: true as const,
      key: "k",
      url: address,
      uri,
      mime_type: "image/jpeg",
      byte_length: 3,
      width: 4,
      height: 3,
    });
  interface Scope {
    upsert(type: string, entries: readonly Entry[]): Promise<void>;
    archive(type: string, keys: readonly string[]): Promise<void>;
  }
  const scoped = () => {
    const written: Entry[] = [];
    const scope: Scope = {
      upsert: (_type, entries) => {
        written.push(...entries);
        return Promise.resolve();
      },
      archive: () => Promise.resolve(),
    };
    const context: { forScope: (name: string) => Scope } = {
      forScope: () => scope,
    };
    return { written, context };
  };

  it("makes the thumbnail of a source the run wrote, with no second read of the rows", async () => {
    const { context, written } = scoped();
    const rows = thumbnailRows([]);
    await carrying(context, sourceType.id, rows)
      .forScope("export")
      .upsert("readwise.source", [
        {
          source_id: "primary:source:new",
          properties: {
            canonical_key: "primary:source:new",
            image_url: "https://a.test/new.jpg",
          },
          changed_at: "2026-12-01T10:00:00Z",
        },
      ]);
    expect(written).toHaveLength(1);
    const run = pass([], make);
    const done = await makeThumbnails(run.context, {
      type: sourceType.id,
      rows,
      refusals: {},
      make,
    });
    expect(done.made).toBe(1);
    expect(run.derived).toEqual([
      { keys: ["primary:source:new"], values: { thumbnail: uri } },
    ]);
  });

  it("leaves a source the run archived, and one it gave a new image, with the thumbnail it should have", async () => {
    const held = [
      row("old", { image_url: "https://a.test/old.jpg" }),
      row("kept", {
        image_url: "https://a.test/kept.jpg",
        thumbnail: from["https://a.test/kept.jpg"],
      }),
      row("changed", {
        image_url: "https://a.test/a.jpg",
        thumbnail: from["https://a.test/a.jpg"],
      }),
    ];
    const { context } = scoped();
    const rows = thumbnailRows(held);
    const scope = carrying(context, sourceType.id, rows).forScope("export");
    await scope.archive("readwise.source", ["primary:source:old"]);
    await scope.upsert("readwise.source", [
      {
        source_id: "primary:source:changed",
        properties: { image_url: "https://a.test/b.jpg" },
        changed_at: "2026-12-01T10:00:00Z",
      },
      {
        source_id: "primary:source:kept",
        properties: { image_url: "https://a.test/kept.jpg" },
        changed_at: "2026-12-01T10:00:00Z",
      },
    ]);
    const run = pass([], make);
    const done = await makeThumbnails(run.context, {
      type: sourceType.id,
      rows,
      refusals: {},
      make,
    });
    expect(done.made).toBe(1);
    expect(run.derived).toEqual([
      { keys: ["primary:source:changed"], values: { thumbnail: uri } },
    ]);
  });
});

describe("a run with thumbnails", () => {
  const warnings = (marfa: Awaited<ReturnType<typeof fixture>>["marfa"]) =>
    Object.keys(marfa.problems.get("readwise") ?? {}).filter((key) =>
      key.startsWith("thumbnail"),
    );

  async function seeded() {
    const made = await fixture();
    const [book] = made.vendor.sources;
    if (book === undefined) throw new Error("fixture source missing");
    book.cover_image_url = cover;
    await made.once();
    const source = made.marfa.row("primary:source:1");
    expect(source.properties["image_url"]).toBe(cover);
    source.properties["thumbnail"] = from[cover];
    return { ...made, book };
  }

  it("leaves a source whose picture cannot be reached with no thumbnail and no condition", async () => {
    const { marfa, vendor, once } = await fixture();
    const [book] = vendor.sources;
    if (book === undefined) throw new Error("fixture source missing");
    book.cover_image_url = cover;
    await once();
    await once();
    const source = marfa.row("primary:source:1");
    expect(source.properties["image_url"]).toBe(cover);
    expect(source.properties).not.toHaveProperty("thumbnail");
    expect(source.properties["title"]).toBe("Export title");
    expect(Object.keys(marfa.problems.get("readwise") ?? {})).toEqual([]);
  });

  it("reads the sources once in a run", async () => {
    const { marfa, vendor, once } = await fixture();
    const [book] = vendor.sources;
    if (book === undefined) throw new Error("fixture source missing");
    await once();
    book.cover_image_url = cover;
    marfa.requests.length = 0;
    await once();
    const reads = marfa
      .requestsTo("GET", "/items")
      .filter(
        (request) =>
          request.query.get("type") === "readwise.source" &&
          request.query.get("state") === "any",
      );
    expect(reads).toHaveLength(1);
  });

  it("keeps the thumbnail through a rewrite of the source while the image stays", async () => {
    const { marfa, book, once } = await seeded();
    book.title = "Renamed";
    await once();
    const source = marfa.row("primary:source:1");
    expect(source.properties["title"]).toBe("Renamed");
    expect(source.properties["thumbnail"]).toBe(from[cover]);
    await once();
    expect(marfa.row("primary:source:1").properties["thumbnail"]).toBe(
      from[cover],
    );
    expect(warnings(marfa)).toEqual([]);
  });

  it("clears it, once, when the cover becomes one of Readwise's stock pictures", async () => {
    const { marfa, book, once } = await seeded();
    const stock =
      "https://d34adp677peecb.cloudfront.net/static/images/article0.00998d930354.png";
    book.cover_image_url = stock;
    await once();
    const source = marfa.row("primary:source:1");
    expect(source.properties).not.toHaveProperty("image_url");
    expect(source.properties).not.toHaveProperty("thumbnail");
    expect(source.properties["cover_image_url"]).toBe(stock);
    const version = source.version;
    await once();
    expect(marfa.row("primary:source:1").version).toBe(version);
    expect(warnings(marfa)).toEqual([]);
  });

  it("clears a stock cover saved before the rule when the source is read again, and then leaves the row alone", async () => {
    const { marfa, vendor, once, restart } = await fixture();
    const [book] = vendor.sources;
    if (book === undefined) throw new Error("fixture source missing");
    const stock =
      "https://d34adp677peecb.cloudfront.net/static/images/article0.00998d930354.png";
    book.cover_image_url = stock;
    await once();
    const held = marfa.row("primary:source:1");
    expect(held.properties).not.toHaveProperty("image_url");

    // The row an earlier release left: its stock picture as image and thumbnail, both agreed with Readwise.
    held.properties["image_url"] = stock;
    held.properties["thumbnail"] = from[cover];
    const agreed = marfa.agreements.get(held.id)?.record as Record<
      "vendor" | "marfa",
      Record<string, string>
    >;
    for (const side of [agreed.vendor, agreed.marfa])
      side["image_url"] = side["cover_image_url"] ?? "";
    restart();

    await once();

    const source = marfa.row("primary:source:1");
    expect(source.properties).not.toHaveProperty("image_url");
    expect(source.properties).not.toHaveProperty("thumbnail");
    expect(source.properties["cover_image_url"]).toBe(stock);
    const version = source.version;
    await once();
    expect(marfa.row("primary:source:1").version).toBe(version);
    expect(warnings(marfa)).toEqual([]);
  });

  it("clears it when the image changes, and when the image goes", async () => {
    const { marfa, book, once } = await seeded();
    book.cover_image_url = "https://127.0.0.1:9/other.jpg";
    await once();
    expect(marfa.row("primary:source:1").properties["thumbnail"]).toBe(
      undefined,
    );
    expect(warnings(marfa)).toEqual([]);
    marfa.row("primary:source:1").properties["thumbnail"] = from[cover];
    delete book.cover_image_url;
    await once();
    expect(marfa.row("primary:source:1").properties["thumbnail"]).toBe(
      undefined,
    );
  });

  it("keeps it for a row Reader manages, through Reader's rewrite and a change made in Marfa", async () => {
    const { marfa, vendor, once } = await seeded();
    const document = vendor.documents.get("doc-1");
    if (document === undefined) throw new Error("fixture document missing");
    document.image_url = cover;
    await once(readerOn);
    await once(readerOn);
    const source = marfa.row("primary:source:1");
    expect(source.properties["reader_id"]).toBe("doc-1");
    expect(source.properties["image_url"]).toBe(cover);
    expect(source.properties["thumbnail"]).toBe(from[cover]);
    document.title = "Reader renamed";
    await once(readerOn);
    expect(marfa.row("primary:source:1").properties["thumbnail"]).toBe(
      from[cover],
    );
    marfa.edit(source.id, { title: "Marfa title" });
    await once(readerOn);
    expect(vendor.writes.map((write) => write.method)).toContain("PATCH");
    expect(marfa.row("primary:source:1").properties["title"]).toBe(
      "Marfa title",
    );
    expect(marfa.row("primary:source:1").properties["thumbnail"]).toBe(
      from[cover],
    );
  });
});

describe("the turns of the thumbnail pass", () => {
  it("reach a source whose picture can be made behind more refused ones than the record keeps, run after run", async () => {
    const good = "https://a.test/good.jpg";
    const refused = maxThumbnailRefusals + 200;
    const make: Make = (address) =>
      Promise.resolve(
        address === good
          ? {
              ok: true,
              changed: true as const,
              key: thumbnailKey(address),
              url: address,
              uri,
              mime_type: "image/jpeg",
              byte_length: 4,
              width: 4,
              height: 3,
            }
          : { ok: false, reason: "svg" },
      );
    const held: Held = [
      ...Array.from({ length: refused }, (_, n) =>
        row(String(n), { image_url: `https://a.test/${String(n)}.svg` }),
      ),
      row("good", { image_url: good }),
    ];
    const { context, derived, sources } = pass(held, make);
    let state: { refusals: ThumbnailRefusals; cursor?: string } = {
      refusals: {},
    };
    let clock = Date.parse("2026-12-01T00:00:00Z");
    const runs = Math.ceil((refused + 1) / maxThumbnailsPerRun) + 2;
    let made = 0;
    for (let run = 0; run < runs && made === 0; run += 1) {
      clock += 60_000;
      const now = clock;
      const done = await makeThumbnails(context, {
        type: sourceType.id,
        rows: sources,
        refusals: state.refusals,
        cursor: state.cursor,
        now: () => now,
        make,
      });
      made += done.made;
      state = {
        refusals: done.refusals,
        ...(done.cursor !== undefined && { cursor: done.cursor }),
      };
      expect(Object.keys(done.refusals).length).toBeLessThanOrEqual(
        maxThumbnailRefusals,
      );
    }
    expect(derived).toEqual([
      { keys: ["primary:source:good"], values: { thumbnail: uri } },
    ]);
  }, 60_000);
});

describe("a thumbnail and the picture it was made from", () => {
  const old = "https://a.test/old.jpg";
  const now = "https://a.test/now.jpg";

  it("is written only to a source that still holds the address it was made from", async () => {
    const asked: unknown[] = [];
    const context = {
      derive: (
        _type: string,
        _keys: readonly string[],
        _values: unknown,
        options?: unknown,
      ) => {
        asked.push(options);
        return Promise.resolve();
      },
      signal: new AbortController().signal,
    };
    const made = await thumbnailFrom(now);
    const make: Make = (address) =>
      Promise.resolve({
        ok: true,
        changed: true as const,
        key: thumbnailKey(address),
        url: address,
        uri: made,
        mime_type: "image/jpeg",
        byte_length: 3,
        width: 4,
        height: 3,
      });
    const sources = thumbnailRows([row("1", { image_url: now })]);
    await makeThumbnails(context, {
      type: sourceType.id,
      rows: sources,
      refusals: {},
      make,
    });
    expect(asked).toEqual([{ when: { image_url: now } }]);
  });

  it("is made again, and not carried, once the source's image is not the one it was made from", async () => {
    const stale = await thumbnailFrom(old);
    const made = await thumbnailFrom(now);
    const asked: string[] = [];
    const make: Make = (address) => {
      asked.push(address);
      return Promise.resolve({
        ok: true,
        changed: true as const,
        key: thumbnailKey(address),
        url: address,
        uri: made,
        mime_type: "image/jpeg",
        byte_length: 3,
        width: 4,
        height: 3,
      });
    };
    const { context, sources } = pass(
      [row("1", { image_url: now, thumbnail: stale })],
      make,
    );
    const entry = {
      source_id: "primary:source:1",
      properties: { image_url: now },
    };
    expect(withThumbnail(entry, sources)).toBe(entry);
    const done = await makeThumbnails(context, {
      type: sourceType.id,
      rows: sources,
      refusals: {},
      make,
    });
    expect(done.made).toBe(1);
    expect(asked).toEqual([now]);
  });
});
