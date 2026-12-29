import { randomUUID, timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  answerSignature,
  hash,
  keyBytes,
  requestSignature,
  sorted,
  stubKey,
} from "../../../scripts/proof/apple-bridge-stub.js";
import { createResettingServer } from "../../../scripts/proof/resetting-server.js";

// A stand-in for the Apple bridge that serves Voice Memos as the wire format of
// the bridge's "Voice Memos" routes says. It signs and checks requests by the
// protocol's test vector key.

export const voiceMemosPlugin = "apple-voice-memos";

export type StubState = "present" | "none" | "unknown" | "unreadable";

export interface StubFolder {
  id: string;
  name: string;
}

export interface StubRecording {
  id: string;
  title: string;
  recorded: string | null;
  duration: number | null;
  folder: string | null;
  transcript: string;
  locale: string | null;
  state: StubState;
  changed: string | null;
  favorite: boolean;
  version: number;
}

type Json = Record<string, unknown>;

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly body: Json,
  ) {
    super(String(body["message"] ?? body["error"]));
  }
}

const uuid = (): string => randomUUID().toUpperCase();

export class VoiceMemosStub {
  readonly folders = new Map<string, StubFolder>();
  readonly recordings = new Map<string, StubRecording>();
  /** Recordings in Recently Deleted, which the library does not serve. */
  readonly deleted = new Map<string, StubRecording>();
  /** Recordings per page of the library. */
  pageSize = 500;
  /** The library leaves out each recording's `favorite`, as an older bridge does. */
  omitFavorite = false;
  /** Every read answers this `503` while set. */
  unavailable: string | undefined;
  /** The next library reads each answer `503 store_busy`. */
  busyReads = 0;
  /** The next page asked for answers `409 snapshot_expired`. */
  expireNextPage = false;
  /** Every page after the first answers `409 snapshot_expired` while set. */
  expireEveryPage = false;
  /** Every page after the first fails this way while set. */
  failLaterPages: "unavailable" | "malformed" | undefined;
  libraryReads = 0;
  revisionReads = 0;

  private server: Server | undefined;
  private portNumber = 0;
  private readonly key = keyBytes(stubKey);
  private snapshot: { pages: Json[]; token: string } | undefined;

  get port(): number {
    return this.portNumber;
  }

