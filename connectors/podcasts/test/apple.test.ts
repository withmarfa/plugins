import { describe, expect, it } from "vitest";
import {
  appleCacheBytes,
  appleIdsPerCall,
  appleLookupMs,
  maxAppleCalls,
  resolveApple,
  type AppleCache,
} from "../src/apple.js";
import { feedList } from "../src/settings.js";

const day = 86_400_000;
const now = Date.parse("2026-12-16T12:00:00.000Z");
const signal = new AbortController().signal;

function lookingUp(
  answer: (ids: string[], country: string) => unknown,
  status = 200,
) {
  const asked: string[] = [];
  const lookup = (address: string) => {
    asked.push(address);
    const url = new URL(address);
    const ids = (url.searchParams.get("id") ?? "").split(",");
    return Promise.resolve({
      status,
      bytes: new TextEncoder().encode(
        JSON.stringify(answer(ids, url.searchParams.get("country") ?? "")),
      ),
    });
  };
  return { asked, lookup };
}

const listing = (ids: string[]) => ({
  resultCount: ids.length,
  results: ids.map((id) => ({
    wrapperType: "track",
    kind: "podcast",
    collectionId: Number(id),
    feedUrl: `https://feeds.example.com/${id}.xml`,
  })),
});

describe("resolving Apple Podcasts links", () => {
  it("looks up each country's ids in one call, with entity and country, and keeps what it found", async () => {
    const feeds = feedList(
      [
        "https://podcasts.apple.com/us/podcast/a/id101",
        "https://podcasts.apple.com/gb/podcast/b/id202",
        "https://feeds.example.com/plain.xml",
        "itunes.apple.com/podcast/id303",
      ].join("\n"),
    );
    const { asked, lookup } = lookingUp(listing);
    const done = await resolveApple(feeds, {}, { now, lookup, signal });
    expect(asked.map((address) => new URL(address).search).sort()).toEqual([
      "?id=101%2C303&entity=podcast&country=us",
      "?id=202&entity=podcast&country=gb",
    ]);
    expect(
      asked.every((a) => a.startsWith("https://itunes.apple.com/lookup?")),
    ).toBe(true);
    expect([...done.resolved.values()].sort()).toEqual([
      "https://feeds.example.com/101.xml",
      "https://feeds.example.com/202.xml",
      "https://feeds.example.com/303.xml",
    ]);
    expect(done.cache["101"]).toEqual({
      u: "https://feeds.example.com/101.xml",
      t: now,
    });
    expect(done.unresolved.size).toBe(0);
  });

  it("asks again only after 30 days, or at once for a link marked to look up again", async () => {
    const feeds = feedList(
      [
        "https://podcasts.apple.com/us/podcast/a/id101",
        "https://podcasts.apple.com/us/podcast/b/id202",
        "https://podcasts.apple.com/us/podcast/c/id303",
      ].join("\n"),
    );
    const cache: AppleCache = {
      "101": {
        u: "https://kept.example.com/101",
        t: now - appleLookupMs + day,
      },
      "202": { u: "https://kept.example.com/202", t: now - appleLookupMs - 1 },
      "303": { u: "https://kept.example.com/303", t: now, r: 1 },
    };
    const { asked, lookup } = lookingUp(listing);
    const done = await resolveApple(feeds, cache, { now, lookup, signal });
    expect(new URL(asked[0] ?? "").searchParams.get("id")).toBe("202,303");
    expect(done.resolved.get(feeds[0]?.key ?? "")).toBe(
      "https://kept.example.com/101",
    );
    expect(done.cache["303"]).toEqual({
      u: "https://feeds.example.com/303.xml",
      t: now,
    });
  });

  it("reads a kept address when Apple does not answer, and says a link with none is unresolved", async () => {
    const feeds = feedList(
      [
        "https://podcasts.apple.com/us/podcast/a/id101",
        "https://podcasts.apple.com/us/podcast/b/id202",
      ].join("\n"),
    );
    const { lookup } = lookingUp(() => ({}), 503);
    const done = await resolveApple(
      feeds,
      { "101": { u: "https://kept.example.com/101", t: 0 } },
      { now, lookup, signal },
    );
    expect(done.resolved.get(feeds[0]?.key ?? "")).toBe(
      "https://kept.example.com/101",
    );
    expect(done.unresolved.get(feeds[1]?.key ?? "")).toBe("unanswered");
    expect(done.cache["101"]?.t).toBe(0);
  });

  it("says a link Apple lists no podcast or no feed address for is unknown, and keeps nothing for it", async () => {
    const feeds = feedList(
      [
        "https://podcasts.apple.com/us/podcast/a/id101",
        "https://podcasts.apple.com/us/podcast/b/id202",
        "https://podcasts.apple.com/us/podcast/c/id303",
      ].join("\n"),
    );
    const { lookup } = lookingUp(() => ({
      resultCount: 2,
      results: [
        { collectionId: 202, kind: "podcast" },
        {
          collectionId: 303,
          kind: "podcast",
          feedUrl: "ftp://files.example.com/x",
        },
      ],
    }));
    const done = await resolveApple(feeds, {}, { now, lookup, signal });
    expect([...done.unresolved.values()]).toEqual([
      "unknown",
      "unknown",
      "unknown",
    ]);
    expect(done.cache).toEqual({});
  });

  it("asks at most 50 ids a call and a bounded number of calls a run", async () => {
    const lines = Array.from(
      { length: appleIdsPerCall * (maxAppleCalls + 1) },
      (_, at) =>
        `https://podcasts.apple.com/us/podcast/x/id${String(1000 + at)}`,
    );
    const feeds = feedList(lines.join("\n"));
    const { asked, lookup } = lookingUp(listing);
    const done = await resolveApple(feeds, {}, { now, lookup, signal });
    expect(asked).toHaveLength(maxAppleCalls);
    expect(
      asked.every(
        (a) =>
          (new URL(a).searchParams.get("id") ?? "").split(",").length <=
          appleIdsPerCall,
      ),
    ).toBe(true);
    expect(done.unresolved.size).toBe(appleIdsPerCall);
    expect([...done.unresolved.values()][0]).toBe("unanswered");
  });

  it("keeps the cache within its byte budget, and only for links still configured", async () => {
    const long = `https://feeds.example.com/${"x".repeat(2_000)}`;
    const lines = Array.from(
      { length: 40 },
      (_, at) =>
        `https://podcasts.apple.com/us/podcast/x/id${String(1000 + at)}`,
    );
    const feeds = feedList(lines.join("\n"));
    const cache: AppleCache = { "999": { u: long, t: now } };
    const { lookup } = lookingUp((ids) => ({
      results: ids.map((id) => ({
        collectionId: Number(id),
        feedUrl: `${long}/${id}`,
      })),
    }));
    const done = await resolveApple(feeds, cache, { now, lookup, signal });
    expect(done.cache["999"]).toBeUndefined();
    expect(JSON.stringify(done.cache).length).toBeLessThanOrEqual(
      appleCacheBytes,
    );
    expect(done.resolved.size).toBe(40);
  });
});
