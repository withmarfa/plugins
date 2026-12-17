/** Readwise Books as its API was seen to behave, refusals included. */
export interface FixtureBook {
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
export interface FixtureList {
  id: string;
  name: string;
  description: string;
  created: string;
  updated: string;
}
export interface FixtureSession {
  id: number;
  book_id: number;
  updated: string;
  is_deleted?: boolean;
  deleted_at?: string | null;
  [column: string]: unknown;
}
interface Answer {
  status: number;
  body?: unknown;
}

const root = "/books/api/v1/";
const shelves = [
  "interested",
  "want_to_read",
  "currently_reading",
  "paused",
  "finished",
  "did_not_finish",
];
const now = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
const missing: Answer = {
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

export function booksVendor() {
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
    if (status !== undefined && !shelves.includes(String(status)))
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
    const { started_reading_at: from, finished_reading_at: to } = {
      ...one,
      ...fields,
    } as FixtureBook;
    return from !== null && to !== null && to < from
      ? ["finished_reading_at", "It can't be before the start."]
      : undefined;
  };
  const items = (body: Record<string, unknown>) =>
    body["items"] as Record<string, unknown>[];
  const page = <T>(url: URL, rows: T[]): Answer => {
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
          const found = books.find((one) =>
            isbn !== undefined || asin !== undefined
              ? (isbn !== undefined && one.product?.["isbn"] === isbn) ||
                (asin !== undefined && one.product?.["asin"] === asin)
              : same(one.title, title) && same(one.author, author),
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
            product: {
              id: `product${String(mint())}`,
              isbn: isbn ?? null,
              asin: asin ?? null,
            },
          });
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
        : { status: 201, body: list(name, String(body["description"] ?? "")) };
    }
    const found = lists.find((one) => one.id === id);
    if (found === undefined) return missing;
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
    if (!url.pathname.startsWith(root)) return undefined;
    const path = url.pathname.slice(root.length);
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
    shelve,
    turnedOn,
    paging,
  };
}
