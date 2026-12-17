import { createHash, randomUUID } from "node:crypto";
import {
  BridgeNotFound,
  BridgeRefused,
  BridgeUnreachable,
  NotTheBridge,
  type Bridge,
} from "@withmarfa/apple-bridge";
import type { Entry, Item, RunContext } from "@withmarfa/connector";
import {
  forgetRefusals,
  makeThumbnail,
  rowThumbnail,
  thumbnailKey,
  thumbnailRefused,
  thumbnailTurns,
  type ThumbnailFromAddress,
  type ThumbnailRefusals,
} from "@withmarfa/connector/thumbnails";
import { artworkRoute, type Album } from "./library.js";
import { albumEntry, albumType, thumbnailField } from "./rows.js";
import type { AlbumMemo, Memory } from "./session.js";
import type { Settings } from "./settings.js";

type Context = Pick<
  RunContext<Settings>,
  "held" | "inspect" | "upsert" | "derive" | "state" | "signal" | "log"
>;

const tokenKey = "albums_token";
const cursorKey = "thumbnail_cursor";
const refusalsKey = "thumbnail_refusals";
export const maxThumbnailsPerRun = 50;
const inspectBatch = 500;

const digestOf = (entry: Entry): string =>
  createHash("sha256").update(JSON.stringify(entry)).digest("hex");

// The thumbnail Marfa holds for the album, while it shows the artwork the
// entry names; an entry that leaves `thumbnail` out clears it.
function withThumbnail(entry: Entry, row: Item | undefined): Entry {
  const thumbnail = row?.properties[thumbnailField];
  const key = entry.properties["artwork_key"];
  return typeof thumbnail === "string" &&
    typeof key === "string" &&
    row?.properties["artwork_key"] === key
    ? { ...entry, properties: { ...entry.properties, thumbnail } }
    : entry;
}

async function rowsOf(
  context: Context,
  ids: readonly string[],
): Promise<Map<string, Item>> {
  const rows = new Map<string, Item>();
  for (let at = 0; at < ids.length; at += inspectBatch) {
    const { items } = await context.inspect(albumType.id, {
      links: ids.slice(at, at + inspectBatch),
    });
    for (const row of items) {
      const id = row.properties["album_id"];
      if (typeof id === "string") rows.set(id, row);
    }
  }
  return rows;
}

// Writes only the albums whose entry differs from the one this process last
// wrote, since each carries its thumbnail, which Marfa is asked for first.
export async function upsertAlbums(
  context: Context,
  memory: Memory,
  albums: readonly Album[],
): Promise<void> {
  const trusted =
    memory.albums !== undefined &&
    memory.albumsToken !== undefined &&
    context.state.get(tokenKey) === memory.albumsToken;
  const memo = trusted
    ? (memory.albums ?? new Map<string, AlbumMemo>())
    : new Map<string, AlbumMemo>();
  const entries = albums.map((album) => ({
    album,
    entry: albumEntry(album),
  }));
  const changed = entries.filter(
    ({ album, entry }) => memo.get(album.id)?.digest !== digestOf(entry),
  );
  let rows = new Map<string, Item>();
  if (!trusted) {
    for (const row of await context.held(albumType.id)) {
      const id = row.properties["album_id"];
      if (typeof id === "string") rows.set(id, row);
    }
  } else if (changed.length > 0) {
    rows = await rowsOf(
      context,
      changed.map(({ album }) => album.id),
    );
  }
  const sent = changed.map(({ album, entry }) => ({
    album,
    entry,
    written: withThumbnail(entry, rows.get(album.id)),
  }));
  await context.upsert(
    albumType.id,
    sent.map(({ written }) => written),
  );
  for (const { album, entry, written } of sent)
    memo.set(album.id, {
      digest: digestOf(entry),
      thumbnail:
        written.properties[thumbnailField] === undefined
          ? null
          : (album.artwork?.sha256 ?? null),
    });
  const present = new Set(albums.map((one) => one.id));
  for (const id of memo.keys()) if (!present.has(id)) memo.delete(id);
  memory.albums = memo;
  memory.albumsToken = randomUUID();
  context.state.set(tokenKey, memory.albumsToken);
}

function refusalsIn(value: unknown): ThumbnailRefusals {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? { ...(value as ThumbnailRefusals) }
    : {};
}

// An address that stands for the artwork's bytes, so the kit's refusal
// bookkeeping holds a refusal until the artwork changes.
const artworkAddress = (sha256: string): string => `apple-music:${sha256}`;

async function artworkBytes(
  bridge: Bridge,
  album: string,
  artwork: NonNullable<Album["artwork"]>,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const reader = bridge
    .readFile(artworkRoute(album), artwork, { signal })
    .getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(next.value);
  }
  return Buffer.concat(chunks);
}

function maker(
  bridge: Bridge,
  album: Album,
  signal: AbortSignal,
): (address: string) => Promise<ThumbnailFromAddress> {
  return async (address) => {
    const artwork = album.artwork;
    if (artwork === null)
      return { ok: false, reason: "bad_status", status: 404 };
    let bytes: Uint8Array;
    try {
      bytes = await artworkBytes(bridge, album.id, artwork, signal);
    } catch (error) {
      if (
        error instanceof BridgeRefused ||
        error instanceof NotTheBridge ||
        error instanceof BridgeUnreachable
      )
        throw error;
      signal.throwIfAborted();
      if (error instanceof BridgeNotFound)
        return { ok: false, reason: "bad_status", status: 404 };
      return { ok: false, reason: "fetch_failed" };
    }
    const made = await makeThumbnail(bytes);
    if (!made.ok) return made;
    return {
      ...made,
      changed: true,
      key: thumbnailKey(address),
      url: address,
    };
  };
}

// Makes the thumbnails of a few albums a run, each from its artwork, so the
// first run is not held up by thousands of pictures.
export async function makeThumbnails(
  context: Context,
  memory: Memory,
  bridge: Bridge,
  albums: readonly Album[],
): Promise<void> {
  const memo = memory.albums;
  if (memo === undefined) return;
  const byId = new Map(albums.map((one) => [one.id, one]));
  const wanting = albums
    .filter(
      (one) =>
        one.artwork !== null &&
        memo.get(one.id)?.thumbnail !== one.artwork.sha256,
    )
    .map((one) => one.id);
  const refusals = refusalsIn(context.state.get(refusalsKey));
  let cursor = context.state.get(cursorKey);
  let tried = 0;
  for (const id of thumbnailTurns(wanting, cursor)) {
    const album = byId.get(id);
    if (album?.artwork === null || album === undefined) continue;
    const address = artworkAddress(album.artwork.sha256);
    if (thumbnailRefused(id, address, refusals)) continue;
    if (tried >= maxThumbnailsPerRun) break;
    tried += 1;
    cursor = id;
    const got = await rowThumbnail(id, address, {
      refusals,
      make: maker(bridge, album, context.signal),
    });
    if (got.state !== "made" && got.state !== "held") continue;
    await context.derive(
      albumType.id,
      [id],
      { [thumbnailField]: got.uri },
      { when: { artwork_key: album.artwork.sha256 } },
    );
    const was = memo.get(id);
    if (was !== undefined)
      memo.set(id, { ...was, thumbnail: album.artwork.sha256 });
  }
  forgetRefusals(refusals, new Set(wanting));
  context.state.set(refusalsKey, refusals);
  if (typeof cursor === "string") context.state.set(cursorKey, cursor);
}
