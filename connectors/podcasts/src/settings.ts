import {
  privateHostSet,
  type PrivateHosts,
} from "@withmarfa/connector/network";
import { feedKey, hashed } from "@withmarfa/feeds";
import { DomUtils, parseDocument } from "htmlparser2";

export interface Apple {
  id: string;
  country: string;
}

export interface Feed {
  position: number;
  url: string;
  key: string;
  apple?: Apple;
}

// Marfa's cap on a text setting.
const maxSettingLength = 65_536;

const appleLink =
  /^(?:https?:\/\/)?(?:podcasts|itunes)\.apple\.com\/(?:([a-z]{2})\/)?[^?#]*?\bid(\d+)(?:[/?#]|$)/i;

function readEntry(raw: string): Omit<Feed, "position"> | undefined {
  const value = raw.trim();
  const apple = appleLink.exec(value);
  if (apple?.[2] !== undefined) {
    const id = apple[2];
    return {
      url: /^https?:\/\//i.test(value) ? value : `https://${value}`,
      key: hashed(`apple:${id}`),
      apple: { id, country: (apple[1] ?? "us").toLowerCase() },
    };
  }
  const address = value
    .replace(/^feed:(?=https?:\/\/)/i, "")
    .replace(/^(?:feed|itpc|pcast):\/\//i, "https://");
  const url = URL.parse(address);
  if (url?.protocol !== "http:" && url?.protocol !== "https:") return undefined;
  if (/^(?:podcasts|itunes)\.apple\.com$/i.test(url.hostname)) return undefined;
  return { url: address, key: feedKey(address) };
}

function outlines(text: string): string[] {
  const document = parseDocument(text, { xmlMode: true });
  return DomUtils.findAll(
    (element) => element.name.toLowerCase() === "outline",
    document.children,
  ).flatMap((element) => {
    const name = Object.keys(element.attribs).find(
      (attribute) => attribute.toLowerCase() === "xmlurl",
    );
    const address = name === undefined ? undefined : element.attribs[name];
    return address === undefined ? [] : [address];
  });
}

// An entry is named by its number, never its text, which may carry a token.
export function feedList(value: string): Feed[] {
  if (value.length > maxSettingLength) {
    throw new Error("podcasts_feeds is longer than 65,536 characters");
  }
  const text = value.replace(/^\uFEFF/, "");
  const opml = /^\s*<(?:\?xml|opml)\b/i.test(text);
  const entries = opml
    ? outlines(text).map((entry, at) => ({ entry, position: at + 1 }))
    : text
        .split(/\r?\n|\r/)
        .map((entry, at) => ({ entry, position: at + 1 }))
        .filter(({ entry }) => entry.trim() !== "");
  const feeds = new Map<string, Feed>();
  for (const { entry, position } of entries) {
    const read = readEntry(entry);
    if (read === undefined) {
      throw new Error(
        `${opml ? "outline" : "line"} ${String(position)} of podcasts_feeds is neither a feed address nor an Apple Podcasts link`,
      );
    }
    if (!feeds.has(read.key)) feeds.set(read.key, { position, ...read });
  }
  if (feeds.size === 0) throw new Error("podcasts_feeds names no feed");
  return [...feeds.values()];
}

// Never the path or query: a private feed carries its token in either.
export function feedName(feed: Pick<Feed, "position" | "url">): string {
  return `feed ${String(feed.position)} in podcasts_feeds (${new URL(feed.url).origin})`;
}

export function privateHosts(value: string | undefined): PrivateHosts {
  return privateHostSet(value, "podcasts_private_hosts");
}
