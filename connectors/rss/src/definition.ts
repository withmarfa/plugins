import { defineConnector, type TypeDefinition } from "@withmarfa/connector";
import {
  BodyTooLarge,
  FetchRefused,
  SandboxRefused,
} from "@withmarfa/connector/fetch";
import { RefusedAddress } from "@withmarfa/connector/network";
import type { ThumbnailRefusals } from "@withmarfa/connector/thumbnails";
import {
  failureOf,
  fetchFeed,
  maxFeedAttributes,
  maxFeedBytes,
  maxFeedElements,
  maxFeedEntries,
  maxFieldLength,
  maxRedirects,
  maxResultChars,
  TooManyAttributes,
  TooManyElements,
  TooManyEntries,
  type Validators,
} from "@withmarfa/feeds";
import {
  entryFields,
  feedList,
  feedName,
  privateHosts,
  renderVersion,
  type Feed,
} from "./feeds.js";
import { readDocument, TooBig } from "./parse.js";
import {
  attachedTo,
  carrying,
  keptBy,
  naming,
  manifestField,
  pictureKind,
  pictureTypeId,
  readEntries,
  savePictures,
} from "./pictures.js";
import rssEntry from "./rss.entry.json" with { type: "json" };
import { makeThumbnails } from "./thumbnails.js";

interface FeedState {
  validators?: Validators;
  address?: string;
  key?: string;
  // A row in the bin or purged stays under an earlier key, so every read names them.
  was?: string[];
  shared?: string[];
  unkeyed?: number;
  repeated?: number;
  dropped?: number;
  unconverted?: number;
  substituted?: number;
  late?: number;
  // Validators from an older `renderVersion`, or from before `written` answered something else, are not sent, so the feed is read whole.
  render?: number;
  written?: string;
  declared?: string;
  left?: string;
  // Its address answered 410: it is not read again while `address` stays the one that answered.
  gone?: true;
  moved?: true;
}

const maxDeparted = 100;

const thumbnailField = "thumbnail";

function refusal(error: unknown): string | undefined {
  if (error instanceof BodyTooLarge) {
    return `is larger than ${String(maxFeedBytes / 1024 / 1024)} MiB, so it is skipped`;
  }
  if (error instanceof TooManyEntries) {
    return `carries more than ${String(maxFeedEntries)} entries, so it is skipped`;
  }
  if (error instanceof TooManyElements) {
    return `holds more than ${String(maxFeedElements)} elements, so it is skipped`;
  }
  if (error instanceof TooManyAttributes) {
    return `holds more than ${String(maxFeedAttributes)} attributes, so it is skipped`;
  }
  if (error instanceof SandboxRefused) {
    return `could not be reached: ${error.message}, which the connector reaches only while rss_private_hosts names it`;
  }
  if (error instanceof RefusedAddress) {
    return error.hop === 0
      ? "is on this machine or a private network, which is read only when rss_private_hosts names its host"
      : "redirected to an address on this machine or a private network, which is not followed";
  }
  if (error instanceof FetchRefused && error.reason === "too_many_redirects") {
    return `redirected more than ${String(maxRedirects)} times, so it is skipped`;
  }
  if (error instanceof TooBig) {
    return `reads to more than ${String(maxResultChars / 1024 / 1024)} Mi characters of entries, so it is skipped`;
  }
  return undefined;
}

