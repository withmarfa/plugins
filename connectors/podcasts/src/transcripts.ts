import type { PrivateHosts } from "@withmarfa/connector/network";
import { createHash } from "node:crypto";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import type {
  Entry,
  Item,
  ScopedRunContext,
  SettingsDeclaration,
} from "@withmarfa/connector";
import { hashed, streamFrom } from "@withmarfa/feeds";
import {
  byKey,
  cappedRefusals,
  connectedTo,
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
import episodeType from "./podcast.episode.json" with { type: "json" };
import audioType from "./podcast.audio.json" with { type: "json" };
import transcriptType from "./podcast.transcript.json" with { type: "json" };
import { podcastsAgent } from "./read.js";
import { toWebVtt } from "./vtt.js";

export const maxTranscriptsPerRun = 50;
// A fetch that has begun may take up to 60 seconds more.
export const maxTranscriptsMs = 5 * 60 * 1000;
export const maxTranscriptBytes = 10 * 1024 * 1024;
const transcriptMs = 60_000;

export const transcriptSuffix = "#transcript";
export const audioSuffix = "#audio";
export const transcriptFields = [
  "title",
  "source_url",
  "language",
  "blob_ref",
  "mime_type",
];

const host = (episode: string) => [{ type: episodeType.id, id: episode }];

const transcriptCurrent: Current = (item, address) =>
  item.properties["source_url"] === address &&
  typeof item.properties["blob_ref"] === "string";

// The file a row holds, under the episode's key and the address it names now.
export function transcriptEntry(
  episode: string,
  held: Item,
  address: string | undefined,
): Entry {
  return {
    source_id: `${episode}${transcriptSuffix}`,
    properties: {
      ...fieldsOf(held, transcriptFields),
      ...(address !== undefined && { source_url: address }),
    },
    connections: {
      "derived-from": host(episode),
      "attached-to": host(episode),
    },
  };
}

// Set once the catch-up is done: the keys of the transcripts it left for later,
// because they were in the bin, where Marfa writes nothing, to attach once
// they are back.
export const attachedMark = "transcripts_attached";

type Attaching = Pick<
  ScopedRunContext<SettingsDeclaration>,
  "held" | "inspect" | "upsert" | "state" | "log"
>;

const episodeOf = (key: string): string =>
  key.slice(0, -transcriptSuffix.length);

const attaching = (row: Item, episode: string): Entry => ({
  source_id: String(row.source_id),
  properties: fieldsOf(row, transcriptFields),
  connections: { "attached-to": host(episode) },
});

const heldBy = async (
  scope: Attaching,
  rows: readonly Item[],
): Promise<ReadonlyMap<string, Item>> =>
  new Map(
    (
      await byKey(
        scope,
        episodeType.id,
        rows.map((row) => episodeOf(String(row.source_id))),
      )
    ).items.map((item) => [String(item.source_id), item]),
  );

const waits = (row: Item): boolean => row.state === "trashed";

interface Attachment {
  entry: Entry;
  // False while the episode is in the bin, where the edge is drawn only once it returns.
  drawn: boolean;
}

function attachable(
  row: Item,
  episodes: ReadonlyMap<string, Item>,
): Attachment[] {
  const key = episodeOf(String(row.source_id));
  const episode = episodes.get(key);
  return episode !== undefined &&
    row.edges?.["derived-from"]?.data.some(
      (edge) => edge.to_id === episode.id,
    ) === true
    ? [{ entry: attaching(row, key), drawn: !waits(episode) }]
    : [];
}

const entriesOf = (attachments: readonly Attachment[]): Entry[] =>
  attachments.map(({ entry }) => entry);

export async function attachTranscripts(scope: Attaching): Promise<void> {
  const mark = scope.state.get(attachedMark);
  const { attachments, waiting } = Array.isArray(mark)
    ? await restored(scope, mark.map(String))
    : await caughtUp(scope);
  if (waiting === undefined) return;
  const entries = entriesOf(attachments);
  if (entries.length > 0) await scope.upsert(transcriptType.id, entries);
  const saved = await scope.state.checkpoint(attachedMark, waiting);
  if (!saved.committed) {
    scope.log.condition(
      "progress:transcripts",
      `transcripts are checked for an edge to their episode again next run, since the check's progress was not saved (${saved.reason})`,
    );
    return;
  }
  const drawn = attachments.filter((one) => one.drawn).length;
  if (drawn > 0)
    scope.log.info(`transcripts: ${String(drawn)} attached to their episodes`);
}

async function caughtUp(
  scope: Attaching,
): Promise<{ attachments: Attachment[]; waiting: string[] }> {
  const rows = (
    await scope.held(transcriptType.id, { state: "any", edges: true })
  ).rows.filter((row) => row.source_id?.endsWith(transcriptSuffix) === true);
  const episodes = await heldBy(scope, rows);
  return {
    attachments: rows
      .filter((row) => !waits(row))
      .flatMap((row) => attachable(row, episodes)),
    waiting: rows.filter(waits).map((row) => String(row.source_id)),
  };
}

async function restored(
  scope: Attaching,
  keys: readonly string[],
): Promise<{ attachments: Attachment[]; waiting?: string[] }> {
  if (keys.length === 0) return { attachments: [] };
  const { items } = await byKey(scope, transcriptType.id, keys);
  const waiting = items.filter(waits).map((item) => String(item.source_id));
  const back = new Set(
    items.filter((item) => !waits(item)).map((item) => String(item.source_id)),
  );
  // The listing is read again to write from, so a transcript put back in the
  // bin since the lookup is kept for later and nothing is written for it.
  const rows =
    back.size === 0
      ? []
      : (
          await scope.held(transcriptType.id, { state: "any", edges: true })
        ).rows.filter((row) => back.has(String(row.source_id)));
  const episodes = await heldBy(scope, rows);
  waiting.push(...rows.filter(waits).map((row) => String(row.source_id)));
  const attachments = rows
    .filter((row) => !waits(row))
    .flatMap((row) => attachable(row, episodes));
  return attachments.length === 0 && waiting.length === keys.length
    ? { attachments: [] }
    : { attachments, waiting };
}

export type GetTranscript = (
  address: string,
  privateHosts: PrivateHosts | undefined,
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
      bytes: decoded(
        Buffer.concat(chunks),
        answer.headers.get("content-encoding") ?? undefined,
      ),
    };
  } catch (error) {
    if (outer.aborted) throw error;
    const why = whyNot(error);
    return why === "large" ? "later" : why;
  }
};

