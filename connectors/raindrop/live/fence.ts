import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** Raindrop's own collection ids: every bookmark not in Trash, Unsorted and Trash.
 *  No write through the fence ever names one as the collection it changes. */
export const reserved: ReadonlySet<number> = new Set([0, -1, -99]);
export const unsorted = -1;
export const trash = -99;

/** The ids of everything the check made in Raindrop, kept in a file as they
 *  are made, so a run that stops can be cleaned by `--clean`. */
export class Made {
  readonly file: string;
  readonly raindrops = new Set<number>();
  readonly collections = new Set<number>();
  /** Creates the fence forwarded whose answer held no id, so what they made
   *  cannot be named. */
  readonly unrecorded: string[] = [];

  constructor(file: string) {
    this.file = file;
    if (!existsSync(file)) return;
    const held = JSON.parse(readFileSync(file, "utf8")) as {
      raindrops?: number[];
      collections?: number[];
      unrecorded?: string[];
    };
    for (const id of held.raindrops ?? []) this.raindrops.add(id);
    for (const id of held.collections ?? []) this.collections.add(id);
    this.unrecorded.push(...(held.unrecorded ?? []));
  }

  empty(): boolean {
    return (
      this.raindrops.size === 0 &&
      this.collections.size === 0 &&
      this.unrecorded.length === 0
    );
  }

  raindrop(id: number): void {
    this.raindrops.add(id);
    this.save();
  }

  collection(id: number): void {
    this.collections.add(id);
    this.save();
  }

  unknown(what: string): void {
    this.unrecorded.push(what);
    this.save();
  }

  /** Written whole and moved into place, so a stop never leaves half a file;
   *  removed once nothing is left to clean. */
  save(): void {
    if (this.empty()) {
      rmSync(this.file, { force: true });
      return;
    }
    mkdirSync(dirname(this.file), { recursive: true });
    const next = `${this.file}.next`;
    writeFileSync(
      next,
      JSON.stringify({
        raindrops: [...this.raindrops],
        collections: [...this.collections],
        unrecorded: this.unrecorded,
      }),
    );
    renameSync(next, this.file);
  }
}

/** Who sent a request: the check itself, which marks its own, or the
 *  connector under test. */
export type Sender = "check" | "connector";

export interface Entry {
  readonly sender: Sender;
  readonly method: string;
  /** The path under the API's base, with its query. */
  readonly path: string;
  /** What the fence did: forwarded a read or an allowed write, refused it,
   *  answered 429 itself, or forwarded it and dropped the answer. */
  verdict: "read" | "allowed" | "refused" | "throttled" | "dropped";
  status?: number;
  reason?: string;
  /** The `link` a `POST /raindrop` sent. */
  link?: string;
}

