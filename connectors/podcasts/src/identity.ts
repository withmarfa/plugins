import { createHash } from "node:crypto";
import { hashed, plainOf } from "@withmarfa/feeds";

// The Podcasting 2.0 namespace's podcast:guid: a UUIDv5 under this namespace
// of the feed's address without its scheme and trailing slashes.
const guidNamespace = Buffer.from("ead4c236bf5858c6a2c6a6b28d128cb6", "hex");

export function uuidV5(name: string): string {
  const digest = createHash("sha1")
    .update(guidNamespace)
    .update(name, "utf8")
    .digest();
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x50;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const scheme = /^[a-z][a-z0-9+.-]*:\/\//i;

export function showIdOf(guid: string | undefined, address: string): string {
  const declared = guid?.trim();
  if (declared !== undefined && declared !== "") return declared;
  return uuidV5(address.trim().replace(scheme, "").replace(/\/+$/, ""));
}

// Measurement services that put themselves in front of the audio's own address,
// each matched on the address without its scheme.
export const trackingPrefixes: readonly RegExp[] = [
  /^dts\.podtrac\.com\/redirect\.[a-z0-9]+\//i,
  /^(?:www\.)?podtrac\.com\/pts\/redirect\.[a-z0-9]+\//i,
  /^pdst\.fm\/e\//i,
  /^mgln\.ai\/e\/[^/]+\//i,
  /^pscrb\.fm\/rss\/p\//i,
  /^verifi\.podscribe\.com\/rss\/p\//i,
  /^(?:www\.)?claritaspod\.com\/measure\//i,
  /^clrtpod\.com\/m\//i,
  /^op3\.dev\/e(?:,[^/]*)?\//i,
  /^(?:tracking\.)?swap\.fm\/track\/[^/]+\//i,
  /^chtbl\.com\/track\/[^/]+\//i,
  /^chrt\.fm\/track\/[^/]+\//i,
  /^arttrk\.com\/p\/[^/]+\//i,
  /^prfx\.byspotify\.com\/e\//i,
  /^pfx\.vpixl\.com\/[^/]+\//i,
  /^pdrl\.fm\/[^/]+\//i,
  /^p\.podderapp\.com\/[^/]+\//i,
  /^prefix\.up\.audio\/s\//i,
];

export function enclosureKey(address: string, keepQuery = false): string {
  let rest = address.trim().replace(scheme, "");
  for (let stripped = true; stripped;) {
    stripped = false;
    for (const prefix of trackingPrefixes) {
      const found = prefix.exec(rest);
      if (found === null) continue;
      rest = rest.slice(found[0].length).replace(scheme, "");
      stripped = true;
    }
  }
  const end = rest.search(keepQuery ? /#/ : /[?#]/);
  const kept = end === -1 ? rest : rest.slice(0, end);
  const slash = kept.indexOf("/");
  const host = slash === -1 ? kept : kept.slice(0, slash);
  return hashed(host.toLowerCase() + kept.slice(host.length));
}

export interface Keyed {
  readonly guid?: string | undefined;
  readonly enclosure?: string | undefined;
  readonly title?: string | undefined;
  readonly published?: string | undefined;
}

const titleAndDate = (item: Keyed): string =>
  hashed(`${item.title ?? ""}\u0000${item.published ?? ""}`);

function collisions(keys: readonly (string | undefined)[]): number[][] {
  const at = new Map<string, number[]>();
  keys.forEach((key, index) => {
    if (key !== undefined) at.set(key, [...(at.get(key) ?? []), index]);
  });
  return [...at.values()].filter((group) => group.length > 1);
}

// `undefined` marks an item that is the same episode as another and is left
// out; which one is kept depends on the items alone, not their order.
export function episodeKeys(items: readonly Keyed[]): (string | undefined)[] {
  const guids = items.map((item) => {
    const guid = item.guid?.trim();
    return guid === undefined || guid === "" ? undefined : guid;
  });
  const repeated = new Map<string, number>();
  for (const guid of guids) {
    if (guid !== undefined) repeated.set(guid, (repeated.get(guid) ?? 0) + 1);
  }
  const keyOf = (index: number, keepQuery: boolean): string => {
    const item = items[index] ?? {};
    const guid = guids[index];
    const tail =
      item.enclosure === undefined
        ? `t:${titleAndDate(item)}`
        : enclosureKey(item.enclosure, keepQuery);
    if (guid === undefined) {
      return item.enclosure === undefined ? tail : `enc:${tail}`;
    }
    return (repeated.get(guid) ?? 0) > 1 ? `${guid}#${tail}` : guid;
  };
  const keys: (string | undefined)[] = items.map((_, index) =>
    keyOf(index, false),
  );
  for (const group of collisions(keys)) {
    for (const index of group) keys[index] = keyOf(index, true);
  }
  for (const group of collisions(keys)) {
    for (const index of group) {
      keys[index] =
        `${String(keys[index])}~${titleAndDate(items[index] ?? {})}`;
    }
  }
  for (const group of collisions(keys)) {
    const [, ...dropped] = group
      .map((index) => ({ index, by: hashed(JSON.stringify(items[index])) }))
      .sort((a, b) => a.by.localeCompare(b.by));
    for (const { index } of dropped) keys[index] = undefined;
  }
  return keys;
}

const folded = (title: string | undefined): string | undefined =>
  plainOf(title)?.replace(/\s+/g, " ").normalize("NFC").toLowerCase();

export function sameTitle(
  a: string | undefined,
  b: string | undefined,
): boolean {
  const left = folded(a);
  return left !== undefined && left === folded(b);
}
