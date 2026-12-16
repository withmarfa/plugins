import { Readable } from "node:stream";
import type { Entry } from "@withmarfa/connector";
import { hashed, streamFrom } from "@withmarfa/feeds";
import {
  cappedRefusals,
  planned,
  refuse,
  stillRefused,
  stored,
  whyNot,
  whyStatus,
  type Refusals,
  type Scope,
  type Wanted,
  type Why,
} from "./files.js";
import { privateHostsFor, type Pass, type Tally } from "./extras.js";
import { enclosureKey } from "./identity.js";
import audioType from "./podcast.audio.json" with { type: "json" };
import episodeType from "./podcast.episode.json" with { type: "json" };
import { podcastsAgent } from "./read.js";
import { audioSuffix } from "./transcripts.js";

export const maxAudioFilesPerRun = 3;
export const maxAudioBytesPerRun = 2 * 1024 ** 3;
export const maxAudioMs = 30 * 60 * 1000;
// Audio hosts redirect through several trackers before the file.
export const audioRedirects = 10;
export const audioQuietMs = 60_000;
const audioFirstByteMs = 60_000;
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

// Keeps the audio of each library episode, once the owner turns the kind on.
// A file that has begun is never cut by the run's budget: only by going quiet,
// passing the cap or the run's own stop.
export function audioPass(
  context: Scope,
  options: {
    privateHosts: ReadonlySet<string>;
    refusals: Readonly<Refusals>;
    // Hashes of the keys a person removed; the pass adds those it finds purged.
    removed: Set<string>;
    capMb: number;
    now?: () => number;
    get?: GetAudio;
    quietMs?: number;
  },
): Pass & { readonly done: Tally; refusals(): Refusals } {
  const now = options.now ?? Date.now;
  const get = options.get ?? gettingAudio;
  const started = now();
  const kept: Refusals = { ...options.refusals };
  const done: Tally = { made: 0, refused: 0, left: 0 };
  const capBytes = options.capMb * 1024 * 1024;
  let bytes = 0;
  let begun = 0;
  const spent = (): boolean =>
    begun >= maxAudioFilesPerRun ||
    bytes >= maxAudioBytesPerRun ||
    now() - started >= maxAudioMs;
  return {
    done,
    get spent() {
      return spent();
    },
    refusals: () => cappedRefusals(kept, now()),
    async visit(_show, episodes) {
      const wanted: Wanted[] = [];
      for (const [episode, row] of episodes)
        if (row.media !== undefined && row.state === "active")
          wanted.push({
            id: `${episode}${audioSuffix}`,
            episode,
            address: row.media,
            row,
          });
      const { todo, gone } = await planned(context, audioType.id, wanted, {
        removed: options.removed,
        current: (item, address) => {
          const was = item.properties["source_url"];
          return (
            typeof was === "string" &&
            enclosureKey(was) === enclosureKey(address) &&
            typeof item.properties["blob_ref"] === "string"
          );
        },
      });
      for (const id of gone) options.removed.add(hashed(id));
      for (const { id, episode, address, row } of todo) {
        const key = hashed(id);
        if (
          stillRefused(kept, key, hashed(address), now(), options.capMb) !==
          undefined
        ) {
          done.refused += 1;
          continue;
        }
        if (spent()) {
          done.left += 1;
          continue;
        }
        begun += 1;
        context.signal.throwIfAborted();
        let failure: Why | undefined;
        const entry: Entry = {
          source_id: id,
          properties: {
            title: (row.title ?? "Episode audio").slice(0, 200),
            source_url: address,
            ...(row.language !== undefined && { language: row.language }),
          },
          connections: {
            "attached-to": [{ type: episodeType.id, id: episode }],
          },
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
        if (await stored(context, audioType.id, id)) {
          Reflect.deleteProperty(kept, key);
          done.made += 1;
        } else {
          refuse(
            kept,
            kept,
            key,
            hashed(address),
            failure ?? "soon",
            now(),
            options.capMb,
          );
          done.refused += 1;
        }
      }
    },
  };
}
