import { Refused } from "@withmarfa/connector";
import { ReadwiseHttp, reachOf } from "../http.js";
import { pacerFor, type Budget } from "../pacing.js";
import {
  journaled,
  sendWrite,
  unreadable,
  WriteRefused,
  type Method,
  type WriteVendor,
} from "../write-http.js";

interface Product {
  id: string;
  title: string | null;
  author: string | null;
  format: string | null;
  isbn: string | null;
  asin: string | null;
  language_code: string | null;
  publishing_date: string | null;
  page_count: number | null;
  word_count: number | null;
  summary: string | null;
  cover_url: string | null;
  store_url: string | null;
}

export interface Book {
  id: number;
  title: string | null;
  author: string | null;
  status: string;
  is_private: boolean;
  creation_origin: string;
  progress: number | null;
  started_reading_at: string | null;
  finished_reading_at: string | null;
  status_changed_at: string | null;
  rating: number | null;
  review: string | null;
  note: string | null;
  manual_total_pages: number | null;
  manual_total_seconds: number | null;
  list_ids: string[];
  product: Product | null;
  created: string;
  updated: string;
}

export interface List {
  id: string;
  name: string;
  description: string | null;
  created: string | null;
  updated: string | null;
}

export interface Session {
  id: number;
  book_id: number;
  is_deleted: boolean;
  updated: string;
  deleted_at: string | null;
  device: Record<string, unknown> | null;
  [column: string]: unknown;
}

export type BookFields = Partial<
  Pick<
    Book,
    | "status"
    | "started_reading_at"
    | "finished_reading_at"
    | "rating"
    | "review"
    | "manual_total_pages"
    | "manual_total_seconds"
  >
>;

export type Identity =
  | { asin: string }
  | { isbn: string; title?: string; author?: string }
  | { title: string; author: string };

type Row = Record<string, unknown>;

function object(value: unknown, what: string): Row {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`Readwise Books returned an invalid ${what}`);
  return value as Row;
}

function check(
  row: Row,
  what: string,
  kinds: Readonly<Record<string, "string" | "number" | "boolean">>,
  nullable: boolean,
): void {
  for (const [field, kind] of Object.entries(kinds)) {
    const value = row[field];
    if (nullable && (value === null || value === undefined)) continue;
    if (typeof value !== kind)
      throw new Error(`Readwise Books returned a ${what} without its ${field}`);
  }
}

const texts = (...fields: string[]) =>
  Object.fromEntries(fields.map((field) => [field, "string" as const]));
const numbers = (...fields: string[]) =>
  Object.fromEntries(fields.map((field) => [field, "number" as const]));

function numericId(row: Row, what: string, field = "id"): void {
  const id = row[field];
  if (!Number.isSafeInteger(id) || (id as number) <= 0)
    throw new Error(`Readwise Books returned a ${what} without its ${field}`);
}

function book(value: unknown): Book {
  const row = object(value, "book");
  numericId(row, "book");
  check(row, "book", texts("status", "created", "updated"), false);
  check(
    row,
    "book",
    {
      ...texts(
        "title",
        "author",
        "creation_origin",
        "started_reading_at",
        "finished_reading_at",
        "status_changed_at",
        "review",
        "note",
      ),
      ...numbers(
        "progress",
        "rating",
        "manual_total_pages",
        "manual_total_seconds",
      ),
      is_private: "boolean",
    },
    true,
  );
  const lists = row["list_ids"];
  if (!Array.isArray(lists) || lists.some((id) => typeof id !== "string"))
    throw new Error("Readwise Books returned a book without its list_ids");
  if (row["product"] !== null && row["product"] !== undefined) {
    const product = object(row["product"], "product");
    check(product, "product", texts("id"), false);
    check(
      product,
      "product",
      {
        ...texts(
          "title",
          "author",
          "format",
          "isbn",
          "asin",
          "language_code",
          "publishing_date",
          "summary",
          "cover_url",
          "store_url",
        ),
        ...numbers("page_count", "word_count"),
      },
      true,
    );
  }
  return row as unknown as Book;
}

function list(value: unknown): List {
  const row = object(value, "list");
  check(row, "list", texts("id", "name"), false);
  check(row, "list", texts("description", "created", "updated"), true);
  return row as unknown as List;
}

