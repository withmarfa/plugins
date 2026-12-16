import type { Entry, RunContext } from "@withmarfa/connector";
import { RefusedAddress } from "@withmarfa/connector/network";
import type { ThumbnailRefusals } from "@withmarfa/connector/thumbnails";
import {
  decodeFeed,
  failureOf,
  feedKey,
  fetchFeed,
  hashed,
  maxFieldLength,
  maxRedirects,
  maxResultChars,
  TooLarge,
  TooManyAttributes,
  TooManyElements,
  TooManyEntries,
  TooManyRedirects,
  type Fetched,
  type Validators,
} from "@withmarfa/feeds";
import { createHash } from "node:crypto";
import {
  adoptions,
  carryFollowers,
  ownerOf,
  type Follower,
} from "./adoption.js";
import { resolveApple, type AppleCache } from "./apple.js";
import type { settings } from "./definition.js";
import {
  fetchChapters,
  makeThumbnails,
  showIdOfRow,
  type ChapterRefusals,
} from "./extras.js";
import { sameTitle, showIdOf } from "./identity.js";
import episodeType from "./podcast.episode.json" with { type: "json" };
import showType from "./podcast.show.json" with { type: "json" };
import {
  episodeProperties,
  maxPodcastAttributes,
  maxPodcastBytes,
  maxPodcastElements,
  maxPodcastEntries,
  NotRss,
  podcastConversionMs,
  podcastsAgent,
  readPodcast,
  showProperties,
  withinFieldLength,
  type Podcast,
} from "./read.js";
import { carried, rowOf, rowsOf, type Row } from "./rows.js";
import { feedList, feedName, privateHosts, type Feed } from "./settings.js";
import {
  floorAfter,
  maxBackCataloguePerRun,
  selection,
  type Floor,
} from "./window.js";

type Context = RunContext<typeof settings>;

// Raised when what an episode is written from changes, so a feed whose bytes stayed the same is read again.
export const renderVersion = 1;

const day = 86_400_000;
const goneRetryMs = day;
const noMoveMs = 7 * day;
const departedMs = 30 * day;
export const maxDeparted = 100;
export const maxValidatorLength = 256;
// Episodes compared to tell whether two feeds are one show.
const newest = 20;

export interface Counted {
  dropped?: number;
  unconverted?: number;
  substituted?: number;
  late?: number;
}

export interface FeedState extends Counted {
  show?: string;
  // Hashes of the address last read and the guid it declared, to tell feeds of one show apart.
  final?: string;
  guid?: string;
  moved?: string;
  noMoveUntil?: number;
  refusedMove?: string;
  validators?: Validators;
  body?: string;
  ctx?: string;
  floor?: Floor;
  complete?: true;
  lateFrom?: string;
  gone?: number;
}

export interface Departed {
  show: string;
  left: number;
  h: string[];
  g?: string;
  archived?: 1;
}

// Kinds keyed by their episode's key and a suffix, carried when an episode is adopted.
export const followers: readonly Follower[] = [];

function refusal(error: unknown): string | undefined {
  if (error instanceof TooLarge) {
    return `is larger than ${String(maxPodcastBytes / 1024 / 1024)} MiB, so it is skipped`;
  }
  if (error instanceof TooManyEntries) {
    return `carries more than ${maxPodcastEntries.toLocaleString("en-US")} episodes, so it is skipped`;
  }
  if (error instanceof TooManyElements) {
    return `holds more than ${maxPodcastElements.toLocaleString("en-US")} elements, so it is skipped`;
  }
  if (error instanceof TooManyAttributes) {
    return `holds more than ${maxPodcastAttributes.toLocaleString("en-US")} attributes, so it is skipped`;
  }
  if (error instanceof RefusedAddress) {
    return error.hop === 0
      ? "is on this machine or a private network, which is read only when podcasts_private_hosts names its host"
      : "redirected to an address on this machine or a private network, which is not followed";
  }
  if (error instanceof TooManyRedirects) {
    return `redirected more than ${String(maxRedirects)} times, so it is skipped`;
  }
  return undefined;
}

