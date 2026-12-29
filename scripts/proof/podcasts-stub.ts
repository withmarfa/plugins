import type { IncomingHttpHeaders, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { createResettingServer } from "./resetting-server.js";

export interface Episode {
  guid?: string;
  title: string;
  date?: string;
  audio?: string;
  notes?: string;
  duration?: string;
  transcripts?: readonly { url: string; type: string }[];
}

export interface Show {
  title?: string;
  guid?: string;
  newFeedUrl?: string;
  image?: string;
  author?: string;
  // The channel's lastBuildDate, which many hosts set to the time of the fetch.
  built?: string;
}

const escape = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function feedOf(show: Show, episodes: readonly Episode[]): string {
  const items = episodes
    .map(
      (episode) =>
        `<item>${episode.guid === undefined ? "" : `<guid isPermaLink="false">${escape(episode.guid)}</guid>`}<title>${escape(episode.title)}</title>${episode.date === undefined ? "" : `<pubDate>${new Date(episode.date).toUTCString()}</pubDate>`}<description>${escape(episode.notes ?? `<p>Notes for ${episode.title}</p>`)}</description><enclosure url="${escape(episode.audio ?? `https://cdn.example/${encodeURIComponent(episode.title)}.mp3`)}" type="audio/mpeg" length="1000"/><itunes:duration>${episode.duration ?? "30:00"}</itunes:duration>${(episode.transcripts ?? []).map((one) => `<podcast:transcript url="${escape(one.url)}" type="${escape(one.type)}"/>`).join("")}</item>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>${escape(show.title ?? "A Show")}</title><link>https://show.example/</link><description>About the show</description>${show.guid === undefined ? "" : `<podcast:guid>${show.guid}</podcast:guid>`}${show.newFeedUrl === undefined ? "" : `<itunes:new-feed-url>${escape(show.newFeedUrl)}</itunes:new-feed-url>`}${show.image === undefined ? "" : `<itunes:image href="${escape(show.image)}"/>`}${show.author === undefined ? "" : `<itunes:author>${escape(show.author)}</itunes:author>`}${show.built === undefined ? "" : `<lastBuildDate>${escape(show.built)}</lastBuildDate>`}${items}</channel></rss>`;
}

// Newest first, a day apart, ending on 1 December 2026.
export function episodesOf(count: number, prefix = "ep"): Episode[] {
  const last = Date.parse("2026-12-01T09:00:00Z");
  return Array.from({ length: count }, (_, at) => ({
    guid: `${prefix}-${String(count - at)}`,
    title: `Episode ${String(count - at)}`,
    date: new Date(last - at * 86_400_000).toISOString(),
  }));
}

export interface Served {
  body?: string;
  status?: number;
  redirect?: string;
  redirectStatus?: number;
  etag?: string;
  gzip?: boolean;
  hang?: boolean;
  /** A file in place of a feed, with its type and any more headers. */
  bytes?: Buffer;
  type?: string;
  headers?: Record<string, string>;
}

export class FeedStub {
  served: Record<string, Served> = {};
  /** Each request, with the status it was answered with, or 0 while it hangs. */
  asked: { path: string; headers: IncomingHttpHeaders; answered: number }[] =
    [];
  base = "";
  private readonly server: Server = createResettingServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://feeds.test").pathname;
    const feed = this.served[path];
    const answer = (
      status: number,
      headers: Record<string, string> = {},
      body: string | Buffer = "",
    ): void => {
      this.asked.push({ path, headers: req.headers, answered: status });
      res.writeHead(status, headers).end(body);
    };
    if (feed?.hang === true) {
      this.asked.push({ path, headers: req.headers, answered: 0 });
      return;
    }
    if (feed === undefined) {
      answer(404);
      return;
    }
    if (feed.status !== undefined) {
      answer(feed.status);
      return;
    }
    if (feed.redirect !== undefined) {
      answer(feed.redirectStatus ?? 301, { Location: feed.redirect });
      return;
    }
    if (feed.etag !== undefined && req.headers["if-none-match"] === feed.etag) {
      answer(304);
      return;
    }
    if (feed.bytes !== undefined) {
      answer(
        200,
        {
          "Content-Type": feed.type ?? "application/octet-stream",
          ...feed.headers,
        },
        feed.bytes,
      );
      return;
    }
    const body =
      feed.gzip === true ? gzipSync(feed.body ?? "") : (feed.body ?? "");
    answer(
      200,
      {
        "Content-Type": "application/rss+xml",
        ...(feed.gzip === true && { "Content-Encoding": "gzip" }),
        ...(feed.etag !== undefined && { ETag: feed.etag }),
      },
      body,
    );
  });

  async start(): Promise<this> {
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    this.base = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((done) => this.server.close(done));
  }
}
