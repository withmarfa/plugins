import type {
  Item,
  RunContext,
  SettingsDeclaration,
} from "@withmarfa/connector";
import { hashed } from "@withmarfa/feeds";
import { byTitle, type Dated } from "./adoption.js";
import { folded, sameTitle } from "./identity.js";
import episodeType from "./podcast.episode.json" with { type: "json" };
import showType from "./podcast.show.json" with { type: "json" };
import type { Podcast } from "./read.js";

type Context = Pick<
  RunContext<SettingsDeclaration>,
  "held" | "inspect" | "linked" | "signal"
>;

// Episodes compared to tell whether two feeds are one show.
const newest = 20;
const agreeing = 3;
const batch = 500;

interface Listed {
  readonly key: string;
  readonly title: string | undefined;
  readonly date: number | undefined;
}

export interface Listing {
  // A hash of the `podcast:guid` the feed declares.
  readonly guid: string | undefined;
  readonly title: string | undefined;
  readonly newest: readonly Listed[];
  // Every episode, newest first.
  readonly all: readonly Listed[];
}

export function listingOf(podcast: Podcast): Listing {
  const declared = podcast.show.guid;
  const title = podcast.show.properties["title"];
  const all = [...podcast.episodes]
    .sort((a, b) => (b.date ?? 0) - (a.date ?? 0))
    .map(({ key, title, date }) => ({ key, title, date }));
  return {
    guid: declared === undefined ? undefined : hashed(declared),
    title: typeof title === "string" ? title : undefined,
    newest: all.slice(0, newest),
    all,
  };
}

export interface HeldShow {
  // The show's id, without `show:`.
  readonly id: string;
  // A hash of the guid its feed declared.
  readonly guid?: string | undefined;
  readonly title?: string | undefined;
}

const need = (listing: Listing): number =>
  Math.min(agreeing, listing.newest.length);

const idsOf = (show: string, listed: readonly Listed[]): string[] =>
  listed.map(({ key }) => `${show}:${key}`);

function byKey(
  items: readonly Item[],
  show: string,
  listed: readonly Listed[],
): number {
  const titles = new Map(
    items.map((item) => [item.source_id ?? "", item.properties["title"]]),
  );
  return listed.filter(({ key, title }) => {
    const held = titles.get(`${show}:${key}`);
    return typeof held === "string" && sameTitle(held, title);
  }).length;
}

const datedOf = (listing: Listing): Dated[] =>
  listing.newest.map(({ key, title, date }) => ({
    source_id: key,
    title,
    published_at: date === undefined ? undefined : new Date(date).toISOString(),
  }));

// The first of `shows` that `listing` is a feed of: the same declared guid; or
// three of its newest episodes (all, when it lists fewer) the show holds under
// the same key and title; or three whose title each side holds once, dated
// within a day. Titles are compared only with a show of the same title, which
// bounds the reads for a long list.
export async function sameShowOf(
  context: Context,
  shows: readonly HeldShow[],
  listing: Listing,
): Promise<string | undefined> {
  const guid = listing.guid;
  const byGuid = shows.find((show) => guid !== undefined && show.guid === guid);
  if (byGuid !== undefined) return byGuid.id;
  const needed = need(listing);
  if (needed === 0 || shows.length === 0) return undefined;
  const { items } = await context.inspect(episodeType.id, {
    source_ids: shows.flatMap((show) => idsOf(show.id, listing.newest)),
  });
  const keyed = shows.find(
    (show) => byKey(items, show.id, listing.newest) >= needed,
  );
  if (keyed !== undefined) return keyed.id;
  for (const show of shows) {
    if (folded(show.title) !== folded(listing.title)) continue;
    context.signal.throwIfAborted();
    const held = await episodesOf(context, show.id);
    if (byTitle(datedOf(listing), held).size >= needed) return show.id;
  }
  return undefined;
}

// Whether the feed a move reaches is a feed of the show held: "empty" when the
// show holds no episode to compare. Keys are matched over every episode the
// feed lists, a batch at a time, so a show left unread while more than its
// newest 20 came out is still known.
export async function sameShow(
  context: Context,
  show: HeldShow,
  listing: Listing,
): Promise<"same" | "different" | "empty"> {
  if (listing.guid !== undefined && show.guid === listing.guid) return "same";
  const needed = need(listing);
  let found = 0;
  let any = false;
  for (let at = 0; at < listing.all.length; at += batch) {
    const listed = listing.all.slice(at, at + batch);
    const { items } = await context.inspect(episodeType.id, {
      source_ids: idsOf(show.id, listed),
    });
    any ||= items.length > 0;
    found += byKey(items, show.id, listed);
    if (found >= needed) return "same";
  }
  const held = await episodesOf(context, show.id);
  if (needed > 0 && byTitle(datedOf(listing), held).size >= needed)
    return "same";
  return !any && held.length === 0 ? "empty" : "different";
}

// One show's episodes, read by its collection, or from every episode where the mapping dropped that connection.
export async function episodesOf(
  context: Pick<Context, "held" | "linked">,
  show: string,
): Promise<Dated[]> {
  const prefix = `${show}:`;
  const { rows, waiting } =
    (await context.linked(
      episodeType.id,
      "in-collection",
      { type: showType.id, id: `show:${show}` },
      { rows: "all" },
    )) ?? (await context.held(episodeType.id));
  const landed = new Set(rows.map((row) => row.source_id));
  return [
    ...rows,
    ...waiting.filter((row) => !landed.has(row.source_id)),
  ].flatMap((item) => {
    const title = item.properties["title"];
    const published = item.properties["published_at"];
    return item.source_id?.startsWith(prefix) === true
      ? [
          {
            source_id: item.source_id,
            title: typeof title === "string" ? title : undefined,
            published_at: typeof published === "string" ? published : undefined,
          },
        ]
      : [];
  });
}
