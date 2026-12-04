import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { crc32, deflateSync } from "node:zlib";

export interface StubHighlight {
  _id: string;
  text: string;
  note?: string;
  color?: string;
  created: string;
  lastUpdate: string;
}

export interface StubBookmark {
  _id: number;
  link: string;
  title: string;
  excerpt: string;
  note: string;
  type: string;
  cover: string;
  tags: string[];
  important: boolean;
  broken: boolean;
  domain: string;
  created: string;
  lastUpdate: string;
  collection: { $id: number };
  collectionId: number;
  creatorRef: { _id: number; fullName: string };
  cache?: { status: string; size?: number; created?: string };
  file?: { name: string; size: number; type: string };
  reminder?: { date: string | null };
  highlights: StubHighlight[];
}

export interface StubCollection {
  _id: number;
  title: string;
  public: boolean;
  view: string;
  color?: string;
  cover: string[] | string;
  sort: number;
  parent: { $id: number } | null;
  access: { level: number; draggable: boolean };
  collaborators?: { $id: string };
  created: string;
  lastUpdate: string;
}

export interface StubRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  /** The JSON a write sent. */
  body?: unknown;
}

/** A request to the stand-in for Raindrop's storage, where copies are kept. */
export interface StubStorageRequest {
  path: string;
  /** The `Authorization` header as sent, which a storage host must not get. */
  authorization: string | undefined;
}

/** What a cover address answers: a status and a body, or nothing at all. */
export interface StubCover {
  status?: number;
  type?: string;
  body?: Buffer;
  /** Never answers, as a host that times out does not. */
  hang?: boolean;
}

