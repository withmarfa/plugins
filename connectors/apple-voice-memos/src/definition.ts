import {
  checkBridgeEnv,
  BridgeSnapshotExpired,
  BridgeUnavailable,
  connectBridge,
  type Bridge,
} from "@withmarfa/apple-bridge";
import {
  defineConnector,
  type Connector,
  type HeldRows,
  type Item,
  type RunContext,
} from "@withmarfa/connector";
import { readLibrary, readRevision, type Library } from "./library.js";
import {
  folderEntry,
  folderType,
  inCollection,
  keepsBody,
  recordingEntry,
  recordingType,
} from "./rows.js";
import { name, settings, type Settings } from "./settings.js";

const source = "apple-voice-memos";

// What the connector keeps between runs in its process. `main` builds the
// definition again at every run start, so this lives outside it.
export interface Memory {
  revision: string | undefined;
}

export const newMemory = (): Memory => ({ revision: undefined });

// The bridge answers `store_busy` with `retry` while the database is locked.
const busyTries = 3;
const busyWaitMs = 10_000;

async function readWhole(
  bridge: Bridge,
  context: RunContext<Settings>,
): Promise<Library> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await readLibrary(bridge);
    } catch (error) {
      // `readLibrary` has already read again for an expired snapshot.
      if (
        error instanceof BridgeSnapshotExpired ||
        !(error instanceof BridgeUnavailable) ||
        !error.retry ||
        attempt >= busyTries
      )
        throw error;
      await context.waitUntil(new Date(Date.now() + busyWaitMs).toISOString());
    }
  }
}

async function archiveGone(
  { rows, waiting }: HeldRows,
  context: RunContext<Settings>,
  type: string,
  link: string,
  present: ReadonlySet<string>,
): Promise<void> {
  const gone: string[] = [];
  for (const row of [...rows, ...waiting]) {
    const id = row.properties[link];
    if (typeof id === "string" && !present.has(id)) gone.push(id);
  }
  if (gone.length > 0) await context.archive(type, gone);
}

export function connectorWith(memory: Memory) {
  return (): Connector<Settings> =>
    defineConnector({
      name,
      title: "Apple Voice Memos",
      mark: "simple-icons:apple",
      maker: "WithMarfa",
      description:
        "Recordings and folders from Apple Voice Memos on a Mac, with each recording's transcript as its body, read through the Apple bridge.",
      source,
      sourceName: "Apple Voice Memos",
      sourceMark: "simple-icons:apple",
      readme: "connectors/apple-voice-memos/README.md",
      types: [
        {
          name: "recording",
          direction: "in",
          type: recordingType,
          fields: [
            "recording_id",
            "title",
            "body",
            "recorded_at",
            "duration_seconds",
            "folder_id",
            "folder",
            "transcript_state",
            "transcript_language",
          ],
          favorite: true,
          holdArchives: true,
        },
        {
          name: "folder",
          direction: "in",
          type: folderType,
          fields: ["folder_id", "title"],
          holdArchives: true,
        },
      ],
      connections: [
        {
          id: inCollection,
          label: "In collection",
          cardinality: "many-to-many",
          from_type_constraints: [recordingType.id],
          to_type_constraints: [folderType.id],
        },
      ],
      settings,
      checkEnv(env) {
        checkBridgeEnv(env);
      },
      async run(context) {
        const { env, signal } = context;
        const bridge = connectBridge({
          plugin: name,
          key: env.apple_bridge_key,
          port: env.apple_bridge_port,
          signal,
        });
        const library = await readWhole(bridge, context);
        const folders = new Map(library.folders.map((one) => [one.id, one]));
        const kept = new Map<string, string>();
        if (library.recordings.some(keepsBody)) {
          // An archived recording that returns has no active row, and its
          // body is the one to keep.
          const { rows, waiting } = await context.held(recordingType.id, {
            state: "any",
          });
          for (const row of [...rows, ...waiting]) {
            const id = row.properties["recording_id"];
            const body = row.properties["body"];
            if (typeof id === "string" && typeof body === "string")
              kept.set(id, body);
          }
        }
        await context.upsert(folderType.id, library.folders.map(folderEntry));
        await context.upsert(
          recordingType.id,
          library.recordings.map((one) =>
            recordingEntry(one, folders, kept.get(one.id)),
          ),
        );
        const unreadable = library.recordings.filter(
          (one) => one.transcriptState === "unreadable",
        ).length;
        if (unreadable > 0)
          context.log.condition(
            "transcript-unreadable",
            `${String(unreadable)} ${unreadable === 1 ? "recording has a transcript" : "recordings have transcripts"} that the Apple bridge could not read, so Marfa keeps the text it last held for ${unreadable === 1 ? "it" : "them"}`,
          );
        await archiveGone(
          await context.held(folderType.id),
          context,
          folderType.id,
          "folder_id",
          new Set(folders.keys()),
        );
        await archiveGone(
          await context.held(recordingType.id),
          context,
          recordingType.id,
          "recording_id",
          new Set(library.recordings.map((one) => one.id)),
        );
        memory.revision = library.revision;
      },
      async changed({ env, signal }) {
        const bridge = connectBridge({
          plugin: name,
          key: env.apple_bridge_key,
          port: env.apple_bridge_port,
          signal,
        });
        return (await readRevision(bridge)) !== memory.revision;
      },
    });
}

export const connector = connectorWith(newMemory());