function session(value: unknown): Session {
  const row = object(value, "session");
  numericId(row, "session");
  numericId(row, "session", "book_id");
  check(row, "session", texts("updated"), false);
  check(
    row,
    "session",
    { ...texts("deleted_at"), is_deleted: "boolean" },
    true,
  );
  return row as unknown as Session;
}

function results(body: unknown): Row & { results: unknown[] } {
  const row = object(body, "answer");
  if (!Array.isArray(row["results"]))
    throw new Error("Readwise Books returned an answer without its results");
  return row as Row & { results: unknown[] };
}

class Endpoint extends ReadwiseHttp {
  constructor(
    base: string,
    private readonly access: string,
    private readonly stop: AbortSignal,
    private readonly path: string,
    budget: Budget,
  ) {
    super(base, access, stop, budget);
  }

  private async page<T>(
    url: URL,
    parse: (value: unknown) => T,
  ): Promise<{ found: T[]; next: URL | undefined }> {
    await pacerFor(this.access, "books").permit({ signal: this.stop });
    return this.get(url, (body) => {
      const { results: rows, next } = results(body);
      if (next !== null && next !== undefined && typeof next !== "string")
        throw new Error("Readwise Books returned an invalid next page");
      const following = next ? new URL(next, url) : undefined;
      // The token goes with every page, so only this address is followed.
      if (
        following !== undefined &&
        (following.origin !== url.origin || following.pathname !== url.pathname)
      )
        throw new Error("Readwise Books named a next page elsewhere");
      return { found: rows.map(parse), next: following };
    });
  }

  async every<T>(
    query: Readonly<Record<string, string>>,
    parse: (value: unknown) => T,
  ): Promise<{ found: T[]; pages: number }> {
    const first = new URL(this.path, this.base);
    for (const [name, value] of Object.entries(query))
      first.searchParams.set(name, value);
    const found: T[] = [];
    const asked = new Set<string>();
    for (let url: URL | undefined = first; url !== undefined;) {
      if (asked.has(url.href))
        throw new Error("Readwise Books repeated a page");
      asked.add(url.href);
      const page: { found: T[]; next: URL | undefined } = await this.page(
        url,
        parse,
      );
      found.push(...page.found);
      url = page.next;
    }
    return { found, pages: asked.size };
  }
}

interface Fault {
  code?: unknown;
  message?: unknown;
  details?: unknown;
}

/** What Books said no to: each field by name with its reason, or the whole where it names none. */
export class BooksRefused extends Refused {
  readonly fields: ReadonlyMap<string, string>;
  readonly missing: boolean;
  constructor(fault: unknown) {
    const { code, message, details } = (fault ?? {}) as Fault;
    const said =
      typeof message === "string" && message !== ""
        ? message
        : "no reason given";
    const fields = new Map(
      (Array.isArray(details) ? details : []).flatMap((detail: unknown) => {
        const { field, message: why } = (detail ?? {}) as Row;
        const name =
          typeof field === "string" ? field.split(".").at(-1) : undefined;
        return name === undefined
          ? []
          : [[name, typeof why === "string" ? why : said] as const];
      }),
    );
    const each = [...fields].map(([name, why]) => `${name}: ${why}`).join(", ");
    super(`Readwise Books refused it: ${said}${each && ` (${each})`}`);
    this.missing = code === "not_found";
    this.fields = fields;
  }
}

// What is gone already needs no removing.
async function unlessMissing(work: Promise<unknown>): Promise<void> {
  try {
    await work;
  } catch (error) {
    if (!(error instanceof BooksRefused && error.missing)) throw error;
  }
}

const idsAtOnce = 100;

export class BooksClient {
  private readonly vendor: WriteVendor;
  constructor(
    private readonly base: string,
    token: string,
    signal: AbortSignal,
  ) {
    this.vendor = {
      name: "Readwise Books",
      token,
      signal,
      reach: reachOf(base),
    };
  }

  private endpoint(path: string, budget: Budget): Endpoint {
    return new Endpoint(
      this.base,
      this.vendor.token,
      this.vendor.signal,
      path,
      budget,
    );
  }

  /** Every book, those on the deleted shelf included, in an order that stands while it is paged. */
  library(): Promise<{ found: Book[]; pages: number }> {
    return this.endpoint("books", "books-read").every(
      { order: "created", limit: "1000" },
      book,
    );
  }

