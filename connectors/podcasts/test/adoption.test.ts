import type { Entry, Item } from "@withmarfa/connector";
import { describe, expect, it } from "vitest";
import { adoptions, carryFollowers } from "../src/adoption.js";

const row = (
  source_id: string,
  title: string,
  published_at: string | undefined,
) => ({ source_id, title, published_at });

describe("adopting an episode whose key changed", () => {
  const listedAs = (
    prefix: string,
    titles: readonly string[],
    first = Date.parse("2026-03-01T09:00:00.000Z"),
  ) =>
    titles.map((title, at) =>
      row(
        `s:${prefix}-${String(at)}`,
        title,
        new Date(first + at * 86_400_000).toISOString(),
      ),
    );

  it("adopts each row of the show whose key the feed no longer gives, by title and a date within a day, once three agree", () => {
    const held = listedAs("old", ["The pilot", "Second", "Third", "Fourth"]);
    const listed = listedAs("new", [
      "The <b>Pilot</b>",
      "second ",
      "THIRD",
      "Fourth",
    ]).map((one, at) =>
      at === 3 ? { ...one, published_at: "2026-03-04T20:00:00.000Z" } : one,
    );
    expect([...adoptions(listed, { listed, held })]).toEqual([
      ["s:new-0", "s:old-0"],
      ["s:new-1", "s:old-1"],
      ["s:new-2", "s:old-2"],
      ["s:new-3", "s:old-3"],
    ]);
  });

  it("takes one newcomer that matches one missing row for a new episode", () => {
    const held = listedAs("old", ["One", "Two", "Three"]);
    const listed = [
      ...held.slice(0, 2),
      row("s:new", "Three", held[2]?.published_at),
    ];
    expect(
      adoptions([listed[2] ?? row("", "", "")], { listed, held }).size,
    ).toBe(0);
  });

  it("takes one newcomer that matches one missing row once the show is known to have changed its keys", () => {
    const held = listedAs("old", ["One", "Two", "Three"]);
    const listed = [
      ...held.slice(0, 2),
      row("s:new", "Three", held[2]?.published_at),
    ];
    expect([
      ...adoptions([listed[2] ?? row("", "", "")], { listed, held }, true),
    ]).toEqual([["s:new", "s:old-2"]]);
  });

  it("adopts nothing when two rows could be the one, two entries claim one row, or a date is missing or two days off", () => {
    const held = listedAs("old", ["Pilot", "Pilot", "Second", "Third"]);
    const listed = listedAs("new", ["Pilot", "Second", "Third"]);
    expect(adoptions(listed, { listed, held }).has("s:new-0")).toBe(false);
    const twice = listedAs("new", ["Pilot", "Pilot", "Second", "Third"]);
    expect(
      adoptions(twice, {
        listed: twice,
        held: listedAs("old", ["Pilot", "Elsewhere", "Second", "Third"]),
      }).has("s:new-0"),
    ).toBe(false);
    const undated = listed.map((one) => ({ ...one, published_at: undefined }));
    expect(adoptions(undated, { listed: undated, held }).size).toBe(0);
    const later = listedAs(
      "new",
      ["Pilot", "Second", "Third"],
      Date.parse("2026-03-03T09:00:01.000Z"),
    );
    expect(
      adoptions(later, {
        listed: later,
        held: listedAs("old", ["Pilot", "Second", "Third"]),
      }).size,
    ).toBe(0);
  });

  it("adopts nothing in a short window of an hourly show whose titles come back every day", () => {
    // The shape of AP News's hourly newscast: 18 a day, each hour's title the same every day.
    const hours = Array.from({ length: 18 }, (_, at) => 5 + at);
    const timeline = Array.from({ length: 10 * 18 }, (_, at) => {
      const day = Math.floor(at / 18);
      const hour = hours[at % 18] ?? 0;
      return {
        key: `ep-${String(at)}`,
        title: `AP NewsCast ${String(hour)}:00`,
        at:
          Date.parse("2026-12-01T00:00:00.000Z") +
          day * 86_400_000 +
          hour * 3_600_000 +
          (at % 7) * 60_000,
      };
    });
    const dated = (episodes: typeof timeline) =>
      episodes.map((one) =>
        row(`s:${one.key}`, one.title, new Date(one.at).toISOString()),
      );
    let adopted = 0;
    for (let window = 3; window <= 59; window += 1) {
      for (let shift = 1; shift <= 119; shift += 1) {
        const end = timeline.length;
        const before = end - shift;
        if (before - window < 0) continue;
        const listed = dated(timeline.slice(end - window, end));
        for (const firstRead of [10, window]) {
          const held = dated(
            timeline.slice(
              Math.max(0, before - Math.min(firstRead, window)),
              before,
            ),
          );
          const ids = new Set(held.map((one) => one.source_id));
          const newcomers = listed.filter((one) => !ids.has(one.source_id));
          adopted += adoptions(newcomers, { listed, held }).size;
        }
      }
    }
    expect(adopted).toBe(0);
  });
});

