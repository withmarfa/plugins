import { Client } from "./export-client.js";
import { ReadFailed } from "./http.js";
import {
  journaled,
  sendWrite,
  unreadable,
  WriteRefused,
  type Method,
  type WriteVendor,
  type Written,
} from "./write-http.js";

export interface NewHighlight {
  text: string;
  title?: string;
  author?: string;
  source_url?: string;
  source_type: string;
  category?: string;
  location?: number;
  location_type?: string;
  highlighted_at?: string;
}
export interface HighlightDetail {
  id: number;
  book_id: number;
  text: string;
  note: string;
  color: string;
  url: string | null;
  location?: number;
  location_type?: string;
  // When Readwise last changed it, which the export calls `updated_at` (readwise.io/api_deva, read 2026-12-29).
  updated?: string;
}
/** A source as Readwise shows it, the original title or author where none is set over it. */
export interface SourceDetail {
  title: string | undefined;
  author: string | undefined;
  category: string | undefined;
}
export interface NamedTag {
  id: number;
  name: string;
}
export interface TagChange {
  readonly added: readonly string[];
  readonly removed: readonly string[];
}
export type Tagged = "highlights" | "books";

const highlightPages = 1000;

// The export and these requests share one budget, as Readwise counts them for one token.
export class HighlightsClient extends Client {
  private readonly vendor: WriteVendor;
  constructor(base: string, token: string, signal: AbortSignal) {
    super(base, token, signal);
    this.vendor = { name: "Readwise", token, signal, reach: this.reach };
  }

  /** `made` is the new highlight, or undefined where the source already held one with this text. */
  async create(
    highlight: NewHighlight,
  ): Promise<{ sourceId: number; made: number | undefined }> {
    const { body } = await journaled(
      "Readwise",
      this.write("POST", "highlights/", { highlights: [highlight] }),
    );
    const source: unknown = Array.isArray(body) ? body[0] : undefined;
    if (!record(source) || !positive(source["id"]))
      throw unreadable("Readwise");
    const made: unknown = source["modified_highlights"];
    if (!Array.isArray(made) || made.length > 1 || !made.every(positive))
      throw unreadable("Readwise");
    return { sourceId: source["id"], made: made[0] };
  }

  async highlight(id: number): Promise<HighlightDetail | undefined> {
    return this.get(
      new URL(path("highlights", id), this.base),
      (value) => (value === undefined ? undefined : detail(value, id)),
      { allowMissing: true },
    );
  }

  async update(
    id: number,
    changes: Readonly<Record<string, string>>,
  ): Promise<HighlightDetail> {
    const { body } = await this.write("PATCH", path("highlights", id), changes);
    try {
      return detail(body, id);
    } catch {
      throw unreadable("Readwise");
    }
  }

  async remove(id: number): Promise<void> {
    await this.write("DELETE", path("highlights", id));
  }

  async updateSource(
    id: number,
    changes: Readonly<Record<string, string>>,
  ): Promise<SourceDetail> {
    const { body } = await this.write("PATCH", path("books", id), changes);
    if (!record(body) || body["id"] !== id) throw unreadable("Readwise");
    const value = (name: string): string | undefined =>
      typeof body[name] === "string" && body[name] !== ""
        ? body[name]
        : undefined;
    return {
      title: value("title"),
      author: value("author"),
      category: value("category"),
    };
  }

  async count(): Promise<number> {
    const url = new URL("highlights/", this.base);
    url.searchParams.set("page_size", "1");
    return this.get(url, (value) => {
      if (!record(value) || !Number.isSafeInteger(value["count"]))
        throw new Error("Readwise returned an invalid highlight count");
      return value["count"] as number;
    });
  }

  async tags(of: Tagged, id: number): Promise<NamedTag[]> {
    const tags: NamedTag[] = [];
    for (let page = 1; page <= highlightPages; page++) {
      const url = new URL(`${path(of, id)}tags`, this.base);
      url.searchParams.set("page", String(page));
      const last = await this.get(url, (value) => {
        // A source's tags come as one bare list, a highlight's in pages.
        const listed: unknown = record(value) ? value["results"] : value;
        if (!Array.isArray(listed) || !listed.every(namedTag))
          throw new Error("Readwise returned an invalid tag list");
        tags.push(...listed);
        return !record(value) || value["next"] == null;
      });
      if (last) return tags;
    }
    throw new ReadFailed("Readwise returned an endless tag list");
  }

  async addTag(of: Tagged, id: number, name: string): Promise<void> {
    try {
      await this.write("POST", `${path(of, id)}tags/`, { name });
    } catch (error) {
      if (error instanceof WriteRefused && alreadyTagged(error)) return;
      throw error;
    }
  }

  async removeTag(of: Tagged, id: number, tag: number): Promise<void> {
    await this.write("DELETE", `${path(of, id)}tags/${String(tag)}/`);
  }

  async retag(
    of: Tagged,
    id: number,
    { added, removed }: TagChange,
  ): Promise<string[]> {
    const held = await this.tags(of, id);
    const wanted = new Set(added.map((name) => name.trim()));
    const unwanted = new Set(removed.map((name) => name.trim()));
    const going = held.filter(
      ({ name }) => unwanted.has(name) && !wanted.has(name),
    );
    for (const tag of going) await this.removeTag(of, id, tag.id);
    const missing = [...wanted].filter(
      (name) => !held.some((tag) => tag.name === name),
    );
    for (const name of missing) await this.addTag(of, id, name);
    const now =
      going.length + missing.length > 0 ? await this.tags(of, id) : held;
    return now.map(({ name }) => name);
  }

  private write(
    method: Method,
    where: string,
    body?: unknown,
  ): Promise<Written> {
    return sendWrite(
      this.vendor,
      "export",
      method,
      new URL(where, this.base),
      body,
    );
  }
}

function path(of: Tagged, id: number): string {
  return `${of}/${String(id)}/`;
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function positive(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}
function namedTag(value: unknown): value is NamedTag {
  return (
    record(value) && positive(value["id"]) && typeof value["name"] === "string"
  );
}
// Readwise words the two refusals differently: one for a highlight, one for a source.
function alreadyTagged({ status, answer }: WriteRefused): boolean {
  return (
    status === 400 && /already exists|unique set/i.test(JSON.stringify(answer))
  );
}
function detail(value: unknown, id: number): HighlightDetail {
  if (
    !record(value) ||
    value["id"] !== id ||
    !positive(value["book_id"]) ||
    typeof value["text"] !== "string" ||
    ["note", "color", "url"].some(
      (name) => value[name] != null && typeof value[name] !== "string",
    )
  )
    throw new Error("Readwise returned an invalid highlight detail");
  return {
    id,
    book_id: value["book_id"],
    text: value["text"],
    note: (value["note"] as string | null | undefined) ?? "",
    color: (value["color"] as string | null | undefined) ?? "",
    url: (value["url"] as string | null | undefined) ?? null,
    ...(typeof value["location"] === "number" &&
      typeof value["location_type"] === "string" && {
        location: value["location"],
        location_type: value["location_type"],
      }),
    ...(typeof value["updated"] === "string" && { updated: value["updated"] }),
  };
}
