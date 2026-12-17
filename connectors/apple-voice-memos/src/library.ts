import { BridgeSnapshotExpired, type Bridge } from "@withmarfa/apple-bridge";

export const transcriptStates = [
  "present",
  "none",
  "unknown",
  "unreadable",
] as const;

export type TranscriptState = (typeof transcriptStates)[number];

export interface Folder {
  readonly id: string;
  readonly name: string;
}

export interface Recording {
  readonly id: string;
  readonly title: string;
  readonly recorded: string | null;
  readonly duration: number | null;
  readonly folder: string | null;
  readonly transcript: string | null;
  readonly locale: string | null;
  readonly transcriptState: TranscriptState;
  readonly changed: string | null;
  // Absent from an older bridge, which does not say.
  readonly favorite: boolean | undefined;
}

export interface Library {
  readonly folders: readonly Folder[];
  readonly recordings: readonly Recording[];
  readonly revision: string;
}

export class Malformed extends Error {
  override name = "Malformed";

  constructor(what: string) {
    super(
      `The Apple bridge answered ${what} in a shape this connector doesn't read, so nothing was read.`,
    );
  }
}

type Json = Readonly<Record<string, unknown>>;

function object(value: unknown, what: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Malformed(what);
  return value as Json;
}

function array(value: unknown, what: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Malformed(what);
  return value;
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string") throw new Malformed(what);
  return value;
}

function maybeText(value: unknown, what: string): string | null {
  if (value === null || value === undefined) return null;
  return text(value, what);
}

function maybeNumber(value: unknown, what: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Malformed(what);
  return value;
}

function maybeBoolean(value: unknown, what: string): boolean | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Malformed(what);
  return value;
}

export function folderOf(value: unknown): Folder {
  const one = object(value, "a folder");
  return {
    id: text(one["id"], "a folder"),
    name: text(one["name"], "a folder"),
  };
}

export function recordingOf(value: unknown): Recording {
  const what = "a recording";
  const one = object(value, what);
  const state = one["transcriptState"];
  if (!transcriptStates.some((known) => known === state))
    throw new Malformed(what);
  const transcript = maybeText(one["transcript"], what);
  if (state === "present" && transcript === null) throw new Malformed(what);
  return {
    id: text(one["id"], what),
    title: text(one["title"], what),
    recorded: maybeText(one["recorded"], what),
    duration: maybeNumber(one["duration"], what),
    folder: maybeText(one["folder"], what),
    transcript,
    locale: maybeText(one["locale"], what),
    transcriptState: state as TranscriptState,
    changed: maybeText(one["changed"], what),
    favorite: maybeBoolean(one["favorite"], what),
  };
}

const libraryRoute = "/v1/voice-memos/library";
// A snapshot lasts 120 seconds at the bridge; a read that finds one gone starts
// again from the first page, up to three times.
const tries = 3;

export async function readLibrary(bridge: Bridge): Promise<Library> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await pages(bridge);
    } catch (error) {
      if (!(error instanceof BridgeSnapshotExpired) || attempt >= tries)
        throw error;
    }
  }
}

async function pages(bridge: Bridge): Promise<Library> {
  const first = object(await bridge.get(libraryRoute), "the library");
  const recordings: Recording[] = [];
  const revision = text(first["revision"], "the library");
  let page = first;
  for (;;) {
    if (text(page["revision"], "a page of the library") !== revision)
      throw new Malformed("pages of two libraries");
    for (const one of array(page["recordings"], "the library"))
      recordings.push(recordingOf(one));
    const next = maybeText(page["next"], "the library");
    if (next === null) break;
    // The client refuses a target holding `%`, so a page value is sent only
    // as characters a query takes unescaped.
    if (!/^[A-Za-z0-9._~-]{1,512}$/.test(next))
      throw new Malformed("a page value");
    page = object(
      await bridge.get(`${libraryRoute}?page=${next}`),
      "a page of the library",
    );
  }
  return {
    folders: array(first["folders"], "the library").map(folderOf),
    recordings,
    revision,
  };
}

export async function readRevision(bridge: Bridge): Promise<string> {
  return text(
    object(await bridge.get("/v1/voice-memos/revision"), "the revision")[
      "revision"
    ],
    "the revision",
  );
}
