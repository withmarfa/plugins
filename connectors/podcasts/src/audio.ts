import type { PrivateHosts } from "@withmarfa/connector/network";
import type { Entry, Item } from "@withmarfa/connector";
import { hashed, streamFrom } from "@withmarfa/feeds";
import {
  cappedRefusals,
  movedByEdge,
  cut,
  fieldsOf,
  planned,
  refuse,
  stillRefused,
  stored,
  whyNot,
  whyStatus,
  type Current,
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

// Said of the shows visited: when the sweep was not whole, the count is a floor.
export const waitingText = (waiting: number, partial: boolean): string =>
  partial
    ? `at least ${String(waiting)} ${waiting === 1 ? "episode in the library waits" : "episodes in the library wait"} for their audio, with more shows still to visit; up to ${String(maxAudioFilesPerRun)} are saved a run`
    : waiting === 1
      ? `an episode in the library waits for its audio; up to ${String(maxAudioFilesPerRun)} are saved a run`
      : `${String(waiting)} episodes in the library wait for their audio; up to ${String(maxAudioFilesPerRun)} are saved a run`;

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
    privateHosts: PrivateHosts | undefined;
    capBytes: number;
    enclosureType: string | undefined;
    signal: AbortSignal;
    counted: (bytes: number) => void;
    failed: (error: unknown) => void;
    minBytes?: number;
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

class Short extends Error {
  constructor() {
    super("the file is far shorter than its episode");
  }
}

// Played at 8 kbit/s, below any bitrate a podcast host serves, so a body under
// this is a preview, an advert or an error page, never the episode.
const minBytesOf = (seconds: number | undefined): number =>
  (seconds ?? 0) * 1000;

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
  const minBytes = options.minBytes ?? 0;
  if (Number(answer.headers.get("content-length") ?? minBytes) < minBytes) {
    body.destroy();
    throw new Short();
  }
  const iterator = body[Symbol.asyncIterator]();
  let total = 0;
  // Timed only while waiting on the host: a reader that stops taking bytes
  // holds the host back too, and is no sign the host went quiet.
  const next = async (): Promise<IteratorResult<Buffer>> => {
    const quiet = setTimeout(
      () => body.destroy(new Quiet()),
      options.quietMs ?? audioQuietMs,
    );
    try {
      const got = (await iterator.next()) as IteratorResult<Buffer>;
      if (got.done !== true) {
        total += got.value.length;
        options.counted(got.value.length);
      } else if (total < minBytes) throw new Short();
      return got;
    } catch (error) {
      options.failed(error);
      throw error;
    } finally {
      clearTimeout(quiet);
    }
  };
  const first = await next();
  const type = answer.headers.get("content-type") ?? undefined;
  const mime =
    mediaType(type) ??
    (type?.toLowerCase().startsWith("text/") === true
      ? undefined
      : (mediaType(options.enclosureType) ??
        (first.done === true ? undefined : sniffed(first.value))));
  if (mime === undefined) {
    body.destroy();
    throw new Unrecognized();
  }
  let held: IteratorResult<Buffer> | undefined = first;
  return {
    mime,
    stream: new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const got = held ?? (await next());
          held = undefined;
          if (got.done === true) controller.close();
          else controller.enqueue(got.value);
        },
        cancel() {
          body.destroy();
        },
      },
      { highWaterMark: 0 },
    ),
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
      : error instanceof Short
        ? "short"
        : whyNot(error);

const audioCurrent: Current = (item, address) => {
  const was = item.properties["source_url"];
  return (
    typeof was === "string" &&
    enclosureKey(was) === enclosureKey(address) &&
    typeof item.properties["blob_ref"] === "string"
  );
};