describe("carrying an adopted episode's followers", () => {
  it("moves each follower to the new episode's key, leaves one a person removed, and says which", async () => {
    const upserts: { type: string; entries: readonly Entry[] }[] = [];
    const items: Record<string, Item> = {
      "s:old-1#stub": {
        id: "i1",
        type: "podcast.stub",
        source: "podcasts",
        source_id: "s:old-1#stub",
        state: "active",
        properties: { title: "Kept" },
      } as unknown as Item,
      "s:old-2#stub": {
        id: "i2",
        type: "podcast.stub",
        source: "podcasts",
        source_id: "s:old-2#stub",
        state: "trashed",
        properties: { title: "Binned" },
      } as unknown as Item,
    };
    const context = {
      inspect: (
        _type: string,
        by: { links: readonly string[] } | { source_ids: readonly string[] },
      ) => {
        const ids = "source_ids" in by ? by.source_ids : [];
        return Promise.resolve({
          items: ids.flatMap((id) => items[id] ?? []),
          tombstones: ids
            .filter((id) => id === "s:old-3#stub")
            .map((key) => ({ key }) as never),
        });
      },
      upsert: (type: string, entries: readonly Entry[]) => {
        upserts.push({ type, entries });
        return Promise.resolve();
      },
    };
    const removed = await carryFollowers(
      context,
      new Map([
        ["s:new-1", "s:old-1"],
        ["s:new-2", "s:old-2"],
        ["s:new-3", "s:old-3"],
        ["s:new-4", "s:old-4"],
      ]),
      [
        {
          type: "podcast.stub",
          suffix: "#stub",
          entry: (episode, held, properties) => ({
            source_id: `${episode}#stub`,
            properties: {
              title: held.properties["title"],
              at: properties?.["at"],
            },
          }),
        },
      ],
      (id) => ({ at: `${id} now` }),
    );
    expect(upserts).toEqual([
      {
        type: "podcast.stub",
        entries: [
          {
            source_id: "s:new-1#stub",
            properties: { title: "Kept", at: "s:new-1 now" },
            movedFrom: "s:old-1#stub",
          },
        ],
      },
    ]);
    expect([...removed]).toEqual(["s:new-2#stub", "s:new-3#stub"]);
  });

  it("asks nothing when no episode was adopted or no kind follows one", async () => {
    let asked = 0;
    const context = {
      inspect: () => {
        asked += 1;
        return Promise.resolve({ items: [], tombstones: [] });
      },
      upsert: () => Promise.resolve(),
    };
    await carryFollowers(
      context,
      new Map(),
      [
        {
          type: "podcast.stub",
          suffix: "#stub",
          entry: () => ({ source_id: "x", properties: {} }),
        },
      ],
      () => undefined,
    );
    await carryFollowers(context, new Map([["a", "b"]]), [], () => undefined);
    expect(asked).toBe(0);
  });
});
