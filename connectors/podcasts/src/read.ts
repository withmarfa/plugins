import {
  baseOf,
  channelBaseOf,
  contentOf,
  isoOf,
  languageOf,
  linkOf,
  maxFieldLength,
  parseFeedDocument,
  plainOf,
  textOf,
  type Base,
  type Converting,
  type Counts,
} from "@withmarfa/feeds";
import { episodeKeys } from "./identity.js";

export const maxPodcastBytes = 64 * 1024 * 1024;
export const maxPodcastEntries = 12_000;
export const maxPodcastElements = 600_000;
export const maxPodcastAttributes = 2_000_000;
export const podcastConversionMs = 30_000;
export const podcastsAgent =
  "MarfaPodcasts (+https://github.com/withmarfa/plugins)";

// Longer than any real one, and it is part of every key of the show.
const maxGuidLength = 1_000;
const maxDuration = 48 * 60 * 60;
const maxNumber = 2_147_483_647;
const maxChapters = 500;
const earliest = Date.parse("1995-01-01T00:00:00Z");
const aheadMs = 2 * 24 * 60 * 60 * 1000;

export class NotRss extends Error {
  override name = "NotRss";
}

export interface Show {
  readonly properties: Record<string, unknown>;
  readonly guid: string | undefined;
  readonly newFeedUrl: string | undefined;
  readonly summary: string | undefined;
  readonly base: Base;
}

export interface Episode {
  readonly key: string;
  readonly guid: string | undefined;
  readonly title: string | undefined;
  readonly date: number | undefined;
  readonly fields: Record<string, unknown>;
  readonly summary: string | undefined;
  readonly content: string | undefined;
  readonly subtitle: string | undefined;
  readonly base: Base;
}

export interface Podcast {
  readonly show: Show;
  readonly episodes: readonly Episode[];
}

interface Chapter {
  start_time: number;
  title?: string;
  url?: string;
  image_url?: string;
}

const httpOnly = (value: string | undefined): string | undefined => {
  const address = value?.trim();
  if (address === undefined) return undefined;
  const url = URL.parse(address);
  return url?.protocol === "http:" || url?.protocol === "https:"
    ? address
    : undefined;
};

const whole = (value: number | undefined): number | undefined =>
  value !== undefined &&
  Number.isInteger(value) &&
  value >= 1 &&
  value <= maxNumber
    ? value
    : undefined;

const guidOf = (value: string | undefined): string | undefined => {
  const guid = textOf(value);
  return guid !== undefined && guid.length <= maxGuidLength ? guid : undefined;
};

const extensions: Readonly<Record<string, string>> = {
  aac: "audio/aac",
  flac: "audio/flac",
  m4a: "audio/mp4",
  m4b: "audio/mp4",
  m4v: "video/x-m4v",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  oga: "audio/ogg",
  ogg: "audio/ogg",
  opus: "audio/opus",
  wav: "audio/wav",
  webm: "video/webm",
};

function mimeTypeOf(
  declared: string | undefined,
  address: string | undefined,
): string | undefined {
  const type = declared?.split(";")[0]?.trim().toLowerCase();
  if (type !== undefined && /^(?:audio|video)\/[a-z0-9.+-]+$/.test(type)) {
    return type;
  }
  if (address === undefined) return undefined;
  const path = URL.parse(address)?.pathname ?? "";
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return extension === undefined ? undefined : extensions[extension];
}

// Plain text is never chosen: hosts that list only text/plain serve untimed prose, which is never saved.
const transcriptTypes: readonly (readonly string[])[] = [
  ["text/vtt"],
  ["application/x-subrip", "application/srt", "text/srt"],
  ["application/json"],
];

function transcriptOf(
  transcripts: readonly { url?: string; type?: string }[] | undefined,
): string | undefined {
  for (const types of transcriptTypes) {
    for (const transcript of transcripts ?? []) {
      const type = transcript.type?.split(";")[0]?.trim().toLowerCase();
      const url = httpOnly(transcript.url);
      if (type !== undefined && types.includes(type) && url !== undefined) {
        return url;
      }
    }
  }
  return undefined;
}

