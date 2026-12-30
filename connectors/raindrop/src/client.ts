import { SettingsRefused, Unreachable } from "@withmarfa/connector";
import {
  BodyTooLarge,
  guardedFetch,
  providerAddress,
  SandboxRefused,
  type ProviderAddress,
} from "@withmarfa/connector/fetch";
import type { Pacer } from "@withmarfa/connector/pacer";
import { apiOrigin } from "./settings.js";

// Raindrop's own collection ids: 0 all but Trash, -1 Unsorted, -99 Trash.
export const everything = 0;
export const unsorted = -1;
export const trash = -99;

// Raindrop lists at most 50 bookmarks a page.
export const pageSize = 50;

const timeoutMs = 30_000;

export interface RaindropUser {
  _id: number;
  fullName?: string;
  // Permanent copies need a Pro account.
  pro?: boolean;
  groups?: { title?: string; collections?: number[] }[];
}

export interface RaindropStats {
  all: number;
  trash: number;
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
  parent?: { $id?: number | null } | null;
  access?: { level?: number; draggable?: boolean };
  collaborators?: unknown;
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

export class RaindropFailed extends Error {
  constructor(
    readonly status: number | undefined,
    path: string,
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

// Without `durable` a 429 or a 401 throws `Unreachable` with `requestNotApplied`, for a write kept in the outbound journal.
export interface WriteOptions {
  readonly durable?: boolean;
}

export function endpoint(value: string): ProviderAddress {
  const address = providerAddress(value, "raindrop_api_url", apiOrigin);
  if (!address.url.pathname.endsWith("/")) address.url.pathname += "/";
  return address;
}

export interface ClientOptions {
  readonly base: string;
  readonly token: string;
  readonly signal: AbortSignal;
  readonly pacer: Pacer;
  readonly waitUntil: (retryAt: string) => Promise<void>;
}

export type FileAnswer =
  { readonly bytes: Response } | { readonly link: string } | undefined;

export class RaindropClient {
  private readonly address: ProviderAddress;
  private readonly base: string;
  private refused: SettingsRefused | undefined;

  constructor(private readonly options: ClientOptions) {
    this.address = endpoint(options.base);
    this.base = this.address.url.href;
  }

  // A 401, or a 403 on the account, is the token refused, which stops the run; a 403 on anything else is that one thing refused.
  // Without `file` the time limits the whole answer, body included; with it, only the wait for the answer's headers, for a body that is a file of at most `file.maxBytes`.
  private async send(
    url: URL,
    accept: string,
    file?: { maxBytes: number },
    write?: { method: string; body?: unknown; durable: boolean },
  ): Promise<Response> {
    if (this.refused !== undefined) throw this.refused;
    const { signal, token } = this.options;
    const response = await this.options.pacer.run(
      async () => {
        signal.throwIfAborted();
        try {
          return await guardedFetch(url, {
            ...this.address.reach,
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
            signal,
            ...(file === undefined
              ? { timeoutMs }
              : {
                  firstByteMs: timeoutMs,
                  timeoutMs: Infinity,
                  maxBytes: file.maxBytes,
                }),
          });
        } catch (error) {
          if (
            signal.aborted ||
            error instanceof BodyTooLarge ||
            error instanceof SandboxRefused
          )
            throw error;
          throw new RaindropFailed(undefined, url.pathname);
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
      const refused = new SettingsRefused(
        `Raindrop refused raindrop_token with ${String(response.status)}`,
      );
      this.refused = refused;
      // The journal is told first that the write made nothing, which takes a
      // deadline, here one long past; the next request stops the run.
      if (write?.durable === false)
        throw new Unreachable(refused.message, {
          retryAt: new Date(0).toISOString(),
          requestNotApplied: true,
        });
      throw refused;
    }
    return response;
  }

  async request(
    path: string,
    query: Readonly<Record<string, string>> = {},
    missing = false,
  ): Promise<unknown> {
    const url = new URL(path, this.base);
    for (const [name, value] of Object.entries(query)) {
      url.searchParams.set(name, value);
    }
    const response = await this.send(url, "application/json");
    return this.answered(response, path, missing);
  }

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

  async write(
    method: "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    options: WriteOptions = {},
  ): Promise<Record<string, unknown> | undefined> {
    const url = new URL(path, this.base);
    const response = await this.send(url, "application/json", undefined, {
      method,
      body,
      durable: options.durable ?? true,
    });
    return this.answered(response, path, true);
  }

  async createBookmark(
    body: Record<string, unknown>,
    options: WriteOptions = {},
  ): Promise<RaindropBookmark> {
    return itemOf(
      await this.write("POST", "raindrop", body, options),
      "raindrop",
    ) as unknown as RaindropBookmark;
  }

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

  // Moves a bookmark to Trash, or deletes one already there for good.
  async deleteBookmark(id: string): Promise<boolean> {
    const answer = await this.write(
      "DELETE",
      `raindrop/${encodeURIComponent(id)}`,
    );
    return answer !== undefined;
  }

  // Nested collections' bookmarks are left out.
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

  async exists(urls: readonly string[]): Promise<number[]> {
    const path = "import/url/exists";
    const url = new URL(path, this.base);
    const response = await this.send(url, "application/json", undefined, {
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

  async createCollection(
    body: Record<string, unknown>,
    options: WriteOptions = {},
  ): Promise<RaindropCollection> {
    return itemOf(
      await this.write("POST", "collection", body, options),
      "collection",
    ) as unknown as RaindropCollection;
  }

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

  // Deletes the collections nested in it too.
  async deleteCollection(id: string): Promise<boolean> {
    const answer = await this.write(
      "DELETE",
      `collection/${encodeURIComponent(id)}`,
    );
    return answer !== undefined;
  }

  // The storage host's address is fetched without the token.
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

  // A redirect is handed back as a link, for the caller to follow without the token. A file over `maxBytes` throws the kit's `BodyTooLarge`.
  async file(id: string, maxBytes: number): Promise<FileAnswer> {
    const path = `raindrop/${encodeURIComponent(id)}/file`;
    const url = new URL(path, this.base);
    const response = await this.send(url, "*/*", { maxBytes });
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

  // Each listing alone has been seen to leave some out.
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

  async collection(id: string): Promise<RaindropCollection | undefined> {
    const path = `collection/${encodeURIComponent(id)}`;
    const body = await this.request(path, {}, true);
    return body === undefined
      ? undefined
      : (found(body, path) as unknown as RaindropCollection);
  }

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

// An answer without an item is a fault, never proof the thing is gone.
function found(body: unknown, path: string): Record<string, unknown> {
  const item = isObject(body) ? body["item"] : undefined;
  if (!isObject(item) || typeof item["_id"] !== "number") {
    throw new RaindropFailed(undefined, path, "the item it was asked for");
  }
  return item;
}

function itemsOf(body: unknown, path: string): Record<string, unknown>[] {
  const items = isObject(body) ? body["items"] : undefined;
  if (!Array.isArray(items)) {
    throw new RaindropFailed(undefined, path, "a list");
  }
  return items.filter(isObject);
}

// The one answer that proves Raindrop has not got it: a 404 whose body is `{"result":false,"status":404}`.
function notFound(status: number, body: unknown): boolean {
  return (
    status === 404 &&
    isObject(body) &&
    body["result"] === false &&
    (body["status"] === undefined || body["status"] === 404)
  );
}
