import {
  BridgeSnapshotExpired,
  type Bridge,
  type BridgeAccount,
} from "@withmarfa/apple-bridge";

export interface Account extends BridgeAccount {
  readonly kind: string;
  readonly name: string | null;
}

export interface Folder {
  readonly id: string;
  readonly name: string;
  readonly account: string | null;
  readonly parent: string | null;
  readonly shared: boolean;
}

export interface Note {
  readonly id: string;
  readonly account: string | null;
  readonly folder: string;
  readonly title: string;
  readonly body: string | null;
  readonly created: string | null;
  readonly modified: string | null;
  readonly pinned: boolean;
  readonly locked: boolean;
  readonly shared: boolean;
  readonly tags: readonly string[];
  readonly links: readonly string[];
  readonly unreadable: readonly string[];
  readonly etag: string;
}

export interface Attachment {
  readonly id: string;
  readonly note: string;
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  readonly sha256: string;
}

export interface Library {
  readonly accounts: readonly Account[];
  readonly folders: readonly Folder[];
  readonly notes: readonly Note[];
  readonly attachments: readonly Attachment[];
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

function flag(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") throw new Malformed(what);
  return value;
}

function texts(value: unknown, what: string): string[] {
  return array(value, what).map((one) => text(one, what));
}

export function accountOf(value: unknown): Account {
  const one = object(value, "an account");
  return {
    id: text(one["id"], "an account"),
    active: flag(one["active"], "an account"),
    kind: text(one["kind"], "an account"),
    name: maybeText(one["name"], "an account"),
  };
}

export function folderOf(value: unknown): Folder {
  const one = object(value, "a folder");
  return {
    id: text(one["id"], "a folder"),
    name: text(one["name"], "a folder"),
    account: maybeText(one["account"], "a folder"),
    parent: maybeText(one["parent"], "a folder"),
    shared: flag(one["shared"], "a folder"),
  };
}

export function noteOf(value: unknown): Note {
  const one = object(value, "a note");
  const what = "a note";
  return {
    id: text(one["id"], what),
    account: maybeText(one["account"], what),
    folder: text(one["folder"], what),
    title: text(one["title"], what),
    body: maybeText(one["body"], what),
    created: maybeText(one["created"], what),
    modified: maybeText(one["modified"], what),
    pinned: flag(one["pinned"], what),
    locked: flag(one["locked"], what),
    shared: flag(one["shared"], what),
    tags: texts(one["tags"], what),
    links: texts(one["links"], what),
    unreadable: texts(one["unreadable"], what),
    etag: text(one["etag"], what),
  };
}

export function attachmentOf(value: unknown): Attachment {
  const one = object(value, "an attachment");
  const what = "an attachment";
  const size = one["size"];
  const sha256 = text(one["sha256"], what);
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)
    throw new Malformed(what);
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Malformed(what);
  return {
    id: text(one["id"], what),
    note: text(one["note"], what),
    name: text(one["name"], what),
    mimeType: text(one["mimeType"], what),
    size,
    sha256,
  };
}

const libraryRoute = "/v1/notes/library";
// A snapshot lasts 120 seconds at the bridge; a library that outlasts it three
// times in a row fails the run rather than read for ever.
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
  const notes: Note[] = [];
  const attachments: Attachment[] = [];
  const revision = text(first["revision"], "the library");
  let page = first;
  for (;;) {
    if (text(page["revision"], "a page of the library") !== revision)
      throw new Malformed("pages of two libraries");
    for (const one of array(page["notes"], "the library"))
      notes.push(noteOf(one));
    for (const one of array(page["attachments"], "the library"))
      attachments.push(attachmentOf(one));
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
    accounts: array(first["accounts"], "the library").map(accountOf),
    folders: array(first["folders"], "the library").map(folderOf),
    notes,
    attachments,
    revision,
  };
}

export async function readRevision(bridge: Bridge): Promise<string> {
  return text(
    object(await bridge.get("/v1/notes/revision"), "the revision")["revision"],
    "the revision",
  );
}
