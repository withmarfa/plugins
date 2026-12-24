import type { Entry, RunContext, Waiting } from "@withmarfa/connector";
import {
  BodyTooLarge,
  FetchRefused,
  SandboxRefused,
} from "@withmarfa/connector/fetch";
import {
  RefusedAddress,
  type PrivateHosts,
} from "@withmarfa/connector/network";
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
  TooManyAttributes,
  TooManyElements,
  TooManyEntries,
  type Fetched,
  type Validators,
} from "@withmarfa/feeds";
import { createHash } from "node:crypto";
import { adoptions, carryFollowers, type Follower } from "./adoption.js";
import { maxRemovals, refusalsIn } from "./files.js";
import { resolveApple, type AppleCache } from "./apple.js";
import { audioEntry, audioPass, waitingText } from "./audio.js";
import type { settings } from "./definition.js";
import {
  chaptersPass,
  showIdOfRow,
  sweep,
  thumbnailPass,
  type ChapterRefusals,
  type Pass,
} from "./extras.js";
import { showIdOf } from "./identity.js";
import episodeType from "./podcast.episode.json" with { type: "json" };
import showType from "./podcast.show.json" with { type: "json" };
import audioType from "./podcast.audio.json" with { type: "json" };
import transcriptType from "./podcast.transcript.json" with { type: "json" };
import {
  attachTranscripts,
  audioSuffix,
  transcriptEntry,
  transcriptsPass,
  transcriptSuffix,
} from "./transcripts.js";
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
import {
  episodesOf,
  listingOf,
  sameShow,
  sameShowOf,
  type HeldShow,
  type Listing,
} from "./same.js";
import { feedList, feedName, privateHosts, type Feed } from "./settings.js";
import {
  digestOf,
  hash48,
  judged,
  shareOf,
  maxRewritesPerRun,
  rewrites,
  settled,
  type Mark,
} from "./rewrite.js";
import {
  floorAfter,
  maxBackCataloguePerFeed,
  maxBackCataloguePerRun,
  selection,
  tiesOf,
  type Floor,
} from "./window.js";

type Context = RunContext<typeof settings>;

// Raise it when a parsed episode would be written differently, including by a change to the Markdown conversion in the kit or `@withmarfa/feeds`: an episode is written again only when its hash, which holds this, changes.
export const renderVersion = 2;

const hour = 3_600_000;
const day = 24 * hour;
const goneRetryMs = day;
const noMoveMs = 7 * day;
const departedMs = 30 * day;
const maxDeparted = 100;
const maxValidatorLength = 256;
// Episodes left to convert, kept by a short hash of their key within the state's budget.
const maxPendingPerFeed = 2_000;
const maxPending = 8_000;
const inspectBatch = 500;
const maxRekeyedRuns = Math.ceil(maxPodcastEntries / maxBackCataloguePerFeed);

interface Counted {
  dropped?: number;
  unconverted?: number;
  substituted?: number;
  late?: number;
}

interface FeedState extends Counted {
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
  pending?: string[];
  // New episodes were cut for want of room to keep them waiting, so the feed is read again to find them.
  cut?: true;
  // Runs left in which a newcomer is paired on its own with a row the feed no longer lists, since a run found the show's keys changed.
  rekeyed?: number;
  // Hashes of what the feed lists, and of the episodes written before by bucket; `rewrite` while a bucket waits.
  digest?: string;
  buckets?: string;
  rewrite?: true;
  gone?: number;
}

