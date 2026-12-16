import { createHash } from "node:crypto";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import type { Entry, Item } from "@withmarfa/connector";
import { thumbnailTurns } from "@withmarfa/connector/thumbnails";
import { hashed, streamFrom } from "@withmarfa/feeds";
import {
  cappedRefusals,
  heldBy,
  purged,
  refuse,
  repairEdges,
  stillRefused,
  stored,
  whyNot,
  whyStatus,
  type Refusals,
  type Scope,
  type Why,
} from "./files.js";
import { privateHostsFor } from "./extras.js";
import episodeType from "./podcast.episode.json" with { type: "json" };
import audioType from "./podcast.audio.json" with { type: "json" };
import transcriptType from "./podcast.transcript.json" with { type: "json" };
import { podcastsAgent } from "./read.js";
import type { Row } from "./rows.js";
import { toWebVtt } from "./vtt.js";

export const maxTranscriptsPerRun = 50;
// A fetch that has begun may take up to 60 seconds more.
export const maxTranscriptsMs = 5 * 60 * 1000;
export const maxTranscriptBytes = 10 * 1024 * 1024;
const transcriptMs = 60_000;
const window = 100;

export const transcriptSuffix = "#transcript";
export const audioSuffix = "#audio";
export const transcriptFields = [
  "title",
  "source_url",
  "language",
  "blob_ref",
  "mime_type",
];

export type GetTranscript = (
  address: string,
  privateHosts: ReadonlySet<string>,
  signal: AbortSignal,
) => Promise<{ bytes: Uint8Array } | Why>;

// A server that answers with an encoding it was not asked for, or names one it did not use, is read as it is when it will not decode.
function decoded(bytes: Buffer, encoding: string | undefined): Buffer {
  const limit = { maxOutputLength: maxTranscriptBytes };
  try {
    switch (encoding?.trim().toLowerCase()) {
      case "gzip":
      case "x-gzip":
        return gunzipSync(bytes, limit);
      case "deflate":
        return inflateSync(bytes, limit);
      case "br":
        return brotliDecompressSync(bytes, limit);
      default:
        return bytes;
    }
  } catch {
    return bytes;
  }
}

export const gettingTranscript: GetTranscript = async (
  address,
  privateHosts,
  outer,
) => {
  const signal = AbortSignal.any([outer, AbortSignal.timeout(transcriptMs)]);
  try {
    const answer = await streamFrom(
      address,
      { Accept: "text/vtt, application/x-subrip, application/json, */*;q=0.1" },
      privateHosts,
      signal,
      {
        maxBytes: maxTranscriptBytes,
        firstByteMs: transcriptMs,
        userAgent: podcastsAgent,
      },
    );
    if (answer.body === undefined) return whyStatus(answer.status);
    const chunks: Buffer[] = [];
    for await (const chunk of answer.body) chunks.push(chunk as Buffer);
    return {
      bytes: decoded(Buffer.concat(chunks), answer.headers["content-encoding"]),
    };
  } catch (error) {
    if (outer.aborted) throw error;
    const why = whyNot(error);
    return why === "large" ? "later" : why;
  }
};

export interface Transcribed {
  made: number;
  refused: number;
  left: number;
  repaired: number;
  refusals: Refusals;
  cursor?: string;
  /** Hashes of the keys a person removed, to keep out of the next run's reading. */
  removed: string[];
}

interface Candidate {
  id: string;
  episode: string;
  address: string;
  row: Row;
  fresh: boolean;
}

/**
 * Keeps each active episode's transcript as WebVTT. Fetched only when the
 * episode has none or the feed names another address; a transcript a person
 * removed is never made again for that episode.
 */
