import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  answerSignature,
  hash,
  keyBytes,
  requestSignature,
  sorted,
  stubKey,
} from "./apple-bridge-stub.js";

// A stand-in for the Apple bridge, holding a Notes library and serving it as
// the protocol's "Notes accounts", "Notes library", "Notes revision" and
// "Notes files" sections say. It signs and checks requests by the protocol's
// test vector key unless told another.

export const notesPlugin = "apple-notes";

export interface NotesAccount {
  id: string;
  name: string | null;
  active: boolean;
  kind: string;
  type: number | null;
}

export interface NotesFolder {
  id: string;
  name: string;
  account: string | null;
  parent: string | null;
  shared: boolean;
}

export interface NotesNote {
  id: string;
  folder: string;
  title: string;
  body: string;
  created: string | null;
  modified: string | null;
  pinned: boolean;
  locked: boolean;
  shared: boolean;
  tags: string[];
  links: string[];
  unreadable: ("body" | "attachments")[];
}

export interface NotesAttachment {
  id: string;
  note: string;
  name: string;
  mimeType: string;
  bytes: Buffer;
}

export interface NotesRequest {
  readonly method: string;
  readonly target: string;
  readonly status: number;
}

type Json = Record<string, unknown>;

const uuid = (): string => randomUUID().toUpperCase();

const sha256 = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

interface Answer {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly body: Json,
  ) {
    super(String(body["message"] ?? body["error"]));
  }
}

const notFound = (): Refusal =>
  new Refusal(404, {
    error: "not_found",
    message: "Notes holds no such file.",
  });

const invalid = (): Refusal =>
  new Refusal(422, {
    code: "invalid_request",
    error: "refused",
    message: "The range isn't valid.",
  });

export class AppleNotesStub {
  readonly accounts: NotesAccount[] = [];
  readonly folders = new Map<string, NotesFolder>();
  readonly notes = new Map<string, NotesNote>();
  readonly attachments = new Map<string, NotesAttachment>();
  readonly requests: NotesRequest[] = [];
  /** Notes per page of the library. */
  pageSize = 500;
  /** Every read answers this `503` while set. */
  unavailable: string | undefined;
  /** The next library reads each answer `503 store_busy`, as while the bridge hashes files. */
  busyReads = 0;
  /** Signs answers with another key, as a program that took the port would. */
  impostor = false;
  /** The next page asked for answers `409 snapshot_expired`. */
  expireNextPage = false;
  libraryReads = 0;
  /** Called once a read of the library has been taken, as the phone may change a file then. */
  afterLibrary: (() => void) | undefined;
  /** The clock the stub stamps changes with. */
  wall: () => number = () => Date.now();

  private server: Server | undefined;
  private portNumber = 0;
  private readonly key: Buffer;
  private snapshot: { pages: Json[]; token: string } | undefined;
  private tick = 0;

  constructor(key = stubKey) {
    this.key = keyBytes(key);
  }

  get port(): number {
    return this.portNumber;
  }