export function connector() {
  return defineConnector({
    name: "rss",
    title: "RSS",
    mark: "simple-icons:rss",
    maker: "WithMarfa",
    description: "Entries from Atom, RSS and JSON feeds.",
    source: "rss",
    sourceName: "RSS",
    sourceMark: "simple-icons:rss",
    readme: "connectors/rss/README.md",
    types: [
      {
        name: "entry",
        direction: "in",
        // Imported JSON widens every string; the check on start holds the file to the server's.
        type: rssEntry as TypeDefinition,
        fields: [...entryFields, manifestField, thumbnailField],
        readOnly: [manifestField, thumbnailField],
        derived: [manifestField, thumbnailField],
        readsBack: ["feed_origin", "image_url", manifestField],
      },
      pictureKind,
    ],
    connections: [attachedTo],
    settings: [
      {
        name: "rss_feeds",
        label: "Feed addresses",
        kind: "text",
        // A secret, since a private feed's address carries its token.
        secret: true,
        multiline: true,
        required: true,
      },
      { name: "rss_private_hosts", label: "Private hosts", kind: "text" },
    ],
    checkEnv(env) {
      feedList(env.rss_feeds);
      privateHosts(env.rss_private_hosts);
    },
    async run(context) {
      const { env, signal, state, log, forScope } = context;
      const feeds = feedList(env.rss_feeds);
      const allowed = privateHosts(env.rss_private_hosts);
      const thumbnails = context.written(rssEntry.id).includes(thumbnailField);
      const keepsText = context.written(rssEntry.id).includes("body");
      const writtenNow = context.written(rssEntry.id).join(",");
      const known = (state.get("feeds") ?? {}) as Record<string, FeedState>;
      const configured = new Set(feeds.map((feed) => feed.key));
      const claimed = new Set<string>();
      const kept: Record<string, FeedState> = {};
      const declaredBy = new Map<string, Feed>();
      const holders = new Map<string, Set<string>>();
      for (const [id, held] of Object.entries(known)) {
        for (const key of [held.key ?? [], held.was ?? []].flat()) {
          holders.set(key, (holders.get(key) ?? new Set()).add(id));
        }
      }

      // A feed renamed in the same edit finds its rows by its address; one that left the list is found again by its key alone, since another account can be read at the same address.
      const previous = (feed: Feed): { held: FeedState; id?: string } => {
        const own = known[feed.key];
        if (own !== undefined) {
          claimed.add(feed.key);
          const held: FeedState = { ...own, address: own.address ?? feed.key };
          Reflect.deleteProperty(held, "left");
          return { held, id: feed.key };
        }
        for (const [id, held] of Object.entries(known)) {
          if (
            configured.has(id) ||
            claimed.has(id) ||
            held.left !== undefined
          ) {
            continue;
          }
          const address = held.address ?? id;
          if (address === feed.address) {
            claimed.add(id);
            return { held: { ...held, address }, id };
          }
        }
        return { held: {} };
      };
      const records = new Map(feeds.map((feed) => [feed, previous(feed)]));

      // Rows move from an earlier key only when this feed alone held it.
      const sharedWith = (key: string, id: string | undefined): boolean =>
        configured.has(key) ||
        [...(holders.get(key) ?? [])].some((holder) => holder !== id);

      const now = new Date().toISOString();
      const departed = Object.entries(known)
        .filter(([id]) => !claimed.has(id) && !configured.has(id))
        .map(([id, held]): [string, FeedState] => [
          id,
          {
            ...(held.address !== undefined && { address: held.address }),
            ...(held.key !== undefined && { key: held.key }),
            ...(held.was !== undefined && { was: held.was }),
            ...(held.shared !== undefined && { shared: held.shared }),
            left: held.left ?? now,
          },
        ])
        .sort(([, a], [, b]) => (b.left ?? "").localeCompare(a.left ?? ""))
        .slice(0, maxDeparted);

      // A feed not read this run (304 or failed) raises its conditions again;
      // the kit would otherwise take them as cleared.
      const raise = (feed: Feed, held: FeedState): void => {
        const name = feedName(feed);
        // An unnamed feed is known by its address, so a new one would read as a
        // new feed.
        const unnamed = feed.key === feed.address;
        const steps =
          "give it a name no other feed has had (name=address) in rss_feeds, let it run once, then change the address";
        if (held.moved === true) {
          log.condition(
            `moved:${feed.key}`,
            unnamed
              ? `${name} has moved permanently, and is followed. To update its address, ${steps}`
              : `${name} has moved permanently, and is followed; update its address in rss_feeds`,
          );
        }
        if (held.gone === true && held.address === feed.address) {
          log.condition(
            `gone:${feed.key}`,
            `${name} answered 410, so it is not read again while its address stays the same. ${
              unnamed
                ? `Remove it from rss_feeds, or, if the feed has a new address, ${steps}`
                : "Remove it from rss_feeds, or change its address if the feed has a new one"
            }`,
          );
        }
        const long = held.dropped ?? 0;
        if (long > 0) {
          log.condition(
            `long:${feed.key}`,
            long === 1
              ? `a value in ${name} is longer than ${String(maxFieldLength)} characters, and is left out`
              : `${String(long)} values in ${name} are longer than ${String(maxFieldLength)} characters, and are left out`,
          );
        }
        const unconverted = held.unconverted ?? 0;
        if (unconverted > 0) {
          log.condition(
            `unconverted:${feed.key}`,
            unconverted === 1
              ? `an entry in ${name} has markup too large, too complex or too deeply nested to convert, and its body is left out`
              : `${String(unconverted)} entries in ${name} have markup too large, too complex or too deeply nested to convert, and their bodies are left out`,
          );
        }
        const substituted = held.substituted ?? 0;
        if (substituted > 0) {
          log.condition(
            `substituted:${feed.key}`,
            substituted === 1
              ? `an entry in ${name} has markup too large, too complex or too deeply nested to convert, and its plain text content is its body instead`
              : `${String(substituted)} entries in ${name} have markup too large, too complex or too deeply nested to convert, and their plain text content is their body instead`,
          );
        }
        const late = held.late ?? 0;
        if (late > 0) {
          log.condition(
            `late:${feed.key}`,
            late === 1
              ? `${name} ran out of time to convert its markup, so an entry is not written yet and the feed is read again next run`
              : `${name} ran out of time to convert its markup, so ${String(late)} entries are not written yet and the feed is read again next run`,
          );
        }
        const repeated = held.repeated ?? 0;
        if (repeated > 0) {
          log.condition(
            `repeated:${feed.key}`,
            repeated === 1
              ? `an entry in ${name} shares an ID with another entry and is left out; of entries with one ID, the latest dated is kept, or the last listed where their dates don't tell them apart`
              : `${String(repeated)} entries in ${name} share an ID with another entry and are left out; of entries with one ID, the latest dated is kept, or the last listed where their dates don't tell them apart`,
          );
        }
        const count = held.unkeyed ?? 0;
        if (count > 0) {
          log.condition(
            `unkeyed:${feed.key}`,
            count === 1
              ? `an entry in ${name} has no id or link to be known by, or only one over 100,000 characters, and is left out`
              : `${String(count)} entries in ${name} have no id or link to be known by, or only one over 100,000 characters, and are left out`,
          );
        }
        if ((held.shared ?? []).length > 0) {
          log.condition(
            `shared:${feed.key}`,
            `rows written for ${name} before share their key with another feed's, so they are left as they are and its entries are written anew`,
          );
        }
        if (held.declared === undefined) return;
        const first = declaredBy.get(held.declared);
        if (first === undefined) {
          declaredBy.set(held.declared, feed);
          return;
        }
        log.condition(
          `same-id:${feed.key}`,
          `${name} declares the same feed id as ${feedName(first)}, and each keeps its own entries`,
        );
      };

      // A checkpoint replaces the whole value, so the candidate is the last
      // acknowledged one with this feed's entry alone changed.
      const checkpointed = async (
        feed: Feed,
        id: string | undefined,
        next: FeedState,
      ) => {
        const scope = forScope(feed.key);
        const saved = {
          ...((scope.state.get("feeds") ?? {}) as Record<string, FeedState>),
        };
        if (id !== undefined && id !== feed.key) {
          Reflect.deleteProperty(saved, id);
        }
        saved[feed.key] = next;
        return scope.state.checkpoint("feeds", saved);
      };

      let read = 0;
      for (const feed of feeds) {
        const name = feedName(feed);
        const { held, id } = records.get(feed) ?? { held: {} };
        const earlier = [
          ...new Set([
            ...(held.key === undefined ? [] : [held.key]),
            ...(held.was ?? []),
          ]),
        ].filter((key) => key !== feed.key);
        const shared = [
          ...new Set([
            ...(held.shared ?? []),
            ...earlier.filter((key) => sharedWith(key, id)),
          ]),
        ];
        const was = earlier.filter((key) => !shared.includes(key));
        let carried: FeedState = {
          ...held,
          ...(was.length > 0 && { was }),
          ...(shared.length > 0 && { shared }),
        };
        kept[feed.key] = carried;
        // Saved before the read, so a new name holds though no feed can be read.
        if (id !== undefined && id !== feed.key)
          await checkpointed(feed, id, carried);
        if (held.gone === true && held.address === feed.address) {
          raise(feed, carried);
          continue;
        }
        let fetched;
        try {
          // Rows not yet under this key are read whole, so they move now.
          fetched = await fetchFeed(
            feed,
            held.address === feed.address &&
              held.key === feed.key &&
              held.render === renderVersion &&
              held.written === writtenNow
              ? held.validators
              : undefined,
            allowed,
            signal,
          );
        } catch (error) {
          if (signal.aborted) throw error;
          const why = refusal(error);
          log.condition(
            why === undefined
              ? `unreachable:${feed.key}`
              : `refused:${feed.key}`,
            `${name} ${why ?? `could not be fetched: ${failureOf(error)}`}`,
          );
          raise(feed, carried);
          continue;
        }
        carried = { ...carried };
        if (fetched.moved) carried.moved = true;
        else Reflect.deleteProperty(carried, "moved");
        kept[feed.key] = carried;
        if (fetched.status === 410) {
          Reflect.deleteProperty(carried, "validators");
          carried = { ...carried, address: feed.address, gone: true };
          kept[feed.key] = carried;
          raise(feed, carried);
          await checkpointed(feed, id, carried);
          continue;
        }
        if (fetched.status === 304) {
          read += 1;
          raise(feed, carried);
          continue;
        }
        if (!("bytes" in fetched)) {
          log.condition(
            `status:${feed.key}`,
            `${name} answered ${String(fetched.status)}`,
          );
          raise(feed, carried);
          continue;
        }
        let parsed;
        try {
          parsed = readDocument(
            {
              feed,
              bytes: fetched.bytes,
              contentType: fetched.contentType,
              documentUrl: fetched.url,
            },
            signal,
          );
        } catch (error) {
          if (signal.aborted) throw error;
          const why = refusal(error);
          log.condition(
            why === undefined
              ? `unreadable:${feed.key}`
              : `refused:${feed.key}`,
            `${name} ${why ?? "is not an Atom, RSS or JSON feed"}`,
          );
          raise(feed, carried);
          continue;
        }
        // A feed that ran out of time has entries left unwritten, so its server
        // saying it has not changed must not end the next read.
        const now: FeedState = {
          ...(parsed.late === 0 && { validators: fetched.validators }),
          render: renderVersion,
          written: writtenNow,
          address: feed.address,
          key: feed.key,
          ...(was.length > 0 && { was }),
          ...(shared.length > 0 && { shared }),
          ...(fetched.moved && { moved: true as const }),
          ...(parsed.unkeyed > 0 && { unkeyed: parsed.unkeyed }),
          ...(parsed.repeated > 0 && { repeated: parsed.repeated }),
          ...(parsed.dropped > 0 && { dropped: parsed.dropped }),
          ...(parsed.unconverted > 0 && { unconverted: parsed.unconverted }),
          ...(parsed.substituted > 0 && { substituted: parsed.substituted }),
          ...(parsed.late > 0 && { late: parsed.late }),
          ...(parsed.declared !== undefined && { declared: parsed.declared }),
        };
        read += 1;
        kept[feed.key] = now;
        raise(feed, now);
        signal.throwIfAborted();
        // Each feed has its own scope so a blocked checkpoint affects only that feed.
        const scope = forScope(feed.key);
        const entries =
          was.length === 0
            ? parsed.entries
            : parsed.entries.map((entry) => {
                const id = entry.source_id.slice(feed.key.length);
                return {
                  ...entry,
                  movedFrom: was.map((key) => `${key}${id}`),
                };
              });
        const filled = carrying(
          entries,
          await keptBy(scope, entries),
          thumbnails,
        );
        // Named with the picture kind off too: an entry that has left its feed
        // is not written again when the kind is turned on.
        await scope.upsert(rssEntry.id, keepsText ? filled : naming(filled));
        const progress = await checkpointed(feed, id, now);
        if (!progress.committed) {
          kept[feed.key] = carried;
          if (parsed.late > 0) Reflect.deleteProperty(carried, "validators");
          log.condition(
            `progress:${feed.key}`,
            `${name} is read again next run, since its reading progress was not saved (${progress.reason})`,
          );
        }
      }
      if (feeds.length > 0 && read === 0) {
        throw new Error(
          feeds.length === 1
            ? "the feed in rss_feeds could not be read, so this run read nothing"
            : `none of the ${String(feeds.length)} feeds in rss_feeds could be read, so this run read nothing`,
        );
      }
      // An entry of a feed that left the list stays as Marfa holds it, and one
      // Marfa refused may not arrive.
      const followed = Object.entries(kept).flatMap(([key, held]) => [
        key,
        ...(held.was ?? []),
        ...(held.shared ?? []),
      ]);
      const refused = context
        .waiting(rssEntry.id)
        .map(({ key }) => key)
        .filter((key) => !followed.some((one) => key.startsWith(`${one}:`)));
      if (refused.length > 0) {
        const { items } = await context.inspect(rssEntry.id, {
          source_ids: refused,
        });
        const held = new Set(items.map((row) => row.source_id));
        const left = refused.filter((key) => !held.has(key));
        if (left.length > 0) await context.archive(rssEntry.id, left);
      }
      state.set("feeds", { ...kept, ...Object.fromEntries(departed) });
      // With the entry kind off, `heldPages` answers none of its rows, and
      // every picture would be archived as one whose entry is gone.
      const pictures = [pictureTypeId, rssEntry.id].every(
        (type) => context.written(type).length > 0,
      );
      if (!pictures && !thumbnails) return;
      const entries = await readEntries(context, keepsText);
      if (thumbnails) {
        // A thumbnail that cannot be made leaves the entry as it was and is no condition.
        try {
          const done = await makeThumbnails(context, {
            privateHosts: allowed,
            rows: entries.unthumbed,
            refusals: (state.get("thumbnail_refusals") ??
              {}) as ThumbnailRefusals,
            cursor: state.get("thumbnail_cursor"),
          });
          state.set("thumbnail_refusals", done.refusals);
          if (done.cursor !== undefined)
            state.set("thumbnail_cursor", done.cursor);
          log.info(
            `thumbnails: ${String(done.made)} made, ${String(done.refused)} refused, ${String(done.left)} left for the next run`,
          );
        } catch (error) {
          if (signal.aborted) throw error;
          log.info(`thumbnails: not made this run: ${failureOf(error)}`);
        }
      }
      if (!pictures) return;
      // The pictures are the last of the run, and a failure in them leaves the
      // feeds' progress as it is: the entries are read again only as they change.
      try {
        const done = await savePictures(context, {
          privateHosts: allowed,
          entries,
        });
        log.info(
          `pictures: ${String(done.saved)} saved, ${String(done.notKept)} not kept, ${String(done.left)} left for the next run, ${String(done.swept)} archived with their entries, ${String(done.revived)} brought back with theirs`,
        );
      } catch (error) {
        if (signal.aborted) throw error;
        log.condition(
          "pictures:failed",
          `the pictures could not be saved this run: ${failureOf(error)}`,
        );
      }
    },
  });
}
