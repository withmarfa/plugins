import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TooManyEntries, type Converting, type Counts } from "@withmarfa/feeds";
import { describe, expect, it } from "vitest";
import {
  episodeProperties,
  maxPodcastEntries,
  NotRss,
  nptSeconds,
  readPodcast,
  showProperties,
} from "../src/read.js";

const now = Date.parse("2026-12-16T12:00:00Z");
const fixture = (name: string): string =>
  readFileSync(resolve(import.meta.dirname, "fixtures", name), "utf8");
const read = (name: string) =>
  readPodcast(fixture(name), `https://feeds.example/${name}`, now);
const budget = (): { converting: Converting; counts: Counts } => ({
  converting: { spent: 0, budget: 30_000 },
  counts: { unconverted: 0, substituted: 0, late: 0 },
});
const written = (episode: Parameters<typeof episodeProperties>[0]) => {
  const { converting, counts } = budget();
  return episodeProperties(episode, converting, counts);
};

function feed(items: string, channel = ""): string {
  return `<?xml version="1.0"?><rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:psc="http://podlove.org/simple-chapters" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Show</title><link>https://show.example/</link>${channel}${items}</channel></rss>`;
}

describe("reading a podcast feed", () => {
  it.each([
    [
      "acast.xml",
      "Off Menu with Ed Gamble and James Acaster",
      "6b1685028bb2c8f3b02a2ec1",
    ],
    [
      "anchor.xml",
      "Daily Guidance | Meditation podcast | Transform Your Life | Spiritual Enlightenment",
      "9838a688-061f-4978-9cd9-ff237a46ab6d",
    ],
    [
      "art19.xml",
      "Armchair Expert with Dax Shepard",
      "gid://art19-episode-locator/V0/eSRg3Sc_nweniyKiF3m635vMR6KCWdr-nmnuGr--BGI",
    ],
    ["bbc.xml", "In Our Time", "urn:bbc:podcast:p0pmwqt8"],
    ["buzzsprout.xml", "Tech Won't Save Us", "Buzzsprout-20244999"],
    [
      "captivate.xml",
      "My Therapist Ghosted Me",
      "7f54238f-b85e-43fd-a20c-447d624314f5",
    ],
    [
      "flightcast.xml",
      "The Diary Of A CEO with Steven Bartlett",
      "flightcast:01M9GMS9TZ6928C9C3XN7QC1S4",
    ],
    [
      "libsyn.xml",
      "The Skeptics' Guide to the Universe",
      "https://www.theskepticsguide.org/podcast/sgu/1118",
    ],
    [
      "megaphone.xml",
      "The Rest Is History",
      "a64c880a-f55a-11f1-ad9f-7f3cdb3d2784",
    ],
    ["nbc.xml", "Dateline NBC", "27b73338-977a-49b1-85d1-c3135e5e9b94"],
    ["noagenda.xml", "No Agenda Show", "http://1916.noagendanotes.com"],
    [
      "omny.xml",
      "Stuff You Should Know",
      "62edabca-cee4-4182-80b0-b513013f4ace",
    ],
    ["pc20.xml", "Podcasting 2.0", "PC20-280"],
    [
      "podbean.xml",
      "The Daily Grace Podcast",
      "DailyGracePodcast.podbean.com/74dd353e-36e0-3433-a53c-f60bff9e6665",
    ],
    ["simplecast.xml", "The Daily", "4e856635-d259-4c93-8416-2a337d9918cc"],
    [
      "transistor.xml",
      "80,000 Hours Podcast",
      "f59eeafe-67aa-4d59-940b-33f3d82ce4fd",
    ],
  ])(
    "reads %s: its show, and each episode with its audio",
    (name, title, key) => {
      const { show, episodes } = read(name);
      expect(show.properties["title"]).toBe(title);
      expect(show.properties["medium"]).toBe("podcast");
      expect(show.properties["status"]).toBe("ongoing");
      expect(episodes).toHaveLength(3);
      expect(episodes[0]?.key).toBe(key);
      for (const episode of episodes) {
        expect(episode.fields["media_url"]).toMatch(/^https?:\/\//);
        expect(episode.fields["mime_type"]).toBe("audio/mpeg");
        expect(episode.fields["published_at"]).toMatch(/^2026-/);
        expect(episode.fields["title"]).toEqual(expect.any(String));
        expect(written(episode)).not.toBe("late");
      }
    },
  );

  it("reads a show's own fields: its guid, categories with their subcategories, type and the address it moved to", () => {
    const { show } = read("buzzsprout.xml");
    expect(show.properties).toMatchObject({
      author: "Paris Marx",
      url: "https://techwontsave.us/",
      language: "en-us",
      show_guid: "978a8a9e-0d84-5102-a875-099ea8890207",
      categories: [
        "Technology",
        "News",
        "News > Tech News",
        "Arts",
        "Arts > Books",
      ],
      explicit: false,
      show_type: "episodic",
    });
    expect(read("nbc.xml").show.newFeedUrl).toBe(
      "https://podcastfeeds.nbcnews.com/dateline",
    );
    const { converting, counts } = budget();
    const properties = showProperties(show, converting, counts);
    expect(properties["description"]).toEqual(expect.any(String));
    expect(properties["body"]).toEqual(expect.any(String));
  });

  it("chooses a transcript as WebVTT, else SRT, else JSON, else plain text, and never HTML", () => {
    const buzzsprout = read("buzzsprout.xml").episodes[0]?.fields;
    expect(buzzsprout?.["transcript_url"]).toBe(
      "https://www.buzzsprout.com/1004689/20244999/transcript.vtt",
    );
    expect(read("pc20.xml").episodes[0]?.fields["transcript_url"]).toBe(
      "https://files.curry.com/PC20-280-Captions.srt",
    );
    expect(read("transistor.xml").episodes[0]?.fields["transcript_url"]).toBe(
      "https://share.transistor.fm/s/d7ca11b9/transcript.txt",
    );
    const json = readPodcast(
      feed(
        `<item><guid>a</guid><title>A</title><podcast:transcript url="https://t.example/a.txt" type="text/plain"/><podcast:transcript url="https://t.example/a.html" type="text/html"/><podcast:transcript url="https://t.example/a.json" type="application/json"/></item>`,
      ),
      "https://feeds.example/f",
      now,
    );
    expect(json.episodes[0]?.fields["transcript_url"]).toBe(
      "https://t.example/a.json",
    );
    const html = readPodcast(
      feed(
        `<item><guid>a</guid><title>A</title><podcast:transcript url="https://t.example/a.html" type="text/html"/></item>`,
      ),
      "https://feeds.example/f",
      now,
    );
    expect(html.episodes[0]?.fields).not.toHaveProperty(
      "transcript_url",
      expect.anything(),
    );
  });

  it("keeps the chapters address, and reads inline Podlove chapters with their start times", () => {
    expect(read("transistor.xml").episodes[0]?.fields["chapters_url"]).toBe(
      "https://share.transistor.fm/s/d7ca11b9/chapters.json",
    );
    const { episodes } = readPodcast(
      feed(
        `<item><guid>a</guid><title>A</title><psc:chapters version="1.2"><psc:chapter start="00:00:00.000" title="Intro"/><psc:chapter start="1:02.5" title="&lt;b&gt;Two&lt;/b&gt;" href="https://e.example/" image="https://e.example/i.png"/><psc:chapter start="1:01:01" title="Three"/><psc:chapter start="soon" title="Never"/><psc:chapter start="5" href="javascript:alert(1)"/></psc:chapters></item>`,
      ),
      "https://feeds.example/f",
      now,
    );
    expect(episodes[0]?.fields["chapters"]).toEqual([
      { start_time: 0, title: "Intro" },
      {
        start_time: 62.5,
        title: "Two",
        url: "https://e.example/",
        image_url: "https://e.example/i.png",
      },
      { start_time: 3661, title: "Three" },
      { start_time: 5 },
    ]);
    expect(nptSeconds("12")).toBe(12);
    expect(nptSeconds("1:02:3s")).toBeUndefined();
  });

  it("reads durations, and leaves out one that is zero, over 48 hours or unreadable", () => {
    const durations = [
      "1:02:03",
      "62:03",
      "3723",
      "12.5",
      "0",
      "48:00:01",
      "soon",
    ];
    const { episodes } = readPodcast(
      feed(
        durations
          .map(
            (duration, at) =>
              `<item><guid>${String(at)}</guid><title>T${String(at)}</title><itunes:duration>${duration}</itunes:duration></item>`,
          )
          .join(""),
      ),
      "https://feeds.example/f",
      now,
    );
    expect(episodes.map((episode) => episode.fields["duration"])).toEqual([
      3723,
      3723,
      3723,
      12.5,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("writes a season or episode number only as a whole number from 1, and takes podcast:season when iTunes gives none it can use", () => {
    const { episodes } = readPodcast(
      feed(
        `<item><guid>a</guid><title>A</title><itunes:episode>1.5</itunes:episode><itunes:season>0</itunes:season><podcast:season>2</podcast:season><podcast:episode>4</podcast:episode></item>
         <item><guid>b</guid><title>B</title><itunes:episode>7</itunes:episode><itunes:season>2147483648</itunes:season></item>`,
      ),
      "https://feeds.example/f",
      now,
    );
    expect(episodes[0]?.fields).toMatchObject({
      season_number: 2,
      episode_number: 4,
    });
    expect(episodes[1]?.fields["episode_number"]).toBe(7);
    expect(episodes[1]?.fields["season_number"]).toBeUndefined();
  });

  it("writes a title as plain text, and takes the file's name when an episode has none", () => {
    const { episodes } = readPodcast(
      feed(
        `<item><guid>a</guid><title>&lt;b&gt;Bold&lt;/b&gt; &amp;amp; plain</title></item>
         <item><guid>b</guid><enclosure url="https://cdn.example/audio/Episode%20Two.mp3" type="audio/mpeg" length="10"/></item>`,
      ),
      "https://feeds.example/f",
      now,
    );
    expect(episodes[0]?.fields["title"]).toBe("Bold & plain");
    expect(episodes[1]?.fields["title"]).toBe("Episode Two.mp3");
  });

  it("names an untitled show by its host, and leaves out an episode with neither title nor audio", () => {
    const { show, episodes } = readPodcast(
      `<?xml version="1.0"?><rss version="2.0"><channel><link>https://show.example/</link>
         <item><guid>a</guid><description>Only notes</description></item>
         <item><guid>b</guid><title>B</title></item></channel></rss>`,
      "https://user:secret@feeds.example.com/private/f",
      now,
    );
    expect(show.properties["title"]).toBe("feeds.example.com");
    expect(episodes.map((episode) => episode.guid)).toEqual(["b"]);
  });

  it("drops a date more than two days ahead or before 1995, so the episode is undated", () => {
    const { episodes } = readPodcast(
      feed(
        `<item><guid>a</guid><title>A</title><pubDate>Tue, 15 Dec 2026 10:00:00 GMT</pubDate></item>
         <item><guid>b</guid><title>B</title><pubDate>Tue, 22 Dec 2026 10:00:00 GMT</pubDate></item>
         <item><guid>c</guid><title>C</title><pubDate>Sun, 01 Jan 1984 10:00:00 GMT</pubDate></item>`,
      ),
      "https://feeds.example/f",
      now,
    );
    expect(episodes.map((episode) => episode.fields["published_at"])).toEqual([
      "2026-12-15T10:00:00.000Z",
      undefined,
      undefined,
    ]);
    expect(episodes.map((episode) => episode.date)).toEqual([
      Date.parse("2026-12-15T10:00:00Z"),
      undefined,
      undefined,
    ]);
  });

  it("reads the iTunes and Podcasting 2.0 namespaces under any prefix", () => {
    const { show, episodes } = readPodcast(
      `<?xml version="1.0"?><rss version="2.0" xmlns:it="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:pi="https://podcastindex.org/namespace/1.0"><channel><title>Show</title><it:complete>Yes</it:complete><it:type>serial</it:type><pi:guid>abc</pi:guid><pi:medium>video</pi:medium><item><guid>a</guid><title>A</title><it:duration>60</it:duration><it:episodeType>Trailer</it:episodeType></item></channel></rss>`,
      "https://feeds.example/f",
      now,
    );
    expect(show.properties).toMatchObject({
      status: "ended",
      show_type: "serial",
      show_guid: "abc",
      medium: "video",
    });
    expect(show.guid).toBe("abc");
    expect(episodes[0]?.fields).toMatchObject({
      duration: 60,
      episode_type: "trailer",
      medium: "video",
    });
  });

  it("takes the media type from the enclosure when it is audio or video, else from the file's extension", () => {
    const { episodes } = readPodcast(
      feed(
        `<item><guid>a</guid><title>A</title><enclosure url="https://cdn.example/a.m4a" type="application/octet-stream" length="0"/><itunes:episodeType>other</itunes:episodeType></item>
         <item><guid>b</guid><title>B</title><enclosure url="https://cdn.example/b" type="video/mp4; codecs=avc1" length="12"/></item>
         <item><guid>c</guid><title>C</title><enclosure url="ftp://cdn.example/c.mp3" type="audio/mpeg"/></item>`,
      ),
      "https://feeds.example/f",
      now,
    );
    expect(episodes[0]?.fields).toMatchObject({
      mime_type: "audio/mp4",
      episode_type: "full",
    });
    expect(episodes[0]?.fields["audio_size"]).toBeUndefined();
    expect(episodes[1]?.fields).toMatchObject({
      mime_type: "video/mp4",
      audio_size: 12,
    });
    expect(episodes[2]?.fields["media_url"]).toBeUndefined();
  });

  it("writes the episode's notes as Markdown in its body and its subtitle as its description, else the notes' plain text", () => {
    const [first, second] = readPodcast(
      feed(
        `<item><guid>a</guid><title>A</title><itunes:subtitle>Short &lt;i&gt;one&lt;/i&gt;</itunes:subtitle><description>&lt;p&gt;Plain &lt;b&gt;notes&lt;/b&gt;&lt;/p&gt;</description><content:encoded><![CDATA[<p>The <b>full</b> notes.</p>]]></content:encoded></item>
         <item><guid>b</guid><title>B</title><description>Only text.</description></item>`,
      ),
      "https://feeds.example/f",
      now,
    ).episodes;
    if (first === undefined || second === undefined)
      throw new Error("two episodes");
    expect(written(first)).toMatchObject({
      description: "Short one",
      body: "The **full** notes.",
    });
    expect(written(second)).toMatchObject({
      description: "Only text.",
      body: "Only text.",
    });
  });

  it("reads a feed past the old RSS caps, and refuses one past its own", () => {
    const items = (count: number): string =>
      Array.from(
        { length: count },
        (_, at) => `<item><guid>${String(at)}</guid><title>T</title></item>`,
      ).join("");
    expect(
      readPodcast(feed(items(6_000)), "https://feeds.example/f", now).episodes,
    ).toHaveLength(6_000);
    expect(() =>
      readPodcast(
        feed(items(maxPodcastEntries + 1)),
        "https://feeds.example/f",
        now,
      ),
    ).toThrow(TooManyEntries);
  });

  it("refuses a feed that is not RSS", () => {
    expect(() =>
      readPodcast(
        `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><id>x</id></feed>`,
        "https://feeds.example/f",
        now,
      ),
    ).toThrow(NotRss);
  });

  it("writes no credentials of the address it was given into a link it resolves", () => {
    const { show, episodes } = readPodcast(
      feed(
        `<item><guid>a</guid><title>A</title><link>/episodes/a</link></item>`,
      ).replace("<link>https://show.example/</link>", "<link>/</link>"),
      "https://reader:pass@feeds.example.com/private/feed.xml",
      now,
    );
    expect(show.properties["url"]).toBe("https://feeds.example.com/");
    expect(episodes[0]?.fields["url"]).toBe(
      "https://feeds.example.com/episodes/a",
    );
  });
});