export async function saveTranscripts(
  context: Scope,
  episodes: Map<string, Row>,
  options: {
    privateHosts: ReadonlySet<string>;
    refusals: Readonly<Refusals>;
    cursor?: unknown;
    removed: ReadonlySet<string>;
    now?: () => number;
    get?: GetTranscript;
  },
): Promise<Transcribed> {
  const now = options.now ?? Date.now;
  const get = options.get ?? gettingTranscript;
  const started = now();
  const kept: Refusals = {};
  const result: Transcribed = {
    made: 0,
    refused: 0,
    left: 0,
    repaired: 0,
    refusals: kept,
    removed: [],
  };
  if (typeof options.cursor === "string") result.cursor = options.cursor;
  const held = await heldBy(context, transcriptType.id);
  const savedAudio = await heldBy(context, audioType.id);
  const audioOf = (episode: string): Item | undefined => {
    const row = savedAudio.get(`${episode}${audioSuffix}`);
    return row?.state === "active" ? row : undefined;
  };
  const targetsOf = (
    episode: string,
  ): { ids: string[]; targets: { type: string; id: string }[] } | undefined => {
    const host = episodes.get(episode)?.id;
    if (host === undefined) return undefined;
    const audio = audioOf(episode);
    return {
      ids: [host, ...(audio === undefined ? [] : [audio.id])],
      targets: [
        { type: episodeType.id, id: episode },
        ...(audio === undefined
          ? []
          : [{ type: audioType.id, id: `${episode}${audioSuffix}` }]),
      ],
    };
  };
  result.repaired = await repairEdges(
    context,
    transcriptType.id,
    held,
    "derived-from",
    transcriptFields,
    (id) => targetsOf(id.slice(0, -transcriptSuffix.length)),
  );

  const candidates: Candidate[] = [];
  for (const episode of thumbnailTurns(episodes.keys(), options.cursor)) {
    const row = episodes.get(episode);
    const address = row?.transcript;
    if (row === undefined || address === undefined || row.state !== "active")
      continue;
    const id = `${episode}${transcriptSuffix}`;
    const existing = held.get(id);
    if (existing !== undefined) {
      // A row a person trashed or archived stays as it is, whatever the feed's address becomes.
      if (
        existing.state !== "active" ||
        (existing.properties["source_url"] === address &&
          typeof existing.properties["blob_ref"] === "string")
      )
        continue;
    } else if (options.removed.has(hashed(id))) continue;
    const key = hashed(id);
    if (
      stillRefused(options.refusals, key, hashed(address), now()) !== undefined
    ) {
      const refused = options.refusals[key];
      if (refused !== undefined) kept[key] = refused;
      result.refused += 1;
      continue;
    }
    if (candidates.length < window)
      candidates.push({
        id,
        episode,
        address,
        row,
        fresh: existing === undefined,
      });
  }
  const gone = await purged(
    context,
    transcriptType.id,
    candidates.filter(({ fresh }) => fresh).map(({ id }) => id),
  );
  for (const id of gone) result.removed.push(hashed(id));

  let fetched = 0;
  for (const { id, episode, address, row } of candidates) {
    if (gone.has(id)) continue;
    if (
      fetched >= maxTranscriptsPerRun ||
      now() - started >= maxTranscriptsMs
    ) {
      result.left += 1;
      continue;
    }
    fetched += 1;
    result.cursor = episode;
    context.signal.throwIfAborted();
    const key = hashed(id);
    const refusing = (why: Why): void => {
      refuse(kept, options.refusals, key, hashed(address), why, now());
      result.refused += 1;
    };
    const answer = await get(
      address,
      privateHostsFor(options.privateHosts, row.origin, address),
      context.signal,
    );
    if (typeof answer === "string") {
      refusing(answer);
      continue;
    }
    const vtt = toWebVtt(answer.bytes);
    if (vtt === undefined) {
      refusing("later");
      continue;
    }
    const bytes = Buffer.from(vtt);
    const targets = targetsOf(episode);
    const entry: Entry = {
      source_id: id,
      properties: {
        title: `${(row.title ?? "Transcript").slice(0, 196)}.vtt`,
        source_url: address,
        ...(row.language !== undefined && { language: row.language }),
      },
      connections: {
        "derived-from": targets?.targets ?? [
          { type: episodeType.id, id: episode },
        ],
      },
      file: {
        key: createHash("sha256").update(bytes).digest("hex"),
        load: () => Promise.resolve({ bytes, mime_type: "text/vtt" }),
      },
    };
    await context.upsert(transcriptType.id, [entry]);
    if (await stored(context, transcriptType.id, id)) result.made += 1;
    else refusing("soon");
  }
  result.refusals = cappedRefusals(kept);
  return result;
}
