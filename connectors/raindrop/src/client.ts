import { SettingsRefused } from "@withmarfa/connector";
import type { Pacer } from "@withmarfa/connector/pacer";

/** Raindrop's own collection ids: every bookmark but Trash, Unsorted, and Trash. */
export const everything = 0;
export const unsorted = -1;
export const trash = -99;

/** The most bookmarks Raindrop lists on one page. */
export const pageSize = 50;

const timeoutMs = 30_000;

/** Raindrop's answer, read where it matters; everything else is left as sent. */
export interface RaindropUser {
  _id: number;
  fullName?: string;
  /** Whether the account is Pro, which permanent copies need. */
  pro?: boolean;
  groups?: { title?: string; collections?: number[] }[];
}

export interface RaindropStats {
  /** Bookmarks in every collection but Trash. */
  all: number;
  trash: number;
  /** When any bookmark last changed, as `/user/stats` gives it. */
  changed: string | null;
}

export interface RaindropCollection {
  _id: number;
  title?: string;
  public?: boolean;
  view?: string;
  color?: string;
  cover?: string[] | string;
  sort?: number;
  parent?: { $id?: number } | null;
  access?: { level?: number; draggable?: boolean };
  collaborators?: unknown;
  /** How many bookmarks it holds, its nested collections' left out. */
  count?: number;
  created?: string;
  lastUpdate?: string;
}

export interface RaindropHighlight {
  _id: string;
  text?: string;
  note?: string;
  color?: string;
  created?: string;
  lastUpdate?: string;
}

export interface RaindropBookmark {
  _id: number;
  link?: string;
  title?: string;
  excerpt?: string;
  note?: string;
  type?: string;
  cover?: string;
  tags?: string[];
  important?: boolean;
  reminder?: { date?: string | null } | null;
  broken?: boolean;
  domain?: string;
  cache?: { status?: string; size?: number; created?: string } | null;
  file?: { name?: string; size?: number; type?: string } | null;
  created?: string;
  lastUpdate?: string;
  collection?: { $id?: number };
  collectionId?: number;
  creatorRef?: { _id?: number; fullName?: string; name?: string } | null;
  highlights?: RaindropHighlight[];
}

/** Raindrop answered with a status that is neither success nor one the read
 *  can act on, gave an answer without the shape it promises, or did not
 *  answer at all. A status of `undefined` is a fault to try again. */
export class RaindropFailed extends Error {
  constructor(
    readonly status: number | undefined,
    path: string,
    /** Raindrop's own reason, where its answer gave one. */
    readonly reason?: string,
  ) {
    super(
      status === undefined
        ? reason === undefined
          ? `Raindrop did not answer ${path}`
          : `Raindrop answered ${path} without ${reason}`
        : `Raindrop answered ${path} with ${String(status)}${reason === undefined ? "" : `: ${reason}`}`,
    );
  }
}

/** How a write is sent: `durable` waits out a 429 through the kit's durable
 *  wait and sends it again; without it a 429 throws `Unreachable` with
 *  `requestNotApplied`, for a write kept in the outbound journal. */
export interface WriteOptions {
  readonly durable?: boolean;
}

/** The address every request is made under: https, or http on this machine
 *  for a test, with no credentials, query or fragment, ending in a slash. */
export function endpoint(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SettingsRefused("raindrop_api_url is not an address");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    (url.protocol !== "https:" && !(local && url.protocol === "http:"))
  ) {
    throw new SettingsRefused(
      "raindrop_api_url must be an https address (http only on this machine), without credentials, a query or a fragment",
    );
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url.href;
}

export interface ClientOptions {
  readonly base: string;
  readonly token: string;
  readonly signal: AbortSignal;
  /** Every request to Raindrop goes through it: the budget, the count
   *  Raindrop sends and the wait a 429 asks for. */
  readonly pacer: Pacer;
  /** The kit's durable wait, which a pause awaits before the request goes. */
  readonly waitUntil: (retryAt: string) => Promise<void>;
}

/** What `/raindrop/{id}/file` answered: the bytes, a link to them elsewhere,
 *  or that there is no such file. */
export type FileAnswer =
  { readonly bytes: Response } | { readonly link: string } | undefined;

/** Raindrop's REST API. Every request goes through `send`, so pacing is
 *  in one place. */
export class RaindropClient {
  private readonly base: string;