const plural = (count: number, one: string, many: string): string =>
  count === 1 ? one : many.replace("#", String(count));

function raise(context: Context, feed: Feed, held: FeedState): void {
  const { log } = context;
  const name = feedName(feed);
  if (held.gone !== undefined) {
    log.condition(
      `gone:${feed.key}`,
      `${name} answered 410, so it is tried again once a day; remove it from podcasts_feeds if the show is gone`,
    );
  }
  const counted: [keyof Counted, string, string][] = [
    [
      "dropped",
      `a value in ${name} is longer than ${maxFieldLength.toLocaleString("en-US")} characters, and is left out`,
      `# values in ${name} are longer than ${maxFieldLength.toLocaleString("en-US")} characters, and are left out`,
    ],
    [
      "unconverted",
      `an episode in ${name} has notes too large, too complex or too deeply nested to convert, and its body is left out`,
      `# episodes in ${name} have notes too large, too complex or too deeply nested to convert, and their bodies are left out`,
    ],
    [
      "substituted",
      `an episode in ${name} has notes too large, too complex or too deeply nested to convert, and their plain text is its body instead`,
      `# episodes in ${name} have notes too large, too complex or too deeply nested to convert, and their plain text is their body instead`,
    ],
    [
      "late",
      `${name} ran out of time to convert its notes, so an episode is not written yet and the feed is read again next run`,
      `${name} ran out of time to convert its notes, so # episodes are not written yet and the feed is read again next run`,
    ],
  ];
  for (const [field, one, many] of counted) {
    const count = held[field] ?? 0;
    if (count > 0)
      log.condition(
        `${field === "dropped" ? "long" : field}:${feed.key}`,
        plural(count, one, many),
      );
  }
}

const bytesHash = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex").slice(0, 32);

function keptValidators(validators: Validators): Validators | undefined {
  const kept = Object.fromEntries(
    Object.entries(validators).filter(
      ([, value]) =>
        typeof value === "string" && value.length <= maxValidatorLength,
    ),
  );
  return Object.keys(kept).length === 0 ? undefined : kept;
}

// Twenty newest episodes, enough to tell one show's feed from another's.
function newestOf(
  podcast: Podcast,
): { key: string; title: string | undefined }[] {
  return [...podcast.episodes]
    .sort((a, b) => (b.date ?? 0) - (a.date ?? 0))
    .slice(0, newest)
    .map(({ key, title }) => ({ key, title }));
}

interface Move {
  feed: Feed;
  candidate: string;
  final: string;
  guid: string | undefined;
  episodes: { key: string; title: string | undefined }[];
}

