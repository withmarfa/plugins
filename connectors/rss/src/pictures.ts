import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ConnectionDefinition,
  Entry,
  SettingsDeclaration,
  Item,
  Kind,
  RunContext,
  TypeDefinition,
} from "@withmarfa/connector";
import { hostOf, type PrivateHosts } from "@withmarfa/connector/network";
import { fetchPicture, type PictureType } from "@withmarfa/connector/pictures";
import { heldThumbnail } from "@withmarfa/connector/thumbnails";
import rssEntry from "./rss.entry.json" with { type: "json" };
import rssPicture from "./rss.picture.json" with { type: "json" };

export const pictureTypeId = rssPicture.id;
export const manifestField = "rss_pictures";
export const attachedTo: ConnectionDefinition = {
  id: "attached-to",
  cardinality: "many-to-many",
  cascade_on_delete: "with-hosts",
  from_type_constraints: [rssPicture.id],
  to_type_constraints: [rssEntry.id],
};

export const pictureKind: Kind = {
  name: "picture",
  direction: "in",
  enabled: false,
  type: rssPicture as TypeDefinition,
  fields: ["title", "source_url", "blob_ref", "mime_type"],
};

export const maxPicturesPerEntry = 20;
export const maxPicturesPerRun = 100;
export const maxBytesPerRun = 200 * 1024 * 1024;
// A fetch that has begun may take up to 30 seconds more.
export const maxPassMs = 10 * 60 * 1000;
export const maxAttempts = 3;
export const maxAddressLength = 2048;

const transient = new Set([
  "timed_out",
  "fetch_failed",
  "https_unavailable",
  "upload_failed",
]);

// 408, 425, 429 and any 5xx ask a client to wait or retry; any other status is the host's answer about this picture.
export function mayPass(reason: string, status?: number): boolean {
  if (transient.has(reason)) return true;
  return (
    reason === "bad_status" &&
    status !== undefined &&
    (status === 408 || status === 425 || status === 429 || status >= 500)
  );
}

// An http address with no port is asked for over https, and its `not_https` after that request is kept as `redirected_to_http`. One kept as `not_https` was refused before any request, so it has not been asked yet.
function upgradable(address: string): boolean {
  const url = URL.parse(address);
  return url?.protocol === "http:" && url.port === "";
}
const unasked = (address: string, reason: string): boolean =>
  reason === "not_https" && upgradable(address);

// Refused only because the row named no feed, whose address is what lets a
// listed private host be asked.
const noFeed = "no_feed_address";

export interface Manifest {
  text: string;
  saved: string[];
  pending: string[];
  not_kept: Record<string, string>;
  // Tries of each of `pending`, by its place there: naming the address again
  // would halve what a row has room for.
  attempts?: number[];
  over?: number;
}

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) &&
  value.every((one: unknown): one is string => typeof one === "string")
    ? value
    : undefined;

export function manifestOf(value: unknown): Manifest | undefined {
  const at = object(value);
  const saved = strings(at["saved"]);
  const pending = strings(at["pending"]);
  if (typeof at["text"] !== "string" || saved === undefined) return undefined;
  if (pending === undefined) return undefined;
  const attempts = Array.isArray(at["attempts"])
    ? at["attempts"].map((one: unknown) => (typeof one === "number" ? one : 0))
    : [];
  const over = at["over"];
  return {
    text: at["text"],
    saved,
    pending,
    not_kept: Object.fromEntries(
      Object.entries(object(at["not_kept"])).filter(
        (one): one is [string, string] => typeof one[1] === "string",
      ),
    ),
    ...(attempts.length > 0 && { attempts }),
    ...(typeof over === "number" && over > 0 && { over }),
  };
}

const sha256 = (text: string | Uint8Array): string =>
  createHash("sha256").update(text).digest("hex");

export function textHash(body: unknown, image: unknown): string {
  return sha256(
    JSON.stringify([
      typeof body === "string" ? body : null,
      typeof image === "string" ? image : null,
    ]),
  );
}