export interface FenceOptions {
  /** Raindrop's API base, ending in a slash. */
  readonly upstream: string;
  /** The token sent upstream, which never leaves the fence. */
  readonly token: string;
  /** What the connector and the check send instead of the token. */
  readonly placeholder: string;
  readonly made: Made;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The collection a body moves or puts a bookmark in, `null` for none named,
 *  or `NaN` for one the fence cannot read, which no rule allows. */
function target(body: Record<string, unknown>, key: string): number | null {
  if (!(key in body) || body[key] === null) return null;
  const value = body[key];
  const id = isObject(value) ? value["$id"] : undefined;
  return typeof id === "number" && Number.isSafeInteger(id) ? id : NaN;
}

/** The reads the connector and the check make, each with the query names it
 *  may carry. Raindrop has reads that change things, such as `GET /backup`,
 *  so any other read is refused. */
const reads: readonly (readonly [RegExp, readonly string[]])[] = [
  [/^user$/, []],
  [/^user\/stats$/, []],
  [/^collections$/, []],
  [/^collections\/childrens$/, []],
  [/^collection\/-?\d+$/, []],
  [/^raindrops\/-?\d+$/, ["sort", "perpage", "page", "search", "nested"]],
  [/^raindrop\/\d+$/, []],
  [/^raindrop\/\d+\/cache$/, ["json"]],
  [/^raindrop\/\d+\/file$/, []],
  [/^tags$/, []],
  [/^highlights$/, ["perpage", "page"]],
];

function readable(path: string, query: URLSearchParams): boolean {
  const names = reads.find(([pattern]) => pattern.test(path))?.[1];
  return (
    names !== undefined &&
    [...query.keys()].every((name) => names.includes(name))
  );
}

/** Whether a JSON text, already parsed, names a key twice in one object,
 *  which parsers settle differently. */
function duplicateKey(text: string): boolean {
  let at = 0;
  const space = (): void => {
    while (at < text.length && " \t\n\r".includes(text.charAt(at))) at += 1;
  };
  const string = (): string => {
    const from = at;
    at += 1;
    while (text.charAt(at) !== '"') at += text.charAt(at) === "\\" ? 2 : 1;
    at += 1;
    return JSON.parse(text.slice(from, at)) as string;
  };
  const value = (): boolean => {
    space();
    const first = text.charAt(at);
    if (first === "{" || first === "[") {
      at += 1;
      const keys = new Set<string>();
      space();
      if (text.charAt(at) === (first === "{" ? "}" : "]")) {
        at += 1;
        return false;
      }
      for (;;) {
        if (first === "{") {
          space();
          const key = string();
          if (keys.has(key)) return true;
          keys.add(key);
          space();
          at += 1;
        }
        if (value()) return true;
        space();
        const next = text.charAt(at);
        at += 1;
        if (next !== ",") return false;
      }
    }
    if (first === '"') string();
    else
      while (at < text.length && !",]} \t\n\r".includes(text.charAt(at)))
        at += 1;
    return false;
  };
  return value();
}

/** A body as strict JSON reads it: UTF-8 with no byte-order mark and no key
 *  named twice in an object, or `undefined` for one the fence refuses. */
function strictJson(sent: Buffer): { value: unknown } | undefined {
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(sent);
    const value = JSON.parse(text) as unknown;
    return duplicateKey(text) ? undefined : { value };
  } catch {
    return undefined;
  }
}

/** The ids of the bookmarks or collections a read answered. */
function idsIn(body: unknown): number[] {
  if (!isObject(body)) return [];
  const listed: unknown = body["items"];
  const items: unknown[] = [
    body["item"],
    ...(Array.isArray(listed) ? (listed as unknown[]) : []),
  ];
  return items
    .map((one) => (isObject(one) ? one["_id"] : undefined))
    .filter((id): id is number => typeof id === "number");
}