export async function readFeeds(context: Context): Promise<void> {
  const { env, signal, state, log, forScope } = context;
  const feeds = feedList(env.podcasts_feeds);
  const allowed = privateHosts(env.podcasts_private_hosts);
  const back = env.podcasts_back_catalogue;
  const now = Date.now();
  const secret = (address: string): void => {
    if (address.length >= 8) context.secret(address);
  };
  for (const feed of feeds) secret(feed.url);

  const saved = (state.get("feeds") ?? {}) as Record<string, FeedState>;
  let departed = (state.get("departed") ?? []) as Departed[];
  const configured = new Set(feeds.map((feed) => feed.key));
  for (const [key, held] of Object.entries(saved)) {
    if (configured.has(key) || held.show === undefined) continue;
    departed.push({
      show: held.show,
      left: now,
      h: [
        key,
        held.final,
        held.moved === undefined ? undefined : feedKey(held.moved),
      ].filter((mark): mark is string => mark !== undefined),
      ...(held.guid !== undefined && { g: held.guid }),
    });
  }
  const apple = await resolveApple(
    feeds,
    (state.get("apple") ?? {}) as AppleCache,
    { now, signal },
  );
  for (const address of apple.resolved.values()) secret(address);
  for (const held of Object.values(saved))
    if (held.moved !== undefined) secret(held.moved);

  const shows = rowsOf(await context.held(showType.id, { state: "any" }));
  let episodeRows: Map<string, Row> | undefined;
  const episodes = async (): Promise<Map<string, Row>> =>
    (episodeRows ??= rowsOf(
      await context.held(episodeType.id, { state: "any" }),
    ));
  const thumbnails = context.written(showType.id).includes("thumbnail");
  const chapters = context.written(episodeType.id).includes("chapters");
  const ctx = hashed(
    JSON.stringify([
      context.written(showType.id),
      context.written(episodeType.id),
      renderVersion,
      back,
    ]),
  );

  const kept: Record<string, FeedState> = {};
  const claims = new Map<string, Feed>();
  const claim = (
    feed: Feed,
    ...marks: (string | undefined)[]
  ): Feed | undefined => {
    for (const mark of marks) {
      const first = mark === undefined ? undefined : claims.get(mark);
      if (first !== undefined && first !== feed) return first;
    }
    for (const mark of marks) if (mark !== undefined) claims.set(mark, feed);
    return undefined;
  };
  const sameShow = (feed: Feed, first: Feed): void => {
    log.condition(
      `same-show:${feed.key}`,
      `${feedName(feed)} is the same show as ${feedName(first)}, so only that one is read; remove one of them from podcasts_feeds`,
    );
  };
  const checkpointed = async (feed: Feed, next: FeedState): Promise<void> => {
    const scope = forScope(feed.key);
    const progress = await scope.state.checkpoint("feeds", {
      ...((scope.state.get("feeds") ?? {}) as Record<string, FeedState>),
      [feed.key]: next,
    });
    if (!progress.committed) {
      log.condition(
        `progress:${feed.key}`,
        `${feedName(feed)} is read again next run, since its reading progress was not saved (${progress.reason})`,
      );
    }
  };

  const moves: Move[] = [];
  let room = maxBackCataloguePerRun;
  let read = 0;
  let tried = 0;
  for (const feed of feeds) {
    const name = feedName(feed);
    let held: FeedState = { ...saved[feed.key] };
    kept[feed.key] = held;
    const unresolved = apple.unresolved.get(feed.key);
    if (unresolved !== undefined) {
      tried += 1;
      log.condition(
        `apple-${unresolved === "unknown" ? "unknown" : "unresolved"}:${feed.key}`,
        unresolved === "unknown"
          ? `${name} is an Apple Podcasts link to no podcast Apple lists with a feed, so it is not read`
          : `${name} is an Apple Podcasts link that could not be looked up, so it is not read this run`,
      );
      continue;
    }
    const address = apple.resolved.get(feed.key) ?? feed.url;
    const first = claim(
      feed,
      feed.key,
      feedKey(address),
      held.final,
      held.guid,
    );
    if (first !== undefined) {
      sameShow(feed, first);
      continue;
    }
    tried += 1;
    if (held.gone !== undefined && now - held.gone < goneRetryMs) {
      raise(context, feed, held);
      continue;
    }
    const pending =
      (back && held.complete !== true) ||
      (held.late ?? 0) > 0 ||
      shows.get(`show:${held.show ?? ""}`)?.state !== "active";
    const usable = !pending && held.ctx === ctx;
    const fetchFrom = async (
      from: string,
      validators?: Validators,
    ): Promise<Fetched> =>
      fetchFeed({ url: from }, validators, allowed, signal, {
        maxBytes: maxPodcastBytes,
        userAgent: podcastsAgent,
      });
    let fetched: Fetched | undefined;
    let failure: unknown;
    try {
      fetched = await fetchFrom(
        held.moved ?? address,
        usable ? held.validators : undefined,
      );
    } catch (error) {
      if (signal.aborted) throw error;
      failure = error;
    }
    if (
      held.moved !== undefined &&
      (fetched === undefined ||
        (fetched.status !== 200 && fetched.status !== 304))
    ) {
      try {
        const original = await fetchFrom(address);
        if (original.status === 200) {
          log.info(
            `${name} could not be read at the address it moved to, so it is read at its own again`,
          );
          held = { ...held, noMoveUntil: now + noMoveMs };
          Reflect.deleteProperty(held, "moved");
          kept[feed.key] = held;
          fetched = original;
          failure = undefined;
        }
      } catch (error) {
        if (signal.aborted) throw error;
      }
    }
    if (fetched === undefined) {
      const why = refusal(failure);
      log.condition(
        why === undefined ? `unreachable:${feed.key}` : `refused:${feed.key}`,
        `${name} ${why ?? `could not be fetched: ${failureOf(failure)}`}`,
      );
      raise(context, feed, held);
      continue;
    }
    if (fetched.status === 404 || fetched.status === 410)
      marked(apple.cache, feed);
    if (fetched.status === 410) {
      held = { ...held, gone: now };
      Reflect.deleteProperty(held, "validators");
      kept[feed.key] = held;
      raise(context, feed, held);
      await checkpointed(feed, held);
      continue;
    }
    if (held.gone !== undefined) {
      held = { ...held };
      Reflect.deleteProperty(held, "gone");
      kept[feed.key] = held;
    }
    if (fetched.status === 304) {
      read += 1;
      raise(context, feed, held);
      continue;
    }
    if (!("bytes" in fetched)) {
      log.condition(
        `status:${feed.key}`,
        `${name} answered ${String(fetched.status)}`,
      );
      raise(context, feed, held);
      continue;
    }
    const body = bytesHash(fetched.bytes);
    if (usable && held.body === body) {
      read += 1;
      held = { ...held, ...withValidators(fetched.validators) };
      kept[feed.key] = held;
      raise(context, feed, held);
      continue;
    }
    let podcast: Podcast;
    try {
      podcast = readPodcast(
        decodeFeed(fetched.bytes, fetched.contentType),
        fetched.url,
        now,
      );
    } catch (error) {
      if (signal.aborted) throw error;
      const why = refusal(error);
      log.condition(
        why === undefined ? `unreadable:${feed.key}` : `refused:${feed.key}`,
        `${name} ${why ?? (error instanceof NotRss ? "is not an RSS feed" : "could not be read as an RSS feed")}`,
      );
      raise(context, feed, held);
      continue;
    }
    // The feed's bytes are let go before its episodes are converted.
    const answer = {
      url: fetched.url,
      moved: fetched.moved,
      validators: fetched.validators,
    };
    fetched = undefined;
    const final = feedKey(answer.url);
    const guid =
      podcast.show.guid === undefined ? undefined : hashed(podcast.show.guid);
    const other = claim(feed, final, guid);
    if (other !== undefined) {
      sameShow(feed, other);
      continue;
    }

    const rows = await episodes();
    const showId =
      held.show ??
      (await identify(context, {
        feed,
        marks: [feed.key, feedKey(address), final],
        guid,
        podcast,
        shows,
        departed,
        address,
      }));
    const showKey = `show:${showId}`;
    const origin = new URL(answer.url).origin;
    const chosen = selection(
      podcast.episodes.map((episode) => episode.date),
      held.floor,
      { backCatalogue: back, room },
    );
    const taken = chosen.order.slice(0, chosen.take);
    const idOf = (position: number): string =>
      `${showId}:${podcast.episodes[position]?.key ?? ""}`;
    const fresh = taken.filter((position) => !rows.has(idOf(position)));
    const known = taken.filter((position) => rows.has(idOf(position)));
    const resume = known.findIndex(
      (position) => hashed(idOf(position)) === held.lateFrom,
    );
    const order = [
      ...fresh,
      ...(resume > 0
        ? [...known.slice(resume), ...known.slice(0, resume)]
        : known),
    ];
    const converting = { spent: 0, budget: podcastConversionMs };
    const counts = { unconverted: 0, substituted: 0, late: 0 };
    const shown = withinFieldLength({
      ...showProperties(podcast.show, converting, counts),
      feed_hash: feed.key,
      feed_origin: origin,
    });
    let dropped = shown.dropped;
    let chars = JSON.stringify(shown.properties).length;
    const built = new Map<number, Record<string, unknown>>();
    const late = new Set<number>();
    let lateFrom: string | undefined;
    // Past the characters a read takes, the rest wait for the next run as if late, so the floor stays above them.
    let full = false;
    const defer = (position: number): void => {
      late.add(position);
      lateFrom ??= hashed(idOf(position));
    };
    for (const position of order) {
      const episode = podcast.episodes[position];
      if (episode === undefined) continue;
      const properties = full
        ? "late"
        : episodeProperties(episode, converting, counts);
      if (properties === "late") {
        defer(position);
        continue;
      }
      const within = withinFieldLength({
        ...properties,
        feed_hash: feed.key,
        feed_origin: origin,
      });
      const size = JSON.stringify(within.properties).length;
      if (chars + size > maxResultChars) {
        full = true;
        defer(position);
        continue;
      }
      dropped += within.dropped;
      chars += size;
      built.set(position, within.properties);
    }
    const target = [{ type: showType.id, id: showKey }];
    const entries: Entry[] = taken.flatMap((position) => {
      const properties = built.get(position);
      return properties === undefined
        ? []
        : [
            {
              source_id: idOf(position),
              properties,
              connections: { "in-collection": target },
            },
          ];
    });
    built.clear();

    const inFeed = new Set(
      podcast.episodes.map((episode) => `${showId}:${episode.key}`),
    );
    const newcomers = entries.filter((entry) => !rows.has(entry.source_id));
    const showIds = [...shows.keys()].map(showIdOfRow).concat(showId);
    const adopted =
      newcomers.length === 0
        ? new Map<string, string>()
        : adoptions(
            newcomers.map((entry) => ({
              source_id: entry.source_id,
              title: entry.properties["title"] as string | undefined,
              published_at: entry.properties["published_at"] as
                string | undefined,
            })),
            [...rows]
              .filter(
                ([id]) => !inFeed.has(id) && ownerOf(id, showIds) === showId,
              )
              .map(([id, row]) => ({
                source_id: id,
                title: row.title,
                published_at: row.published,
              })),
          );
    await carryFollowers(context, adopted, followers);
    const showEntry = carried(
      { source_id: showKey, properties: shown.properties },
      shows.get(showKey),
      undefined,
      { thumbnails, chapters: false },
    );
    const showNow = rowOf(showEntry.properties, "active");
    const written = entries.map((entry) => {
      const was = adopted.get(entry.source_id);
      return carried(
        was === undefined ? entry : { ...entry, movedFrom: was },
        rows.get(was ?? entry.source_id),
        showNow,
        { thumbnails, chapters },
      );
    });
    signal.throwIfAborted();
    const scope = forScope(feed.key);
    await scope.upsert(showType.id, [showEntry]);
    await scope.upsert(episodeType.id, written);
    shows.set(showKey, showNow);
    for (const entry of written) {
      const was =
        typeof entry.movedFrom === "string" ? entry.movedFrom : undefined;
      const state = rows.get(was ?? entry.source_id)?.state ?? "active";
      if (was !== undefined) rows.delete(was);
      rows.set(entry.source_id, rowOf(entry.properties, state));
    }
    const after = floorAfter(chosen, held.floor, late);
    room -= Math.max(0, chosen.take - chosen.window);
    const settled = late.size === 0 && (!back || after.complete);
    const moved =
      answer.moved && feed.apple === undefined ? answer.url : held.moved;
    if (answer.moved) {
      if (feed.apple === undefined) {
        secret(answer.url);
        log.info(`${name} has moved, and is read from its new address`);
      } else marked(apple.cache, feed);
    }
    const next: FeedState = {
      show: showId,
      final,
      ...(guid !== undefined && { guid }),
      ...(moved !== undefined && { moved }),
      ...(held.noMoveUntil !== undefined &&
        held.noMoveUntil > now && { noMoveUntil: held.noMoveUntil }),
      ...(held.refusedMove !== undefined && { refusedMove: held.refusedMove }),
      ...(late.size === 0 && withValidators(answer.validators)),
      ...(settled && { body }),
      ctx,
      ...(after.floor !== undefined && { floor: after.floor }),
      ...(after.complete && { complete: true as const }),
      ...(lateFrom !== undefined && { lateFrom }),
      ...(dropped > 0 && { dropped }),
      ...(counts.unconverted > 0 && { unconverted: counts.unconverted }),
      ...(counts.substituted > 0 && { substituted: counts.substituted }),
      ...(counts.late > 0 && { late: counts.late }),
    };
    kept[feed.key] = next;
    read += 1;
    raise(context, feed, next);
    await checkpointed(feed, next);

    const candidate = podcast.show.newFeedUrl;
    if (
      candidate !== undefined &&
      feedKey(candidate) !== final &&
      (held.noMoveUntil ?? 0) <= now &&
      hashed(candidate) !== held.refusedMove
    ) {
      moves.push({ feed, candidate, final, guid, episodes: newestOf(podcast) });
    }
  }

  for (const move of moves)
    await follow(context, move, kept, apple.cache, allowed);

  if (tried > 0 && read === 0) {
    throw new Error(
      tried === 1
        ? "the podcast in podcasts_feeds could not be read, so this run read nothing"
        : `none of the ${String(tried)} podcasts in podcasts_feeds could be read, so this run read nothing`,
    );
  }

  const following = new Set(
    Object.values(kept).flatMap((held) =>
      held.show === undefined ? [] : [held.show],
    ),
  );
  departed = departed
    .filter(
      (record) =>
        !following.has(record.show) &&
        (record.archived !== 1 || now - record.left < departedMs),
    )
    .sort((a, b) => b.left - a.left)
    .slice(0, maxDeparted);
  const archiving: string[] = [];
  for (const record of departed) {
    if (record.archived === 1) continue;
    if (shows.get(`show:${record.show}`)?.state === "active")
      archiving.push(`show:${record.show}`);
    else record.archived = 1;
  }
  if (archiving.length > 0) await context.archive(showType.id, archiving);

  state.set("feeds", kept);
  state.set("departed", departed);
  state.setFromRead("apple", apple.cache);

  // Every episode is read from Marfa only when a feed was read or the extras left work.
  const extras = (state.get("extras") ?? {}) as { left?: true; at?: number };
  const due =
    episodeRows !== undefined ||
    extras.left === true ||
    now - (extras.at ?? 0) >= day;
  const rows = due ? await episodes() : new Map<string, Row>();
  let left = false;
  if (thumbnails && due) {
    // A thumbnail that cannot be made leaves the row as it was and is no condition.
    try {
      const done = await makeThumbnails(
        context,
        { shows, episodes: rows },
        {
          privateHosts: allowed,
          refusals: (state.get("thumbnail_refusals") ??
            {}) as ThumbnailRefusals,
          cursor: state.get("thumbnail_cursor"),
        },
      );
      state.set("thumbnail_refusals", done.refusals);
      if (done.cursor !== undefined) state.set("thumbnail_cursor", done.cursor);
      left ||= done.left > 0;
      log.info(
        `thumbnails: ${String(done.made)} made, ${String(done.refused)} refused, ${String(done.left)} left for the next run`,
      );
    } catch (error) {
      if (signal.aborted) throw error;
      log.info(`thumbnails: not made this run: ${failureOf(error)}`);
    }
  }
  if (chapters && due) {
    try {
      const scope = forScope("chapters");
      const kept = (scope.state.get("chapters") ?? {}) as {
        refusals?: ChapterRefusals;
        cursor?: string;
      };
      const done = await fetchChapters(context, rows, {
        privateHosts: allowed,
        refusals: kept.refusals ?? {},
        cursor: kept.cursor,
      });
      await scope.state.checkpoint("chapters", {
        refusals: done.refusals,
        ...(done.cursor !== undefined && { cursor: done.cursor }),
      });
      left ||= done.left > 0;
      log.info(
        `chapters: ${String(done.made)} read, ${String(done.refused)} refused, ${String(done.left)} left for the next run`,
      );
    } catch (error) {
      if (signal.aborted) throw error;
      log.info(`chapters: not read this run: ${failureOf(error)}`);
    }
  }
  if (due) state.set("extras", { at: now, ...(left && { left: true }) });
}

