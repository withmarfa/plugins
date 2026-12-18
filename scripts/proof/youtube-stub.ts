import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

// A stand-in for the YouTube Data API that answers as the live one did when
// each case was tried against it on 2026-12-18.

export type StubShown = "available" | "deleted" | "private";

export interface StubVideo {
  readonly id: string;
  title: string;
  description: string;
  channel: string;
  author: string;
  published: string;
  /** ISO 8601, as `videos.list` gives it. */
  duration: string;
  language: string | undefined;
  /** What the person who owns the video chose; a deleted or private one shows as neither to anyone else. */
  privacy: "public" | "unlisted" | "private";
  shown: StubShown;
}

export interface StubEntry {
  readonly video: string;
  readonly added: string;
}

export interface StubPlaylist {
  readonly id: string;
  title: string;
  description: string;
  privacy: "public" | "unlisted" | "private";
  readonly items: StubEntry[];
  /** Deleted: its items answer 404, and `playlists.list?id=` answers it empty. */
  gone: boolean;
}

export interface StubSubscription {
  readonly channel: string;
  title: string;
  description: string;
  handle: string | undefined;
  readonly since: string;
}

/** What goes wrong with a request. */
export type Fault =
  | { kind: "lost" | "garbled" | "down" | "quota" | "rate" | "hung" | "ended" }
  | { kind: "throttled"; retryAfter?: number };

interface Armed {
  readonly on: RegExp;
  readonly fault: Fault;
  left: number;
}

interface Reply {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

class Refusal extends Error {
  constructor(readonly reply: Reply) {
    super("refused");
  }
}

function refused(code: number, message: string, reason: string): Refusal {
  return new Refusal({
    status: code,
    body: {
      error: {
        code,
        message,
        errors: [{ message, domain: "youtube.playlistItem", reason }],
      },
    },
  });
}

const gone = (): Refusal =>
  refused(
    404,
    "The playlist identified with the request's playlistId parameter cannot be found.",
    "playlistNotFound",
  );

const pageSize = 50;

export class YoutubeStub {
  readonly videos = new Map<string, StubVideo>();
  readonly playlists = new Map<string, StubPlaylist>();
  readonly subscriptions: StubSubscription[] = [];
  /** The person's likes, newest first. */
  readonly likes: StubEntry[] = [];
  /** The person's channel; none for an account that has not made one. */
  channel: { id: string; title: string } | undefined = {
    id: "UCstubowner0000000000000",
    title: "Stub Owner",
  };
  /** How many likes the list shows, the newest first, as YouTube cuts it. */
  window = 5_000;
  /** How many subscriptions the list reaches. */
  reach = 1_000;
  /** Every request answered, as `METHOD /path?query`. */
  readonly calls: string[] = [];
  /** The units of quota the requests answered cost, at one each. */
  units = 0;
  /** Runs before a request is answered, as a person at work in the meantime. */
  onCall: ((call: string) => void) | undefined;
  /** Answers what is not the Data API's, such as a sign-in's token. */
  other: ((path: string, body: string) => Reply) | undefined;
  url = "";
  private readonly armed: Armed[] = [];
  private readonly waiters: (() => void)[] = [];
  private server: Server | undefined;
  private tick = 0;

  // A person's side.

  /** A video as it is in the world, shown to all. */
  video(id: string, fields: Partial<Omit<StubVideo, "id">> = {}): StubVideo {
    const made: StubVideo = {
      id,
      title: `Video ${id}`,
      description: `About video ${id}.\nMore on a second line.`,
      channel: "UCstubmaker00000000000000",
      author: "Stub Maker",
      published: "2020-05-01T10:00:00Z",
      duration: "PT3M20S",
      language: "en",
      privacy: "public",
      shown: "available",
      ...fields,
    };
    this.videos.set(id, made);
    return made;
  }

  /** A video the person likes, as one call. */
  liked(id: string, fields: Partial<Omit<StubVideo, "id">> = {}): StubVideo {
    const made = this.video(id, fields);
    this.like(id);
    return made;
  }

  /** Likes the video now, at the top of the list. */
  like(id: string, at: string = this.stamp()): void {
    this.likes.unshift({ video: id, added: at });
  }

  unlike(id: string): void {
    const at = this.likes.findIndex((one) => one.video === id);
    if (at >= 0) this.likes.splice(at, 1);
  }

  playlist(
    id: string,
    items: readonly string[] = [],
    title = id,
  ): StubPlaylist {
    const made: StubPlaylist = {
      id,
      title,
      description: `Playlist ${id}`,
      privacy: "private",
      items: items.map((video) => ({ video, added: this.stamp() })),
      gone: false,
    };
    this.playlists.set(id, made);
    return made;
  }

  subscribe(channel: string, fields: Partial<StubSubscription> = {}): void {
    this.subscriptions.push({
      channel,
      title: `Channel ${channel}`,
      description: `About ${channel}`,
      handle: `@${channel.toLowerCase()}`,
      since: this.stamp(),
      ...fields,
    });
  }

  // Faults

