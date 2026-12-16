import { Readable } from "node:stream";
import type { Entry } from "@withmarfa/connector";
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
import { enclosureKey } from "./identity.js";
import audioType from "./podcast.audio.json" with { type: "json" };
import episodeType from "./podcast.episode.json" with { type: "json" };
import { podcastsAgent } from "./read.js";
import type { Row } from "./rows.js";
import { audioSuffix } from "./transcripts.js";

export const maxAudioFilesPerRun = 3;
export const maxAudioBytesPerRun = 2 * 1024 ** 3;
export const maxAudioMs = 30 * 60 * 1000;
// Audio hosts redirect through several trackers before the file.
export const audioRedirects = 10;
export const audioQuietMs = 60_000;
const audioFirstByteMs = 60_000;
const window = 100;
export const audioFields = [
  "title",
  "source_url",
  "language",
  "blob_ref",
  "mime_type",
];

export class Quiet extends Error {
  constructor() {
    super("the stream went quiet");
  }
}

export interface Audio {
  stream: ReadableStream<Uint8Array>;
  mime: string;
}

export type GetAudio = (
  address: string,
  options: {
    privateHosts: ReadonlySet<string>;
    capBytes: number;
    enclosureType: string | undefined;
    signal: AbortSignal;
    counted: (bytes: number) => void;
    failed: (error: unknown) => void;
    quietMs?: number;
  },
) => Promise<Audio>;

/** The type of audio or video the first bytes show. */
export function sniffed(head: Uint8Array): string | undefined {
  const at = (offset: number, text: string): boolean =>
    text
      .split("")
      .every((letter, index) => head[offset + index] === letter.charCodeAt(0));
  if (at(0, "ID3") || (head[0] === 0xff && ((head[1] ?? 0) & 0xe0) === 0xe0))
    return "audio/mpeg";
  if (at(4, "ftyp")) return "audio/mp4";
  if (at(0, "OggS")) return "audio/ogg";
  if (at(0, "fLaC")) return "audio/flac";
  if (at(0, "RIFF") && at(8, "WAVE")) return "audio/wav";
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf)
    return "audio/webm";
  return undefined;
}

const mediaType = (value: string | undefined): string | undefined => {
  const type = value?.split(";")[0]?.trim().toLowerCase();
  return type !== undefined && /^(audio|video)\/[a-z0-9.+-]+$/.test(type)
    ? type
    : undefined;
};

class Unrecognized extends Error {}

export const gettingAudio: GetAudio = async (address, options) => {
  const answer = await streamFrom(
    address,
    { Accept: "audio/*, video/*;q=0.5, */*;q=0.1" },
    options.privateHosts,
    options.signal,
    {
      maxBytes: options.capBytes,
      firstByteMs: audioFirstByteMs,
      userAgent: podcastsAgent,
      maxRedirects: audioRedirects,
    },
  );
  const { body } = answer;
  if (body === undefined) {
    throw new WhyStatus(whyStatus(answer.status));
  }
  const iterator = body[Symbol.asyncIterator]();
  let quiet: NodeJS.Timeout | undefined;
  const watch = (): void => {
    clearTimeout(quiet);
    quiet = setTimeout(
      () => body.destroy(new Quiet()),
      options.quietMs ?? audioQuietMs,
    );
  };
  watch();
  const next = async (): Promise<IteratorResult<Buffer>> => {
    try {
      const got = (await iterator.next()) as IteratorResult<Buffer>;
      if (got.done === true) clearTimeout(quiet);
      else {
        watch();
        options.counted(got.value.length);
      }
      return got;
    } catch (error) {
      clearTimeout(quiet);
      options.failed(error);
      throw error;
    }
  };
  const first = await next();
  const type = answer.headers["content-type"];
  const mime =
    mediaType(type) ??
    (type?.toLowerCase().startsWith("text/") === true
      ? undefined
      : (mediaType(options.enclosureType) ??
        (first.done === true ? undefined : sniffed(first.value))));
  if (mime === undefined) {
    body.destroy();
    clearTimeout(quiet);
    throw new Unrecognized();
  }
  return {
    mime,
    stream: Readable.toWeb(
      Readable.from(
        (async function* () {
          if (first.done === true) return;
          yield first.value;
          for (;;) {
            const got = await next();
            if (got.done === true) return;
            yield got.value;
          }
        })(),
      ),
    ) as ReadableStream<Uint8Array>,
  };
};

class WhyStatus extends Error {
  constructor(readonly why: Why) {
    super("the answer held no file");
  }
}

const whyAudio = (error: unknown): Why =>
  error instanceof WhyStatus
    ? error.why
    : error instanceof Unrecognized
      ? "later"
      : whyNot(error);