  constructor(private readonly options: ClientOptions) {
    this.base = endpoint(options.base);
  }

  /**
   * One request through the pacer, which sends a read, or a durable write,
   * again after the wait a 429 names. A 401, or a 403 on the account, is
   * the token refused, which stops the run as its settings do; a 403 on
   * anything else is that one thing refused. `whole` limits the whole answer, body included, to the
   * time; otherwise it limits the wait for the answer's headers only, for a
   * body that is a file.
   */
  private async send(
    url: URL,
    accept: string,
    whole: boolean,
    write?: { method: string; body?: unknown; durable: boolean },
  ): Promise<Response> {
    const { signal, token } = this.options;
    const response = await this.options.pacer.run(
      async () => {
        signal.throwIfAborted();
        const limit = new AbortController();
        const timer = setTimeout(() => {
          limit.abort();
        }, timeoutMs);
        try {
          return await fetch(url, {
            method: write?.method ?? "GET",
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: accept,
              ...(write?.body !== undefined && {
                "Content-Type": "application/json",
              }),
            },
            ...(write?.body !== undefined && {
              body: JSON.stringify(write.body),
            }),
            redirect: "manual",
            signal: AbortSignal.any([
              signal,
              whole ? AbortSignal.timeout(timeoutMs) : limit.signal,
            ]),
          });
        } catch (error) {
          if (signal.aborted) throw error;
          throw new RaindropFailed(undefined, url.pathname);
        } finally {
          clearTimeout(timer);
        }
      },
      write === undefined || write.durable
        ? { signal, waitUntil: this.options.waitUntil }
        : { signal },
    );
    if (
      response.status === 401 ||
      (response.status === 403 &&
        write === undefined &&
        url.pathname === new URL("user", this.base).pathname)
    ) {
      await response.body?.cancel();
      throw new SettingsRefused(
        `Raindrop refused raindrop_token with ${String(response.status)}`,
      );
    }
    return response;
  }

  /**
   * One GET for JSON. A 404 answers `undefined` where `missing` allows it;
   * any other failure throws.
   */
  async request(
    path: string,
    query: Readonly<Record<string, string>> = {},
    missing = false,
  ): Promise<unknown> {
    const url = new URL(path, this.base);
    for (const [name, value] of Object.entries(query)) {
      url.searchParams.set(name, value);
    }
    const response = await this.send(url, "application/json", true);
    return this.answered(response, path, missing);
  }

  /** Raindrop's JSON answer, or `undefined` for a 404 where `missing`
   *  allows it; any other failure throws, with Raindrop's reason. */
  private async answered(
    response: Response,
    path: string,
    missing: boolean,
  ): Promise<Record<string, unknown> | undefined> {
    let body: unknown;
    try {
      const text = await response.text();
      body = text === "" ? undefined : (JSON.parse(text) as unknown);
    } catch (error) {
      if (this.options.signal.aborted) throw error;
      throw new RaindropFailed(response.ok ? undefined : response.status, path);
    }
    if (missing && notFound(response.status, body)) return undefined;
    if (!response.ok || !isObject(body) || body["result"] === false) {
      const reason = isObject(body) ? body["errorMessage"] : undefined;
      // A success that says it failed is no answer to act on.
      if (response.ok) {
        throw new RaindropFailed(undefined, path, "a result");
      }
      throw new RaindropFailed(
        response.status,
        path,
        typeof reason === "string" && reason !== "" ? reason : undefined,
      );
    }
    return body;
  }

  /**
   * One write. A 404 answers `undefined`, as Raindrop answers for a
   * bookmark or collection it has not got; any other failure throws.
   */
  async write(
    method: "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    options: WriteOptions = {},
  ): Promise<Record<string, unknown> | undefined> {
    const url = new URL(path, this.base);
    const response = await this.send(url, "application/json", true, {
      method,
      body,
      durable: options.durable ?? true,
    });
    return this.answered(response, path, true);
  }

  /** Makes a bookmark, as `POST /raindrop` does, and answers it. */
  async createBookmark(
    body: Record<string, unknown>,
    options: WriteOptions = {},
  ): Promise<RaindropBookmark> {
    return itemOf(
      await this.write("POST", "raindrop", body, options),
      "raindrop",
    ) as unknown as RaindropBookmark;
  }

  /** Changes a bookmark, or answers `undefined` where Raindrop has none. */
  async updateBookmark(
    id: string,
    body: Record<string, unknown>,
    options: WriteOptions = {},
  ): Promise<RaindropBookmark | undefined> {
    const path = `raindrop/${encodeURIComponent(id)}`;
    const answer = await this.write("PUT", path, body, options);
    return answer === undefined
      ? undefined
      : (itemOf(answer, path) as unknown as RaindropBookmark);
  }

  /** Moves a bookmark to Trash, or deletes one already there for good;
   *  `false` where Raindrop has none. */
  async deleteBookmark(id: string): Promise<boolean> {
    const answer = await this.write(
      "DELETE",
      `raindrop/${encodeURIComponent(id)}`,
    );
    return answer !== undefined;
  }

  /** Moves every bookmark in collection `from`, its nested collections'
   *  left out, to collection `to`, and answers how many Raindrop moved. */
  async moveAll(from: number, to: number): Promise<number> {
    if (!Number.isSafeInteger(from) || from <= 0) {
      throw new Error(`${String(from)} is not a collection of the account`);
    }
    const path = `raindrops/${String(from)}`;
    const answer = await this.write("PUT", path, {
      collection: { $id: to },
    });
    const modified = answer?.["modified"];
    return typeof modified === "number" ? modified : 0;
  }

  /** The ids of the bookmarks Raindrop holds under any of `urls`. */
  async exists(urls: readonly string[]): Promise<number[]> {
    const path = "import/url/exists";
    const url = new URL(path, this.base);
    const response = await this.send(url, "application/json", true, {
      method: "POST",
      body: { urls },
      durable: true,
    });
    let body: unknown;
    try {
      body = JSON.parse(await response.text()) as unknown;
    } catch (error) {
      if (this.options.signal.aborted) throw error;
      throw new RaindropFailed(response.ok ? undefined : response.status, path);
    }
    // Raindrop answers `result: false` with no ids when it holds none.
    if (!response.ok || !isObject(body)) {
      throw new RaindropFailed(response.status, path);
    }
    const ids = body["ids"];
    return Array.isArray(ids)
      ? ids.filter((id): id is number => typeof id === "number")
      : [];
  }

  /** Makes a collection, as `POST /collection` does, and answers it. */
  async createCollection(
    body: Record<string, unknown>,
    options: WriteOptions = {},
  ): Promise<RaindropCollection> {
    return itemOf(
      await this.write("POST", "collection", body, options),
      "collection",
    ) as unknown as RaindropCollection;
  }

  /** Changes a collection, or answers `undefined` where Raindrop has none. */
  async updateCollection(
    id: string,
    body: Record<string, unknown>,
  ): Promise<RaindropCollection | undefined> {
    const path = `collection/${encodeURIComponent(id)}`;
    const answer = await this.write("PUT", path, body);
    return answer === undefined
      ? undefined
      : (itemOf(answer, path) as unknown as RaindropCollection);
  }

  /** Deletes a collection and those nested in it; `false` where Raindrop
   *  has none. */
  async deleteCollection(id: string): Promise<boolean> {
    const answer = await this.write(
      "DELETE",
      `collection/${encodeURIComponent(id)}`,
    );
    return answer !== undefined;
  }

  /**
   * The signed address a bookmark's permanent copy is kept at, or
   * `undefined` where Raindrop has no copy to give. The address is for the
   * storage host: it is fetched without the token.
   */
  async copyLink(id: string): Promise<string | undefined> {
    const path = `raindrop/${encodeURIComponent(id)}/cache`;
    const body = await this.request(path, { json: "1" }, true);
    if (body === undefined) return undefined;
    const link = (body as { link?: unknown }).link;
    if (typeof link !== "string" || link === "") {
      throw new RaindropFailed(undefined, path, "a link");
    }
    return link;
  }

  /**
   * An uploaded file's bytes, from Raindrop with the token. The caller reads
   * the body. A redirect is handed back as a link, for the caller to follow
   * without the token.
   */
  async file(id: string): Promise<FileAnswer> {
    const path = `raindrop/${encodeURIComponent(id)}/file`;
    const url = new URL(path, this.base);
    const response = await this.send(url, "*/*", false);
    if (response.status === 404) {
      await response.body?.cancel();
      return undefined;
    }
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location !== null) {
      await response.body?.cancel();
      return { link: new URL(location, url).href };
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new RaindropFailed(response.status, path);
    }
    return { bytes: response };
  }

  async user(): Promise<RaindropUser> {
    const body = (await this.request("user")) as { user?: unknown };
    const user = body.user;
    if (!isObject(user) || typeof user["_id"] !== "number") {
      throw new Error("Raindrop answered /user without the account's id");
    }
    return user as unknown as RaindropUser;
  }

  async stats(): Promise<RaindropStats> {
    const body = (await this.request("user/stats")) as {
      items?: { _id?: number; count?: number }[];
      meta?: { changedBookmarksDate?: string };
    };
    if (!Array.isArray(body.items)) {
      throw new RaindropFailed(undefined, "user/stats", "its counts");
    }
    const items = body.items;
    const count = (id: number): number => {
      const found = items.find((item) => item._id === id)?.count;
      return typeof found === "number" ? found : 0;
    };
    return {
      all: count(everything),
      trash: count(trash),
      changed: body.meta?.changedBookmarksDate ?? null,
    };
  }

  /** The top-level collections, then every collection, top-level ones
   *  included: each listing alone has been seen to leave some out. */
  async collections(): Promise<RaindropCollection[]> {
    const roots = itemsOf(await this.request("collections"), "collections");
    const all = itemsOf(
      await this.request("collections/childrens"),
      "collections/childrens",
    );
    const byId = new Map<number, RaindropCollection>();
    for (const one of [...roots, ...all]) {
      if (typeof one["_id"] === "number") {
        byId.set(one["_id"], one as unknown as RaindropCollection);
      }
    }
    return [...byId.values()];
  }

  /** One collection, or `undefined` where Raindrop says it has none. */
  async collection(id: string): Promise<RaindropCollection | undefined> {
    const path = `collection/${encodeURIComponent(id)}`;
    const body = await this.request(path, {}, true);
    return body === undefined
      ? undefined
      : (found(body, path) as unknown as RaindropCollection);
  }

  /** One page of the bookmarks in `space`, oldest first, or with `-lastUpdate`
   *  the one changed last first. */
  async page(
    space: number,
    page: number,
    order: "created" | "-lastUpdate" = "created",
  ): Promise<RaindropBookmark[]> {
    const path = `raindrops/${String(space)}`;
    const items = itemsOf(
      await this.request(path, {
        sort: order,
        perpage: String(pageSize),
        page: String(page),
      }),
      path,
    );
    return items
      .filter((item) => typeof item["_id"] === "number")
      .map((item) => item as unknown as RaindropBookmark);
  }

  /** One bookmark, or `undefined` where Raindrop says it has none. */
  async bookmark(id: string): Promise<RaindropBookmark | undefined> {
    const path = `raindrop/${encodeURIComponent(id)}`;
    const body = await this.request(path, {}, true);
    return body === undefined
      ? undefined
      : (found(body, path) as unknown as RaindropBookmark);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `item` an answer holds, which Raindrop shapes as the bookmark or
 *  collection asked about. */
function itemOf(
  body: Record<string, unknown> | undefined,
  path: string,
): Record<string, unknown> {
  const item = body?.["item"];
  if (!isObject(item) || item["_id"] === undefined) {
    throw new RaindropFailed(200, path, "the answer named no item");
  }
  return item;
}

/** The `item` a read answered, which only a 404 may leave out: an answer
 *  without one is a fault, never proof that the thing is gone. */
function found(body: unknown, path: string): Record<string, unknown> {
  const item = isObject(body) ? body["item"] : undefined;
  if (!isObject(item) || typeof item["_id"] !== "number") {
    throw new RaindropFailed(undefined, path, "the item it was asked for");
  }
  return item;
}

/** The `items` of a listing; an answer without the list is a fault, never
 *  an empty page. */
function itemsOf(body: unknown, path: string): Record<string, unknown>[] {
  const items = isObject(body) ? body["items"] : undefined;
  if (!Array.isArray(items)) {
    throw new RaindropFailed(undefined, path, "a list");
  }
  return items.filter(isObject);
}

/** The one answer that proves Raindrop has not got a bookmark or collection:
 *  a 404 whose body is `{"result":false,"status":404}`. */
function notFound(status: number, body: unknown): boolean {
  return (
    status === 404 &&
    isObject(body) &&
    body["result"] === false &&
    (body["status"] === undefined || body["status"] === 404)
  );
}