// Normal Play Time, as Podlove Simple Chapters write it: hours and minutes optional.
export function nptSeconds(value: string | undefined): number | undefined {
  const parts = /^\s*(?:(?:(\d+):)?(\d+):)?(\d+(?:\.\d+)?)\s*$/.exec(
    value ?? "",
  );
  if (parts === null) return undefined;
  const [, hours = "0", minutes = "0", seconds = "0"] = parts;
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

export function chaptersOf(
  chapters: readonly {
    start: number | undefined;
    title?: string | undefined;
    url?: string | undefined;
    image?: string | undefined;
  }[],
): Chapter[] {
  const kept: Chapter[] = [];
  for (const chapter of chapters) {
    if (kept.length >= maxChapters) break;
    const start = chapter.start;
    if (start === undefined || !Number.isFinite(start) || start < 0) continue;
    const title = plainOf(chapter.title);
    const url = httpOnly(chapter.url);
    const image = httpOnly(chapter.image);
    kept.push({
      start_time: start,
      ...(title !== undefined && { title }),
      ...(url !== undefined && { url }),
      ...(image !== undefined && { image_url: image }),
    });
  }
  return kept;
}

function categoriesOf(
  categories:
    | readonly { text?: string; categories?: readonly { text?: string }[] }[]
    | undefined,
): string[] | undefined {
  const names: string[] = [];
  for (const category of categories ?? []) {
    const parent = textOf(category.text);
    if (parent === undefined) continue;
    names.push(parent);
    for (const child of category.categories ?? []) {
      const name = textOf(child.text);
      if (name !== undefined) names.push(`${parent} > ${name}`);
    }
  }
  const unique = [...new Set(names)];
  return unique.length === 0 ? undefined : unique;
}

function fileNameOf(address: string | undefined): string | undefined {
  const path = URL.parse(address ?? "")?.pathname;
  const name = path?.split("/").pop();
  if (name === undefined || name === "") return undefined;
  try {
    return textOf(decodeURIComponent(name));
  } catch {
    return textOf(name);
  }
}

// A date that cannot be true of a published episode is no date.
function dateOf(value: string | undefined, now: number): number | undefined {
  const iso = isoOf(value);
  if (iso === undefined) return undefined;
  const time = Date.parse(iso);
  return time < earliest || time > now + aheadMs ? undefined : time;
}

export function readPodcast(
  text: string,
  documentUrl: string,
  now: number,
): Podcast {
  const parsed = parseFeedDocument(text, {
    maxEntries: maxPodcastEntries,
    maxElements: maxPodcastElements,
    maxAttributes: maxPodcastAttributes,
  });
  if (parsed.format !== "rss") throw new NotRss();
  const rss = parsed.feed;
  const channelBase = baseOf(
    baseOf({ href: documentUrl, fromAddress: true }, rss.xml?.base),
    channelBaseOf(text),
  );
  const showImage = linkOf(rss.itunes?.image ?? rss.image?.url, channelBase);
  const language = languageOf(rss.language);
  const declaredMedium = rss.podcast?.medium?.trim().toLowerCase();
  const medium =
    declaredMedium === "video" || declaredMedium === "film"
      ? "video"
      : "podcast";
  const showAuthor = textOf(rss.itunes?.author);
  const showType = rss.itunes?.type?.trim().toLowerCase();
  const guid = guidOf(rss.podcast?.guid);
  const show: Show = {
    properties: {
      title:
        plainOf(rss.title) ??
        plainOf(rss.itunes?.title) ??
        new URL(documentUrl).hostname,
      author: showAuthor,
      url: linkOf(rss.link, channelBase),
      image_url: showImage,
      language,
      medium,
      status: rss.itunes?.complete === true ? "ended" : "ongoing",
      show_guid: guid,
      categories: categoriesOf(rss.itunes?.categories),
      explicit: rss.itunes?.explicit,
      show_type:
        showType === "episodic" || showType === "serial" ? showType : undefined,
    },
    guid,
    newFeedUrl: httpOnly(rss.itunes?.newFeedUrl),
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- Apple no longer reads it, but feeds still carry it.
    summary: textOf(rss.description) ?? textOf(rss.itunes?.summary),
    base: channelBase,
  };
  const items = rss.items ?? [];
  const keyed = items.map((item) => {
    const published = dateOf(item.pubDate, now);
    return {
      guid: guidOf(item.guid?.value),
      enclosure: httpOnly(item.enclosures?.[0]?.url),
      title: textOf(item.title),
      published:
        published === undefined ? undefined : new Date(published).toISOString(),
    };
  });
  const keys = episodeKeys(keyed);
  const episodes: Episode[] = [];
  items.forEach((item, index) => {
    const key = keys[index];
    const ids = keyed[index];
    const title =
      plainOf(item.title) ??
      plainOf(item.itunes?.title) ??
      fileNameOf(ids?.enclosure);
    // Marfa requires a title, and one with neither title nor audio is no episode.
    if (key === undefined || ids === undefined || title === undefined) return;
    const base = baseOf(channelBase, item.xml?.base);
    const enclosure = item.enclosures?.[0];
    const mediaUrl = ids.enclosure;
    const length = enclosure?.length;
    const duration = item.itunes?.duration;
    const type = item.itunes?.episodeType?.trim().toLowerCase();
    const inline = item.psc?.chapters;
    const chapters =
      inline === undefined
        ? undefined
        : chaptersOf(
            inline.map((chapter) => ({
              start: nptSeconds(chapter.start),
              title: chapter.title,
              url: chapter.href,
              image: chapter.image,
            })),
          );
    const date =
      ids.published === undefined ? undefined : Date.parse(ids.published);
    episodes.push({
      key,
      guid: ids.guid,
      title,
      date,
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- Apple no longer reads it, but feeds still carry it.
      summary: textOf(item.description) ?? textOf(item.itunes?.summary),
      content: textOf(item.content?.encoded),
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- Apple no longer reads it, but feeds still carry it.
      subtitle: textOf(item.itunes?.subtitle),
      base,
      fields: {
        title,
        author: textOf(item.itunes?.author) ?? showAuthor,
        url: linkOf(item.link, base),
        published_at: ids.published,
        image_url: linkOf(item.itunes?.image, base) ?? showImage,
        language,
        medium,
        season_number:
          whole(item.itunes?.season) ?? whole(item.podcast?.season?.number),
        episode_number:
          whole(item.itunes?.episode) ?? whole(item.podcast?.episode?.number),
        duration:
          duration !== undefined &&
          Number.isFinite(duration) &&
          duration > 0 &&
          duration <= maxDuration
            ? duration
            : undefined,
        media_url: mediaUrl,
        mime_type: mimeTypeOf(enclosure?.type, mediaUrl),
        episode_guid: ids.guid,
        episode_type: type === "trailer" || type === "bonus" ? type : "full",
        explicit: item.itunes?.explicit,
        audio_size:
          length !== undefined && Number.isSafeInteger(length) && length > 0
            ? length
            : undefined,
        chapters:
          chapters !== undefined && chapters.length > 0 ? chapters : undefined,
        chapters_url: httpOnly(item.podcast?.chapters?.url),
        transcript_url: transcriptOf(item.podcast?.transcripts),
      },
    });
  });
  return { show, episodes };
}

export interface Kept {
  readonly properties: Record<string, unknown>;
  readonly dropped: number;
}

// Marfa refuses a string over its cap, and the whole entry with it.
export function withinFieldLength(properties: Record<string, unknown>): Kept {
  let dropped = 0;
  const kept = Object.fromEntries(
    Object.entries(properties).filter(([, value]) => {
      const long = typeof value === "string" && value.length > maxFieldLength;
      if (long) dropped += 1;
      return !long && value !== undefined;
    }),
  );
  return { properties: kept, dropped };
}

export function showProperties(
  show: Show,
  converting: Converting,
  counts: Counts,
): Record<string, unknown> {
  const written = contentOf(
    { value: show.summary, html: true },
    undefined,
    { enclosure: undefined, thumbnail: undefined },
    show.base,
    converting,
    counts,
  );
  if (written === "late") return show.properties;
  return {
    ...show.properties,
    description: written.description,
    body: written.body ?? written.description,
  };
}

export function episodeProperties(
  episode: Episode,
  converting: Converting,
  counts: Counts,
): Record<string, unknown> | "late" {
  const written = contentOf(
    { value: episode.summary, html: true },
    episode.content,
    { enclosure: undefined, thumbnail: undefined },
    episode.base,
    converting,
    counts,
  );
  if (written === "late") return "late";
  return {
    ...episode.fields,
    description: plainOf(episode.subtitle) ?? written.description,
    body: written.body ?? written.description,
  };
}