  /** A book Readwise no longer has is left out. */
  async books(ids: readonly number[]): Promise<Book[]> {
    const endpoint = this.endpoint("books", "books-read");
    const found: Book[] = [];
    for (let at = 0; at < ids.length; at += idsAtOnce) {
      const asked = ids.slice(at, at + idsAtOnce).join(",");
      found.push(
        ...(await endpoint.every({ ids: asked, limit: "1000" }, book)).found,
      );
    }
    return found;
  }

  async lists(): Promise<List[]> {
    return (await this.endpoint("lists", "lists-read").every({}, list)).found;
  }

  async sessions(updatedAfter?: string): Promise<Session[]> {
    const { found } = await this.endpoint("sessions", "sessions-read").every(
      {
        include_deleted: "true",
        order: "updated",
        limit: "1000",
        ...(updatedAfter !== undefined && { updated_after: updatedAfter }),
      },
      session,
    );
    return found;
  }

  private async send(
    budget: Budget,
    method: Method,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const { token, signal } = this.vendor;
    await pacerFor(token, "books").permit({ signal });
    try {
      const { status, body: answer } = await sendWrite(
        this.vendor,
        budget,
        method,
        new URL(path, this.base),
        body,
      );
      if (status === 404) throw new BooksRefused({ code: "not_found" });
      return answer;
    } catch (error) {
      if (!(error instanceof WriteRefused)) throw error;
      const { error: fault } = (error.answer ?? {}) as { error?: unknown };
      throw new BooksRefused(
        error.status === 404
          ? { ...(fault ?? {}), code: "not_found" }
          : (fault ?? { message: `HTTP ${String(error.status)}` }),
      );
    }
  }

  // Books answers 200 with a result for each thing asked, so one refused is in the body.
  private async sendEach(
    ...request: Parameters<BooksClient["send"]>
  ): Promise<Row[]> {
    const answer = await this.send(...request);
    try {
      return results(answer).results.map((row) => object(row, "result"));
    } catch {
      throw unreadable(this.vendor.name);
    }
  }

  private async sendOne(
    ...request: Parameters<BooksClient["send"]>
  ): Promise<Row> {
    const [row] = await this.sendEach(...request);
    if (row === undefined) throw unreadable(this.vendor.name);
    if (row["status"] === "error") throw new BooksRefused(row["error"]);
    return row;
  }

  async update(id: number, fields: BookFields): Promise<void> {
    await this.sendOne("books-update", "PATCH", "books", {
      items: [{ id, ...fields }],
    });
  }

  /** The book Readwise made, or the one it already had for this identity. */
  async create(product: Identity): Promise<number> {
    const { book_id: id } = await journaled(
      "Readwise Books",
      this.sendOne("books-create", "POST", "books", { items: [{ product }] }),
    );
    if (!Number.isSafeInteger(id)) throw unreadable(this.vendor.name);
    return id as number;
  }

  remove(id: number): Promise<void> {
    return unlessMissing(
      this.sendOne("books-delete", "DELETE", `books?ids=${String(id)}`),
    );
  }

  private async sendList(
    ...request: Parameters<BooksClient["send"]>
  ): Promise<List> {
    const answer = await this.send(...request);
    try {
      return list(answer);
    } catch {
      throw unreadable(this.vendor.name);
    }
  }

  createList(fields: { name: string; description: string }): Promise<List> {
    return journaled(
      "Readwise Books",
      this.sendList("list-create", "POST", "lists", fields),
    );
  }

  updateList(
    id: string,
    fields: { name?: string; description?: string },
  ): Promise<List> {
    return this.sendList(
      "list-update",
      "PATCH",
      `lists/${encodeURIComponent(id)}`,
      fields,
    );
  }

  removeList(id: string): Promise<void> {
    return unlessMissing(
      this.send("list-delete", "DELETE", `lists/${encodeURIComponent(id)}`),
    );
  }

  /** Puts books on a list, and answers how many Books did not take. */
  async join(id: string, books: readonly number[]): Promise<number> {
    let refused = 0;
    for (let at = 0; at < books.length; at += idsAtOnce) {
      const rows = await this.sendEach(
        "list-books",
        "POST",
        `lists/${encodeURIComponent(id)}/books`,
        { ids: books.slice(at, at + idsAtOnce) },
      );
      refused += rows.filter((row) => row["status"] === "error").length;
    }
    return refused;
  }

  leave(id: string, book: number): Promise<void> {
    return unlessMissing(
      this.sendOne(
        "list-books",
        "DELETE",
        `lists/${encodeURIComponent(id)}/books?ids=${String(book)}`,
      ),
    );
  }
}
