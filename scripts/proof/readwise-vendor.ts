import type { AddressInfo } from "node:net";
import { createResettingServer } from "./resetting-server.js";
export interface ReaderFixtureDocument {
  id: string;
  category: string;
  parent_id?: string;
  title?: string;
  content?: string;
  notes?: string;
  location?: string;
  tags?: Record<string, { name: string }>;
  html_content?: string;
  created_at?: string;
  updated_at?: string;
  url?: string;
  source_url?: string;
  image_url?: string;
  author?: string;
  reading_progress?: number;
}
export interface FixtureTag {
  id?: number;
  name: string;
}
export interface ReaderFixtureHighlight {
  id: number;
  external_id?: string | null;
  text: string;
  note?: string;
  color?: string;
  url?: string | null;
  location?: number | null;
  location_type?: string;
  highlighted_at?: string;
  created_at?: string;
  updated_at?: string;
  tags?: FixtureTag[];
  is_favorite?: boolean;
  is_deleted?: boolean;
}
export interface ReaderFixtureSource {
  user_book_id: number;
  source: string;
  external_id?: string | null;
  title: string;
  author?: string | null;
  source_url?: string | null;
  category?: string;
  summary?: string | null;
  document_note?: string;
  cover_image_url?: string;
  book_tags?: FixtureTag[];
  is_deleted?: boolean;
  updated_at?: string;
  highlights: ReaderFixtureHighlight[];
}
const failures = {
  down: 503,
  unauthorized: 401,
  forbidden: 403,
  missing: 404,
};
export type Fault = "lost" | "throttled" | "garbled" | keyof typeof failures;
interface Answer {
  status: number;
  body?: unknown;
}
const tagRecord = (tags: unknown): Pick<ReaderFixtureDocument, "tags"> =>
  Array.isArray(tags)
    ? {
        tags: Object.fromEntries(
          tags.map((tag) => [String(tag), { name: String(tag) }]),
        ),
      }
    : {};