  /** The next requests whose `METHOD /path?query` matches go wrong. */
  arm(on: RegExp, fault: Fault, times = 1): void {
    this.armed.push({ on, fault, left: times });
  }

  disarm(): void {
    this.armed.length = 0;
  }

  /** Resolves once a request hangs. */
  async hung(): Promise<void> {
    await new Promise<void>((done) => this.waiters.push(done));
  }

  async start(): Promise<this> {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const url = new URL(request.url ?? "/", "http://stand-in");
        const method = request.method ?? "GET";
        const call = `${method} ${url.pathname}${url.search}`;
        const api = url.pathname.startsWith("/youtube/v3/");
        const send = (
          status: number,
          said: string,
          headers: Record<string, string> = {},
        ): void => {
          response.writeHead(status, {
            "content-type": "application/json; charset=UTF-8",
            ...headers,
          });
          response.end(said);
        };
        if (!api) {
          const reply = this.other?.(url.pathname, body) ?? { status: 404 };
          send(
            reply.status,
            reply.body === undefined ? "" : JSON.stringify(reply.body),
            reply.headers,
          );
          return;
        }
        this.calls.push(call);
        this.onCall?.(call);
        const fault = this.take(call);
        const instead = fault === undefined ? undefined : insteadOf(fault);
        if (instead !== undefined) {
          send(instead.status, JSON.stringify(instead.body), instead.headers);
          return;
        }
        if (fault?.kind === "hung") {
          for (const done of this.waiters.splice(0)) done();
          return;
        }
        this.units += 1;
        const { status, body: said } = this.answer(url);
        if (fault?.kind === "lost") request.socket.destroy();
        else if (fault?.kind === "garbled")
          send(200, "<html>Sorry</html>", { "content-type": "text/html" });
        else send(status, said === undefined ? "" : JSON.stringify(said));
      });
    });
    const listening = this.server;
    await new Promise<void>((done) => listening.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${String((listening.address() as AddressInfo).port)}`;
    return this;
  }

  async stop(): Promise<void> {
    const closing = this.server;
    if (closing === undefined) return;
    await new Promise<void>((done) => {
      closing.close(() => {
        done();
      });
      closing.closeAllConnections();
    });
  }

  private take(call: string): Fault | undefined {
    const at = this.armed.findIndex((one) => one.on.test(call));
    const one = this.armed[at];
    if (one === undefined) return undefined;
    one.left -= 1;
    if (one.left === 0) this.armed.splice(at, 1);
    return one.fault;
  }

  private answer(url: URL): Reply {
    const query = url.searchParams;
    const path = url.pathname.slice("/youtube/v3/".length);
    try {
      switch (path) {
        case "channels":
          return { status: 200, body: this.channelsDoor(query) };
        case "playlists":
          return { status: 200, body: this.playlistsDoor(query) };
        case "playlistItems":
          return { status: 200, body: this.itemsDoor(query) };
        case "subscriptions":
          return { status: 200, body: this.subscriptionsDoor(query) };
        case "videos":
          return { status: 200, body: this.videosDoor(query) };
        case "videos/getRating":
          return { status: 200, body: this.ratingDoor(query) };
        default:
          return refused(404, "Not Found", "notFound").reply;
      }
    } catch (error) {
      if (error instanceof Refusal) return error.reply;
      throw error;
    }
  }

  private ids(query: URLSearchParams): string[] {
    return (query.get("id") ?? "").split(",").filter((id) => id !== "");
  }

  private page<T>(
    all: readonly T[],
    query: URLSearchParams,
    view: (one: T, place: number) => unknown,
  ): unknown {
    const from = Number(query.get("pageToken") ?? 0);
    const items = all
      .slice(from, from + pageSize)
      .map((one, at) => view(one, from + at));
    return {
      pageInfo: { totalResults: all.length, resultsPerPage: pageSize },
      ...(items.length > 0 && { items }),
      ...(from + pageSize < all.length && {
        nextPageToken: String(from + pageSize),
      }),
    };
  }

  private channelsDoor(query: URLSearchParams): unknown {
    if (query.get("mine") === "true")
      return {
        pageInfo: { totalResults: this.channel === undefined ? 0 : 1 },
        ...(this.channel !== undefined && {
          items: [
            {
              id: this.channel.id,
              contentDetails: {
                relatedPlaylists: { likes: "LL", uploads: "UU" },
              },
            },
          ],
        }),
      };
    const wanted = this.ids(query);
    return {
      items: this.subscriptions
        .filter((one) => wanted.includes(one.channel))
        .map((one) => ({
          id: one.channel,
          snippet: {
            title: one.title,
            description: one.description,
            ...(one.handle !== undefined && { customUrl: one.handle }),
            thumbnails: pictures(`channel-${one.channel}`),
          },
        })),
    };
  }

  private playlistsDoor(query: URLSearchParams): unknown {
    const view = (one: StubPlaylist): unknown => ({
      id: one.id,
      snippet: {
        title: one.title,
        description: one.description,
        thumbnails: pictures(`playlist-${one.id}`),
      },
      status: { privacyStatus: one.privacy },
      contentDetails: { itemCount: one.items.length },
    });
    if (query.get("mine") === "true")
      return this.page(
        [...this.playlists.values()].filter((one) => !one.gone),
        query,
        view,
      );
    return {
      items: this.ids(query).flatMap((id) => {
        if (id === "LL")
          return [
            {
              id,
              snippet: { title: "Liked videos", description: "" },
              status: { privacyStatus: "private" },
              contentDetails: { itemCount: this.likes.length },
            },
          ];
        const one = this.playlists.get(id);
        return one === undefined || one.gone ? [] : [view(one)];
      }),
    };
  }

  private itemsDoor(query: URLSearchParams): unknown {
    const id = query.get("playlistId") ?? "";
    const entries =
      id === "LL"
        ? this.likes.slice(0, this.window)
        : (() => {
            const one = this.playlists.get(id);
            if (one === undefined || one.gone) throw gone();
            return one.items;
          })();
    return this.page(entries, query, (entry, place) =>
      this.entry(entry, place),
    );
  }

  private entry(entry: StubEntry, place: number): unknown {
    const video = this.videos.get(entry.video);
    if (video?.shown !== "available")
      return {
        snippet: {
          publishedAt: entry.added,
          title: video?.shown === "private" ? "Private video" : "Deleted video",
          description:
            video?.shown === "private"
              ? "This video is private."
              : "This video is unavailable.",
          thumbnails: {},
          position: place,
          resourceId: { kind: "youtube#video", videoId: entry.video },
        },
        contentDetails: { videoId: entry.video },
        status: { privacyStatus: "privacyStatusUnspecified" },
      };
    return {
      snippet: {
        publishedAt: entry.added,
        title: video.title,
        description: video.description,
        thumbnails: pictures(entry.video),
        videoOwnerChannelTitle: video.author,
        videoOwnerChannelId: video.channel,
        position: place,
        resourceId: { kind: "youtube#video", videoId: entry.video },
      },
      contentDetails: {
        videoId: entry.video,
        videoPublishedAt: video.published,
      },
      status: { privacyStatus: video.privacy },
    };
  }

  private subscriptionsDoor(query: URLSearchParams): unknown {
    const only = query.get("forChannelId");
    const all =
      only === null
        ? this.subscriptions.slice(0, this.reach)
        : this.subscriptions.filter((one) =>
            only.split(",").includes(one.channel),
          );
    return this.page(all, query, (one) => ({
      snippet: {
        publishedAt: one.since,
        title: one.title,
        description: one.description,
        resourceId: { kind: "youtube#channel", channelId: one.channel },
        thumbnails: pictures(`channel-${one.channel}`),
      },
    }));
  }

  private videosDoor(query: URLSearchParams): unknown {
    return {
      items: this.ids(query).flatMap((id) => {
        const video = this.videos.get(id);
        if (video?.shown !== "available") return [];
        return [
          {
            id,
            snippet: {
              publishedAt: video.published,
              channelId: video.channel,
              channelTitle: video.author,
              title: video.title,
              description: video.description,
              thumbnails: pictures(id),
              ...(video.language !== undefined && {
                defaultAudioLanguage: video.language,
              }),
            },
            contentDetails: { duration: video.duration },
          },
        ];
      }),
    };
  }

  private ratingDoor(query: URLSearchParams): unknown {
    return {
      items: this.ids(query).map((id) => ({
        videoId: id,
        // A deleted or private video answers none, as if it were never liked.
        rating:
          this.videos.get(id)?.shown === "available" &&
          this.likes.some((one) => one.video === id)
            ? "like"
            : "none",
      })),
    };
  }

  private stamp(): string {
    this.tick += 1;
    return new Date(Date.UTC(2026, 0, 1) + this.tick * 60_000).toISOString();
  }
}

function pictures(name: string): unknown {
  const at = (size: string, width: number, height: number): unknown => ({
    url: `https://i.ytimg.com/vi/${name}/${size}.jpg`,
    width,
    height,
  });
  return {
    default: at("default", 120, 90),
    medium: at("mqdefault", 320, 180),
    high: at("hqdefault", 480, 360),
  };
}

function insteadOf(fault: Fault): Reply | undefined {
  const said = (
    status: number,
    message: string,
    reason: string,
    headers: Record<string, string> = {},
  ): Reply => ({ ...refused(status, message, reason).reply, headers });
  switch (fault.kind) {
    case "throttled":
      return said(
        429,
        "Too Many Requests",
        "rateLimitExceeded",
        fault.retryAfter === undefined
          ? {}
          : { "retry-after": String(fault.retryAfter) },
      );
    case "rate":
      return said(403, "Rate Limit Exceeded", "rateLimitExceeded");
    case "quota":
      return said(
        403,
        "The request cannot be completed because you have exceeded your quota.",
        "quotaExceeded",
      );
    case "down":
      return said(503, "The service is currently unavailable.", "backendError");
    case "ended":
      return said(401, "Invalid Credentials", "authError");
    default:
      return undefined;
  }
}
