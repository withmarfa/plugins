import { describe, expect, it } from "vitest";
import {
  enclosureKey,
  episodeKeys,
  sameTitle,
  showIdOf,
  trackingPrefixes,
  uuidV5,
} from "../src/identity.js";

describe("a show's id", () => {
  it("is the declared podcast:guid, else the Podcasting 2.0 UUIDv5 of the address without scheme and trailing slashes", () => {
    expect(uuidV5("mp3s.nashownotes.com/pc20rss.xml")).toBe(
      "917393e3-1b1e-5cef-ace4-edaa54e1f810",
    );
    expect(
      showIdOf(undefined, "https://mp3s.nashownotes.com/pc20rss.xml/"),
    ).toBe("917393e3-1b1e-5cef-ace4-edaa54e1f810");
    expect(showIdOf(undefined, "http://mp3s.nashownotes.com/pc20rss.xml")).toBe(
      "917393e3-1b1e-5cef-ace4-edaa54e1f810",
    );
    expect(
      showIdOf(
        " 917393e3-1b1e-5cef-ace4-edaa54e1f810 ",
        "https://elsewhere.example/feed",
      ),
    ).toBe("917393e3-1b1e-5cef-ace4-edaa54e1f810");
  });
});

describe("an enclosure's key", () => {
  const plain = enclosureKey("https://media.example.com/show/ep1.mp3");

  it.each([
    "https://dts.podtrac.com/redirect.mp3/media.example.com/show/ep1.mp3",
    "https://www.podtrac.com/pts/redirect.mp3/media.example.com/show/ep1.mp3",
    "https://podtrac.com/pts/redirect.mp3/media.example.com/show/ep1.mp3",
    "https://pdst.fm/e/media.example.com/show/ep1.mp3",
    "https://mgln.ai/e/123/media.example.com/show/ep1.mp3",
    "https://pscrb.fm/rss/p/media.example.com/show/ep1.mp3",
    "https://verifi.podscribe.com/rss/p/media.example.com/show/ep1.mp3",
    "https://claritaspod.com/measure/media.example.com/show/ep1.mp3",
    "https://clrtpod.com/m/media.example.com/show/ep1.mp3",
    "https://op3.dev/e/media.example.com/show/ep1.mp3",
    "https://op3.dev/e,pg=917393e3-1b1e-5cef-ace4-edaa54e1f810/media.example.com/show/ep1.mp3",
    "https://swap.fm/track/abc123/media.example.com/show/ep1.mp3",
    "https://tracking.swap.fm/track/abc123/media.example.com/show/ep1.mp3",
    "https://chtbl.com/track/ABC12/media.example.com/show/ep1.mp3",
    "https://chrt.fm/track/ABC12/media.example.com/show/ep1.mp3",
    "https://arttrk.com/p/ABCDE/media.example.com/show/ep1.mp3",
    "https://prfx.byspotify.com/e/media.example.com/show/ep1.mp3",
    "https://pfx.vpixl.com/6qj4J/media.example.com/show/ep1.mp3",
    "https://op3.dev/e/https://media.example.com/show/ep1.mp3",
    "http://media.example.com/show/ep1.mp3?updated=1765000000#t=10",
    "https://pdst.fm/e/chtbl.com/track/ABC12/dts.podtrac.com/redirect.mp3/media.example.com/show/ep1.mp3?source=rss",
  ])(
    "strips every tracking prefix, the scheme, the query and the fragment of %s",
    (address) => {
      expect(enclosureKey(address)).toBe(plain);
    },
  );

  it("keeps a path segment that only looks like a prefix, and a host not on the list", () => {
    expect(enclosureKey("https://media.example.com/e/show/ep1.mp3")).not.toBe(
      enclosureKey("https://media.example.com/show/ep1.mp3"),
    );
    expect(
      enclosureKey("https://unknown.example/s/media.example.com/show/ep1.mp3"),
    ).not.toBe(plain);
  });

  it("is written once, as a list", () => {
    expect(trackingPrefixes.length).toBeGreaterThan(10);
    expect(new Set(trackingPrefixes.map(String)).size).toBe(
      trackingPrefixes.length,
    );
  });
});

describe("an episode's key", () => {
  const episode = (
    guid: string | undefined,
    enclosure: string | undefined,
    title = "Title",
    published: string | undefined = "2026-12-01T00:00:00.000Z",
  ) => ({ guid, enclosure, title, published });

  it("is the trimmed guid, case kept", () => {
    expect(
      episodeKeys([episode(" ABC-1 ", "https://m.example/1.mp3")]),
    ).toEqual(["ABC-1"]);
  });

  it("keys every occurrence of a repeated guid, the first included, by its enclosure, whatever the feed's order", () => {
    const one = episode("same", "https://m.example/1.mp3");
    const two = episode("same", "https://m.example/2.mp3");
    const keys = episodeKeys([one, two]);
    expect(keys).toEqual([
      `same#${enclosureKey("https://m.example/1.mp3")}`,
      `same#${enclosureKey("https://m.example/2.mp3")}`,
    ]);
    expect(episodeKeys([two, one])).toEqual([keys[1], keys[0]]);
  });

  it("keys an episode with no guid by its enclosure, with no tracking prefix and no query, so a changing query changes nothing", () => {
    const first = episodeKeys([
      episode(
        undefined,
        "https://dts.podtrac.com/redirect.mp3/m.example/1.mp3?t=1",
      ),
    ]);
    const later = episodeKeys([
      episode(undefined, "https://m.example/1.mp3?t=2"),
    ]);
    expect(first).toEqual([`enc:${enclosureKey("https://m.example/1.mp3")}`]);
    expect(later).toEqual(first);
  });

  it("keys an episode with neither by a hash of its title and date", () => {
    const [key] = episodeKeys([episode(undefined, undefined)]);
    expect(key).toMatch(/^t:[0-9a-f]{32}$/);
    expect(episodeKeys([episode(undefined, undefined, "Other")])[0]).not.toBe(
      key,
    );
  });

  it("keeps the query where dropping it would make two keys equal", () => {
    const keys = episodeKeys([
      episode(undefined, "https://m.example/play?id=1"),
      episode(undefined, "https://m.example/play?id=2"),
    ]);
    expect(new Set(keys).size).toBe(2);
    expect(keys[0]).toBe(
      `enc:${enclosureKey("https://m.example/play?id=1", true)}`,
    );
  });

  it("separates keys still equal by their title and date, and keeps one of two that are the same episode, the same one in any order", () => {
    const a = episode(undefined, "https://m.example/1.mp3", "A");
    const b = episode(undefined, "https://m.example/1.mp3", "B");
    const keys = episodeKeys([a, b]);
    expect(new Set(keys).size).toBe(2);
    expect(episodeKeys([b, a])).toEqual([keys[1], keys[0]]);
    const twin = { ...a, body: "the second copy" };
    const kept = episodeKeys([a, twin]);
    expect(kept.filter((key) => key !== undefined)).toHaveLength(1);
    const reversed = episodeKeys([twin, a]);
    expect(reversed.filter((key) => key !== undefined)).toEqual(
      kept.filter((key) => key !== undefined),
    );
    expect(kept.indexOf(undefined) === 0).toBe(
      reversed.indexOf(undefined) === 1,
    );
  });
});

describe("a title compared for adoption", () => {
  it("is trimmed, case folded and entity decoded", () => {
    expect(sameTitle(" Episode &amp; One ", "episode & one")).toBe(true);
    expect(sameTitle("Episode One", "Episode Two")).toBe(false);
    expect(sameTitle(undefined, "")).toBe(false);
  });
});