  async start(): Promise<this> {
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
        response.writeHead(answer.status, answer.headers);
        response.end(answer.body);
      });
    });
    await new Promise<void>((done) =>
      this.server?.listen(0, "127.0.0.1", done),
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

  folder(name: string): StubFolder {
    const folder = { id: uuid(), name };
    this.folders.set(folder.id, folder);
    return folder;
  }

  recording(
    folder: StubFolder | null,
    title: string,
    options: Partial<Omit<StubRecording, "id" | "title" | "folder">> = {},
  ): StubRecording {
    const recording: StubRecording = {
      id: uuid(),
      title,
      recorded: "2026-12-05T00:33:39.000Z",
      duration: 61.5,
      folder: folder?.id ?? null,
      transcript: "",
      locale: null,
      state: "none",
      changed: "2026-12-05T00:58:10.000Z",
      favorite: false,
      version: 1,
      ...options,
    };
    this.recordings.set(recording.id, recording);
    return recording;
  }

  edit(id: string, change: Partial<Omit<StubRecording, "id">>): void {
    const one = this.recordings.get(id);
    if (one === undefined) throw new Error(`no recording ${id}`);
    Object.assign(one, change, { version: one.version + 1 });
  }

  /** The recording moves to Recently Deleted. */
  trash(id: string): void {
    const one = this.recordings.get(id);
    if (one === undefined) throw new Error(`no recording ${id}`);
    this.recordings.delete(id);
    this.deleted.set(id, one);
  }

  recover(id: string): void {
    const one = this.deleted.get(id);
    if (one === undefined) throw new Error(`no deleted recording ${id}`);
    this.deleted.delete(id);
    this.recordings.set(id, one);
  }

  private served(one: StubRecording): Json {
    const present = one.state === "present";
    const served = {
      id: one.id,
      title: one.title,
      recorded: one.recorded,
      duration: one.duration,
      folder: one.folder,
      transcript: present ? one.transcript : null,
      locale: present ? one.locale : null,
      transcriptState: one.state,
      changed: one.changed,
      ...(!this.omitFavorite && { favorite: one.favorite }),
    };
    return { ...served, etag: hash([served, one.version]) };
  }

  private library(): Json[] {
    const recordings = [...this.recordings.values()].sort((a, b) =>
      a.id < b.id ? -1 : 1,
    );
    const head = {
      folders: [...this.folders.values()].sort((a, b) =>
        a.id < b.id ? -1 : 1,
      ),
      revision: this.revision(),
    };
    const pages: Json[] = [];
    for (let at = 0; at === 0 || at < recordings.length; at += this.pageSize)
      pages.push({
        ...head,
        recordings: recordings
          .slice(at, at + this.pageSize)
          .map((one) => this.served(one)),
      });
    return pages;
  }

  private revision(): string {
    return hash([
      [...this.folders.values()],
      [...this.recordings.values()].map((one) => this.served(one)),
    ]);
  }

  private handle(
    method: string,
    target: string,
    authorization: string,
    body: Buffer,
  ): { status: number; headers: Record<string, string>; body: Buffer } {
    const match =
      /^MarfaBridge v1 plugin=([a-z0-9-]{1,64}), ts=(\d{1,12}), nonce=([0-9a-f]{32}), sig=([A-Za-z0-9_-]{43})$/.exec(
        authorization,
      );
    const [, plugin, ts, nonce, sig] = match ?? [];
    if (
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
      return this.answer(401, { error: "not_approved" }, "");
    let status = 200;
    let answer: unknown;
    try {
      if (plugin !== voiceMemosPlugin)
        throw new Refusal(403, { error: "wrong_app" });
      answer = this.route(target);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      status = error.status;
      answer = error.body;
    }
    return this.answer(status, answer, nonce);
  }

  private answer(
    status: number,
    value: unknown,
    nonce: string,
  ): { status: number; headers: Record<string, string>; body: Buffer } {
    const body = Buffer.from(JSON.stringify(sorted(value)));
    return {
      status,
      headers: {
        "Content-Type": "application/json",
        ...(nonce !== "" && {
          "MarfaBridge-Signature": `v1 ${answerSignature(this.key, { nonce, status, body })}`,
        }),
      },
      body,
    };
  }

  private route(target: string): unknown {
    const [path, query] = target.split("?");
    if (this.unavailable !== undefined)
      throw new Refusal(503, {
        error: "unavailable",
        message: `The bridge can't read Voice Memos (${this.unavailable}).`,
        reason: this.unavailable,
      });
    if (path === "/v1/voice-memos/revision") {
      this.revisionReads += 1;
      return { revision: this.revision() };
    }
    if (path === "/v1/voice-memos/library")
      return this.page(new URLSearchParams(query).get("page"));
    throw new Refusal(404, { error: "not_found" });
  }

  private page(page: string | null): Json {
    if (page === null) {
      if (this.busyReads > 0) {
        this.busyReads -= 1;
        throw new Refusal(503, {
          error: "unavailable",
          message: "Voice Memos' database is busy.",
          reason: "store_busy",
          retry: true,
        });
      }
      this.libraryReads += 1;
      this.snapshot = { pages: this.library(), token: randomUUID() };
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
    if (page !== null && this.failLaterPages === "unavailable")
      throw new Refusal(503, {
        error: "unavailable",
        message: "The bridge can't read Voice Memos (full_disk_access).",
        reason: "full_disk_access",
      });
    if (page !== null && this.failLaterPages === "malformed")
      return { revision: snapshot?.pages[0]?.["revision"], recordings: "?" };
    const pages = snapshot?.pages ?? [];
    return {
      ...(pages[at] ?? {}),
      next:
        at + 1 < pages.length
          ? `${snapshot?.token ?? ""}.${String(at + 1)}`
          : null,
    };
  }
}