/** Which ids a path's answer names: bookmarks or collections. */
function kindOf(path: string): "raindrop" | "collection" | undefined {
  if (/^raindrops?\//.test(path)) return "raindrop";
  if (/^collections?(\/|$)/.test(path)) return "collection";
  return undefined;
}

const passedHeaders = [
  "content-type",
  "location",
  "date",
  "retry-after",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
];

/**
 * A local proxy for Raindrop's API that lets every read through and a write
 * only when it touches nothing but what the check made. It swaps the
 * placeholder the connector holds for the real token, so a request that
 * reaches Raindrop by any other way is refused there.
 */
export class Fence {
  url = "";
  readonly entries: Entry[] = [];
  /** Every write the fence refused, which fails the check. */
  readonly violations: Entry[] = [];
  /** Called once an allowed write is answered upstream and before the answer
   *  is passed on; answering `"drop"` drops it, as a lost answer does. */
  afterForward: ((entry: Entry) => "drop" | undefined) | undefined;
  private readonly options: FenceOptions;
  private readonly http: Server;
  private throttles = 0;
  private losses = 0;
  /** Counts the fence's own events, so it can tell whether an answer that
   *  showed an id was whole before a create was sent. */
  private tick = 0;
  /** Each id a read answered, by kind, with the tick its answer ended. */
  private readonly seen = {
    raindrop: new Map<number, number>(),
    collection: new Map<number, number>(),
  };
  /** When `inventory` began, on Raindrop's clock, from its `Date` header;
   *  `undefined` until the fence has read the whole library. */
  private startedAt: number | undefined;
  /** The tick `inventory` ended on. */
  private inventoried: number | undefined;

  constructor(options: FenceOptions) {
    this.options = options;
    this.http = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        this.serve(req, res, Buffer.concat(chunks)).catch((error: unknown) => {
          if (!res.headersSent) {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                result: false,
                errorMessage: `the live check's fence failed: ${error instanceof Error ? error.message : String(error)}`,
              }),
            );
          } else res.destroy();
        });
      });
    });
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

  /** Answers the connector's next `count` requests with 429 and a
   *  `Retry-After`, sending none of them on. */
  throttle(count: number): void {
    this.throttles = count;
  }

  /** Forwards the connector's next `POST /raindrop` and drops its answer. */
  loseNextCreate(): void {
    this.losses = 1;
  }

  /** The writes sent through the fence since entry `from`, a search sent as
   *  a `POST` left out. */
  writesSince(from: number, sender?: Sender): Entry[] {
    return this.entries
      .slice(from)
      .filter(
        (entry) =>
          entry.method !== "GET" &&
          !entry.path.startsWith("import/url/exists") &&
          (sender === undefined || entry.sender === sender),
      );
  }

  private async serve(
    req: IncomingMessage,
    res: ServerResponse,
    sent: Buffer,
  ): Promise<void> {
    const method = req.method ?? "GET";
    const raw = req.url ?? "";
    const url = new URL(raw, "http://fence");
    const path = url.pathname.replace(/^\/rest\/v1\//, "");
    const sender: Sender =
      req.headers["x-live-check"] === undefined ? "connector" : "check";
    // The token goes only to Raindrop's API: the path is read as sent and as
    // resolved, and the address built from it must stay under the upstream.
    const base = new URL(this.options.upstream);
    const to = URL.parse(`${path}${url.search}`, base.href);
    const outside =
      to === null ||
      !raw.startsWith("/rest/v1/") ||
      !url.pathname.startsWith("/rest/v1/") ||
      to.origin !== base.origin ||
      to.username !== "" ||
      to.password !== "" ||
      !to.pathname.startsWith(base.pathname);
    const entry: Entry = {
      sender,
      method,
      path: outside ? raw : `${path}${url.search}`,
      verdict: "read",
    };
    this.entries.push(entry);
    const answer = (status: number, body: unknown, headers = {}): void => {
      entry.status = status;
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    const refuse = (reason: string): void => {
      entry.verdict = "refused";
      entry.reason = reason;
      this.violations.push(entry);
      answer(403, {
        result: false,
        status: 403,
        errorMessage: `refused by the live check's fence: ${reason}`,
      });
    };
    if (req.headers.authorization !== `Bearer ${this.options.placeholder}`) {
      entry.verdict = "refused";
      entry.reason = "it did not carry the check's placeholder token";
      this.violations.push(entry);
      answer(401, { result: false, status: 401 });
      return;
    }
    if (outside) {
      refuse("a path that does not stay under Raindrop's API");
      return;
    }
    let body: unknown;
    if (method === "GET") {
      if (sent.length > 0) {
        refuse("a read that sends a body");
        return;
      }
      if (!readable(path, url.searchParams)) {
        refuse(`GET ${entry.path} is not a read the fence knows`);
        return;
      }
    } else {
      if (url.search !== "") {
        refuse("a write with a query");
        return;
      }
      if (sent.length > 0) {
        const type = (req.headers["content-type"] ?? "")
          .split(";")[0]
          ?.trim()
          .toLowerCase();
        if (type !== "application/json") {
          refuse("a write whose body is not sent as application/json");
          return;
        }
        const parsed = strictJson(sent);
        if (parsed === undefined) {
          refuse("a body that is not strict JSON");
          return;
        }
        body = parsed.value;
      }
      if (method === "POST" && path === "raindrop" && isObject(body)) {
        if (typeof body["link"] === "string") entry.link = body["link"];
      }
      const refused = await this.judge(method, path, body);
      if (refused !== undefined) {
        refuse(refused);
        return;
      }
      entry.verdict = "allowed";
    }
    if (sender === "connector" && this.throttles > 0) {
      this.throttles -= 1;
      entry.verdict = "throttled";
      answer(429, { result: false, status: 429 }, { "Retry-After": "2" });
      return;
    }
    const lose =
      sender === "connector" &&
      method === "POST" &&
      path === "raindrop" &&
      this.losses > 0;
    if (lose) this.losses -= 1;
    // What goes upstream is what the fence judged, written out again.
    const forwarded = body === undefined ? undefined : JSON.stringify(body);
    this.tick += 1;
    const sentAt = this.tick;
    let upstream: Response;
    try {
      upstream = await fetch(to, {
        method,
        headers: {
          Authorization: `Bearer ${this.options.token}`,
          Accept: req.headers.accept ?? "application/json",
          ...(forwarded !== undefined && {
            "Content-Type": "application/json",
          }),
        },
        ...(forwarded !== undefined && { body: forwarded }),
        redirect: "manual",
        signal: AbortSignal.timeout(120_000),
      });
    } catch (error) {
      if (method === "POST") this.record(entry, path, undefined, 0, sentAt);
      throw error;
    }
    const bytes = Buffer.from(await upstream.arrayBuffer());
    entry.status = upstream.status;
    if (method === "POST")
      this.record(entry, path, bytes, upstream.status, sentAt);
    if (method === "GET" && upstream.ok) this.note(path, bytes);
    const dropped =
      lose || (method !== "GET" && this.afterForward?.(entry) === "drop");
    if (dropped) {
      entry.verdict = "dropped";
      res.destroy();
      return;
    }
    const headers: Record<string, string> = {
      "Content-Length": String(bytes.length),
    };
    for (const name of passedHeaders) {
      const value = upstream.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    res.writeHead(upstream.status, headers);
    res.end(bytes);
  }

  /** Notes each id a read answered, and when, before the answer goes on. */
  private note(path: string, bytes: Buffer): void {
    const kind = kindOf(path);
    if (kind === undefined) return;
    let ids: number[];
    try {
      ids = idsIn(JSON.parse(bytes.toString("utf8")));
    } catch {
      return;
    }
    this.tick += 1;
    for (const id of ids) {
      if (!this.seen[kind].has(id)) this.seen[kind].set(id, this.tick);
    }
  }

  /**
   * Reads every bookmark and collection in the account, so a create that
   * answers one of them is never taken for something the check made. Called
   * once, before anything is made.
   */
  async inventory(): Promise<void> {
    let startedAt: number | undefined;
    const read = async (path: string): Promise<unknown[]> => {
      const { body, date } = await this.upstreamRead(path);
      startedAt ??= date;
      this.tick += 1;
      const kind = kindOf(path);
      if (kind !== undefined)
        for (const id of idsIn(body))
          if (!this.seen[kind].has(id)) this.seen[kind].set(id, this.tick);
      const items: unknown = body["items"];
      return Array.isArray(items) ? (items as unknown[]) : [];
    };
    for (const space of [0, trash]) {
      for (let page = 0; ; page += 1) {
        const items = await read(
          `raindrops/${String(space)}?perpage=50&page=${String(page)}`,
        );
        if (items.length < 50) break;
      }
    }
    await read("collections");
    await read("collections/childrens");
    this.startedAt = startedAt;
    this.inventoried = this.tick;
  }

  /** Whether the first read of the account found this bookmark or collection,
   *  so the check never takes it for its own. */
  existedBefore(kind: "raindrop" | "collection", id: number): boolean {
    const at = this.seen[kind].get(id);
    return (
      at !== undefined &&
      this.inventoried !== undefined &&
      at <= this.inventoried
    );
  }

  /**
   * Keeps the id a create answered, before the answer goes on, only when it
   * is new: not in the library before the create was sent, and made after
   * the fence first read the library, on Raindrop's clock. An id it refuses
   * or cannot judge is a violation, and is kept out of what clean-up deletes.
   */
  private record(
    entry: Entry,
    path: string,
    bytes: Buffer | undefined,
    status: number,
    sentAt: number,
  ): void {
    if (path !== "raindrop" && path !== "collection") return;
    if (status >= 400) return;
    const { made } = this.options;
    let item: unknown;
    try {
      const answer = JSON.parse(bytes?.toString("utf8") ?? "") as unknown;
      item = isObject(answer) ? answer["item"] : undefined;
    } catch {
      item = undefined;
    }
    const id = isObject(item) ? item["_id"] : undefined;
    if (typeof id !== "number") {
      made.unknown(`POST ${path} answered ${String(status)} with no id`);
      return;
    }
    const own = path === "raindrop" ? made.raindrops : made.collections;
    if (own.has(id)) return;
    const created = isObject(item) ? Date.parse(String(item["created"])) : NaN;
    const seenAt = this.seen[path].get(id);
    const doubt =
      this.startedAt === undefined
        ? "before the fence had read the library"
        : seenAt !== undefined && seenAt < sentAt
          ? "which was there before"
          : !Number.isFinite(created)
            ? "with no date it was made"
            : created < this.startedAt
              ? `made ${new Date(created).toISOString()}, before the check started`
              : undefined;
    if (doubt === undefined) {
      if (path === "raindrop") made.raindrop(id);
      else made.collection(id);
      return;
    }
    const reason = `POST ${path} answered ${path} ${String(id)}, ${doubt}; it is not deleted`;
    made.unknown(reason);
    entry.reason = reason;
    this.violations.push(entry);
  }

  /** Why a write is refused, or `undefined` when it touches only what the
   *  check made. */
  private async judge(
    method: string,
    path: string,
    body: unknown,
  ): Promise<string | undefined> {
    const { made } = this.options;
    // A delete may send no body; any other write, and a body that is sent,
    // must be a JSON object the fence can read.
    const fields = isObject(body)
      ? body
      : body === undefined && method === "DELETE"
        ? {}
        : undefined;
    const ownCollection = (id: number): boolean =>
      !reserved.has(id) && made.collections.has(id);
    const placeable = (id: number | null): boolean =>
      id === null || id === unsorted || id === trash || ownCollection(id);
    if (method === "POST" && path === "import/url/exists") {
      // A lookup Raindrop takes as a POST; it changes nothing.
      const urls = fields?.["urls"];
      return fields !== undefined &&
        Object.keys(fields).every((key) => key === "urls") &&
        Array.isArray(urls) &&
        urls.every((one) => typeof one === "string")
        ? undefined
        : "a lookup with more than a list of addresses";
    }
    if (fields === undefined) return "a write with no JSON object to read";
    // A create dated by its sender would defeat the check on what it made.
    if (method === "POST" && ("created" in fields || "lastUpdate" in fields))
      return "a create naming its own date";
    if (method === "POST" && path === "raindrop") {
      if ("_id" in fields || "id" in fields) return "a create naming an id";
      const into = target(fields, "collection");
      return into === null || into === unsorted || ownCollection(into)
        ? undefined
        : `a bookmark made in collection ${String(into)}, which the check did not make`;
    }
    if (method === "POST" && path === "collection") {
      const parent = target(fields, "parent");
      return parent === null || ownCollection(parent)
        ? undefined
        : `a collection made under ${String(parent)}, which the check did not make`;
    }
    const bookmark = /^raindrop\/(\d+)$/.exec(path)?.[1];
    if (bookmark !== undefined && (method === "PUT" || method === "DELETE")) {
      if (!made.raindrops.has(Number(bookmark)))
        return `bookmark ${bookmark} was not made by the check`;
      if (method === "DELETE") return undefined;
      const into = target(fields, "collection");
      return placeable(into)
        ? undefined
        : `a move into collection ${String(into)}, which the check did not make`;
    }
    const collection = /^collection\/(\d+)$/.exec(path)?.[1];
    if (collection !== undefined && (method === "PUT" || method === "DELETE")) {
      const id = Number(collection);
      if (!ownCollection(id))
        return `collection ${collection} was not made by the check`;
      if (method === "DELETE") return this.onlyOwnWithin(id);
      const parent = target(fields, "parent");
      return parent === null || (ownCollection(parent) && parent !== id)
        ? undefined
        : `a move under collection ${String(parent)}, which the check did not make`;
    }
    const many = /^raindrops\/(-?\d+)$/.exec(path)?.[1];
    if (many !== undefined && method === "PUT") {
      const id = Number(many);
      if (!ownCollection(id))
        return `"update many" on collection ${many}, which the check did not make`;
      if (fields["nested"] === true)
        return `"update many" taking in nested collections`;
      if (!placeable(target(fields, "collection")))
        return `"update many" moving into a collection the check did not make`;
      const ids = fields["ids"];
      if (ids === undefined) return this.onlyOwnIn([id]);
      return Array.isArray(ids) &&
        ids.length > 0 &&
        ids.every((one) => typeof one === "number" && made.raindrops.has(one))
        ? undefined
        : `"update many" naming bookmarks the check did not make`;
    }
    return `${method} ${path} is not a write the fence knows`;
  }

  /** A read straight to Raindrop, for what the fence must know first. */
  private async upstreamRead(
    path: string,
  ): Promise<{ body: Record<string, unknown>; date: number | undefined }> {
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch(new URL(path, this.options.upstream), {
        headers: {
          Authorization: `Bearer ${this.options.token}`,
          Accept: "application/json",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(60_000),
      });
      if (response.status === 429 && attempt < 5) {
        await response.body?.cancel();
        const wait = Number(response.headers.get("retry-after") ?? "5");
        await sleep(Math.min(Number.isFinite(wait) ? wait : 5, 60) * 1000);
        continue;
      }
      const body: unknown = await response.json();
      if (!response.ok || !isObject(body))
        throw new Error(`${path} answered ${String(response.status)}`);
      const date = Date.parse(response.headers.get("date") ?? "");
      return { body, date: Number.isFinite(date) ? date : undefined };
    }
  }

  /** Refuses unless every bookmark in `collections` is the check's. */
  private async onlyOwnIn(
    collections: readonly number[],
  ): Promise<string | undefined> {
    for (const id of collections) {
      for (let page = 0; ; page += 1) {
        const { body } = await this.upstreamRead(
          `raindrops/${String(id)}?perpage=50&page=${String(page)}`,
        );
        const items = Array.isArray(body["items"]) ? body["items"] : [];
        for (const item of items) {
          const own = isObject(item) ? item["_id"] : undefined;
          if (typeof own !== "number" || !this.options.made.raindrops.has(own))
            return `collection ${String(id)} holds bookmark ${String(own)}, which the check did not make`;
        }
        if (items.length < 50) break;
      }
    }
    return undefined;
  }

  /** Refuses a collection delete that would take a collection or a bookmark
   *  the check did not make with it: Raindrop deletes the collections nested
   *  in it and sends their bookmarks to Trash. */
  private async onlyOwnWithin(id: number): Promise<string | undefined> {
    const { body } = await this.upstreamRead("collections/childrens");
    const all = (Array.isArray(body["items"]) ? body["items"] : []).filter(
      isObject,
    );
    const within = new Set([id]);
    for (let grew = true; grew;) {
      grew = false;
      for (const one of all) {
        const parent = isObject(one["parent"]) ? one["parent"]["$id"] : null;
        const own = one["_id"];
        if (
          typeof own === "number" &&
          typeof parent === "number" &&
          within.has(parent) &&
          !within.has(own)
        ) {
          within.add(own);
          grew = true;
        }
      }
    }
    for (const one of within) {
      if (!this.options.made.collections.has(one))
        return `collection ${String(one)}, nested in ${String(id)}, was not made by the check`;
    }
    return this.onlyOwnIn([...within]);
  }
}