export interface Audioed {
  made: number;
  refused: number;
  left: number;
  repaired: number;
  refusals: Refusals;
  cursor?: string;
  removed: string[];
}

/**
 * Keeps the audio of each library episode, once the owner turns the kind on.
 * A file that has begun is never cut by the run's budget: only by going quiet,
 * passing the cap or the run's own stop. A person's removal of the file holds.
 */
export async function saveAudio(
  context: Scope,
  episodes: ReadonlyMap<string, Row>,
  options: {
    privateHosts: ReadonlySet<string>;
    refusals: Readonly<Refusals>;
    cursor?: unknown;
    removed: ReadonlySet<string>;
    capMb: number;
    now?: () => number;
    get?: GetAudio;
    quietMs?: number;
  },
): Promise<Audioed> {
  const now = options.now ?? Date.now;
  const get = options.get ?? gettingAudio;
  const started = now();
  const kept: Refusals = {};
  const result: Audioed = {
    made: 0,
    refused: 0,
    left: 0,
    repaired: 0,
    refusals: kept,
    removed: [],
  };
  if (typeof options.cursor === "string") result.cursor = options.cursor;
  const held = await heldBy(context, audioType.id);
  result.repaired = await repairEdges(
    context,
    audioType.id,
    held,
    "attached-to",
    audioFields,
    (id) => {
      const episode = id.slice(0, -audioSuffix.length);
      const row = episodes.get(episode);
      return row?.id === undefined
        ? undefined
        : {
            ids: [row.id],
            targets: [{ type: episodeType.id, id: episode }],
          };
    },
  );

  interface Candidate {
    id: string;
    episode: string;
    address: string;
    row: Row;
    fresh: boolean;
  }
  const candidates: Candidate[] = [];
  for (const episode of thumbnailTurns(episodes.keys(), options.cursor)) {
    const row = episodes.get(episode);
    const address = row?.media;
    if (row === undefined || address === undefined || row.state !== "active")
      continue;
    const id = `${episode}${audioSuffix}`;
    const existing = held.get(id);
    if (existing !== undefined) {
      const was = existing.properties["source_url"];
      if (
        existing.state !== "active" ||
        (typeof was === "string" &&
          enclosureKey(was) === enclosureKey(address) &&
          typeof existing.properties["blob_ref"] === "string")
      )
        continue;
    } else if (options.removed.has(hashed(id))) continue;
    const key = hashed(id);
    const refused = options.refusals[key];
    if (
      refused !== undefined &&
      stillRefused(options.refusals, key, hashed(address), now(), options.capMb)
    ) {
      kept[key] = refused;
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
    audioType.id,
    candidates.filter(({ fresh }) => fresh).map(({ id }) => id),
  );
  for (const id of gone) result.removed.push(hashed(id));

  let bytes = 0;
  let begun = 0;
  const capBytes = options.capMb * 1024 * 1024;
  for (const { id, episode, address, row } of candidates) {
    if (gone.has(id)) continue;
    if (
      begun >= maxAudioFilesPerRun ||
      bytes >= maxAudioBytesPerRun ||
      now() - started >= maxAudioMs
    ) {
      result.left += 1;
      continue;
    }
    begun += 1;
    result.cursor = episode;
    context.signal.throwIfAborted();
    const key = hashed(id);
    let failure: Why | undefined;
    const entry: Entry = {
      source_id: id,
      properties: {
        title: (row.title ?? "Episode audio").slice(0, 200),
        source_url: address,
        ...(row.language !== undefined && { language: row.language }),
      },
      connections: { "attached-to": [{ type: episodeType.id, id: episode }] },
      file: {
        key: `audio1:${enclosureKey(address)}`,
        load: async (signal) => {
          try {
            const got = await get(address, {
              privateHosts: privateHostsFor(
                options.privateHosts,
                row.origin,
                address,
              ),
              capBytes,
              ...(options.quietMs !== undefined && {
                quietMs: options.quietMs,
              }),
              enclosureType: row.mime,
              signal,
              counted: (count) => {
                bytes += count;
              },
              failed: (error) => {
                failure = whyAudio(error);
              },
            });
            return { bytes: got.stream, mime_type: got.mime };
          } catch (error) {
            failure = whyAudio(error);
            throw error;
          }
        },
      },
    };
    await context.upsert(audioType.id, [entry]);
    if (await stored(context, audioType.id, id)) result.made += 1;
    else {
      refuse(
        kept,
        options.refusals,
        key,
        hashed(address),
        failure ?? "soon",
        now(),
        options.capMb,
      );
      result.refused += 1;
    }
  }
  result.refusals = cappedRefusals(kept);
  return result;
}