  async start(port = 0): Promise<this> {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const answer = this.handle(
          request.method ?? "GET",
          request.url ?? "/",
          request.headers.authorization ?? "",
          Buffer.concat(chunks),
        );
        response.writeHead(answer.status, answer.headers);
        response.end(answer.body);
      });
    });
    await new Promise<void>((done) =>
      this.server?.listen(port, "127.0.0.1", done),
    );
    this.portNumber = (this.server.address() as AddressInfo).port;
    return this;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((done) => {
      server.close(() => {
        done();
      });
    });
  }

  // --- The library, as a test sets it up and as the phone changes it ---

  now(): string {
    // Each change a millisecond later than the last, so two never tie.
    this.tick = Math.max(this.tick + 1, this.wall());
    return new Date(this.tick).toISOString();
  }

  account(name = "iCloud", active = true): NotesAccount {
    const account: NotesAccount = {
      id: uuid(),
      name,
      active,
      kind: "icloud",
      type: 1,
    };
    this.accounts.push(account);
    return account;
  }

  folder(
    name: string,
    options: Partial<Omit<NotesFolder, "id" | "name">> = {},
  ): NotesFolder {
    const folder: NotesFolder = {
      id: uuid(),
      name,
      account: this.accounts[0]?.id ?? null,
      parent: null,
      shared: false,
      ...options,
    };
    this.folders.set(folder.id, folder);
    return folder;
  }

  note(
    folder: NotesFolder,
    title: string,
    body = "",
    options: Partial<Omit<NotesNote, "id" | "folder" | "title" | "body">> = {},
  ): NotesNote {
    const at = this.now();
    const note: NotesNote = {
      id: uuid(),
      folder: folder.id,
      title,
      body,
      created: at,
      modified: at,
      pinned: false,
      locked: false,
      shared: folder.shared,
      tags: [],
      links: [],
      unreadable: [],
      ...options,
    };
    this.notes.set(note.id, note);
    return note;
  }

  attach(
    note: NotesNote,
    name: string,
    bytes: Buffer,
    mimeType = "application/octet-stream",
  ): NotesAttachment {
    const attachment: NotesAttachment = {
      id: uuid(),
      note: note.id,
      name,
      mimeType,
      bytes,
    };
    this.attachments.set(attachment.id, attachment);
    return attachment;
  }

  edit(id: string, change: Partial<NotesNote>): NotesNote {
    const note = this.must(id);
    Object.assign(note, change, { modified: this.now() });
    return note;
  }

  /** The note moves to Recently Deleted, which the bridge does not serve. */
  deleteOnPhone(id: string): void {
    this.must(id);
    this.notes.delete(id);
    for (const [at, one] of this.attachments)
      if (one.note === id) this.attachments.delete(at);
  }

  private must(id: string): NotesNote {
    const note = this.notes.get(id);
    if (note === undefined) throw new Error(`no note ${id}`);
    return note;
  }

  // --- What the bridge serves ---

  servedFolder(folder: NotesFolder): Json {
    return { ...folder };
  }

  servedNote(note: NotesNote): Json {
    const hidden = note.locked;
    return {
      account: this.folders.get(note.folder)?.account ?? null,
      body: hidden || note.unreadable.includes("body") ? null : note.body,
      created: note.created,
      etag: hash([note, this.filesOf(note)]),
      folder: note.folder,
      id: note.id,
      links: hidden ? [] : note.links,
      locked: note.locked,
      modified: note.modified,
      pinned: note.pinned,
      shared: note.shared,
      tags: hidden ? [] : note.tags,
      title: note.title,
      unreadable: [...note.unreadable].sort(),
    };
  }

  /** What the bridge lists of a note's attachments: none for a locked note, or when its files can't be read. */
  filesOf(note: NotesNote): NotesAttachment[] {
    if (note.locked || note.unreadable.includes("attachments")) return [];
    return [...this.attachments.values()].filter((one) => one.note === note.id);
  }

  servedAttachment(attachment: NotesAttachment): Json {
    return {
      id: attachment.id,
      mimeType: attachment.mimeType,
      name: attachment.name,
      note: attachment.note,
      sha256: sha256(attachment.bytes),
      size: attachment.bytes.length,
    };
  }

  revision(): string {
    return hash([
      this.accounts,
      [...this.folders.values()],
      [...this.notes.values()].map((one) => this.servedNote(one)),
      [...this.attachments.values()].map((one) => this.servedAttachment(one)),
    ]);
  }

  private library(): Json[] {
    const notes = [...this.notes.values()].sort((a, b) =>
      a.id < b.id ? -1 : 1,
    );
    const head = {
      accounts: this.accounts,
      folders: [...this.folders.values()]
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((one) => this.servedFolder(one)),
      revision: this.revision(),
    };
    const pages: Json[] = [];
    for (let at = 0; at === 0 || at < notes.length; at += this.pageSize) {
      const slice = notes.slice(at, at + this.pageSize);
      pages.push({
        ...head,
        attachments: slice.flatMap((one) =>
          this.filesOf(one).map((file) => this.servedAttachment(file)),
        ),
        notes: slice.map((one) => this.servedNote(one)),
      });
    }
    return pages;
  }

  // --- The wire ---

  private handle(
    method: string,
    target: string,
    authorization: string,
    body: Buffer,
  ): Answer {
    if (target === "/v1/hello")
      return this.unsigned(200, { bridge: "apple-bridge", protocol: 1 });
    const match =
      /^MarfaBridge v1 plugin=([a-z0-9-]{1,64}), ts=(\d{1,12}), nonce=([0-9a-f]{32}), sig=([A-Za-z0-9_-]{43})$/.exec(
        authorization,
      );
    const [, plugin, ts, nonce, sig] = match ?? [];
    if (
      plugin !== notesPlugin ||
      ts === undefined ||
      nonce === undefined ||
      sig === undefined ||
      !timingSafeEqual(
        Buffer.from(sig),
        Buffer.from(
          requestSignature(this.key, { method, target, ts, nonce, body }),
        ),
      )
    )
      return this.unsigned(401, {
        error: "not_approved",
        message: "The plugin isn't approved.",
      });
    let status = 200;
    let answer: unknown;
    try {
      answer = this.route(method, target);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      status = error.status;
      answer = error.body;
    }
    this.requests.push({ method, target, status });
    const bytes = Buffer.isBuffer(answer) ? answer : undefined;
    return this.signed(
      status,
      bytes === undefined ? "application/json" : "application/octet-stream",
      bytes ?? Buffer.from(JSON.stringify(sorted(answer))),
      nonce,
    );
  }

  private signed(
    status: number,
    type: string,
    body: Buffer,
    nonce: string,
  ): Answer {
    const key = this.impostor ? Buffer.alloc(32, 7) : this.key;
    return {
      status,
      headers: {
        "Content-Type": type,
        "MarfaBridge-Signature": `v1 ${answerSignature(key, { nonce, status, body })}`,
      },
      body,
    };
  }

  private unsigned(status: number, body: Json): Answer {
    return {
      status,
      headers: { "Content-Type": "application/json" },
      body: Buffer.from(JSON.stringify(body)),
    };
  }

  private route(method: string, target: string): unknown {
    const [path = "", search = ""] = target.split("?");
    if (method !== "GET") throw notFound();
    this.readable();
    if (path === "/v1/notes/accounts") return { accounts: this.accounts };
    if (path === "/v1/notes/revision") return { revision: this.revision() };
    if (path === "/v1/notes/library")
      return this.page(new URLSearchParams(search).get("page"));
    const file = /^\/v1\/notes\/files\/([0-9A-Za-z-]{1,64})$/.exec(path);
    if (file !== null) return this.range(file[1] ?? "", search);
    throw notFound();
  }

  private readable(): void {
    if (this.unavailable !== undefined)
      throw new Refusal(503, {
        error: "unavailable",
        message: `The bridge can't read Notes (${this.unavailable}).`,
        reason: this.unavailable,
        retry: this.unavailable === "store_busy",
      });
  }

  private page(page: string | null): Json {
    if (page === null) {
      if (this.busyReads > 0) {
        this.busyReads -= 1;
        throw new Refusal(503, {
          error: "unavailable",
          message: "The bridge is hashing files.",
          reason: "store_busy",
          retry: true,
        });
      }
      this.libraryReads += 1;
      this.snapshot = { pages: this.library(), token: randomUUID() };
      this.afterLibrary?.();
    }
    const snapshot = this.snapshot;
    const at = page === null ? 0 : Number(page.split(".")[1]);
    if (
      page !== null &&
      (this.expireNextPage ||
        snapshot === undefined ||
        page.split(".")[0] !== snapshot.token ||
        !Number.isInteger(at))
    ) {
      this.expireNextPage = false;
      throw new Refusal(409, {
        error: "snapshot_expired",
        message: "The bridge no longer holds that read.",
      });
    }
    const pages = snapshot?.pages ?? [];
    return {
      ...(pages[at] ?? {}),
      next:
        at + 1 < pages.length
          ? `${snapshot?.token ?? ""}.${String(at + 1)}`
          : null,
    };
  }

  // The bytes of a range of a listed file. A file the library does not list is
  // not found, and a range the protocol refuses is `invalid_request`.
  private range(id: string, search: string): Buffer {
    const attachment = this.attachments.get(id);
    const note = this.notes.get(attachment?.note ?? "");
    if (
      attachment === undefined ||
      note === undefined ||
      !this.filesOf(note).includes(attachment)
    )
      throw notFound();
    const query = new URLSearchParams(search);
    const read = (name: string): number | undefined => {
      const value = query.get(name);
      return value !== null && /^[0-9]{1,18}$/.test(value)
        ? Number(value)
        : undefined;
    };
    const offset = read("offset");
    const length = read("length");
    if (
      offset === undefined ||
      length === undefined ||
      length < 1 ||
      length > 8 * 1024 * 1024 ||
      offset > attachment.bytes.length
    )
      throw invalid();
    return attachment.bytes.subarray(offset, offset + length);
  }
}
