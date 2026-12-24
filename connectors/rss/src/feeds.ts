import type { Entry } from "@withmarfa/connector";
import {
  privateHostSet,
  type PrivateHosts,
} from "@withmarfa/connector/network";
import {
  atomTextOf,
  baseOf,
  channelBaseOf,
  contentOf,
  conversionBudgetMs,
  feedKey,
  hashed,
  isoOf,
  languageOf,
  linkOf,
  maxFieldLength,
  parseFeedDocument,
  plainOf,
  textOf,
  mediaPictureOf,
  type Base,
  type Converting,
  type Counts,
} from "@withmarfa/feeds";

export interface Feed {
  position: number;
  url: string;
  key: string;
  address: string;
}

function isAddress(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function feedList(value: string): Feed[] {
  const parts = value.split(/\s+/).filter((part) => part !== "");
  const read = parts.map((part, at) => {
    const named = /^https?:\/\//i.test(part)
      ? undefined
      : /^([^=]+)=(.*)$/.exec(part);
    const url = named?.[2] ?? part;
    return { position: at + 1, name: named?.[1], url };
  });
  const bad = read.filter((feed) => !isAddress(feed.url));
  if (bad.length > 0) {
    throw new Error(
      bad.length === 1
        ? "rss_feeds holds an entry that is not an http or https address"
        : `rss_feeds holds ${String(bad.length)} entries that are not http or https addresses`,
    );
  }
  const byKey = new Map<string, Feed>();
  const byName = new Map<string, { position: number; address: string }>();
  for (const { position, name, url } of read) {
    const address = feedKey(url);
    if (name !== undefined) {
      const other = byName.get(name);
      if (other !== undefined && other.address !== address) {
        throw new Error(
          `rss_feeds gives entries ${String(other.position)} and ${String(position)} one name`,
        );
      }
      byName.set(name, { position, address });
    }
    const key = feedKey(url, name);
    if (!byKey.has(key)) byKey.set(key, { position, url, key, address });
  }
  return [...byKey.values()];
}

// Never the path or query: a private feed carries its token in either.
export function feedName(feed: Feed): string {
  return `feed ${String(feed.position)} in rss_feeds (${new URL(feed.url).origin})`;
}

export function privateHosts(value: string | undefined): PrivateHosts {
  return privateHostSet(value, "rss_private_hosts");
}

// Raise it when a change to how an entry is read, such as its `body` or `image_url`, should reach entries already stored: a feed is then read whole once, though its server says it has not changed.
export const renderVersion = 4;

export interface Read {
  entries: Entry[];
  unkeyed: number;
  dropped: number;
  unconverted: number;
  substituted: number;
  late: number;
  repeated: number;
  declared: string | undefined;
}

export const entryFields = [
  "url",
  "title",
  "description",
  "body",
  "author",
  "published_at",
  "image_url",
  "source_url",
  "source_title",
  "language",
  "entry_id",
  "feed_origin",
  "feed_hash",
] as const;

export function readFeed(
  feed: Pick<Feed, "url" | "key">,
  text: string,
  documentUrl: string = feed.url,
  { budgetMs = conversionBudgetMs }: { budgetMs?: number } = {},
): Read {
  const parsed = parseFeedDocument(text);
  const { key } = feed;
  const named = {
    feed_origin: new URL(feed.url).origin,
    feed_hash: key,
  };
  const documentBase: Base = { href: documentUrl, fromAddress: true };
  let unkeyed = 0;
  let dropped = 0;
  const counts: Counts = { unconverted: 0, substituted: 0, late: 0 };
  const converting: Converting = { spent: 0, budget: budgetMs };
  // Atom, RSS and JSON Feed each take an ID to name one entry, so entries that
  // share one are one item: the latest dated, else the last listed.
  const byId = new Map<string, { entry: Entry; revised: string }>();
  const versions = new Map<string, Set<string>>();
  const keep = (
    entryId: string | undefined,
    properties: Record<string, unknown>,
    occurredAt: string | undefined,
    revisedAt: string | undefined = occurredAt,
  ): void => {
    const id = textOf(entryId);
    if (id === undefined || id.length > maxFieldLength) {
      unkeyed += 1;
      return;
    }
    const kept = Object.fromEntries(
      Object.entries(properties).filter(([, value]) => {
        const long = typeof value === "string" && value.length > maxFieldLength;
        if (long) dropped += 1;
        return !long;
      }),
    );
    const entry = {
      source_id: `${key}:${id}`,
      properties: { ...kept, entry_id: id, ...named },
      occurred_at: occurredAt,
    };
    const revised = revisedAt ?? "";
    const other = byId.get(entry.source_id);
    if (other !== undefined) {
      const seen =
        versions.get(entry.source_id) ??
        new Set([hashed(JSON.stringify(other.entry))]);
      versions.set(entry.source_id, seen.add(hashed(JSON.stringify(entry))));
      if (other.revised > revised) return;
    }
    byId.set(entry.source_id, { entry, revised });
  };
  const read = (declared?: string): Read => ({
    entries: [...byId.values()].map(({ entry }) => entry),
    unkeyed,
    dropped,
    ...counts,
    repeated: [...versions.values()].reduce((n, seen) => n + seen.size - 1, 0),
    declared,
  });

  if (parsed.format === "atom") {
    const atom = parsed.feed;
    const declared = atom.id?.trim();
    const feedBase = baseOf(documentBase, atom.xml?.base);
    const alternate = (
      links: { href?: string; rel?: string }[] | undefined,
    ): string | undefined =>
      links?.find((link) => link.rel === undefined || link.rel === "alternate")
        ?.href;
    const siteUrl = linkOf(alternate(atom.links), feedBase);
    const language = languageOf(atom.xml?.lang);
    const sourceTitle = atomTextOf(atom.title);
    for (const entry of atom.entries ?? []) {
      const entryBase = baseOf(feedBase, entry.xml?.base);
      const url = linkOf(alternate(entry.links), entryBase);
      const image = entry.links?.find(
        (link) =>
          link.rel === "enclosure" && link.type?.startsWith("image/") === true,
      )?.href;
      const published = isoOf(entry.published);
      const written = contentOf(
        {
          value: entry.summary?.value,
          html:
            entry.summary?.type === "html" || entry.summary?.type === "xhtml",
        },
        entry.content?.value,
        { enclosure: image, media: mediaPictureOf(entry.media, entryBase) },
        entryBase,
        converting,
        counts,
        entry.content?.type === "html" || entry.content?.type === "xhtml",
      );
      if (written === "late") {
        counts.late += 1;
        continue;
      }
      keep(
        entry.id ?? url,
        {
          url,
          title: atomTextOf(entry.title),
          ...written,
          author: textOf(entry.authors?.[0]?.name ?? atom.authors?.[0]?.name),
          published_at: published,
          language,
          source_url: siteUrl,
          source_title: sourceTitle,
        },
        published ?? isoOf(entry.updated),
        isoOf(entry.updated) ?? published,
      );
    }
    return read(
      declared === undefined || declared === ""
        ? undefined
        : hashed(`feed-id:${declared}`),
    );
  }
  if (parsed.format === "rss") {
    const rss = parsed.feed;
    const channelBase = baseOf(
      baseOf(documentBase, rss.xml?.base),
      channelBaseOf(text),
    );
    const siteUrl = linkOf(rss.link, channelBase);
    const language = languageOf(rss.language);
    const sourceTitle = plainOf(rss.title);
    for (const item of rss.items ?? []) {
      const itemBase = baseOf(channelBase, item.xml?.base);
      const url = linkOf(item.link, itemBase);
      const image = item.enclosures?.find(
        (enclosure) => enclosure.type?.startsWith("image/") === true,
      )?.url;
      const published = isoOf(item.pubDate);
      // RSS 2.0 lets a description carry entity-encoded HTML, and feeds do.
      const written = contentOf(
        { value: item.description, html: true },
        item.content?.encoded,
        { enclosure: image, media: mediaPictureOf(item.media, itemBase) },
        itemBase,
        converting,
        counts,
      );
      if (written === "late") {
        counts.late += 1;
        continue;
      }
      keep(
        item.guid?.value ?? url,
        {
          url,
          title: plainOf(item.title),
          ...written,
          author: textOf(item.authors?.[0]?.name ?? item.dc?.creators?.[0]),
          published_at: published,
          language,
          source_url: siteUrl,
          source_title: sourceTitle,
        },
        published ?? isoOf(item.dc?.dates?.[0]),
      );
    }
    return read();
  }
  if (parsed.format === "rdf") {
    const rdf = parsed.feed;
    const channelBase = baseOf(documentBase, rdf.xml?.base);
    const siteUrl = linkOf(rdf.link, channelBase);
    const language =
      languageOf(rdf.dc?.languages?.[0]) ?? languageOf(rdf.xml?.lang);
    const sourceTitle = plainOf(rdf.title);
    for (const item of rdf.items ?? []) {
      const itemBase = baseOf(channelBase, item.xml?.base);
      const url = linkOf(item.link, itemBase);
      const published = isoOf(item.dc?.dates?.[0]);
      const written = contentOf(
        { value: item.description, html: true },
        item.content?.encoded,
        { enclosure: undefined, media: mediaPictureOf(item.media, itemBase) },
        itemBase,
        converting,
        counts,
      );
      if (written === "late") {
        counts.late += 1;
        continue;
      }
      keep(
        item.rdf?.about ?? url,
        {
          url,
          title: plainOf(item.title),
          ...written,
          author: textOf(item.dc?.creators?.[0]),
          published_at: published,
          language,
          source_url: siteUrl,
          source_title: sourceTitle,
        },
        published,
      );
    }
    return read();
  }
  const json = parsed.feed;
  const siteUrl = linkOf(json.home_page_url, documentBase);
  const sourceTitle = plainOf(json.title);
  for (const item of json.items ?? []) {
    const url = linkOf(item.url, documentBase);
    const published = isoOf(item.date_published);
    const html = textOf(item.content_html);
    const written = contentOf(
      { value: item.summary, html: false },
      html ?? item.content_text,
      {
        enclosure: item.image ?? item.banner_image,
        media: undefined,
      },
      documentBase,
      converting,
      counts,
      html !== undefined,
      item.content_text,
    );
    if (written === "late") {
      counts.late += 1;
      continue;
    }
    keep(
      item.id ?? url,
      {
        url,
        title: plainOf(item.title),
        ...written,
        author: textOf(item.authors?.[0]?.name ?? json.authors?.[0]?.name),
        published_at: published,
        language: languageOf(item.language) ?? languageOf(json.language),
        source_url: siteUrl,
        source_title: sourceTitle,
      },
      published ?? isoOf(item.date_modified),
      isoOf(item.date_modified) ?? published,
    );
  }
  return read();
}