/** A PNG of one color, `width` by `height`, for a cover. */
export function png(width = 8, height = 8, shade = 200): Buffer {
  const chunk = (name: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(name, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, shade)]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array(height).fill(row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

interface Refusal {
  match: RegExp;
  status: number;
  headers?: Record<string, string>;
  times: number;
  body?: unknown;
}

const account = 4_100_001;

/**
 * Raindrop's REST API as the connector reads it, from what a probe of a real
 * account found on 3 December 2026: `/collections` lists top-level
 * collections, `/collections/childrens` every collection with `parent` null
 * at the top, `/raindrop/{id}` answers 404 `{"result":false,"status":404}`
 * for a bookmark deleted for good and 200 in collection -99 for one in
 * Trash, `/user/stats` counts both and moves `changedBookmarksDate` on every
 * change, and `/raindrops/{0 or -99}?sort=-lastUpdate` lists a bookmark just
 * made, edited or moved to Trash first, at once, while `search` lags. The
 * stub also models rate limits and 429 responses.
 */
export class RaindropStub {
  readonly account = account;
  url = "";
  bookmarks = new Map<number, StubBookmark>();
  collections = new Map<number, StubCollection>();
  groups: { title: string; collections: number[] }[] = [
    { title: "My collections", collections: [] },
  ];
  readonly requests: StubRequest[] = [];
  /** The account `/user` names; another one plays a token for a second account. */
  userId = account;
  /** Called before a page of bookmarks is answered, to change the library
   *  while it is read. */
  beforePage: ((space: number, page: number) => void) | undefined;
  /** Called before each request to the API is answered, to change the
   *  library between two requests of the connector, as another device does. */
  beforeRequest: ((method: string, path: string) => void) | undefined;
  /** What `search` finds, as the index last caught up by `indexSearch`
   *  held it. A probe on 3 December 2026 found Raindrop's search left out a
   *  bookmark made 200 seconds before, which the plain listing showed at
   *  once. */
  private searchIndex = new Map<number, StubBookmark>();
  /** Bookmarks `/user/stats` counts that no listing returns, as a listing
   *  that comes back short does. */
  hidden = new Set<number>();
  /** The bytes of each bookmark's permanent copy, as storage holds them. */
  copies = new Map<number, Buffer>();
  /** The bytes of each uploaded file, as `/raindrop/{id}/file` answers them. */
  uploads = new Map<number, Buffer>();
  /** What each cover address, by its path under `/cover/`, answers. */
  covers = new Map<string, StubCover>();
  readonly coverRequests: string[] = [];
  readonly storageRequests: StubStorageRequest[] = [];
  /** Whether `/user` says the account is Pro, which permanent copies need. */
  pro = true;
  /** Answers `/raindrop/{id}/file` with a redirect to storage. */
  redirectUploads = false;
  /** The time the stub says it is, in the `Date` header and the default
   *  `x-ratelimit-reset`: a test sets its own clock's. */
  wall: () => number = () => Date.now();
  /** What `x-ratelimit-*` say on every answer, else a roomy budget. */
  rate: { limit: number; remaining: number; reset: number } | undefined;
  /** Collections `/collection/{id}` answers for that no listing returns. */
  unlisted = new Set<number>();
  private readonly http: Server;
  private readonly refusals: Refusal[] = [];
  private readonly held: {
    match: RegExp;
    reached: () => void;
  }[] = [];
  private readonly torn: { match: RegExp; times: number }[] = [];
  private readonly lost: { match: RegExp; times: number }[] = [];
  /** Bookmarks `PUT /raindrops/{id}` leaves where they are, as a move that
   *  stops part way does. */
  stuck = new Set<number>();
  private links = 0;
  private clock = Date.now();
  private changed = new Date(this.clock).toISOString();
  private nextId = 1_000_000;
  private nextHighlight = 1;

  constructor(readonly token: string) {
    this.http = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        this.serve(req, res, Buffer.concat(chunks));
      });
    });
  }

  private serve(
    req: import("node:http").IncomingMessage,
    res: import("node:http").ServerResponse,
    sent: Buffer,
  ): void {
    {
      const method = req.method ?? "GET";
      let body: unknown;
      try {
        body =
          sent.length === 0
            ? undefined
            : (JSON.parse(sent.toString()) as unknown);
      } catch {
        body = sent.toString();
      }
      const url = new URL(req.url ?? "/", "http://stub");
      const query = Object.fromEntries(url.searchParams);
      const path = url.pathname.replace(/^\/(?:rest\/v1\/)?/, "");
      const rate = this.rate ?? {
        limit: 240,
        remaining: 239,
        reset: Math.ceil(this.wall() / 1000) + 60,
      };
      const send = (
        status: number,
        body: unknown,
        headers: Record<string, string> = {},
      ): void => {
        res.writeHead(status, {
          "Content-Type": "application/json",
          Date: new Date(this.wall()).toUTCString(),
          "x-ratelimit-limit": String(rate.limit),
          "x-ratelimit-remaining": String(rate.remaining),
          "x-ratelimit-reset": String(rate.reset),
          ...headers,
        });
        res.end(JSON.stringify(body));
      };
      const target = `${path}${url.search}`;
      if (path.startsWith("storage/") || path.startsWith("cover/")) {
        this.outside(path, target, req.headers.authorization, res);
        return;
      }
      this.requests.push({
        method,
        path,
        query,
        ...(body !== undefined && { body }),
      });
      if (req.headers.authorization !== `Bearer ${this.token}`) {
        send(401, { result: false, status: 401 });
        return;
      }
      const holding = this.held.findIndex((one) => one.match.test(target));
      if (holding !== -1) {
        const [hold] = this.held.splice(holding, 1);
        hold?.reached();
        return;
      }
      this.beforeRequest?.(method, path);
      const refusal = this.refusals.find(
        (one) =>
          one.match.test(target) || one.match.test(`${method} ${target}`),
      );
      if (refusal !== undefined) {
        refusal.times -= 1;
        if (refusal.times <= 0) {
          this.refusals.splice(this.refusals.indexOf(refusal), 1);
        }
        send(
          refusal.status,
          refusal.body ?? { result: false },
          refusal.headers,
        );
        return;
      }
      const origin = `http://${req.headers.host ?? "127.0.0.1"}`;
      const losing = this.lost.findIndex((one) =>
        one.match.test(`${method} ${target}`),
      );
      if (losing !== -1 && method !== "GET") {
        const loss = this.lost[losing];
        if (loss !== undefined) {
          loss.times -= 1;
          if (loss.times <= 0) this.lost.splice(losing, 1);
        }
        // The write lands, and its answer never arrives.
        this.change(method, path, query, body, () => undefined);
        res.destroy();
        return;
      }
      if (method !== "GET") {
        this.change(method, path, query, body, send);
        return;
      }
      this.answer(path, query, send, origin, (bytes, id) => {
        if (this.redirectUploads) {
          send(
            303,
            { result: true },
            { Location: `${origin}/storage/upload/${id}` },
          );
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(bytes.length),
          "x-ratelimit-limit": String(rate.limit),
          "x-ratelimit-remaining": String(rate.remaining),
          "x-ratelimit-reset": String(rate.reset),
        });
        res.end(bytes);
      });
    }
  }

  async start(): Promise<this> {
    await new Promise<void>((done) => this.http.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${String((this.http.address() as AddressInfo).port)}/rest/v1/`;
    return this;
  }

  close(): Promise<void> {
    return new Promise((done) => {
      this.http.closeAllConnections();
      this.http.close(() => {
        done();
      });
    });
  }

  /** Answers the next `times` requests whose path and query, or
   *  `METHOD path`, match with `status`, and `body` where given. */
  refuse(
    match: RegExp,
    status: number,
    headers?: Record<string, string>,
    times = 1,
    body?: unknown,
  ): void {
    this.refusals.push({
      match,
      status,
      ...(headers !== undefined && { headers }),
      times,
      ...(body !== undefined && { body }),
    });
  }

  /** Applies the next `times` writes whose `METHOD path` matches and drops
   *  the connection before answering, as a lost answer does. */
  lose(match: RegExp, times = 1): void {
    this.lost.push({ match, times });
  }

  /** The writes sent, as `METHOD path`. */
  writes(): string[] {
    return this.requests
      .filter((one) => one.method !== "GET")
      .map((one) => `${one.method} ${one.path}`);
  }

  /** Leaves the next request that matches unanswered, and resolves once it
   *  arrives. */
  hold(match: RegExp): Promise<void> {
    return new Promise((reached) => {
      this.held.push({ match, reached });
    });
  }

  /** The bookmark pages read, as `space:page`. */
  pages(): string[] {
    return this.requests
      .filter((one) => one.path.startsWith("raindrops/"))
      .map(
        (one) =>
          `${one.path.slice("raindrops/".length)}:${one.query["page"] ?? "0"}`,
      );
  }

  /** The address a copy of bookmark `id` is fetched from, which changes on
   *  each ask as a signed address does. */
  private storageLink(origin: string, id: string): string {
    this.links += 1;
    return `${origin}/storage/copy/${id}?sig=${String(this.links)}`;
  }

  /** Where `link` leads: the address of a cover named `name`. */
  coverUrl(name: string): string {
    return `${this.url.replace(/rest\/v1\/$/, "")}cover/${name}`;
  }

  /** Makes the next `times` storage requests that match send half the body
   *  and drop the connection. */
  tear(match: RegExp, times = 1): void {
    this.torn.push({ match, times });
  }

  /** Gives a bookmark a ready permanent copy of `bytes`. */
  copy(id: number, bytes: Buffer, created?: string): void {
    this.copies.set(id, bytes);
    const at = created ?? this.tick();
    this.edit(id, {
      cache: { status: "ready", size: bytes.length, created: at },
    });
  }

  /** Makes a bookmark an uploaded file of `bytes`. */
  upload(
    id: number,
    name: string,
    bytes: Buffer,
    type = "application/pdf",
  ): void {
    this.uploads.set(id, bytes);
    this.edit(id, {
      type: "document",
      file: { name, size: bytes.length, type },
    });
  }

  private outside(
    path: string,
    target: string,
    authorization: string | undefined,
    res: import("node:http").ServerResponse,
  ): void {
    const reply = (
      status: number,
      body: Buffer | string,
      type: string,
    ): void => {
      res.writeHead(status, { "Content-Type": type });
      res.end(body);
    };
    const holding = this.held.findIndex((one) => one.match.test(target));
    if (holding !== -1) {
      const [hold] = this.held.splice(holding, 1);
      hold?.reached();
      return;
    }
    const refusal = this.refusals.find((one) => one.match.test(target));
    if (refusal !== undefined) {
      refusal.times -= 1;
      if (refusal.times <= 0) {
        this.refusals.splice(this.refusals.indexOf(refusal), 1);
      }
      reply(refusal.status, "refused", "text/plain");
      return;
    }
    const cover = /^cover\/(.+)$/.exec(path)?.[1];
    if (cover !== undefined) {
      this.coverRequests.push(cover);
      const found = this.covers.get(cover);
      if (found?.hang === true) return;
      if (found === undefined) reply(404, "none", "text/plain");
      else
        reply(
          found.status ?? 200,
          found.body ?? Buffer.alloc(0),
          found.type ?? "image/png",
        );
      return;
    }
    this.storageRequests.push({ path: target, authorization });
    const stored = /^storage\/(copy|upload)\/(\d+)$/.exec(path);
    const bytes =
      stored === null
        ? undefined
        : (stored[1] === "copy" ? this.copies : this.uploads).get(
            Number(stored[2]),
          );
    if (bytes === undefined) {
      reply(404, "none", "text/plain");
      return;
    }
    const tearing = this.torn.find((one) => one.match.test(target));
    if (tearing !== undefined) {
      tearing.times -= 1;
      if (tearing.times <= 0) this.torn.splice(this.torn.indexOf(tearing), 1);
      res.writeHead(200, {
        "Content-Type": "text/html",
        "Content-Length": String(bytes.length),
      });
      res.write(bytes.subarray(0, Math.floor(bytes.length / 2)));
      setTimeout(() => res.destroy(), 20);
      return;
    }
    reply(200, bytes, "text/html");
  }

  private tick(): string {
    this.clock += 60_000;
    this.changed = new Date(this.clock).toISOString();
    return this.changed;
  }

  /** Catches the search index up with the library. */
  indexSearch(): void {
    this.searchIndex = new Map(
      [...this.bookmarks].map(([id, one]) => [id, structuredClone(one)]),
    );
  }

  /** Moves the stub's clock to `at`, for what it stamps next. */
  setClock(at: string): void {
    this.clock = Date.parse(at);
  }

  collection(
    title: string,
    fields: Partial<StubCollection> = {},
  ): StubCollection {
    const at = this.tick();
    const collection: StubCollection = {
      _id: (this.nextId += 1),
      title,
      public: false,
      view: "list",
      cover: [],
      sort: 0,
      parent: null,
      access: { level: 4, draggable: true },
      created: at,
      lastUpdate: at,
      ...fields,
    };
    this.collections.set(collection._id, collection);
    if (collection.parent === null) {
      this.groups[0]?.collections.push(collection._id);
    }
    return collection;
  }

  bookmark(title: string, fields: Partial<StubBookmark> = {}): StubBookmark {
    const at = this.tick();
    const id = (this.nextId += 1);
    const space = fields.collection?.$id ?? -1;
    const bookmark: StubBookmark = {
      _id: id,
      link: `https://example.com/${String(id)}`,
      title,
      excerpt: "",
      note: "",
      type: "link",
      cover: "",
      tags: [],
      important: false,
      broken: false,
      domain: "example.com",
      created: at,
      lastUpdate: at,
      collection: { $id: space },
      collectionId: space,
      creatorRef: { _id: this.userId, fullName: "Owner" },
      highlights: [],
      ...fields,
    };
    this.bookmarks.set(id, bookmark);
    return bookmark;
  }

  highlight(bookmark: number, text: string, color = "yellow"): StubHighlight {
    const at = this.tick();
    const highlight: StubHighlight = {
      _id: `h${String((this.nextHighlight += 1))}`,
      text,
      color,
      created: at,
      lastUpdate: at,
    };
    const held = this.must(bookmark);
    held.highlights.push(highlight);
    held.lastUpdate = at;
    return highlight;
  }

  edit(id: number, fields: Partial<StubBookmark>): void {
    Object.assign(this.must(id), fields, { lastUpdate: this.tick() });
  }

  move(id: number, space: number): void {
    this.edit(id, { collection: { $id: space }, collectionId: space });
  }

  toTrash(id: number): void {
    this.move(id, -99);
  }

  /** Deletes a bookmark for good, as emptying Trash does. */
  remove(id: number): void {
    this.bookmarks.delete(id);
    this.tick();
  }

  /** Deletes a collection and those nested in it, sending their bookmarks to
   *  Trash, as `DELETE /collection/{id}` does. */
  removeCollection(id: number): void {
    const doomed = new Set([id]);
    for (let grew = true; grew;) {
      grew = false;
      for (const one of this.collections.values()) {
        if (
          one.parent !== null &&
          doomed.has(one.parent.$id) &&
          !doomed.has(one._id)
        ) {
          doomed.add(one._id);
          grew = true;
        }
      }
    }
    for (const gone of doomed) this.collections.delete(gone);
    for (const group of this.groups) {
      group.collections = group.collections.filter((one) => !doomed.has(one));
    }
    for (const bookmark of this.bookmarks.values()) {
      if (doomed.has(bookmark.collection.$id)) this.toTrash(bookmark._id);
    }
    this.tick();
  }

  private must(id: number): StubBookmark {
    const found = this.bookmarks.get(id);
    if (found === undefined) throw new Error(`no bookmark ${String(id)}`);
    return found;
  }

  /** A collection and every collection nested in it, listed or not. */
  private nestedIn(id: number): Set<number> {
    const found = new Set([id]);
    for (let grew = true; grew;) {
      grew = false;
      for (const one of this.collections.values()) {
        if (
          one.parent !== null &&
          found.has(one.parent.$id) &&
          !found.has(one._id)
        ) {
          found.add(one._id);
          grew = true;
        }
      }
    }
    return found;
  }

  private listing(
    space: number,
    query: Record<string, string> = {},
    counted = false,
  ): StubBookmark[] {
    const after = /^lastUpdate:>(\d{4}-\d{2}-\d{2})$/.exec(
      query["search"] ?? "",
    )?.[1];
    const within =
      query["nested"] === "true" && space > 0
        ? this.nestedIn(space)
        : new Set([space]);
    const source =
      query["search"] === undefined
        ? [...this.bookmarks.values()]
        : [...this.searchIndex.values()];
    const newestFirst = query["sort"] === "-lastUpdate";
    return source
      .filter((one) => counted || !this.hidden.has(one._id))
      .filter((one) =>
        space === 0
          ? one.collection.$id !== -99
          : within.has(one.collection.$id),
      )
      .filter(
        (one) => after === undefined || one.lastUpdate.slice(0, 10) > after,
      )
      .sort((a, b) =>
        newestFirst
          ? Date.parse(b.lastUpdate) - Date.parse(a.lastUpdate) || b._id - a._id
          : Date.parse(a.created) - Date.parse(b.created) || a._id - b._id,
      );
  }

  private answer(
    path: string,
    query: Record<string, string>,
    send: (
      status: number,
      body: unknown,
      headers?: Record<string, string>,
    ) => void,
    origin: string,
    raw: (bytes: Buffer, id: string) => void,
  ): void {
    const missing = { result: false, status: 404 };
    if (path === "user") {
      send(200, {
        result: true,
        user: {
          _id: this.userId,
          fullName: "Owner",
          pro: this.pro,
          groups: this.groups,
        },
      });
      return;
    }
    if (path === "user/stats") {
      const count = (space: number): number =>
        this.listing(space, {}, true).length;
      send(200, {
        result: true,
        items: [
          { _id: 0, count: count(0) },
          { _id: -1, count: count(-1) },
          { _id: -99, count: count(-99) },
        ],
        meta: { _id: this.userId, changedBookmarksDate: this.changed },
      });
      return;
    }
    if (path === "collections") {
      send(200, {
        result: true,
        items: [...this.collections.values()]
          .filter((one) => one.parent === null && !this.unlisted.has(one._id))
          .map((one) => this.counted(one)),
      });
      return;
    }
    if (path === "collections/childrens") {
      send(200, {
        result: true,
        items: [...this.collections.values()]
          .filter((one) => !this.unlisted.has(one._id))
          .map((one) => this.counted(one)),
      });
      return;
    }
    const collection = /^collection\/(-?\d+)$/.exec(path)?.[1];
    if (collection !== undefined) {
      const found = this.collections.get(Number(collection));
      if (found === undefined) send(404, missing);
      else send(200, { result: true, item: this.counted(found) });
      return;
    }
    const space = /^raindrops\/(-?\d+)$/.exec(path)?.[1];
    if (space !== undefined) {
      const page = Number(query["page"] ?? "0");
      const size = Math.min(Number(query["perpage"] ?? "25"), 50);
      this.beforePage?.(Number(space), page);
      const all = this.listing(Number(space), query);
      send(200, {
        result: true,
        items: all.slice(page * size, page * size + size),
        count: all.length,
        collectionId: Number(space),
      });
      return;
    }
    const cache = /^raindrop\/(\d+)\/cache$/.exec(path)?.[1];
    if (cache !== undefined) {
      const found = this.bookmarks.get(Number(cache));
      if (found === undefined || !this.copies.has(Number(cache))) {
        send(404, missing);
        return;
      }
      const link = this.storageLink(origin, cache);
      if (query["json"] === "1") send(200, { result: true, link });
      else send(303, { result: true }, { Location: link });
      return;
    }
    const upload = /^raindrop\/(\d+)\/file$/.exec(path)?.[1];
    if (upload !== undefined) {
      const bytes = this.uploads.get(Number(upload));
      if (bytes === undefined) {
        send(404, missing);
        return;
      }
      raw(bytes, upload);
      return;
    }
    const bookmark = /^raindrop\/(\d+)$/.exec(path)?.[1];
    if (bookmark !== undefined) {
      const found = this.bookmarks.get(Number(bookmark));
      if (found === undefined) send(404, missing);
      else send(200, { result: true, item: found });
      return;
    }
    send(404, missing);
  }

  /** A collection as Raindrop answers it, with how many bookmarks it holds. */
  private counted(
    collection: StubCollection,
  ): StubCollection & { count: number } {
    return {
      ...collection,
      count: [...this.bookmarks.values()].filter(
        (one) => one.collection.$id === collection._id,
      ).length,
    };
  }

  /** What Raindrop does with a write, as the docs and a probe of a real
   *  account describe it. */
  private change(
    method: string,
    path: string,
    query: Record<string, string>,
    body: unknown,
    send: (status: number, body: unknown) => void,
  ): void {
    const missing = { result: false, status: 404, errorMessage: "Not found" };
    const fields = (
      typeof body === "object" && body !== null ? body : {}
    ) as Record<string, unknown>;
    if (method === "POST" && path === "raindrop") {
      const link = fields["link"];
      if (typeof link !== "string" || link === "") {
        send(400, { result: false, errorMessage: "link required" });
        return;
      }
      const made = this.bookmark(
        typeof fields["title"] === "string" && fields["title"] !== ""
          ? fields["title"]
          : fields["pleaseParse"] !== undefined
            ? `Parsed ${link}`
            : "",
        { link },
      );
      this.apply(made, fields);
      send(200, { result: true, item: made });
      return;
    }
    if (method === "POST" && path === "import/url/exists") {
      const urls = Array.isArray(fields["urls"]) ? fields["urls"] : [];
      const ids = [...this.bookmarks.values()]
        .filter((one) => urls.includes(one.link))
        .map((one) => one._id);
      send(200, { result: ids.length > 0, ids });
      return;
    }
    if (method === "POST" && path === "collection") {
      const parent = (fields["parent"] as { $id?: unknown } | undefined)?.$id;
      const made = this.collection(
        typeof fields["title"] === "string" ? fields["title"] : "",
        typeof parent === "number" ? { parent: { $id: parent } } : {},
      );
      send(200, { result: true, item: this.counted(made) });
      return;
    }
    const all = /^raindrops\/(-?\d+)$/.exec(path)?.[1];
    if (method === "PUT" && all !== undefined) {
      // "Update many raindrops": `ids` narrows it, `tags` are appended (an
      // empty list removes every tag), and `nested` takes in the bookmarks
      // of the collections nested in it. Collection 0 is not supported.
      if (Number(all) === 0) {
        send(400, { result: false, errorMessage: "collectionId 0" });
        return;
      }
      const to = (fields["collection"] as { $id?: unknown } | undefined)?.$id;
      const ids = Array.isArray(fields["ids"])
        ? new Set(fields["ids"] as unknown[])
        : undefined;
      const tags = Array.isArray(fields["tags"])
        ? (fields["tags"] as unknown[]).filter(
            (one): one is string => typeof one === "string",
          )
        : undefined;
      const within =
        (query["nested"] ?? String(fields["nested"])) === "true"
          ? this.nestedIn(Number(all))
          : new Set([Number(all)]);
      let modified = 0;
      for (const one of [...this.bookmarks.values()]) {
        if (
          !within.has(one.collection.$id) ||
          this.stuck.has(one._id) ||
          (ids !== undefined && !ids.has(one._id))
        ) {
          continue;
        }
        if (tags !== undefined) {
          one.tags =
            tags.length === 0
              ? []
              : [...one.tags, ...tags.filter((tag) => !one.tags.includes(tag))];
        }
        if (typeof fields["important"] === "boolean") {
          one.important = fields["important"];
        }
        if (typeof to === "number") this.move(one._id, to);
        else one.lastUpdate = this.tick();
        modified += 1;
      }
      send(200, { result: true, modified });
      return;
    }
    const bookmark = /^raindrop\/(\d+)$/.exec(path)?.[1];
    if (bookmark !== undefined) {
      const found = this.bookmarks.get(Number(bookmark));
      if (found === undefined) {
        send(404, missing);
        return;
      }
      if (method === "DELETE") {
        if (found.collection.$id === -99) this.remove(found._id);
        else this.toTrash(found._id);
        send(200, { result: true });
        return;
      }
      if (method === "PUT") {
        this.apply(found, fields);
        send(200, { result: true, item: found });
        return;
      }
    }
    const collection = /^collection\/(\d+)$/.exec(path)?.[1];
    if (collection !== undefined) {
      const found = this.collections.get(Number(collection));
      if (found === undefined) {
        send(404, missing);
        return;
      }
      if (method === "DELETE") {
        this.removeCollection(found._id);
        send(200, { result: true });
        return;
      }
      if (method === "PUT") {
        if (typeof fields["title"] === "string") found.title = fields["title"];
        if ("parent" in fields) {
          const parent = (fields["parent"] as { $id?: unknown } | null)?.$id;
          const top = this.groups[0];
          for (const group of this.groups) {
            group.collections = group.collections.filter(
              (one) => one !== found._id,
            );
          }
          if (typeof parent === "number") found.parent = { $id: parent };
          else {
            found.parent = null;
            top?.collections.push(found._id);
          }
        }
        found.lastUpdate = this.tick();
        send(200, { result: true, item: this.counted(found) });
        return;
      }
    }
    send(404, missing);
  }

  /** Applies a bookmark's fields as `POST /raindrop` and `PUT /raindrop/{id}`
   *  take them. */
  private apply(found: StubBookmark, fields: Record<string, unknown>): void {
    const at = this.tick();
    for (const key of ["link", "title", "excerpt", "note", "cover"] as const) {
      const value = fields[key];
      if (typeof value === "string") found[key] = value;
    }
    if (typeof fields["important"] === "boolean") {
      found.important = fields["important"];
    }
    if (Array.isArray(fields["tags"])) {
      found.tags = fields["tags"].filter(
        (one): one is string => typeof one === "string",
      );
    }
    if ("reminder" in fields) {
      const reminder = fields["reminder"] as { date?: unknown } | null;
      if (reminder === null || typeof reminder.date !== "string") {
        delete found.reminder;
      } else found.reminder = { date: reminder.date };
    }
    const to = (fields["collection"] as { $id?: unknown } | undefined)?.$id;
    if (typeof to === "number") {
      found.collection = { $id: to };
      found.collectionId = to;
    }
    if (Array.isArray(fields["highlights"])) {
      for (const one of fields["highlights"] as Record<string, unknown>[]) {
        const id = one["_id"];
        if (typeof id === "string") {
          const held = found.highlights.find((each) => each._id === id);
          if (held === undefined) continue;
          if (one["text"] === "") {
            found.highlights = found.highlights.filter((each) => each !== held);
            continue;
          }
          if (typeof one["text"] === "string") held.text = one["text"];
          if (typeof one["note"] === "string") held.note = one["note"];
          if (typeof one["color"] === "string") held.color = one["color"];
          held.lastUpdate = at;
        } else if (typeof one["text"] === "string" && one["text"] !== "") {
          found.highlights.push({
            _id: `h${String((this.nextHighlight += 1))}`,
            text: one["text"],
            ...(typeof one["note"] === "string" && { note: one["note"] }),
            color: typeof one["color"] === "string" ? one["color"] : "yellow",
            created: at,
            lastUpdate: at,
          });
        }
      }
    }
    found.lastUpdate = at;
  }
}