export function transcriptsPass(
  context: Scope,
  options: {
    privateHosts: PrivateHosts;
    refusals: Readonly<Refusals>;
    // Hashes of the keys a person removed; the pass adds those it finds purged.
    removed: Set<string>;
    audio: boolean;
    now?: () => number;
    get?: GetTranscript;
  },
): Pass & {
  readonly done: Tally & { repaired: number };
  refusals(): Refusals;
} {
  const now = options.now ?? Date.now;
  const get = options.get ?? gettingTranscript;
  const started = now();
  const kept: Refusals = { ...options.refusals };
  const done = { made: 0, refused: 0, left: 0, repaired: 0 };
  let fetched = 0;
  const spent = (): boolean =>
    fetched >= maxTranscriptsPerRun || now() - started >= maxTranscriptsMs;

  // By key, so audio saved earlier in this run counts: the connections a run
  // names are written only when it ends.
  const audioOf = async (
    episodes: readonly string[],
  ): Promise<Map<string, string>> => {
    const found = new Map<string, string>();
    if (!options.audio) return found;
    const { items } = await byKey(
      context,
      audioType.id,
      episodes.map((episode) => `${episode}${audioSuffix}`),
    );
    for (const item of items)
      if (
        item.state === "active" &&
        typeof item.properties["blob_ref"] === "string" &&
        item.source_id !== undefined
      )
        found.set(item.source_id.slice(0, -audioSuffix.length), item.source_id);
    return found;
  };
  const targets = (episode: string, audio: string | undefined) => [
    ...host(episode),
    ...(audio === undefined ? [] : [{ type: audioType.id, id: audio }]),
  ];

  const repair = async (
    saved: readonly { wanted: Wanted; item: Item }[],
    audio: ReadonlyMap<string, string>,
  ): Promise<void> => {
    const attached = await connectedTo(
      context,
      transcriptType.id,
      "derived-from",
      audioType.id,
      [...audio.values()],
    );
    if (attached === undefined) return;
    const entries: Entry[] = saved.flatMap(({ wanted, item }) => {
      const audioId = audio.get(wanted.episode);
      if (
        audioId === undefined ||
        attached.get(audioId)?.some((one) => one.source_id === wanted.id) ===
          true
      )
        return [];
      return [
        {
          source_id: wanted.id,
          properties: fieldsOf(item, transcriptFields),
          connections: { "derived-from": targets(wanted.episode, audioId) },
        },
      ];
    });
    if (entries.length > 0) await context.upsert(transcriptType.id, entries);
    done.repaired += entries.length;
  };

  return {
    done,
    get spent() {
      return spent();
    },
    refusals: () => cappedRefusals(kept),
    async visit(_show, episodes) {
      const wanted: Wanted[] = [];
      for (const [episode, row] of episodes) {
        if (row.transcript === undefined || row.state !== "active") continue;
        wanted.push({
          id: `${episode}${transcriptSuffix}`,
          episode,
          address: row.transcript,
          row,
        });
      }
      const { todo, gone, saved } = await planned(
        context,
        transcriptType.id,
        wanted,
        { removed: options.removed, current: transcriptCurrent },
      );
      for (const id of gone) options.removed.add(hashed(id));
      const audio = await audioOf(wanted.map(({ episode }) => episode));
      if (audio.size > 0) await repair(saved, audio);
      // An episode whose key changed while the kind was off keeps its file under the old key: move it rather than fetch it again.
      const moved = await movedByEdge(
        context,
        transcriptType.id,
        "derived-from",
        todo.filter(({ item }) => item === undefined),
        transcriptEntry,
      );
      for (const one of todo) {
        const { id, episode, address, row } = one;
        if (moved.has(id)) continue;
        const key = hashed(id);
        if (stillRefused(kept, key, hashed(address), now()) !== undefined) {
          done.refused += 1;
          continue;
        }
        if (spent()) {
          done.left += 1;
          continue;
        }
        fetched += 1;
        context.signal.throwIfAborted();
        const refusing = (why: Why): void => {
          refuse(kept, kept, key, hashed(address), why, now());
          done.refused += 1;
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
        const entry: Entry = {
          source_id: id,
          properties: {
            title: `${cut(row.title ?? "Transcript", 196)}.vtt`,
            source_url: address,
            ...(row.language !== undefined && { language: row.language }),
          },
          connections: {
            "derived-from": targets(episode, audio.get(episode)),
            "attached-to": host(episode),
          },
          file: {
            key: createHash("sha256").update(bytes).digest("hex"),
            load: () => Promise.resolve({ bytes, mime_type: "text/vtt" }),
          },
        };
        await context.upsert(transcriptType.id, [entry]);
        if (
          await stored(
            context,
            transcriptType.id,
            { id, address },
            transcriptCurrent,
          )
        ) {
          Reflect.deleteProperty(kept, key);
          done.made += 1;
        } else refusing("soon");
      }
    },
  };
}