interface Departed {
  show: string;
  left: number;
  h: string[];
  g?: string;
  archived?: 1;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

// Kinds keyed by their episode's key and a suffix, carried when an episode is
// adopted.
const followers: readonly Follower[] = [
  {
    type: transcriptType.id,
    suffix: transcriptSuffix,
    entry: (episode, held, properties) =>
      transcriptEntry(episode, held, text(properties?.["transcript_url"])),
  },
  {
    type: audioType.id,
    suffix: audioSuffix,
    entry: (episode, held, properties) =>
      audioEntry(episode, held, text(properties?.["media_url"])),
  },
];

function refusal(error: unknown): string | undefined {
  if (error instanceof BodyTooLarge) {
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
  if (error instanceof SandboxRefused) {
    return `could not be reached: ${error.message}, which the connector reaches only while podcasts_private_hosts names it`;
  }
  if (error instanceof RefusedAddress) {
    return error.hop === 0
      ? "is on this machine or a private network, which is read only when podcasts_private_hosts names its host"
      : "redirected to an address on this machine or a private network, which is not followed";
  }
  if (error instanceof FetchRefused && error.reason === "too_many_redirects") {
    return `redirected more than ${String(maxRedirects)} times, so it is skipped`;
  }
  return undefined;
}

// Statuses another try may answer differently.
const mends = (status: number): boolean =>
  status === 408 || status === 429 || status >= 500;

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

const short = (key: string): string => hashed(key).slice(0, 12);

function withValidators(validators: Validators): { validators?: Validators } {
  const kept = Object.fromEntries(
    Object.entries(validators).filter(
      ([, value]) =>
        typeof value === "string" && value.length <= maxValidatorLength,
    ),
  );
  return Object.keys(kept).length === 0 ? {} : { validators: kept };
}

// A redirect away from an address that carries credentials would drop them.
const credentialed = (address: string): boolean => {
  const url = URL.parse(address);
  return url !== null && (url.username !== "" || url.password !== "");
};

const without = (held: FeedState, ...fields: (keyof FeedState)[]): FeedState =>
  Object.fromEntries(
    Object.entries(held).filter(([field]) => !fields.includes(field as never)),
  );

interface Answer {
  url: string;
  movedTo: string | undefined;
  validators: Validators;
}

type Outcome =
  | { kind: "failed"; error: unknown }
  | { kind: "answered"; status: number }
  | { kind: "unchanged"; answer: Answer; body: string }
  | { kind: "unreadable"; error: unknown }
  | { kind: "elsewhere" }
  | { kind: "read"; answer: Answer; body: string; podcast: Podcast };

const readable = (outcome: Outcome): boolean =>
  outcome.kind === "read" ||
  outcome.kind === "unchanged" ||
  (outcome.kind === "answered" && outcome.status === 304);

interface Move {
  feed: Feed;
  candidate: string;
  final: string;
  listing: Listing;
}

interface Converted {
  readonly position: number;
  readonly properties: Record<string, unknown>;
}

// Converts the episodes at `order` until the time to convert runs out or they
// fill `room` characters; the rest wait for the next run. `late` counts those
// not written yet that waited for time.
export function inTurn(
  order: readonly number[],
  convert: (
    position: number,
  ) =>
    | { properties: Record<string, unknown>; dropped: number }
    | "late"
    | undefined,
  { room, written }: { room: number; written: (position: number) => boolean },
): {
  converted: Converted[];
  deferred: number[];
  late: number;
  dropped: number;
} {
  const converted: Converted[] = [];
  const deferred: number[] = [];
  let left = room;
  let full = false;
  let late = 0;
  let dropped = 0;
  for (const position of order) {
    const result = full ? "late" : convert(position);
    if (result === undefined) continue;
    if (result === "late") {
      if (!full && !written(position)) late += 1;
      deferred.push(position);
      continue;
    }
    const size = JSON.stringify(result.properties).length;
    if (size > left) {
      full = true;
      deferred.push(position);
      continue;
    }
    left -= size;
    dropped += result.dropped;
    converted.push({ position, properties: result.properties });
  }
  return { converted, deferred, late, dropped };
}

// Rows of these episodes, read by key a batch at a time so only what a run needs of each is kept.
async function rowsByKey(
  context: Context,
  ids: readonly string[],
): Promise<{ rows: Map<string, Row>; gone: Set<string> }> {
  const rows = new Map<string, Row>();
  const gone = new Set<string>();
  for (let at = 0; at < ids.length; at += inspectBatch) {
    const { items, tombstones } = await context.inspect(episodeType.id, {
      source_ids: ids.slice(at, at + inspectBatch),
    });
    for (const [id, row] of rowsOf(items)) rows.set(id, row);
    for (const tombstone of tombstones) gone.add(tombstone.key);
  }
  return { rows, gone };
}

// A show that left the list keeps the episodes Marfa holds, and none that Marfa
// refused may arrive.
async function dropDeparted(
  context: Context,
  shows: readonly Waiting[],
  following: ReadonlySet<string>,
): Promise<void> {
  const left = shows.filter(
    ({ source_id: id }) => !following.has(showIdOfRow(id)),
  );
  const refused = context
    .waiting(episodeType.id)
    .filter(
      ({ source_id: id }) =>
        ![...following].some((show) => id.startsWith(`${show}:`)),
    );
  if (left.length > 0)
    await context.archive(
      showType.id,
      left.map(({ key }) => key),
    );
  if (refused.length === 0) return;
  const { rows } = await rowsByKey(
    context,
    refused.map(({ key }) => key),
  );
  await context.archive(
    episodeType.id,
    refused.flatMap(({ key }) => (rows.has(key) ? [] : [key])),
  );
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
  // Hashes of the keys of files a person purged, or removed under an episode's old key before it was adopted.
  const ledger = new Set((state.get("removed") ?? []) as string[]);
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

  // Before any feed is read, so its scope shares no item with an unfinished one.
  if (
    context.written(transcriptType.id).length > 0 &&
    context.written(episodeType.id).length > 0
  )
    await attachTranscripts(forScope("transcripts"));

  const heldShows = await context.held(showType.id, { state: "any" });
  const shows = rowsOf(heldShows.rows);
  const showThumbnails = context.written(showType.id).includes("thumbnail");
  const episodeThumbnails = context
    .written(episodeType.id)
    .includes("thumbnail");
  const chapters = context.written(episodeType.id).includes("chapters");
  const ctx = hashed(
    JSON.stringify([
      context.written(showType.id),
      context.written(episodeType.id),
      renderVersion,
    ]),
  );
  const heldShow = (id: string, guid: string | undefined): HeldShow => ({
    id,
    guid,
    title: shows.get(`show:${id}`)?.title,
  });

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
  // Feeds that cannot be a departed show at a new address this run: a second entry for a show, an Apple link to no podcast, and one whose failure another try would not mend.
  const aside = new Set<string>();
  const duplicate = (feed: Feed, first: Feed): void => {
    aside.add(feed.key);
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
  const written = new Set<string>();
  let room = maxBackCataloguePerRun;
  let rewriteRoom = maxRewritesPerRun;
  let pendingTotal = Object.entries(saved)
    .filter(([key]) => configured.has(key))
    .reduce((sum, [, held]) => sum + (held.pending?.length ?? 0), 0);
  let read = 0;
  let tried = 0;
  for (const [turnOf, feed] of feeds.entries()) {
    const name = feedName(feed);
    let held: FeedState = { ...saved[feed.key] };
    kept[feed.key] = held;
    const unresolved = apple.unresolved.get(feed.key);
    if (unresolved !== undefined) {
      if (unresolved === "unknown") aside.add(feed.key);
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
      held.show === undefined ? undefined : `show:${held.show}`,
    );
    if (first !== undefined) {
      duplicate(feed, first);
      continue;
    }
    if (held.gone !== undefined && now - held.gone < goneRetryMs) {
      aside.add(feed.key);
      raise(context, feed, held);
      continue;
    }
    tried += 1;
    const waiting = held.pending ?? [];
    const pending =
      (back && held.complete !== true) ||
      waiting.length > 0 ||
      held.cut === true ||
      held.rewrite === true;
    const usable = !pending && held.ctx === ctx;
    // The address a first permanent redirect named, kept unless the owner's address carries credentials or a move was given up lately.
    const movedOf = (answer: Answer): { moved?: string } => {
      const to = answer.movedTo;
      if (to === undefined) return {};
      if (feed.apple !== undefined) {
        marked(apple.cache, feed);
        return {};
      }
      if (credentialed(address) || (held.noMoveUntil ?? 0) > now) return {};
      secret(to);
      log.info(`${name} has moved, and is read from its new address`);
      return { moved: to };
    };

    const readAt = async (
      from: string,
      validators: Validators | undefined,
      moved: boolean,
    ): Promise<Outcome> => {
      let fetched: Fetched;
      try {
        fetched = await fetchFeed({ url: from }, validators, allowed, signal, {
          maxBytes: maxPodcastBytes,
          userAgent: podcastsAgent,
        });
      } catch (error) {
        if (signal.aborted) throw error;
        return { kind: "failed", error };
      }
      if (!("bytes" in fetched))
        return { kind: "answered", status: fetched.status };
      const answer: Answer = {
        url: fetched.url,
        movedTo: fetched.movedTo,
        validators: fetched.validators,
      };
      const body = bytesHash(fetched.bytes);
      if (usable && held.body === body)
        return { kind: "unchanged", answer, body };
      let podcast: Podcast;
      try {
        podcast = readPodcast(
          decodeFeed(fetched.bytes, fetched.contentType),
          fetched.url,
          now,
        );
      } catch (error) {
        if (signal.aborted) throw error;
        return { kind: "unreadable", error };
      }
      if (
        held.show !== undefined &&
        (moved || answer.movedTo !== undefined) &&
        (await sameShow(
          context,
          heldShow(held.show, held.guid),
          listingOf(podcast),
        )) === "different"
      )
        return { kind: "elsewhere" };
      return { kind: "read", answer, body, podcast };
    };

    let outcome: Outcome | undefined = await readAt(
      held.moved ?? address,
      usable ? held.validators : undefined,
      held.moved !== undefined,
    );
    if (held.moved !== undefined && !readable(outcome)) {
      const original = await readAt(address, undefined, false);
      if (original.kind === "read" || original.kind === "unchanged") {
        log.info(
          `${name} could not be read at the address it moved to, so it is read at its own again`,
        );
        held = { ...without(held, "moved"), noMoveUntil: now + noMoveMs };
        kept[feed.key] = held;
        outcome = original;
      }
    }
    if (outcome.kind === "answered" && outcome.status === 410) {
      aside.add(feed.key);
      marked(apple.cache, feed);
      held = { ...without(held, "validators"), gone: now };
      kept[feed.key] = held;
      raise(context, feed, held);
      await checkpointed(feed, held);
      continue;
    }
    if (held.gone !== undefined && outcome.kind !== "failed") {
      held = without(held, "gone");
      kept[feed.key] = held;
    }
    switch (outcome.kind) {
      case "failed": {
        const why = refusal(outcome.error);
        if (why !== undefined) aside.add(feed.key);
        log.condition(
          why === undefined ? `unreachable:${feed.key}` : `refused:${feed.key}`,
          `${name} ${why ?? `could not be fetched: ${failureOf(outcome.error)}`}`,
        );
        break;
      }
      case "answered":
        if (outcome.status === 304) read += 1;
        else {
          if (!mends(outcome.status)) aside.add(feed.key);
          if (outcome.status === 404) marked(apple.cache, feed);
          log.condition(
            `status:${feed.key}`,
            `${name} answered ${String(outcome.status)}`,
          );
        }
        break;
      case "unreadable": {
        aside.add(feed.key);
        const why = refusal(outcome.error);
        log.condition(
          why === undefined ? `unreadable:${feed.key}` : `refused:${feed.key}`,
          `${name} ${why ?? (outcome.error instanceof NotRss ? "is not an RSS feed" : "could not be read as an RSS feed")}`,
        );
        break;
      }
      case "elsewhere":
        log.condition(
          `moved-elsewhere:${feed.key}`,
          `${name} now redirects to a different podcast, so nothing is written from it`,
        );
        break;
      case "unchanged":
        read += 1;
        held = {
          ...held,
          ...withValidators(outcome.answer.validators),
          ...movedOf(outcome.answer),
        };
        kept[feed.key] = held;
        break;
      case "read":
        break;
    }
    if (outcome.kind !== "read") {
      raise(context, feed, held);
      continue;
    }

    const { answer, body } = outcome;
    let podcast: Podcast | undefined = outcome.podcast;
    const candidate = podcast.show.newFeedUrl;
    // eslint-disable-next-line no-useless-assignment -- lets the parsed feed go before its episodes are written
    outcome = undefined;
    const final = feedKey(answer.url);
    const listing = listingOf(podcast);
    const other = claim(feed, final, listing.guid);
    if (other !== undefined) {
      duplicate(feed, other);
      continue;
    }
    const showId =
      held.show ??
      (await identify(context, {
        feed,
        final,
        marks: [feed.key, feedKey(address), final],
        listing,
        podcast,
        shows,
        heldShow,
        departed,
        address,
        siblings: feeds
          .filter((one) => one !== feed)
          .flatMap((one) => saved[one.key] ?? []),
      }));
    const owner = claim(feed, `show:${showId}`);
    if (owner !== undefined) {
      kept[feed.key] = { ...held, show: showId };
      duplicate(feed, owner);
      continue;
    }
    const showKey = `show:${showId}`;
    const origin = new URL(answer.url).origin;
    const considerMove = (next: FeedState): void => {
      if (
        candidate !== undefined &&
        !credentialed(address) &&
        feedKey(candidate) !== final &&
        (next.noMoveUntil ?? 0) <= now &&
        hashed(candidate) !== held.refusedMove
      ) {
        moves.push({ feed, candidate, final, listing });
      }
    };
    const keys = podcast.episodes.map((episode) => short(episode.key));
    const marks: Mark[] = podcast.episodes.map((episode, at) => ({
      key: keys[at] ?? "",
      hash: hash48(JSON.stringify([ctx, feed.key, origin, episode])),
    }));
    const digest = digestOf(
      hash48(JSON.stringify([ctx, feed.key, origin, podcast.show])),
      marks,
    );
    if (usable && held.digest === digest) {
      held = {
        ...without(held, "rekeyed"),
        ...withValidators(answer.validators),
        ...movedOf(answer),
        body,
      };
      kept[feed.key] = held;
      read += 1;
      raise(context, feed, held);
      considerMove(held);
      continue;
    }

    const listed = podcast.episodes.map((episode, at) => ({
      date: episode.date,
      key: keys[at] ?? "",
    }));
    const idOf = (position: number): string =>
      `${showId}:${podcast?.episodes[position]?.key ?? ""}`;

    const ties = tiesOf(listed, held.floor);
    const tied = await rowsByKey(context, ties.map(idOf));
    const waitingKeys = new Set(waiting);
    const admit = new Set([
      ...keys.flatMap((key, position) =>
        waitingKeys.has(key) ? [position] : [],
      ),
      ...ties.filter(
        (position) =>
          tied.rows.has(idOf(position)) || tied.gone.has(idOf(position)),
      ),
    ]);
    const chosen = selection(listed, held.floor, {
      backCatalogue: back,
      room,
      admit,
    });
    const taken = chosen.order.slice(0, chosen.take);
    const { rows, gone } = await rowsByKey(
      context,
      taken.map(idOf).filter((id) => !tied.rows.has(id)),
    );
    for (const [id, row] of tied.rows) rows.set(id, row);
    for (const id of tied.gone) gone.add(id);
    const isWritten = (position: number): boolean => rows.has(idOf(position));
    const unwritten = taken.filter((position) => !isWritten(position));
    const known = taken.filter(
      (position) => isWritten(position) && !gone.has(idOf(position)),
    );
    const markAt = (position: number): Mark & { position: number } => ({
      key: keys[position] ?? "",
      hash: marks[position]?.hash ?? "",
      position,
    });

    // Until a show is known to be rekeyed, only newcomers the floor admits can show its keys changed: back catalogue is new by nature.
    const admitted = new Set(chosen.order.slice(0, chosen.window));
    const standing = (held.rekeyed ?? 0) > 0;
    let adopted = new Map<string, string>();
    if (
      standing
        ? unwritten.length > 0
        : unwritten.filter((position) => admitted.has(position)).length >=
          Math.min(3, podcast.episodes.length)
    ) {
      const datedOf = (position: number) => {
        const episode = podcast?.episodes[position];
        return {
          source_id: idOf(position),
          title: episode?.title,
          published_at:
            episode?.date === undefined
              ? undefined
              : new Date(episode.date).toISOString(),
        };
      };
      const inFeed = new Set(podcast.episodes.map((_, at) => idOf(at)));
      adopted = adoptions(
        unwritten.map(datedOf),
        {
          listed: podcast.episodes.map((_, at) => datedOf(at)),
          held: (await episodesOf(context, showId)).filter(
            (one) => !inFeed.has(one.source_id),
          ),
        },
        standing,
      );
      for (const [id, row] of (await rowsByKey(context, [...adopted.values()]))
        .rows)
        rows.set(id, row);
    }
    const rekeyed = standing
      ? (held.rekeyed ?? 0) - 1
      : adopted.size > 0
        ? maxRekeyedRuns
        : 0;

    const knownMarks = known.map(markAt);
    const buckets = judged(held.buckets, knownMarks);
    const rewriting = rewrites(
      buckets,
      knownMarks,
      shareOf(
        rewriteRoom,
        feeds.slice(turnOf).filter((one) => saved[one.key]?.rewrite === true)
          .length,
      ),
      rewriteRoom,
    );
    const order = [
      ...unwritten.filter((position) => waitingKeys.has(keys[position] ?? "")),
      ...unwritten.filter((position) => !waitingKeys.has(keys[position] ?? "")),
      ...rewriting.map(({ position }) => position),
    ];

    const converting = { spent: 0, budget: podcastConversionMs };
    const counts = { unconverted: 0, substituted: 0, late: 0 };
    const shown = withinFieldLength({
      ...showProperties(podcast.show, converting, counts),
      feed_hash: feed.key,
      feed_origin: origin,
    });
    const target = [{ type: showType.id, id: showKey }];
    const turn = inTurn(
      order,
      (position) => {
        const episode = podcast?.episodes[position];
        if (episode === undefined) return undefined;
        const properties = episodeProperties(episode, converting, counts);
        return properties === "late"
          ? "late"
          : withinFieldLength({
              ...properties,
              feed_hash: feed.key,
              feed_origin: origin,
            });
      },
      {
        room: maxResultChars - JSON.stringify(shown.properties).length,
        written: (position) =>
          isWritten(position) || adopted.has(idOf(position)),
      },
    );
    const { deferred, late } = turn;
    const dropped = shown.dropped + turn.dropped;
    const entries: Entry[] = turn.converted.map(({ position, properties }) => ({
      source_id: idOf(position),
      properties,
      connections: { "in-collection": target },
    }));
    const converted = new Set(
      turn.converted.map(({ position }) => keys[position] ?? ""),
    );
    rewriteRoom -= known.filter((position) =>
      converted.has(keys[position] ?? ""),
    ).length;
    const stored = settled(
      buckets,
      knownMarks,
      converted,
      unwritten
        .filter(
          (position) =>
            converted.has(keys[position] ?? "") && !gone.has(idOf(position)),
        )
        .map(markAt),
    );
    const deferredNew = deferred.filter((position) => !isWritten(position));
    const pendingRoom = Math.max(
      0,
      Math.min(maxPendingPerFeed, maxPending - (pendingTotal - waiting.length)),
    );
    const nextPending = deferredNew.slice(0, pendingRoom);
    pendingTotal += nextPending.length - waiting.length;
    const rankOf = new Map(
      chosen.order.map((position, rank) => [position, rank]),
    );
    const cut = deferredNew
      .slice(pendingRoom)
      .map((position) => rankOf.get(position) ?? 0);

    podcast = undefined;
    const writing = new Set(entries.map((entry) => entry.source_id));
    const moved = new Map([...adopted].filter(([id]) => writing.has(id)));
    const adoptedEpisodes = new Map(
      entries.flatMap((entry) =>
        adopted.has(entry.source_id)
          ? [[entry.source_id, entry.properties] as const]
          : [],
      ),
    );
    for (const id of await carryFollowers(
      context,
      moved,
      followers.filter(({ type }) => context.written(type).length > 0),
      (id) => adoptedEpisodes.get(id),
    ))
      ledger.add(hashed(id));
    // A file a person removed stays removed under the episode's new key, whether or not its kind is on.
    for (const { suffix } of followers)
      for (const [now, old] of moved)
        if (ledger.has(hashed(`${old}${suffix}`)))
          ledger.add(hashed(`${now}${suffix}`));
    // A feed read after this one may fail the run, and its checkpoint commits the state as it stands.
    state.setFromRead("removed", [...ledger].slice(-maxRemovals));
    const showEntry = carried(
      { source_id: showKey, properties: shown.properties },
      shows.get(showKey),
      undefined,
      { thumbnails: showThumbnails, chapters: false },
    );
    const showNow = rowOf(showEntry.properties, "active");
    const episodeEntries = entries.map((entry) => {
      const was = moved.get(entry.source_id);
      return carried(
        was === undefined ? entry : { ...entry, movedFrom: was },
        rows.get(was ?? entry.source_id),
        showNow,
        { thumbnails: episodeThumbnails, chapters },
      );
    });
    entries.length = 0;
    rows.clear();
    signal.throwIfAborted();
    const scope = forScope(feed.key);
    await scope.upsert(showType.id, [showEntry]);
    await scope.upsert(episodeType.id, episodeEntries);
    shows.set(showKey, showNow);
    written.add(showKey);

    const after = floorAfter(
      chosen,
      held.floor,
      cut.length === 0 ? undefined : Math.min(...cut),
    );
    room -= Math.max(0, chosen.take - chosen.window);
    const next: FeedState = {
      show: showId,
      final,
      ...(listing.guid !== undefined && { guid: listing.guid }),
      ...(held.moved !== undefined && { moved: held.moved }),
      ...(held.noMoveUntil !== undefined &&
        held.noMoveUntil > now && { noMoveUntil: held.noMoveUntil }),
      ...(held.refusedMove !== undefined && { refusedMove: held.refusedMove }),
      ...withValidators(answer.validators),
      ...movedOf(answer),
      body,
      ctx,
      digest,
      buckets: stored.buckets,
      ...(stored.dirty && { rewrite: true as const }),
      ...(after.floor !== undefined && { floor: after.floor }),
      ...(after.complete && { complete: true as const }),
      ...(nextPending.length > 0 && {
        pending: nextPending.map((position) => keys[position] ?? ""),
      }),
      ...(cut.length > 0 && { cut: true as const }),
      ...(rekeyed > 0 &&
        (deferredNew.length > 0 || (back && !after.complete)) && { rekeyed }),
      ...(dropped > 0 && { dropped }),
      ...(counts.unconverted > 0 && { unconverted: counts.unconverted }),
      ...(counts.substituted > 0 && { substituted: counts.substituted }),
      ...(late > 0 && { late }),
    };
    kept[feed.key] = next;
    read += 1;
    raise(context, feed, next);
    await checkpointed(feed, next);
    considerMove(next);
  }

  for (const move of moves)
    await follow(context, move, kept, apple.cache, allowed, heldShow, now);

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
  // A feed that did not change hands over no show.
  context.stillThere(
    showType.id,
    [...following].map((show) => `show:${show}`),
  );
  departed = departed
    .filter(
      (record) =>
        !following.has(record.show) &&
        (record.archived !== 1 || now - record.left < departedMs),
    )
    .sort((a, b) => b.left - a.left)
    .slice(0, maxDeparted);
  // A feed not read yet may be a departed show at a new address.
  const unsettled = feeds.filter(
    (feed) => !aside.has(feed.key) && kept[feed.key]?.show === undefined,
  );
  const active = (record: Departed): boolean =>
    shows.get(`show:${record.show}`)?.state === "active";
  const archiving = departed.filter(
    (record) => record.archived !== 1 && active(record),
  );
  // While the kind is off, no show is read, so none can be told as archived.
  if (unsettled.length === 0 && context.written(showType.id).length > 0) {
    for (const record of departed) if (!active(record)) record.archived = 1;
    if (archiving.length > 0)
      await context.archive(
        showType.id,
        archiving.map((record) => `show:${record.show}`),
      );
  } else if (archiving.length > 0) {
    for (const feed of unsettled)
      log.condition(
        `archives-held:${feed.key}`,
        plural(
          archiving.length,
          `a show removed from podcasts_feeds is not archived while ${feedName(feed)} cannot be read, since it may be that show at a new address`,
          `# shows removed from podcasts_feeds are not archived while ${feedName(feed)} cannot be read, since it may be one of them at a new address`,
        ),
      );
  }

  if (unsettled.length === 0)
    await dropDeparted(context, heldShows.waiting, following);

  state.set("feeds", kept);
  state.set("departed", departed);
  state.setFromRead("apple", apple.cache);

  await extras(context, {
    shows,
    written,
    allowed,
    now,
    kinds: { shows: showThumbnails, episodes: episodeThumbnails },
    chapters,
    files: {
      transcripts: context.written(transcriptType.id).length > 0,
      audio: context.written(audioType.id).length > 0,
      capMb: env.podcasts_audio_max_mb,
      removed: ledger,
    },
  });
  state.setFromRead("removed", [...ledger].slice(-maxRemovals));
}

// Thumbnails, chapters, transcripts and audio are made after the feeds are read, a show's episodes at a time.
async function extras(
  context: Context,
  {
    shows,
    written,
    allowed,
    now,
    kinds,
    chapters,
    files,
  }: {
    shows: ReadonlyMap<string, Row>;
    written: ReadonlySet<string>;
    allowed: PrivateHosts;
    now: number;
    kinds: { shows: boolean; episodes: boolean };
    chapters: boolean;
    files: {
      transcripts: boolean;
      audio: boolean;
      capMb: number;
      removed: Set<string>;
    };
  },
): Promise<void> {
  const { state, log, signal, forScope } = context;
  const held = (state.get("extras") ?? {}) as {
    at?: number;
    left?: true;
    cursor?: string;
    kinds?: string;
    large?: number;
    short?: number;
    waiting?: number;
    partial?: true;
  };
  const report = ({
    large = 0,
    short = 0,
    waiting = 0,
    partial,
  }: typeof held): void => {
    if (large > 0)
      log.condition(
        "audio:too-large",
        plural(
          large,
          `an episode's audio is larger than podcasts_audio_max_mb (${String(files.capMb)} MB), so it is not saved; raise the setting to save it`,
          `# episodes' audio is larger than podcasts_audio_max_mb (${String(files.capMb)} MB), so it is not saved; raise the setting to save it`,
        ),
      );
    if (short > 0)
      log.condition(
        "audio:too-short",
        plural(
          short,
          "an episode's audio is far shorter than its feed says, so it is not saved; the feed may overstate the duration",
          "# episodes' audio is far shorter than their feeds say, so it is not saved; a feed may overstate the duration",
        ),
      );
    if (waiting > 0)
      log.condition("audio:waiting", waitingText(waiting, partial === true));
  };
  // A person moves an episode to the library at any time, so while audio is saved the sweep comes round every hour, else every day.
  const fileKinds = `${files.audio ? `a${String(files.capMb)}` : ""}${files.transcripts ? "t" : ""}`;
  if (
    written.size === 0 &&
    held.left !== true &&
    (held.kinds ?? "") === fileKinds &&
    now - (held.at ?? 0) < (files.audio ? hour : day)
  ) {
    report(held);
    return;
  }
  const thumbnailRefusals = (state.get("thumbnail_refusals") ??
    {}) as ThumbnailRefusals;
  const thumbnails =
    kinds.shows || kinds.episodes
      ? thumbnailPass(context, {
          kinds,
          privateHosts: allowed,
          refusals: thumbnailRefusals,
        })
      : undefined;
  const chapterScope = forScope("chapters");
  const chapterPass = chapters
    ? chaptersPass(context, {
        privateHosts: allowed,
        refusals:
          (
            chapterScope.state.get("chapters") as
              { refusals?: ChapterRefusals } | undefined
          )?.refusals ?? {},
      })
    : undefined;
  // Files are written through the run itself, not a scope, so a file that
  // cannot be fetched raises the kit's file-unloaded condition and holds back
  // no checkpoint. What the pass learned from hosts and from Marfa is kept with
  // setFromRead, so a refused row elsewhere in the run costs it nothing.
  const audio = files.audio
    ? audioPass(context, {
        privateHosts: allowed,
        refusals: refusalsIn(state.get("audio_refusals")),
        removed: files.removed,
        capMb: files.capMb,
      })
    : undefined;
  const transcriptPass = files.transcripts
    ? transcriptsPass(context, {
        privateHosts: allowed,
        refusals: refusalsIn(state.get("transcript_refusals")),
        removed: files.removed,
        audio: files.audio,
      })
    : undefined;
  // Audio first, so a transcript saved with it derives from it.
  const passes: Pass[] = [
    thumbnails,
    chapterPass,
    audio,
    transcriptPass,
  ].filter((pass): pass is NonNullable<typeof pass> => pass !== undefined);
  if (passes.length === 0) return;
  // A thumbnail or chapters that cannot be made leave the row as it was and are no condition.
  let swept: { whole: boolean; cursor?: string } = { whole: false };
  try {
    swept = await sweep(
      context,
      new Map([...shows].filter(([, row]) => row.state !== "trashed")),
      passes,
      { first: written, cursor: held.cursor },
    );
  } catch (error) {
    if (signal.aborted) throw error;
    log.info(
      `thumbnails, chapters, transcripts and audio: not all done this run: ${failureOf(error)}`,
    );
  }
  if (thumbnails !== undefined) {
    state.set("thumbnail_refusals", thumbnailRefusals);
    const { made, refused, left } = thumbnails.done;
    log.info(
      `thumbnails: ${String(made)} made, ${String(refused)} refused, ${String(left)} left for the next run`,
    );
  }
  if (chapterPass !== undefined) {
    const saved = await chapterScope.state.checkpoint("chapters", {
      refusals: chapterPass.refusals(),
    });
    if (!saved.committed)
      log.condition(
        "progress:chapters",
        `chapters files that could not be read are asked for again next run, since when to ask was not saved (${saved.reason})`,
      );
    const { made, refused, left } = chapterPass.done;
    log.info(
      `chapters: ${String(made)} read, ${String(refused)} refused, ${String(left)} left for the next run`,
    );
  }
  for (const [pass, name, refusals] of [
    [transcriptPass, "transcripts", "transcript_refusals"],
    [audio, "audio", "audio_refusals"],
  ] as const) {
    if (pass === undefined) continue;
    state.setFromRead(refusals, pass.refusals());
    const { made, refused, left } = pass.done;
    log.info(
      `${name}: ${String(made)} saved, ${String(refused)} refused, ${String(left)} left for the next run`,
    );
  }
  const counts = {
    ...(audio !== undefined &&
      audio.done.large > 0 && { large: audio.done.large }),
    ...(audio !== undefined &&
      audio.done.short > 0 && { short: audio.done.short }),
    ...(audio !== undefined &&
      audio.done.left > 0 && {
        waiting: audio.done.left,
        ...(!swept.whole && { partial: true as const }),
      }),
  };
  report(counts);
  const left = !swept.whole || passes.some((pass) => pass.done.left > 0);
  state.setFromRead("extras", {
    at: now,
    kinds: fileKinds,
    ...(left && { left: true }),
    ...(swept.cursor !== undefined && { cursor: swept.cursor }),
    ...counts,
  });
}

async function identify(
  context: Context,
  {
    feed,
    final,
    marks,
    listing,
    podcast,
    shows,
    heldShow,
    departed,
    address,
    siblings,
  }: {
    feed: Feed;
    final: string;
    marks: string[];
    listing: Listing;
    podcast: Podcast;
    shows: ReadonlyMap<string, Row>;
    heldShow: (id: string, guid: string | undefined) => HeldShow;
    departed: readonly Departed[];
    address: string;
    // Saved states of the other feeds the owner lists.
    siblings: readonly FeedState[];
  },
): Promise<string> {
  for (const [id, row] of shows)
    if (row.hash === feed.key) return showIdOfRow(id);
  const followed = siblings.flatMap((one) =>
    one.show === undefined ? [] : [{ ...one, show: one.show }],
  );
  const sibling = followed.find(
    (one) =>
      one.final === final ||
      (listing.guid !== undefined && one.guid === listing.guid),
  );
  if (sibling !== undefined) return sibling.show;
  const listed = await sameShowOf(
    context,
    followed.map((one) => heldShow(one.show, one.guid)),
    listing,
  );
  if (listed !== undefined) return listed;
  for (const record of departed) {
    if (record.h.some((mark) => marks.includes(mark))) return record.show;
    if (listing.guid !== undefined && record.g === listing.guid)
      return record.show;
  }
  const left = await sameShowOf(
    context,
    departed.map((record) => heldShow(record.show, record.g)),
    listing,
  );
  if (left !== undefined) return left;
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
  allowed: PrivateHosts,
  heldShow: (id: string, guid: string | undefined) => HeldShow,
  now: number,
): Promise<void> {
  const { feed, candidate } = move;
  const held = kept[feed.key];
  if (held?.show === undefined) return;
  const name = feedName(feed);
  let podcast: Podcast | undefined;
  let final: string | undefined;
  try {
    const fetched = await fetchFeed(
      { url: candidate },
      undefined,
      allowed,
      context.signal,
      { maxBytes: maxPodcastBytes, userAgent: podcastsAgent },
    );
    if ("bytes" in fetched) {
      final = fetched.url;
      podcast = readPodcast(
        decodeFeed(fetched.bytes, fetched.contentType),
        fetched.url,
        now,
      );
    }
  } catch (error) {
    if (context.signal.aborted) throw error;
  }
  if (podcast === undefined || final === undefined) return;
  if (feedKey(final) === move.final) {
    kept[feed.key] = { ...held, noMoveUntil: now + noMoveMs };
    return;
  }
  if (
    (await sameShow(
      context,
      heldShow(held.show, held.guid),
      listingOf(podcast),
    )) === "different"
  ) {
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
  if (candidate.length >= 8) context.secret(candidate);
  context.log.info(
    `${name} has moved, and is read from its new address from the next run`,
  );
  kept[feed.key] = { ...without(held, "validators", "body"), moved: candidate };
}

// An Apple link is looked up again rather than following its feed's own word.
function marked(cache: AppleCache, feed: Feed): void {
  const cached = feed.apple === undefined ? undefined : cache[feed.apple.id];
  if (feed.apple !== undefined && cached !== undefined)
    cache[feed.apple.id] = { ...cached, r: 1 };
}
