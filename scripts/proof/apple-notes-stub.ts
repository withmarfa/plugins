import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  answerSignature,
  hash,
  keyBytes,
  requestSignature,
  sorted,
  stubKey,
} from "./apple-bridge-stub.js";
import { createResettingServer } from "./resetting-server.js";

// A stand-in for the Apple bridge, holding a Notes library and serving it as
// the protocol's "Notes accounts", "Notes library", "Notes revision", "Notes
// files" and "Notes writes" sections say. It signs and checks requests by the
// protocol's test vector key unless told another.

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
  readonly body: unknown;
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

const refused = (code: string, message = `Refused: ${code}.`): Refusal =>
  new Refusal(422, { code, error: "refused", message });

const outcomeUnknown = (id?: string): Refusal =>
  new Refusal(504, {
    error: "outcome_unknown",
    message:
      "The bridge can't tell whether the write was applied. Read the library again before sending it again.",
    ...(id !== undefined && { id }),
  });

// Titles and folder names compared as the bridge compares them: without
// regard to case or diacritics.
const fold = (text: string): string =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

const markdownTitle = /[\\`|*_[\]<>#~&]/u;
const largestText = 16 * 1024;

// The bridge counts characters as Swift's `String.count` does: by grapheme cluster.
const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
function characters(text: string): number {
  return Array.from(graphemes.segment(text)).length;
}

const literal = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const tagLine = (tag: string): RegExp =>
  new RegExp(`(^|\\s)#${literal(tag)}(?=\\s|$)`, "iu");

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
  /** Notes in Recently Deleted, which a restore brings back under the same id. */
  readonly deleted = new Map<string, NotesNote>();
  /** Each create's `request` and the id it made. */
  readonly journal = new Map<string, string>();
  readonly requests: NotesRequest[] = [];
  /** The next write whose target matches is applied, and its answer is lost. */
  loseNext: RegExp | undefined;
  /** Whether the lost answer of a create names the note it made, as the bridge's does once it knows it. */
  loseNamesId = false;
  /** How old a note must be for a write through the shortcut, which answers `note_settling` before then. */
  settleMs = 0;
  /** The next write whose target matches is not applied, and answers as a lost one does. */
  dropNext: RegExp | undefined;
  /** The next write whose target matches is applied, and answers this in place of its own answer. */
  answerNext: { readonly target: RegExp; readonly answer: unknown } | undefined;
  /** The next write whose target matches is refused with this code. */
  refuseNext: { readonly target: RegExp; readonly code: string } | undefined;
  /** The next write whose target matches answers this `503`, with nothing written. */
  unavailableNext:
    { readonly target: RegExp; readonly reason: string } | undefined;
  /** How Notes stores text an append or a prepend adds, where it differs from what was sent. */
  stores: ((text: string) => string) | undefined;
  /** Every write answers this `503` while set, such as `notes_starting`. */
  writesUnavailable: string | undefined;
  /** Called with each write's path before the bridge acts on it, as the phone may change a note then. */
  beforeWrite: ((path: string) => void) | undefined;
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
  /** Every page after the first answers `409 snapshot_expired` while set. */
  expireEveryPage = false;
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
  // The `etag` each note was last answered with, and what it held then.
  private readonly answered = new Map<
    string,
    { readonly etag: string; readonly content: string }
  >();

  constructor(key = stubKey) {
    this.key = keyBytes(key);
  }

  get port(): number {
    return this.portNumber;
  }

  async start(port = 0): Promise<this> {
    this.server = createResettingServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const answer = this.handle(
          request.method ?? "GET",
          request.url ?? "/",
          request.headers.authorization ?? "",
          Buffer.concat(chunks),
        );
        response.writeHead(answer.status, {
          ...answer.headers,
          "X-Content-Type-Options": "nosniff",
        });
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
    const note = this.must(id);
    this.notes.delete(id);
    this.deleted.set(id, note);
    for (const [at, one] of this.attachments)
      if (one.note === id) this.attachments.delete(at);
  }

  /** Brings a note back from Recently Deleted on the phone. */
  restoreOnPhone(id: string): void {
    const gone = this.deleted.get(id);
    if (gone === undefined) throw new Error(`the stub deleted no note ${id}`);
    this.deleted.delete(id);
    this.notes.set(id, { ...gone, modified: this.now() });
  }

  /** Recently Deleted lets a note go for good. */
  forget(id: string): void {
    this.deleted.delete(id);
  }

  writes(): NotesRequest[] {
    return this.requests.filter((one) => one.method === "POST");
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
    let parsed: unknown;
    try {
      parsed =
        body.length === 0 ? undefined : JSON.parse(body.toString("utf8"));
    } catch {
      parsed = undefined;
    }
    let status = 200;
    let answer: unknown;
    try {
      answer =
        method === "POST"
          ? this.write(target, parsed)
          : this.route(method, target);
      if (method === "POST" && this.answerNext?.target.test(target) === true) {
        answer = this.answerNext.answer;
        this.answerNext = undefined;
      }
      if (method === "POST" && this.loseNext?.test(target) === true) {
        this.loseNext = undefined;
        const made = (answer as Json | undefined)?.["id"];
        throw outcomeUnknown(
          this.loseNamesId && typeof made === "string" ? made : undefined,
        );
      }
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      status = error.status;
      answer = error.body;
    }
    this.requests.push({ method, target, body: parsed, status });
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
    type: "application/json" | "application/octet-stream",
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
        this.expireEveryPage ||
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

  // --- Writes ---

  private write(target: string, body: unknown): unknown {
    const path = target.split("?")[0] ?? target;
    this.beforeWrite?.(path);
    const once = this.unavailableNext?.target.test(path) === true;
    const reason = once ? this.unavailableNext?.reason : this.writesUnavailable;
    if (once) this.unavailableNext = undefined;
    if (reason !== undefined)
      throw new Refusal(503, {
        error: "unavailable",
        message: `The bridge can't write to Notes (${reason}).`,
        reason,
        retry: true,
      });
    if (this.dropNext?.test(path) === true) {
      this.dropNext = undefined;
      throw outcomeUnknown();
    }
    if (
      typeof body !== "object" ||
      body === null ||
      Array.isArray(body) ||
      typeof (body as Json)["request"] !== "string" ||
      !/^[0-9A-Za-z-]{1,64}$/u.test((body as Json)["request"] as string)
    )
      throw refused("invalid_request", "The body isn't one this route reads.");
    const input = body as Json;
    if (this.refuseNext?.target.test(path) === true) {
      const { code } = this.refuseNext;
      this.refuseNext = undefined;
      throw refused(code);
    }
    if (path === "/v1/notes/notes") return this.create(input);
    const found =
      /^\/v1\/notes\/notes\/([0-9A-Za-z-]{1,64})\/(append|prepend|checklist|pin|tags|move|delete|restore)$/u.exec(
        path,
      );
    if (found === null) throw notFound();
    const id = found[1] ?? "";
    const created = this.notes.get(id)?.created;
    if (
      ["append", "prepend", "checklist", "pin", "tags"].includes(
        found[2] ?? "",
      ) &&
      created !== undefined &&
      created !== null &&
      this.wall() - Date.parse(created) < this.settleMs
    )
      throw new Refusal(503, {
        error: "unavailable",
        message: "The note is too new for Shortcuts to find yet.",
        reason: "note_settling",
        retry: true,
      });
    switch (found[2]) {
      case "restore":
        return this.restore(id, input);
      case "delete":
        return this.delete(id, input);
      case "move":
        return this.move(id, input);
      default:
        return this.change(id, found[2] ?? "", input);
    }
  }

  private content(note: NotesNote): string {
    const served = this.servedNote(note);
    delete served["etag"];
    delete served["modified"];
    return hash(served);
  }

  private answer(note: NotesNote): Json {
    const served = this.servedNote(note);
    this.answered.set(note.id, {
      etag: String(served["etag"]),
      content: this.content(note),
    });
    return served;
  }

  // A live note the write may change: not shared or locked, and with the
  // `etag` sent, or the one last answered while nothing else changed.
  private target(id: string, input: Json): NotesNote {
    const note = this.notes.get(id);
    if (note === undefined) throw notFound();
    if (note.shared || this.folders.get(note.folder)?.shared === true)
      throw refused("shared_note");
    if (note.locked) throw refused("locked_note");
    const etag = input["etag"];
    const last = this.answered.get(id);
    const current = this.servedNote(note)["etag"];
    if (
      etag !== current &&
      !(
        last !== undefined &&
        last.etag === etag &&
        last.content === this.content(note)
      )
    )
      throw new Refusal(409, {
        error: "conflict",
        message: "The note changed since it was read.",
        note: this.servedNote(note),
      });
    return note;
  }

  private writableFolder(id: unknown): NotesFolder {
    const folder = typeof id === "string" ? this.folders.get(id) : undefined;
    if (folder === undefined) throw refused("folder_not_found");
    if (folder.shared) throw refused("shared_folder");
    return folder;
  }

  private titleTaken(
    title: string,
    folderName: string,
    except?: string,
  ): boolean {
    return [...this.notes.values()].some(
      (one) =>
        one.id !== except &&
        fold(one.title) === fold(title) &&
        fold(this.folders.get(one.folder)?.name ?? "") === fold(folderName),
    );
  }

  private textProblem(text: unknown, empty: boolean): boolean {
    return (
      typeof text !== "string" ||
      (!empty && text.trim() === "") ||
      Buffer.byteLength(text) > largestText ||
      text.includes("\u0000") ||
      text.includes("\uFFFC")
    );
  }

  private create(input: Json): Json {
    const { request, folder: folderId, title, text, format } = input;
    const made = this.journal.get(String(request));
    if (made !== undefined) {
      const live = this.notes.get(made);
      if (live !== undefined)
        return { id: made, made: "already", note: this.answer(live) };
      return { id: made, made: "deleted", note: null };
    }
    if (format !== "markdown" && format !== "text")
      throw refused("invalid_request");
    const folder = this.writableFolder(folderId);
    if (
      typeof title !== "string" ||
      title.length < 1 ||
      characters(title) > 200 ||
      title !== title.trim() ||
      /[\r\n]/u.test(title) ||
      (format === "markdown" && markdownTitle.test(title))
    )
      throw refused("invalid_title");
    if (text !== undefined && this.textProblem(text, true))
      throw refused("invalid_text");
    if (
      [...this.folders.values()].some(
        (one) =>
          one.id !== folder.id && fold(one.name).includes(fold(folder.name)),
      )
    )
      throw refused("folder_name_not_unique");
    if (this.titleTaken(title, folder.name)) throw refused("title_not_unique");
    const note = this.note(folder, title, typeof text === "string" ? text : "");
    this.journal.set(String(request), note.id);
    return { id: note.id, made: "new", note: this.answer(note) };
  }

  private change(id: string, route: string, input: Json): Json {
    const note = this.target(id, input);
    const folderName = this.folders.get(note.folder)?.name ?? "";
    if (this.titleTaken(note.title, folderName, note.id))
      throw refused("title_not_unique");
    const unchanged = (): Json => ({ changed: false, note: this.answer(note) });
    switch (route) {
      case "append":
      case "prepend": {
        const { text } = input;
        if (this.textProblem(text, false) || typeof text !== "string")
          throw refused("invalid_text");
        const sent = text.replace(/^\n+/u, "");
        const added = this.stores?.(sent) ?? sent;
        note.body =
          note.body === ""
            ? added
            : route === "append"
              ? `${note.body}\n\n${added}`
              : `${added}\n\n${note.body}`;
        break;
      }
      case "checklist": {
        const { item } = input;
        if (
          typeof item !== "string" ||
          item.length < 1 ||
          characters(item) > 1000 ||
          item !== item.trim() ||
          /[\r\n]/u.test(item)
        )
          throw refused("invalid_item");
        const lines = note.body === "" ? [] : note.body.split("\n");
        const last = lines.findLastIndex((line) =>
          /^\s*[-*+]\s+\[[ xX]\]/u.test(line),
        );
        if (last === -1)
          lines.push(...(lines.length > 0 ? [""] : []), `- [ ] ${item}`);
        else lines.splice(last + 1, 0, `- [ ] ${item}`);
        note.body = lines.join("\n");
        break;
      }
      case "pin": {
        if (typeof input["pinned"] !== "boolean")
          throw refused("invalid_request");
        if (note.pinned === input["pinned"]) return unchanged();
        note.pinned = input["pinned"];
        break;
      }
      case "tags": {
        const { add, remove } = input;
        const tag = add ?? remove;
        if (
          (add === undefined) === (remove === undefined) ||
          typeof tag !== "string"
        )
          throw refused("invalid_request");
        if (!/^(?=.*\p{L})[\p{L}\p{N}_-]{1,64}$/u.test(tag))
          throw refused("invalid_tag");
        const holds = note.tags.some((one) => fold(one) === fold(tag));
        if (holds === (add !== undefined)) return unchanged();
        if (add !== undefined) {
          note.tags.push(tag);
          note.body = note.body === "" ? `#${tag}` : `${note.body}\n\n#${tag}`;
          break;
        }
        const lines = note.body.split("\n");
        const holding = lines.filter((line) => tagLine(tag).test(line));
        if (
          holding.some((line) => line.trim().toLowerCase() !== `#${fold(tag)}`)
        )
          throw refused("tag_not_alone");
        note.body = lines
          .filter((line) => !tagLine(tag).test(line))
          .join("\n")
          .replace(/\n{3,}/gu, "\n\n")
          .trim();
        note.tags = note.tags.filter((one) => fold(one) !== fold(tag));
        break;
      }
      default:
        throw notFound();
    }
    note.modified = this.now();
    return { changed: true, note: this.answer(note) };
  }

  private move(id: string, input: Json): Json {
    const note = this.target(id, input);
    const folder = this.writableFolder(input["folder"]);
    if (folder.account !== this.folders.get(note.folder)?.account)
      throw refused("other_account");
    if (folder.id === note.folder)
      return { changed: false, note: this.answer(note) };
    note.folder = folder.id;
    note.modified = this.now();
    return { changed: true, note: this.answer(note) };
  }

  private delete(id: string, input: Json): Json {
    if (this.deleted.has(id) && !this.notes.has(id)) return { deleted: true };
    this.target(id, input);
    this.deleteOnPhone(id);
    return { deleted: true };
  }

  private restore(id: string, input: Json): Json {
    const live = this.notes.get(id);
    if (live !== undefined)
      return { note: this.answer(live), restored: "already" };
    const gone = this.deleted.get(id);
    if (gone === undefined) throw notFound();
    const folder = this.writableFolder(input["folder"]);
    if (folder.account !== this.folders.get(gone.folder)?.account)
      throw refused("other_account");
    this.deleted.delete(id);
    gone.folder = folder.id;
    gone.modified = this.now();
    this.notes.set(id, gone);
    return { note: this.answer(gone), restored: "now" };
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