const plain = (text: string): string =>
  text
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
export async function readwiseVendor({
  incremental = false,
  token = "reader-fixture-token",
  pageSize = Infinity,
} = {}) {
  const documents = new Map<string, ReaderFixtureDocument>();
  const { answer: booksApi, ...books } = booksVendor();
  const sources: ReaderFixtureSource[] = [];
  const writes: {
    method: string;
    path: string;
    body: Record<string, unknown>;
  }[] = [];
  const requests: string[] = [];
  const faults: { how: Fault; on: RegExp; after: number }[] = [];
  let denied: RegExp | undefined;
  let readerReaches = true;
  const hooks: { landed?: (line: string) => Promise<void> } = {};
  let nextId = 9_000;
  // What Reader first gave Highlights for one of its passages, which any later change in Reader puts back.
  const passages = new Map<string, string>();
  const original = new Map<number, Pick<ReaderFixtureSource, "title">>();
  const mint = (): number => (nextId += 1);
  // Each highlight as its app first sent it, and the ID it was last sent under.
  const sent: {
    source: ReaderFixtureSource;
    first: ReaderFixtureHighlight;
    last: number;
  }[] = [];
  const everSent = new Set<number>();
  const apps = () =>
    sources.filter(({ source }) => source !== "marfa" && source !== "reader");
  const noteSent = (): void => {
    for (const source of apps())
      for (const one of source.highlights) {
        if (everSent.has(one.id)) continue;
        everSent.add(one.id);
        const first = structuredClone(one);
        Object.assign(first, firsts.get(one.id));
        for (const field of [
          "note",
          "tags",
          "is_favorite",
          "is_deleted",
        ] as const)
          Reflect.deleteProperty(first, field);
        sent.push({ source, first, last: one.id });
      }
  };
  // What a highlight held before any PATCH.
  const firsts = new Map<
    number,
    Pick<ReaderFixtureHighlight, "text" | "color">
  >();
  const live = (id: number) => {
    for (const source of sources)
      for (const highlight of source.highlights)
        if (highlight.id === id && highlight.is_deleted !== true)
          return { source, highlight };
    return undefined;
  };
  const tagged = (tags: FixtureTag[], name: string): Answer => {
    if (name.length > 127)
      return { status: 400, body: { name: ["no more than 127 characters"] } };
    if (tags.some((tag) => tag.name === name))
      return {
        status: 400,
        body: { name: "Tag with this name already exists" },
      };
    const tag = { id: mint(), name };
    tags.push(tag);
    return { status: 201, body: tag };
  };
  const numbered = (tags: FixtureTag[] | undefined) =>
    (tags ?? []).map((tag) => Object.assign(tag, { id: tag.id ?? mint() }));
  const untag = (tags: FixtureTag[], id: number): Answer => {
    const at = tags.findIndex((tag) => tag.id === id);
    if (at < 0) return { status: 404, body: { detail: "Not found." } };
    tags.splice(at, 1);
    return { status: 204 };
  };
  const toHighlights = (id: string): void => {
    if (!readerReaches) return;
    const document = documents.get(id);
    for (const source of sources) {
      const held = source.highlights.filter((one) => one.external_id === id);
      for (const one of held) if (!passages.has(id)) passages.set(id, one.text);
      if (document === undefined) {
        for (const one of held) one.is_deleted = true;
        continue;
      }
      if (
        document.category !== "highlight" ||
        source.source !== "reader" ||
        source.external_id !== document.parent_id
      )
        continue;
      const values = {
        text: passages.get(id) ?? document.content ?? "",
        note: document.notes ?? "",
        tags: Object.keys(document.tags ?? {}).map((name) => ({
          id: mint(),
          name,
        })),
      };
      const current = held.find((one) => one.is_deleted !== true);
      if (current !== undefined) Object.assign(current, values);
      else
        source.highlights.push({
          id: mint(),
          external_id: id,
          ...values,
          ...(document.created_at !== undefined && {
            created_at: document.created_at,
          }),
        });
    }
  };
  const highlightsApi = (
    method: string,
    path: string,
    body: Record<string, unknown>,
  ): Answer | undefined => {
    const missing = { status: 404, body: { detail: "Not found." } };
    if (path === "/v2/highlights/" && method === "GET")
      return {
        status: 200,
        body: {
          count: sources.flatMap((source) =>
            source.highlights.filter((one) => one.is_deleted !== true),
          ).length,
          next: null,
          results: [],
        },
      };
    if (path === "/v2/highlights/" && method === "POST") {
      const given = (body["highlights"] as Record<string, unknown>[])[0] ?? {};
      const value = (name: string) =>
        typeof given[name] === "string" ? given[name] : null;
      const text = (value("text") ?? "").trim();
      if (text === "" || text.length > 8_191)
        return { status: 400, body: [{ text: ["refused"] }] };
      let source = sources.find(
        (one) =>
          one.is_deleted !== true &&
          (original.get(one.user_book_id)?.title ?? one.title) ===
            value("title") &&
          (one.author ?? null) === value("author") &&
          (one.source_url ?? null) === value("source_url") &&
          one.source === value("source_type"),
      );
      if (source === undefined) {
        source = {
          user_book_id: mint(),
          source: value("source_type") ?? "api",
          title: value("title") ?? "Quotes",
          author: value("author"),
          source_url: value("source_url"),
          highlights: [],
        };
        sources.push(source);
      }
      source.category = value("category") ?? "books";
      if (source.source === "reader") {
        source.external_id = null;
        source.summary = null;
      }
      const note = value("note");
      const same = source.highlights.find(
        (one) => one.is_deleted !== true && one.text === text,
      );
      if (same !== undefined && note !== null) same.note = note;
      const made: ReaderFixtureHighlight | undefined =
        same === undefined
          ? {
              id: mint(),
              text,
              note: note ?? "",
              created_at: new Date().toISOString(),
            }
          : undefined;
      if (made !== undefined) {
        for (const name of ["location", "location_type", "highlighted_at"])
          if (given[name] !== undefined)
            Object.assign(made, { [name]: given[name] });
        source.highlights.push(made);
      }
      return {
        status: 200,
        body: [
          {
            id: source.user_book_id,
            title: source.title,
            modified_highlights: made === undefined ? [] : [made.id],
          },
        ],
      };
    }
    const match =
      /^\/v2\/(highlights|books)\/(\d+)\/(?:tags(?:\/(?:(\d+)\/)?)?)?$/.exec(
        path,
      );
    if (match === null) return undefined;
    const [, of, rawId, tagId] = match;
    const id = Number(rawId);
    const onTags = path.includes("/tags");
    if (of === "books") {
      const source = sources.find(
        (one) => one.user_book_id === id && one.is_deleted !== true,
      );
      if (source === undefined) return missing;
      if (onTags) {
        const tags = (source.book_tags ??= []);
        if (method === "GET") return { status: 200, body: numbered(tags) };
        if (method === "POST") {
          const answer = tagged(tags, String(body["name"]));
          return answer.status === 400 && String(body["name"]).length <= 127
            ? {
                status: 400,
                body: {
                  non_field_errors: [
                    "The fields user_book, name must make a unique set.",
                  ],
                },
              }
            : answer;
        }
        return untag(tags, Number(tagId));
      }
      if (method !== "PATCH") return undefined;
      const first = original.get(id) ?? {
        title: source.title,
        ...(source.author !== undefined && { author: source.author }),
      };
      original.set(id, first);
      for (const [key, name] of [
        ["title_override", "title"],
        ["author_override", "author"],
      ] as const)
        if (body[key] !== undefined)
          Object.assign(source, {
            [name]:
              body[key] === ""
                ? (Reflect.get(first, name) as unknown)
                : body[key],
          });
      const { category } = body;
      if (typeof category === "string") {
        if (!["books", "articles", "tweets", "podcasts"].includes(category))
          return { status: 400, body: { category_override: ["not valid"] } };
        source.category = category;
      }
      return {
        status: 200,
        body: {
          id,
          title: source.title,
          author: source.author ?? null,
          category: source.category ?? "books",
        },
      };
    }
    const found = live(id);
    if (found === undefined) return missing;
    const { source, highlight } = found;
    if (onTags) {
      const tags = (highlight.tags ??= []);
      if (method === "GET")
        return {
          status: 200,
          body: { count: tags.length, next: null, results: numbered(tags) },
        };
      return method === "POST"
        ? tagged(tags, String(body["name"]))
        : untag(tags, Number(tagId));
    }
    if (method === "DELETE") {
      highlight.is_deleted = true;
      return { status: 204 };
    }
    if (method === "PATCH") {
      const { text, note, color, url } = body;
      if (!firsts.has(id))
        firsts.set(id, {
          text: highlight.text,
          ...(highlight.color !== undefined && { color: highlight.color }),
        });
      if (typeof text === "string") {
        if (text.length > 8_191)
          return { status: 400, body: { text: ["refused"] } };
        if (typeof highlight.external_id === "string")
          passages.set(
            highlight.external_id,
            passages.get(highlight.external_id) ?? highlight.text,
          );
        highlight.text = text.trim();
      }
      if (typeof note === "string")
        highlight.note = note.slice(0, 8_191).trim();
      if (typeof url === "string") highlight.url = url;
      if (typeof color === "string") {
        highlight.color = color;
        if (color !== "" && color !== "yellow")
          tagged((highlight.tags ??= []), color);
      }
    }
    return {
      status: 200,
      body: {
        id,
        book_id: source.user_book_id,
        text: highlight.text,
        note: highlight.note ?? "",
        color: highlight.color ?? "",
        url: highlight.url ?? null,
        location: highlight.location ?? null,
        location_type: highlight.location_type ?? "order",
        ...(highlight.updated_at !== undefined && {
          updated: highlight.updated_at,
        }),
      },
    };
  };
  const readerApi = (
    method: string,
    path: string,
    body: Record<string, unknown>,
  ): Answer | undefined => {
    const id = /^\/v3\/(?:update|delete)\/([^/]+)\/?$/.exec(path)?.[1];
    if (id !== undefined) {
      const document = documents.get(id);
      if (document === undefined) return undefined;
      if (method === "DELETE") {
        documents.delete(id);
        toHighlights(id);
        return { status: 204 };
      }
      if (
        document.category === "highlight" &&
        Object.keys(body).some((key) => !["notes", "tags"].includes(key))
      )
        return { status: 400, body: { detail: "refused" } };
      Object.assign(document, body, tagRecord(body["tags"]));
      toHighlights(id);
      return { status: 200, body: { id } };
    }
    if (path !== "/v3/save/") return undefined;
    const parent = documents.get(String(body["parent_id"]));
    if (body["parent_id"] !== undefined) {
      const content =
        typeof body["content"] === "string" ? body["content"] : "";
      const same = [...documents.values()].find(
        (one) => one.parent_id === parent?.id && one.content === content,
      );
      if (same !== undefined) {
        if (typeof body["notes"] === "string") same.notes = body["notes"];
        toHighlights(same.id);
        return { status: 200, body: { id: same.id } };
      }
      if (
        parent === undefined ||
        content === "" ||
        !plain(parent.html_content ?? "").includes(content)
      )
        return { status: 400, body: { detail: "passage not found" } };
      const made: ReaderFixtureDocument = {
        id: `made-${String(mint())}`,
        category: "highlight",
        parent_id: parent.id,
        content,
        created_at: new Date().toISOString(),
        ...(typeof body["notes"] === "string" && { notes: body["notes"] }),
        ...tagRecord(body["tags"]),
      };
      documents.set(made.id, made);
      toHighlights(made.id);
      return { status: 201, body: { id: made.id } };
    }
    const held = [...documents.values()].find(
      (one) => one.source_url === body["url"] && one.parent_id === undefined,
    );
    if (held !== undefined) return { status: 200, body: { id: held.id } };
    documents.set("created", {
      ...body,
      id: "created",
      category: "article",
      ...(typeof body["url"] === "string" && { source_url: body["url"] }),
    });
    return { status: 201, body: { id: "created" } };
  };
  const server = createResettingServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://fixture.invalid");
      requests.push(`${request.method ?? ""} ${url.pathname}${url.search}`);
      if (
        request.headers.authorization?.startsWith(`Token ${token}`) !== true
      ) {
        response.writeHead(401).end();
        return;
      }
      response.setHeader("Content-Type", "application/json");
      const line = `${request.method ?? ""} ${url.pathname}`;
      if (denied?.test(line) === true) {
        response.writeHead(403).end();
        return;
      }
      const at = faults.findIndex(
        (one) => one.on.test(line) && (one.after -= 1) < 0,
      );
      const fault = at < 0 ? undefined : faults.splice(at, 1)[0]?.how;
      if (fault === "throttled") {
        response.writeHead(429, { "Retry-After": "60" }).end();
        return;
      }
      if (fault === "garbled") {
        response.end("{}}");
        return;
      }
      if (fault !== undefined && fault !== "lost") {
        response.writeHead(failures[fault]).end();
        return;
      }
      if (fault === "lost" && request.method === "GET") {
        request.socket.destroy();
        return;
      }
      const after = incremental ? url.searchParams.get("updatedAfter") : null;
      const changed = (one: { updated_at?: string }) =>
        after === null ||
        one.updated_at === undefined ||
        one.updated_at > after;
      if (request.method === "GET" && url.pathname === "/v2/export/") {
        const start = Number(url.searchParams.get("pageCursor") ?? 0);
        let at = 0;
        const results = sources
          .filter(
            (source) =>
              changed(source) &&
              (!url.searchParams.has("ids") ||
                String(source.user_book_id) === url.searchParams.get("ids")),
          )
          .flatMap((source) => {
            const from = at;
            const highlights = source.highlights
              .filter(changed)
              .filter(() => (at += 1) > start && at <= start + pageSize);
            if (at === from) at += 1;
            return highlights.length > 0 ||
              (source.highlights.length === 0 &&
                from >= start &&
                from < start + pageSize)
              ? [{ ...source, highlights }]
              : [];
          });
        response.end(
          JSON.stringify({
            count: results.length,
            nextPageCursor: at > start + pageSize ? start + pageSize : null,
            results,
          }),
        );
        return;
      }
      if (request.method === "GET" && url.pathname === "/v3/list/") {
        const id = url.searchParams.get("id");
        const category = url.searchParams.get("category");
        const results = [...documents.values()]
          .filter(
            (document) =>
              changed(document) &&
              (id === null || document.id === id) &&
              (category === null || document.category === category),
          )
          .map((document) => {
            const value = { ...document };
            if (url.searchParams.get("withHtmlContent") !== "true")
              delete value.html_content;
            return value;
          });
        // A page counts what is left to list, itself included.
        const start = Number(url.searchParams.get("pageCursor") ?? 0);
        const left = results.length - start;
        response.end(
          JSON.stringify({
            count: left,
            nextPageCursor: left > 100 ? String(start + 100) : null,
            results: results.slice(start, start + 100),
          }),
        );
        return;
      }
      let body: Record<string, unknown> = {};
      if (request.method !== "GET") {
        let text = "";
        for await (const chunk of request) text += String(chunk);
        body = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
        writes.push({ method: request.method ?? "", path: url.pathname, body });
      }
      const answer =
        booksApi(
          request.method ?? "",
          new URL(request.url ?? "/", base),
          body,
        ) ??
        highlightsApi(request.method ?? "", url.pathname, body) ??
        readerApi(request.method ?? "", url.pathname, body);
      if (answer !== undefined) {
        if (request.method !== "GET") await hooks.landed?.(line);
        if (fault === "lost") {
          request.socket.destroy();
          return;
        }
        response
          .writeHead(answer.status)
          .end(
            answer.body === undefined ? undefined : JSON.stringify(answer.body),
          );
        return;
      }
      response
        .writeHead(404)
        .end(JSON.stringify({ error: "fixture route absent" }));
    })().catch(() => {
      response.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    documents,
    sources,
    /** Readwise Books, where `readwise_books_api_url` is `<base>/books/api/v1/`. */
    books,
    writes,
    requests,
    /** `landed` runs once a write has landed, before its answer is sent. */
    hooks,
    base,
    /** The next write lands and its answer is lost. */
    uncertain: () => {
      faults.push({ how: "lost", on: /^(?:POST|PATCH|DELETE) /, after: 0 });
    },
    /** The next request that matches, once `after` have passed, fails as named; only a lost one lands. */
    fail: (how: Fault, on: RegExp, after = 0) => {
      faults.push({ how, on, after });
    },
    /**
     * Each app makes every highlight it ever sent again, under a new ID, in
     * its first words and color and with no note or tags. The `retitled` go to
     * a new source of another title.
     */
    sendAgain: (
      retitled: (index: number) => boolean = () => false,
    ): number[] => {
      noteSent();
      const now = new Date().toISOString();
      const renamed = new Map<ReaderFixtureSource, ReaderFixtureSource>();
      return sent.map((one, index) => {
        let into = one.source;
        if (retitled(index)) {
          into = renamed.get(one.source) ?? {
            ...one.source,
            user_book_id: mint(),
            title: `${one.source.title} (updated)`,
            highlights: [],
          };
          if (!renamed.has(one.source)) sources.push(into);
          renamed.set(one.source, into);
        }
        into.updated_at = now;
        one.last = mint();
        everSent.add(one.last);
        into.highlights.push({
          ...one.first,
          id: one.last,
          created_at: now,
          updated_at: now,
        });
        return one.last;
      });
    },
    /** Each app deletes every highlight but the one it last sent, or that one too. A deletion leaves `updated_at` as it was. */
    deleteSent: (last = false): void => {
      noteSent();
      const kept = new Set(last ? [] : sent.map((one) => one.last));
      for (const source of apps())
        for (const one of source.highlights)
          if (!kept.has(one.id)) one.is_deleted = true;
    },
    /** Every request that matches is refused with 403 until it is called again. */
    deny: (on: RegExp | undefined) => {
      denied = on;
    },
    /** Holds back what Reader passes on to Highlights, then passes it on. */
    readerReaches: (reaches: boolean) => {
      readerReaches = reaches;
      if (reaches) for (const id of documents.keys()) toHighlights(id);
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    },
  };
}
interface FixtureBook {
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
  product: Record<string, unknown> | null;
  created: string;
  updated: string;
}
interface FixtureList {
  id: string;
  name: string;
  description: string;
  created: string;
  updated: string;
}
interface FixtureSession {
  id: number;
  book_id: number;
  updated: string;
  is_deleted?: boolean;
  deleted_at?: string | null;
  [column: string]: unknown;
}
const booksRoot = "/books/api/v1/";
const shelves = [
  "interested",
  "want_to_read",
  "currently_reading",
  "paused",
  "finished",
  "did_not_finish",
];
const now = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
const noSuch: Answer = {
  status: 404,
  body: { error: { code: "not_found", message: "Not found." } },
};
const refusal = (field: string, message: string) => ({
  code: "validation_error",
  message: "The request was not valid.",
  details: [{ location: "body", field, code: "invalid", message }],
});
const same = (a: unknown, b: unknown) =>
  typeof a === "string" &&
  typeof b === "string" &&
  a.trim().toLowerCase() === b.trim().toLowerCase();

