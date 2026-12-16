import { feedKey, hashed } from "@withmarfa/feeds";
import { describe, expect, it } from "vitest";
import { feedList, feedName, privateHosts } from "../src/settings.js";

describe("podcasts_feeds", () => {
  it("reads one address a line, numbering each by its line and skipping blank ones", () => {
    const feeds = feedList(
      "\n  https://feeds.example.com/one.xml  \n\nhttp://other.example.org/two?token=abcdefgh\n",
    );
    expect(feeds).toEqual([
      {
        position: 2,
        url: "https://feeds.example.com/one.xml",
        key: feedKey("https://feeds.example.com/one.xml"),
      },
      {
        position: 4,
        url: "http://other.example.org/two?token=abcdefgh",
        key: feedKey("http://other.example.org/two?token=abcdefgh"),
      },
    ]);
    const second = feeds[1];
    if (second === undefined) throw new Error("two feeds");
    expect(feedName(second)).toBe(
      "feed 4 in podcasts_feeds (http://other.example.org)",
    );
  });

  it("reads feed:, itpc: and pcast: addresses as https", () => {
    expect(
      feedList(
        [
          "feed://a.example/rss",
          "feed:https://b.example/rss",
          "feed:http://c.example/rss",
          "itpc://d.example/rss",
          "pcast://e.example/rss",
        ].join("\n"),
      ).map((feed) => feed.url),
    ).toEqual([
      "https://a.example/rss",
      "https://b.example/rss",
      "http://c.example/rss",
      "https://d.example/rss",
      "https://e.example/rss",
    ]);
  });

  it("lists a feed once however it is spelled, keeping the first", () => {
    expect(
      feedList(
        "https://www.example.com/rss/\nhttps://example.com/rss\nhttps://example.com/rss?x=1",
      ).map((feed) => feed.position),
    ).toEqual([1, 3]);
  });

  it("reads an Apple Podcasts link in each form, keyed by its id and naming its country", () => {
    const feeds = feedList(
      [
        "https://podcasts.apple.com/us/podcast/the-show/id1200361736",
        "https://podcasts.apple.com/gb/podcast/id1500000001?i=1000600000000",
        "podcasts.apple.com/podcast/the-show/id1500000002",
        "https://itunes.apple.com/de/podcast/the-show/id1500000003?mt=2",
        "https://podcasts.apple.com/us/podcast/again/id1200361736",
      ].join("\n"),
    );
    expect(
      feeds.map(({ position, key, apple }) => ({ position, key, apple })),
    ).toEqual([
      {
        position: 1,
        key: hashed("apple:1200361736"),
        apple: { id: "1200361736", country: "us" },
      },
      {
        position: 2,
        key: hashed("apple:1500000001"),
        apple: { id: "1500000001", country: "gb" },
      },
      {
        position: 3,
        key: hashed("apple:1500000002"),
        apple: { id: "1500000002", country: "us" },
      },
      {
        position: 4,
        key: hashed("apple:1500000003"),
        apple: { id: "1500000003", country: "de" },
      },
    ]);
    const [first] = feeds;
    if (first === undefined) throw new Error("one feed");
    expect(feedName(first)).toBe(
      "feed 1 in podcasts_feeds (https://podcasts.apple.com)",
    );
  });

  it("refuses a line that is neither, naming its number and never its text", () => {
    let message = "";
    try {
      feedList("https://ok.example/rss\nnot an address s3cr3t-token\n");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(
      "line 2 of podcasts_feeds is neither a feed address nor an Apple Podcasts link",
    );
    expect(() => feedList("ftp://files.example/feed.xml")).toThrow(
      "line 1 of podcasts_feeds",
    );
    expect(() =>
      feedList("https://podcasts.apple.com/us/podcast/no-id-here"),
    ).toThrow("line 1 of podcasts_feeds");
  });

  it("refuses a value longer than Marfa keeps, and one that names no feed", () => {
    expect(() => feedList(`https://a.example/${"x".repeat(65_536)}`)).toThrow(
      "podcasts_feeds is longer than 65,536 characters",
    );
    expect(() => feedList(" \n\n ")).toThrow("podcasts_feeds names no feed");
  });

  it("reads an OPML export from Pocket Casts, outlines nested in a folder, entities decoded", () => {
    const feeds = feedList(`
      <?xml version="1.0" encoding="UTF-8"?>
      <opml version="1.0">
        <head><title>Pocket Casts Feeds</title></head>
        <body>
          <outline text="feeds">
            <outline type="rss" text="One" xmlUrl="https://one.example/feed?a=1&amp;b=2" />
            <outline type="rss" text="Two" xmlUrl="https://two.example/rss" />
          </outline>
        </body>
      </opml>`);
    expect(feeds.map(({ position, url }) => ({ position, url }))).toEqual([
      { position: 1, url: "https://one.example/feed?a=1&b=2" },
      { position: 2, url: "https://two.example/rss" },
    ]);
  });

  it("reads an OPML export from AntennaPod, outlines flat in the body", () => {
    const feeds = feedList(`<opml version="2.0">
      <head><title>AntennaPod Subscriptions</title></head>
      <body>
        <outline text="One" title="One" type="rss" xmlUrl="https://one.example/feed" htmlUrl="https://one.example" />
        <outline text="Two" title="Two" type="rss" xmlUrl="itpc://two.example/rss" htmlUrl="https://two.example" />
        <outline text="A folder with no feed" />
      </body>
    </opml>`);
    expect(feeds.map((feed) => feed.url)).toEqual([
      "https://one.example/feed",
      "https://two.example/rss",
    ]);
  });

  it("refuses an OPML outline whose address is not one, by its number", () => {
    expect(() =>
      feedList(
        `<opml><body><outline xmlUrl="https://ok.example/rss"/><outline xmlUrl="javascript:alert(1)"/></body></opml>`,
      ),
    ).toThrow(
      "outline 2 of podcasts_feeds is neither a feed address nor an Apple Podcasts link",
    );
    expect(() => feedList(`<opml><body></body></opml>`)).toThrow(
      "podcasts_feeds names no feed",
    );
  });
});

describe("podcasts_private_hosts", () => {
  it("reads host names, as rss_private_hosts does", () => {
    expect([...privateHosts("media.home.arpa 10.0.0.2")]).toEqual([
      "media.home.arpa",
      "10.0.0.2",
    ]);
    expect(() => privateHosts("https://media.home.arpa/")).toThrow(
      "podcasts_private_hosts holds an entry that is not a host name",
    );
  });
});