function withValidators(validators: Validators): { validators?: Validators } {
  const kept = keptValidators(validators);
  return kept === undefined ? {} : { validators: kept };
}

async function identify(
  context: Context,
  {
    feed,
    marks,
    guid,
    podcast,
    shows,
    departed,
    address,
  }: {
    feed: Feed;
    marks: string[];
    guid: string | undefined;
    podcast: Podcast;
    shows: Map<string, Row>;
    departed: readonly Departed[];
    address: string;
  },
): Promise<string> {
  for (const [id, row] of shows)
    if (row.hash === feed.key) return showIdOfRow(id);
  for (const record of departed) {
    if (record.h.some((mark) => marks.includes(mark))) return record.show;
    if (guid !== undefined && record.g === guid) return record.show;
  }
  const latest = newestOf(podcast);
  if (latest.length > 0) {
    for (const record of departed) {
      const { items } = await context.inspect(episodeType.id, {
        source_ids: latest.map(({ key }) => `${record.show}:${key}`),
      });
      const titles = new Map(
        items.map((item) => [item.source_id ?? "", item.properties["title"]]),
      );
      const agreeing = latest.filter(({ key, title }) => {
        const held = titles.get(`${record.show}:${key}`);
        return typeof held === "string" && sameTitle(held, title);
      }).length;
      if (agreeing * 2 >= latest.length) return record.show;
    }
  }
  const declared = podcast.show.guid;
  for (const [id, row] of shows)
    if (declared !== undefined && row.guid === declared) return showIdOfRow(id);
  return showIdOf(declared, address);
}

