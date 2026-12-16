import type { Entry, Item } from "@withmarfa/connector";
import { describe, expect, it } from "vitest";
import { adoptions, carryFollowers, ownerOf } from "../src/adoption.js";

const row = (
  source_id: string,
  title: string,
  published_at: string | undefined,
) => ({ source_id, title, published_at });

describe("adopting an episode whose key changed", () => {
  it("names the one row of the same show with the same title and a date within a day, whose key the feed no longer holds", () => {
    const adopted = adoptions(
      [
        {
          source_id: "s:new-1",
          title: "The <b>Pilot</b>",
          published_at: "2026-03-02T05:00:00.000Z",
        },
        {
          source_id: "s:new-2",
          title: "Fresh",
          published_at: "2026-03-09T05:00:00.000Z",
        },
      ],
      [
        row("s:old-1", "the  pilot", "2026-03-01T09:00:00.000Z"),
        row("s:old-2", "Second", "2026-03-08T05:00:00.000Z"),
      ],
    );
    expect([...adopted]).toEqual([["s:new-1", "s:old-1"]]);
  });

  it("adopts nothing when two rows could be the one, or two entries claim one row, or a date is missing or two days off", () => {
    const twoRows = adoptions(
      [
        {
          source_id: "s:new",
          title: "Pilot",
          published_at: "2026-03-02T00:00:00.000Z",
        },
      ],
      [
        row("s:a", "Pilot", "2026-03-02T00:00:00.000Z"),
        row("s:b", "Pilot", "2026-03-01T12:00:00.000Z"),
      ],
    );
    expect(twoRows.size).toBe(0);
    const twoEntries = adoptions(
      [
        {
          source_id: "s:x",
          title: "Pilot",
          published_at: "2026-03-02T00:00:00.000Z",
        },
        {
          source_id: "s:y",
          title: "Pilot",
          published_at: "2026-03-02T01:00:00.000Z",
        },
      ],
      [row("s:a", "Pilot", "2026-03-02T00:00:00.000Z")],
    );
    expect(twoEntries.size).toBe(0);
    expect(
      adoptions(
        [{ source_id: "s:x", title: "Pilot", published_at: undefined }],
        [row("s:a", "Pilot", "2026-03-02T00:00:00.000Z")],
      ).size,
    ).toBe(0);
    expect(
      adoptions(
        [
          {
            source_id: "s:x",
            title: "Pilot",
            published_at: "2026-03-04T00:00:01.000Z",
          },
        ],
        [row("s:a", "Pilot", "2026-03-02T00:00:00.000Z")],
      ).size,
    ).toBe(0);
  });

  it("finds the show of an episode row by the longest show id its key starts with", () => {
    const shows = ["urn:a", "urn:a:b", "c"];
    expect(ownerOf("urn:a:b:guid-1", shows)).toBe("urn:a:b");
    expect(ownerOf("urn:a:guid-1", shows)).toBe("urn:a");
    expect(ownerOf("d:guid", shows)).toBeUndefined();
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
          entry: (episode, held) => ({
            source_id: `${episode}#stub`,
            properties: { title: held.properties["title"] },
          }),
        },
      ],
    );
    expect(upserts).toEqual([
      {
        type: "podcast.stub",
        entries: [
          {
            source_id: "s:new-1#stub",
            properties: { title: "Kept" },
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
    await carryFollowers(context, new Map(), [
      {
        type: "podcast.stub",
        suffix: "#stub",
        entry: () => ({ source_id: "x", properties: {} }),
      },
    ]);
    await carryFollowers(context, new Map([["a", "b"]]), []);
    expect(asked).toBe(0);
  });
});