/** Readwise Books as its API was seen to behave, refusals included. */
function booksVendor() {
  const books: FixtureBook[] = [];
  const lists: FixtureList[] = [];
  const sessions: FixtureSession[] = [];
  /** Shelves a person turns on in the app. */
  const turnedOn = new Set<string>();
  const paging = { size: 1_000 };
  let nextId = 70_000;
  const mint = () => (nextId += 1);

  const book = (values: Partial<FixtureBook> = {}): FixtureBook => {
    const id = values.id ?? mint();
    const made: FixtureBook = {
      id,
      title: `Book ${String(id)}`,
      author: "An Author",
      status: "want_to_read",
      is_private: false,
      creation_origin: "kindle",
      progress: null,
      started_reading_at: null,
      finished_reading_at: null,
      status_changed_at: "2026-11-01T09:00:00Z",
      rating: null,
      review: null,
      note: null,
      manual_total_pages: null,
      manual_total_seconds: null,
      list_ids: [],
      product: null,
      created: "2026-11-01T09:00:00Z",
      updated: "2026-11-01T09:00:00Z",
      ...values,
    };
    books.push(made);
    return made;
  };
  const list = (name: string, description = ""): FixtureList => {
    const made = {
      id: `list${String(mint())}`,
      name,
      description,
      created: now(),
      updated: now(),
    };
    lists.push(made);
    return made;
  };
  const session = (values: Partial<FixtureSession>): FixtureSession => {
    const made: FixtureSession = {
      id: mint(),
      book_id: 0,
      started_at: "2026-11-02T20:00:00Z",
      ended_at: "2026-11-02T20:30:00Z",
      paused_seconds: 0,
      total_time_seconds: 1_800,
      total_xp: 10,
      total_highlights: 0,
      format: "ebook",
      percent_at_start: 0.1,
      percent_at_end: 0.2,
      timezone: "Europe/London",
      local_date: "2026-11-02",
      origin: "bookwise",
      device: { vendor: "Maker", model: "Reader One", type: "ereader" },
      caption: null,
      published_at: null,
      updated: "2026-11-02T20:30:00Z",
      is_deleted: false,
      deleted_at: null,
      ...values,
    };
    sessions.push(made);
    return made;
  };

  /** What each book was made by, which answers for it whatever Readwise then fills in. */
  const askedBy = new Map<number, string>();
  /** Gives a book the edition Readwise matched, as it does minutes after making it. */
  const fillIn = (
    one: FixtureBook,
    product: Record<string, unknown>,
    said: Pick<Partial<FixtureBook>, "title" | "author"> = {},
  ): void => {
    Object.assign(one, said, {
      product: { id: `product${String(mint())}`, ...product },
      updated: now(),
    });
  };

  const shelve = (one: FixtureBook, status: string): void => {
    if (one.status === status) return;
    one.status = status;
    one.status_changed_at = one.updated = now();
  };
  const wrong = (
    one: FixtureBook,
    fields: Record<string, unknown>,
  ): [field: string, message: string] | undefined => {
    const { status, rating, review } = fields;
    if (
      status !== undefined &&
      !(typeof status === "string" && shelves.includes(status))
    )
      return ["status", "Choose a shelf."];
    if (
      (status === "paused" || status === "interested") &&
      !turnedOn.has(status)
    )
      return [
        "status",
        `Turn on the ${status} shelf in the app's Settings first.`,
      ];
    if (
      typeof rating === "number" &&
      (rating < 0.25 || rating > 5 || rating % 0.25)
    )
      return ["rating", "Use 0.25 to 5 in steps of 0.25."];
    if (review === "") return ["review", "Use null to clear the review."];
    for (const field of ["manual_total_pages", "manual_total_seconds"])
      if (fields[field] === null) return [field, "It can't be cleared."];
    const { started_reading_at: from, finished_reading_at: to }: FixtureBook = {
      ...one,
      ...fields,
    };
    return from !== null && to !== null && to < from
      ? ["finished_reading_at", "It can't be before the start."]
      : undefined;
  };
  const items = (body: Record<string, unknown>) =>
    body["items"] as Record<string, unknown>[];
  const page = (url: URL, rows: unknown[]): Answer => {
    const start = Number(url.searchParams.get("cursor") ?? 0);
    const end = start + paging.size;
    const next = new URL(url);
    next.searchParams.set("cursor", String(end));
    return {
      status: 200,
      body: {
        results: rows.slice(start, end),
        next: end < rows.length ? next.href : null,
      },
    };
  };
  const each = (rows: Record<string, unknown>[]): Answer => ({
    status: 200,
    body: { results: rows },
  });

  const onBooks = (
    method: string,
    url: URL,
    body: Record<string, unknown>,
  ): Answer | undefined => {
    const ids = url.searchParams.get("ids")?.split(",").map(Number);
    if (method === "GET")
      return page(
        url,
        books.filter(({ id }) => ids?.includes(id) ?? true),
      );
    if (method === "DELETE")
      return each(
        (ids ?? []).map((id) => {
          const found = books.find((one) => one.id === id);
          if (found === undefined)
            return {
              id,
              status: "error",
              error: { code: "not_found", message: "Not found." },
            };
          shelve(found, "deleted");
          return { id, status: "deleted", error: null };
        }),
      );
    if (method === "PATCH")
      return each(
        items(body).map(({ id, ...fields }, at) => {
          const found = books.find((one) => one.id === id);
          if (found === undefined)
            return {
              id,
              status: "error",
              error: { code: "not_found", message: "Not found." },
            };
          const fault = wrong(found, fields);
          if (fault !== undefined)
            return {
              id,
              status: "error",
              error: refusal(`items.${String(at)}.${fault[0]}`, fault[1]),
            };
          const { status, ...rest } = fields;
          Object.assign(found, rest);
          if (typeof status === "string") shelve(found, status);
          return { id, status: "updated", error: null };
        }),
      );
    if (method === "POST")
      return each(
        items(body).map(({ product }) => {
          const { isbn, asin, title, author } = product as Record<
            string,
            string
          >;
          const identity = JSON.stringify([isbn, asin, title, author]);
          const found = books.find(
            (one) =>
              askedBy.get(one.id) === identity ||
              (isbn !== undefined || asin !== undefined
                ? (isbn !== undefined && one.product?.["isbn"] === isbn) ||
                  (asin !== undefined && one.product?.["asin"] === asin)
                : same(one.title, title) && same(one.author, author)),
          );
          if (found !== undefined) {
            if (["deleted", "unsorted"].includes(found.status))
              shelve(found, "want_to_read");
            return { status: "existing", book_id: found.id, error: null };
          }
          const at = now();
          const made = book({
            title: title ?? null,
            author: author ?? null,
            creation_origin: "api",
            status_changed_at: at,
            created: at,
            updated: at,
          });
          askedBy.set(made.id, identity);
          return { status: "created", book_id: made.id, error: null };
        }),
      );
    return undefined;
  };

  const onLists = (
    method: string,
    path: string,
    url: URL,
    body: Record<string, unknown>,
  ): Answer | undefined => {
    const [, id, members] = path.split("/");
    if (id === undefined) {
      if (method === "GET")
        return { status: 200, body: { results: lists, next: null } };
      const name = String(body["name"]).trim();
      return name === "" || name.length > 60
        ? { status: 400, body: { error: refusal("name", "1 to 60.") } }
        : {
            status: 201,
            body: list(name, body["description"] as string | undefined),
          };
    }
    const found = lists.find((one) => one.id === id);
    if (found === undefined) return noSuch;
    if (members !== undefined) {
      const joins = method === "POST";
      const asked = joins
        ? (body["ids"] as number[])
        : (url.searchParams.get("ids") ?? "").split(",").map(Number);
      return each(
        asked.map((one) => {
          const member = books.find((row) => row.id === one);
          if (member === undefined || (joins && member.status === "deleted"))
            return {
              id: one,
              status: "error",
              error: { code: "not_found", message: "Not found." },
            };
          member.list_ids = [
            ...member.list_ids.filter((held) => held !== id),
            ...(joins ? [id] : []),
          ];
          return { id: one, status: joins ? "added" : "removed", error: null };
        }),
      );
    }
    if (method === "DELETE") {
      lists.splice(lists.indexOf(found), 1);
      for (const one of books)
        one.list_ids = one.list_ids.filter((held) => held !== id);
      return { status: 204 };
    }
    if (typeof body["name"] === "string") found.name = body["name"].trim();
    if (typeof body["description"] === "string")
      found.description = body["description"];
    found.updated = now();
    return { status: 200, body: found };
  };

  const answer = (
    method: string,
    url: URL,
    body: Record<string, unknown>,
  ): Answer | undefined => {
    if (!url.pathname.startsWith(booksRoot)) return undefined;
    const path = url.pathname.slice(booksRoot.length);
    if (path === "books") return onBooks(method, url, body);
    if (path === "lists" || path.startsWith("lists/"))
      return onLists(method, path, url, body);
    if (path !== "sessions") return undefined;
    const after = url.searchParams.get("updated_after");
    return page(
      url,
      sessions.filter(
        ({ updated, deleted_at: deleted }) =>
          after === null || updated > after || (deleted ?? "") > after,
      ),
    );
  };
  return {
    answer,
    books,
    lists,
    sessions,
    book,
    list,
    session,
    fillIn,
    shelve,
    turnedOn,
    paging,
  };
}