// A move is followed only to a feed of the same show at another final address.
async function follow(
  context: Context,
  move: Move,
  kept: Record<string, FeedState>,
  cache: AppleCache,
  allowed: ReadonlySet<string>,
): Promise<void> {
  const { feed, candidate } = move;
  const held = kept[feed.key];
  if (held === undefined) return;
  const name = feedName(feed);
  let podcast: Podcast | undefined;
  let final: string | undefined;
  try {
    const fetched = await fetchFeed(
      { url: candidate },
      undefined,
      allowed,
      context.signal,
      {
        maxBytes: maxPodcastBytes,
        userAgent: podcastsAgent,
      },
    );
    if ("bytes" in fetched) {
      final = fetched.url;
      podcast = readPodcast(
        decodeFeed(fetched.bytes, fetched.contentType),
        fetched.url,
        Date.now(),
      );
    }
  } catch (error) {
    if (context.signal.aborted) throw error;
  }
  if (podcast === undefined || final === undefined) return;
  if (feedKey(final) === move.final) return;
  const theirs = new Map(
    podcast.episodes.map((episode) => [episode.key, episode.title]),
  );
  const agreeing = move.episodes.filter(
    ({ key, title }) => theirs.has(key) && sameTitle(theirs.get(key), title),
  ).length;
  const guid =
    podcast.show.guid === undefined ? undefined : hashed(podcast.show.guid);
  const same =
    (guid !== undefined && guid === move.guid) ||
    (move.episodes.length > 0 && agreeing >= Math.min(3, move.episodes.length));
  if (!same) {
    context.log.info(
      `${name} names a new address for a feed that is not the same show, so it is not followed`,
    );
    kept[feed.key] = { ...held, refusedMove: hashed(candidate) };
    return;
  }
  if (feed.apple !== undefined) {
    marked(cache, feed);
    return;
  }
  if (final.length >= 8) context.secret(final);
  context.log.info(
    `${name} has moved, and is read from its new address from the next run`,
  );
  const next: FeedState = { ...held, moved: final };
  Reflect.deleteProperty(next, "validators");
  Reflect.deleteProperty(next, "body");
  kept[feed.key] = next;
}

// An Apple link is looked up again rather than following its feed's own word.
function marked(cache: AppleCache, feed: Feed): void {
  const cached = feed.apple === undefined ? undefined : cache[feed.apple.id];
  if (feed.apple !== undefined && cached !== undefined)
    cache[feed.apple.id] = { ...cached, r: 1 };
}