// A Markdown image: its label, then its destination, which the converter writes without spaces, parentheses or angle brackets, and an optional title.
const markdownImage =
  /!\[(?:\\.|[^\]\\])*\]\(\s*<?([^\s()<>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;

export function addressesOf(
  body: unknown,
  image: unknown,
): { addresses: string[]; over: number } {
  const found = new Set<string>();
  const take = (raw: string): void => {
    if (raw.length > maxAddressLength) return;
    const url = URL.parse(raw);
    if (url?.protocol !== "https:" && url?.protocol !== "http:") return;
    found.add(url.href);
  };
  if (typeof image === "string") take(image);
  if (typeof body === "string") {
    for (const match of body.matchAll(markdownImage)) take(match[1] ?? "");
  }
  const all = [...found];
  return {
    addresses: all.slice(0, maxPicturesPerEntry),
    over: Math.max(0, all.length - maxPicturesPerEntry),
  };
}

const extensions: Record<PictureType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/heic": "heic",
};

export function pictureId(entryRow: string, address: string): string {
  return `${entryRow}#${sha256(address).slice(0, 32)}`;
}

export function entryOf(pictureId: string): string {
  return pictureId.slice(0, pictureId.lastIndexOf("#"));
}

export function titleOf(address: string, type: PictureType): string {
  return `p-${sha256(address).slice(0, 12)}.${extensions[type]}`;
}

type Context = Pick<
  RunContext<SettingsDeclaration>,
  "heldPages" | "archive" | "derive" | "upsert" | "inspect" | "signal" | "log"
>;

// The owner's leave is for the feed it was given for, so a feed's text cannot send the connector to an internal host listed for another.
export function privateHostsFor(
  listed: PrivateHosts,
  feedOrigin: unknown,
  address: string,
): PrivateHosts | undefined {
  const feed = typeof feedOrigin === "string" ? URL.parse(feedOrigin) : null;
  const picture = URL.parse(address);
  if (feed === null || picture === null) return undefined;
  const host = hostOf(picture);
  return host === hostOf(feed) && listed.has(host) ? listed : undefined;
}

export interface Kept {
  readonly manifest?: Manifest;
  readonly image?: string;
  readonly thumbnail?: string;
  readonly state?: string;
  readonly origin?: unknown;
}

const keysOf = ({ source_id, movedFrom }: Entry): string[] =>
  [source_id, movedFrom ?? []].flat();

// Whole rows are answered, so a feed's are asked for a part at a time.
const inspectedAtOnce = 500;

// What the rows of these entries hold that a write of them must carry.
export async function keptBy(
  context: Pick<Context, "inspect">,
  entries: readonly Entry[],
): Promise<Map<string, Kept>> {
  const kept = new Map<string, Kept>();
  const keys = entries.flatMap(keysOf);
  for (let at = 0; at < keys.length; at += inspectedAtOnce) {
    const { items } = await context.inspect(rssEntry.id, {
      source_ids: keys.slice(at, at + inspectedAtOnce),
    });
    for (const { source_id: id, properties } of items) {
      if (id === undefined) continue;
      const manifest = manifestOf(properties[manifestField]);
      const thumbnail = properties["thumbnail"];
      kept.set(id, {
        ...(manifest !== undefined && { manifest }),
        ...(typeof thumbnail === "string" && { thumbnail }),
      });
    }
  }
  return kept;
}

// A write of an entry clears what it leaves out, so each entry carries what its row holds. The thumbnail goes only to an entry whose image is the address it was made from.
export function carrying(
  entries: readonly Entry[],
  kept: ReadonlyMap<string, Kept>,
  thumbnails: boolean,
): Entry[] {
  return entries.map((entry) => {
    const held = keysOf(entry)
      .map((id) => kept.get(id))
      .find((one) => one !== undefined);
    if (held === undefined) return entry;
    const address = entry.properties["image_url"];
    const thumbnail =
      thumbnails && typeof address === "string"
        ? heldThumbnail(address, held.thumbnail)
        : undefined;
    return {
      ...entry,
      properties: {
        ...entry.properties,
        ...(held.manifest !== undefined && { [manifestField]: held.manifest }),
        ...(thumbnail !== undefined && { thumbnail }),
      },
    };
  });
}

// Where the row keeps no text to read them from later, each entry carries the addresses its pictures are at.
export function naming(entries: readonly Entry[]): Entry[] {
  return entries.map((entry) => {
    const { body, image_url: image } = entry.properties;
    const text = textHash(body, image);
    const { addresses, over } = addressesOf(body, image);
    const held = manifestOf(entry.properties[manifestField]);
    if (held?.text === text) return entry;
    if (held === undefined && addresses.length === 0) return entry;
    const manifest: Manifest = {
      text,
      saved: [],
      pending: addresses,
      not_kept: {},
      ...(over > 0 && { over }),
    };
    return {
      ...entry,
      properties: { ...entry.properties, [manifestField]: manifest },
    };
  });
}

// An active entry that names pictures, or did.
interface Pictured {
  readonly row: string;
  readonly id: string;
  readonly origin: unknown;
  readonly prior: Manifest | undefined;
  readonly text: string;
  readonly addresses: readonly string[];
  readonly over: number;
}

export interface Entries {
  // The rows of those active.
  readonly active: ReadonlySet<string>;
  readonly pictured: readonly Pictured[];
  // By key, those whose thumbnail was not made from their image.
  readonly unthumbed: Map<string, Kept>;
}

function namedBy(
  { body, image_url: image }: Item["properties"],
  prior: Manifest | undefined,
  keepsText: boolean,
): Pick<Pictured, "text" | "addresses" | "over"> {
  return keepsText || prior === undefined
    ? { text: textHash(body, image), ...addressesOf(body, image) }
    : {
        text: prior.text,
        addresses: [
          ...prior.saved,
          ...prior.pending,
          ...Object.keys(prior.not_kept),
        ],
        over: prior.over ?? 0,
      };
}

export async function readEntries(
  context: Pick<Context, "heldPages">,
  keepsText: boolean,
): Promise<Entries> {
  const active = new Set<string>();
  const pictured: Pictured[] = [];
  const unthumbed = new Map<string, Kept>();
  const pages = context.heldPages(rssEntry.id, {
    state: "any",
    fields: ["body", "image_url", "feed_origin", "thumbnail", manifestField],
  });
  for await (const page of pages) {
    for (const { id: row, source_id: id, state, properties } of page) {
      if (state === "active") active.add(row);
      if (id === undefined) continue;
      const { feed_origin: origin, image_url: image, thumbnail } = properties;
      if (
        typeof image === "string" &&
        heldThumbnail(
          image,
          typeof thumbnail === "string" ? thumbnail : undefined,
        ) === undefined
      )
        unthumbed.set(id, { image, state, origin });
      if (state !== "active") continue;
      const prior = manifestOf(properties[manifestField]);
      const named = namedBy(properties, prior, keepsText);
      if (prior !== undefined || named.addresses.length > 0)
        pictured.push({ row, id, origin, prior, ...named });
    }
  }
  return { active, pictured, unthumbed };
}

export interface Saved {
  fetched: number;
  saved: number;
  notKept: number;
  left: number;
  swept: number;
  revived: number;
}

export async function savePictures(
  context: Context,
  options: {
    privateHosts: PrivateHosts;
    entries: Pick<Entries, "active" | "pictured">;
    now?: () => number;
    fetch?: typeof fetchPicture;
  },
): Promise<Saved> {
  const now = options.now ?? Date.now;
  const fetch = options.fetch ?? fetchPicture;
  const started = now();
  const result: Saved = {
    fetched: 0,
    saved: 0,
    notKept: 0,
    left: 0,
    swept: 0,
    revived: 0,
  };
  const { active, pictured } = options.entries;
  // This read comes before anything is fetched or written, so when it fails the next run starts from what this one found.
  const pictures = new Map<string, { state: string; attached: boolean }>();
  const pages = context.heldPages(pictureTypeId, {
    state: "any",
    edges: true,
    fields: [],
  });
  for await (const page of pages) {
    for (const { source_id: id, state, edges } of page) {
      if (id === undefined) continue;
      const attached = edges?.[attachedTo.id]?.data.some(
        (edge) => edge.to_id === entryOf(id),
      );
      pictures.set(id, { state, attached: attached === true });
    }
  }
  const countNow = async (
    ids: readonly string[],
    state: string,
  ): Promise<number> =>
    (await context.inspect(pictureTypeId, { source_ids: ids })).items.filter(
      (one) => one.state === state,
    ).length;

  // A picture follows its entry out of use; the kit leaves a row a person has restored since, so what was archived is read back rather than assumed.
  const gone = [...pictures]
    .filter(([id, { state }]) => state === "active" && !active.has(entryOf(id)))
    .map(([id]) => id);
  if (gone.length > 0) {
    await context.archive(pictureTypeId, gone);
    result.swept = await countNow(gone, "archived");
  }

  // The kit brings back the pictures this connector archived when the entry is written again, and leaves the ones a person or anything else archived.
  const revival: string[] = [];
  let limit: string | undefined;
  let bytes = 0;
  for (const { row, id: entryId, origin, prior, ...named } of pictured) {
    const { text, addresses, over } = named;
    const same = prior?.text === text ? prior : undefined;
    const askAgain = (address: string, reason: string): boolean =>
      unasked(address, reason) ||
      (reason === noFeed && typeof origin === "string");

    // An entry is left alone while its manifest tells the truth. A run that stopped after a picture was saved leaves it without its connection, which is written when a run ends.
    if (
      same?.pending.length === 0 &&
      Object.entries(same.not_kept).every(
        ([address, reason]) => !askAgain(address, reason),
      ) &&
      same.saved.every((address) => {
        const held = pictures.get(pictureId(row, address));
        return held?.state === "active" && held.attached;
      })
    ) {
      continue;
    }

    const next: Manifest = { text, saved: [], pending: [], not_kept: {} };
    const tried = new Map(
      same?.pending.map((address, n) => [address, same.attempts?.[n] ?? 0]),
    );
    const attempts: number[] = [];
    const later = (address: string, tries = tried.get(address) ?? 0): void => {
      next.pending.push(address);
      attempts.push(tries);
    };
    const open: string[] = [];
    for (const address of addresses) {
      const reason = same?.not_kept[address];
      if (reason !== undefined && !askAgain(address, reason)) {
        next.not_kept[address] = reason;
      } else open.push(address);
    }

    // A picture removed in Marfa is not saved again for this entry, and one already held is not fetched again.
    const ids = new Map(open.map((a) => [a, pictureId(row, a)]));
    const unsure = [...ids.values()].filter((id) => {
      const held = pictures.get(id);
      return held?.state !== "active" || !held.attached;
    });
    const { items, tombstones } =
      unsure.length === 0
        ? { items: [], tombstones: [] }
        : await context.inspect(pictureTypeId, { source_ids: unsure });
    const rows = new Map(items.map((one) => [one.source_id, one]));
    const purged = new Set(tombstones.map((one) => one.key));
    const repairs: Entry[] = [];
    const connection = {
      "attached-to": [{ type: rssEntry.id, id: entryId }],
    };
    for (const address of open) {
      context.signal.throwIfAborted();
      const id = ids.get(address) ?? "";
      const held = pictures.get(id);
      if (held !== undefined) {
        if (held.state === "trashed" || held.state === "revoked") {
          next.not_kept[address] = "removed";
          continue;
        }
        next.saved.push(address);
        const properties = rows.get(id)?.properties;
        if (properties !== undefined) {
          repairs.push({
            source_id: id,
            properties: Object.fromEntries(
              pictureKind.fields
                .filter((field) => properties[field] !== undefined)
                .map((field) => [field, properties[field]]),
            ),
            connections: connection,
          });
          if (held.state === "archived") revival.push(id);
        }
        continue;
      }
      if (purged.has(id)) {
        next.not_kept[address] = "removed";
        continue;
      }
      if (limit === undefined) {
        if (result.fetched >= maxPicturesPerRun) {
          limit = `${String(maxPicturesPerRun)} pictures`;
        } else if (now() - started >= maxPassMs) {
          limit = `${String(maxPassMs / 60_000)} minutes`;
        }
      }
      if (limit !== undefined) {
        later(address);
        continue;
      }
      result.fetched += 1;
      const got = await fetch(address, {
        privateHosts: privateHostsFor(options.privateHosts, origin, address),
        signal: context.signal,
      });
      let failure: string;
      let status: number | undefined;
      if (!got.ok) {
        failure = got.reason;
        status = got.status;
      } else if (bytes + got.bytes.length > maxBytesPerRun) {
        limit = `${String(maxBytesPerRun / 1024 / 1024)} MiB`;
        later(address);
        continue;
      } else {
        const picture: Entry = {
          source_id: id,
          properties: {
            title: titleOf(address, got.mime_type),
            source_url: address,
          },
          connections: connection,
          file: {
            key: sha256(got.bytes),
            load: () =>
              Promise.resolve({ bytes: got.bytes, mime_type: got.mime_type }),
          },
        };
        await context.upsert(pictureTypeId, [picture]);
        const after = await context.inspect(pictureTypeId, {
          source_ids: [id],
        });
        const made = after.items.find((one) => one.source_id === id);
        if (typeof made?.properties["blob_ref"] === "string") {
          bytes += got.bytes.length;
          result.saved += 1;
          pictures.set(id, { state: made.state, attached: false });
          next.saved.push(address);
          continue;
        }
        failure = "upload_failed";
      }
      if (mayPass(failure, status)) {
        const tries = (tried.get(address) ?? 0) + 1;
        if (tries < maxAttempts) {
          later(address, tries);
          continue;
        }
      }
      next.not_kept[address] = unasked(address, failure)
        ? "redirected_to_http"
        : failure === "private_address" &&
            typeof origin !== "string" &&
            options.privateHosts.has(hostOf(new URL(address)))
          ? noFeed
          : failure;
    }
    if (repairs.length > 0) await context.upsert(pictureTypeId, repairs);
    if (attempts.some((tries) => tries > 0)) next.attempts = attempts;
    if (over > 0) next.over = over;
    result.notKept += Object.keys(next.not_kept).length;
    result.left += next.pending.length;
    if (!isDeepStrictEqual(prior, next)) {
      await context.derive(rssEntry.id, [entryId], { [manifestField]: next });
    }
  }
  if (revival.length > 0) result.revived = await countNow(revival, "active");
  if (result.left > 0 && limit !== undefined) {
    context.log.condition(
      "pictures:limit",
      `this run reached its limit of ${limit}, so ${String(result.left)} pictures are left for the next run`,
    );
  }
  return result;
}