// A file that has begun is never cut by the run's budget: only by going quiet,
// passing the cap or the run's own stop.
export function audioPass(
  context: Scope,
  options: {
    privateHosts: PrivateHosts;
    refusals: Readonly<Refusals>;
    // Hashes of the keys a person removed; the pass adds those it finds purged.
    removed: Set<string>;
    capMb: number;
    now?: () => number;
    get?: GetAudio;
    quietMs?: number;
  },
): Pass & {
  readonly done: Tally & { large: number; short: number };
  refusals(): Refusals;
} {
  const now = options.now ?? Date.now;
  const get = options.get ?? gettingAudio;
  const started = now();
  const kept: Refusals = { ...options.refusals };
  const done = { made: 0, refused: 0, left: 0, large: 0, short: 0 };
  const capBytes = options.capMb * 1024 * 1024;
  let bytes = 0;
  let begun = 0;
  const spent = (): boolean =>
    begun >= maxAudioFilesPerRun ||
    bytes >= maxAudioBytesPerRun ||
    now() - started >= maxAudioMs;
  const refusing = (key: string, address: string, why: Why): void => {
    refuse(kept, kept, key, hashed(address), why, now(), options.capMb);
    done.refused += 1;
    if (why === "large") done.large += 1;
    if ((kept[key]?.s ?? 0) >= 2) done.short += 1;
  };

  return {
    done,
    get spent() {
      return spent();
    },
    refusals: () => cappedRefusals(kept),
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
        current: audioCurrent,
      });
      for (const id of gone) options.removed.add(hashed(id));
      const waiting = todo.filter(({ id, address }) => {
        const refused = stillRefused(
          kept,
          hashed(id),
          hashed(address),
          now(),
          options.capMb,
        );
        if (refused === undefined) return true;
        done.refused += 1;
        if (refused.m !== undefined) done.large += 1;
        if ((refused.s ?? 0) >= 2) done.short += 1;
        return false;
      });
      const moved = await movedByEdge(
        context,
        audioType.id,
        "attached-to",
        waiting.filter(({ item }) => item === undefined),
        audioEntry,
      );
      for (const { id, episode, address, row } of waiting) {
        if (moved.has(id)) continue;
        if (spent()) {
          done.left += 1;
          continue;
        }
        const key = hashed(id);
        begun += 1;
        context.signal.throwIfAborted();
        let failure: Why | undefined;
        const asked: Parameters<GetAudio>[1] = {
          privateHosts: privateHostsFor(
            options.privateHosts,
            row.origin,
            address,
          ),
          capBytes,
          minBytes: minBytesOf(row.duration),
          ...(options.quietMs !== undefined && {
            quietMs: options.quietMs,
          }),
          enclosureType: row.mime,
          signal: context.signal,
          counted: (count) => {
            bytes += count;
          },
          failed: (error) => {
            failure = whyAudio(error);
          },
        };
        let got: Audio;
        try {
          got = await get(address, asked);
        } catch (error) {
          if (context.signal.aborted) throw error;
          refusing(key, address, whyAudio(error));
          continue;
        }
        const load = { taken: false };
        try {
          await context.upsert(audioType.id, [
            {
              source_id: id,
              properties: {
                title: cut(row.title ?? "Episode audio", 200),
                source_url: address,
                ...(row.language !== undefined && { language: row.language }),
              },
              connections: {
                "attached-to": [{ type: episodeType.id, id: episode }],
              },
              file: {
                key: `audio1:${enclosureKey(address)}`,
                load: async () => {
                  if (load.taken) {
                    try {
                      got = await get(address, asked);
                    } catch (error) {
                      failure = whyAudio(error);
                      throw error;
                    }
                  }
                  load.taken = true;
                  return { bytes: got.stream, mime_type: got.mime };
                },
              },
            },
          ]);
        } finally {
          if (!load.taken) await got.stream.cancel();
        }
        if (
          await stored(context, audioType.id, { id, address }, audioCurrent)
        ) {
          Reflect.deleteProperty(kept, key);
          done.made += 1;
        } else refusing(key, address, failure ?? "soon");
      }
    },
  };
}

// The file a row holds, under the episode's key and the address it names now.
export function audioEntry(
  episode: string,
  held: Item,
  address: string | undefined,
): Entry {
  return {
    source_id: `${episode}${audioSuffix}`,
    properties: {
      ...fieldsOf(held, audioFields),
      ...(address !== undefined && { source_url: address }),
    },
    connections: { "attached-to": [{ type: episodeType.id, id: episode }] },
  };
}
