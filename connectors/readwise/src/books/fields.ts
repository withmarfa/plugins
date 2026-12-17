import { Refused, type Item } from "@withmarfa/connector";
import type { BookFields } from "./client.js";
import { booksTime, ratingPair, shelfFor, shelfPair } from "./mapping.js";

type Row = Readonly<Record<string, unknown>>;

/** What a change asks of Books, and why for each field of it that Books would not take. */
export interface Asked {
  fields: BookFields;
  refused: Map<string, string>;
}

const given = (row: Row, field: string): string | number | undefined => {
  const value = row[field];
  return typeof value === "number" ||
    (typeof value === "string" && value !== "")
    ? value
    : undefined;
};

function shelfAsked(
  row: Row,
  changed: ReadonlySet<string>,
  present: string | undefined,
): string | undefined {
  if (changed.has("shelf")) {
    const shelf = given(row, "shelf");
    if (shelf === undefined)
      throw new Refused("a book in Readwise Books is always on a shelf");
    if (shelf === "unsorted")
      throw new Refused("Readwise can't put a book back to unsorted");
    return String(shelf);
  }
  if (!changed.has("progress")) return undefined;
  const progress = given(row, "progress");
  if (progress === undefined)
    throw new Refused(
      "a book in Readwise Books is always on a shelf, so set `shelf` instead",
    );
  return shelfFor(String(progress), present);
}

function ratingAsked(
  row: Row,
  changed: ReadonlySet<string>,
): number | null | undefined {
  if (changed.has("readwise_rating")) {
    const exact = given(row, "readwise_rating");
    if (exact === undefined) return null;
    const rating = Number(exact);
    if (!(rating >= 0.25 && rating <= 5 && Number.isInteger(rating * 4)))
      throw new Refused("a rating goes from 0.25 to 5 in steps of 0.25");
    return rating;
  }
  if (!changed.has("rating")) return undefined;
  const whole = given(row, "rating");
  if (whole === undefined) return null;
  const exact = given(row, "readwise_rating");
  // A rating of 4.5 shows as 5, so a 5 asks for nothing new.
  return typeof exact === "number" && ratingPair(exact).rating === whole
    ? undefined
    : Number(whole);
}

/** Of two dates out of order the one changed is refused, and the finish where both were. */
function dateAsked(
  row: Row,
  field: "started_reading_at" | "finished_reading_at",
  changed: ReadonlySet<string>,
): string | null {
  const at = (name: string) => {
    const value = given(row, name);
    return value === undefined ? null : booksTime(String(value));
  };
  const started = at("started_reading_at");
  const finished = at("finished_reading_at");
  const starts = field === "started_reading_at";
  if (
    started !== null &&
    finished !== null &&
    finished < started &&
    !(starts && changed.has("finished_reading_at"))
  )
    throw new Refused("a book can't be finished before it was started");
  return starts ? started : finished;
}

const reviewLimit = 10_000;

function reviewAsked(row: Row): string | null {
  const review = String(given(row, "review") ?? "").trim();
  if (review.length > reviewLimit)
    throw new Refused("a review takes at most 10,000 characters");
  return review || null;
}

function totalAsked(row: Row, field: string, most: number): number {
  const total = given(row, field);
  if (total === undefined) throw new Refused("Readwise can't clear it");
  if (!Number.isInteger(total) || Number(total) < 1 || Number(total) > most)
    throw new Refused(
      `it takes a whole number from 1 to ${most.toLocaleString("en-US")}`,
    );
  return Number(total);
}

/** The Marfa field an answer about one of Books' own names, where the two differ. */
const marfaField: Readonly<Record<string, string>> = {
  status: "shelf",
  rating: "readwise_rating",
};
const plainer: Readonly<Record<string, string>> = {
  shelf: "progress",
  readwise_rating: "rating",
};
export function marfaFieldOf(
  field: string,
  changed: ReadonlySet<string>,
): string {
  const name = marfaField[field] ?? field;
  const other = plainer[name];
  return other !== undefined && !changed.has(name) ? other : name;
}

/** `present` is the shelf the book is on, where the row does not say. */
export function asked(
  { properties: row }: Item,
  changed: ReadonlySet<string>,
  present?: string,
): Asked {
  const shelf = given(row, "shelf") ?? present;
  const ask: { [Field in keyof BookFields]-?: () => BookFields[Field] } = {
    status: () =>
      shelfAsked(row, changed, shelf === undefined ? shelf : String(shelf)),
    started_reading_at: () => dateAsked(row, "started_reading_at", changed),
    finished_reading_at: () => dateAsked(row, "finished_reading_at", changed),
    rating: () => ratingAsked(row, changed),
    review: () => reviewAsked(row),
    manual_total_pages: () => totalAsked(row, "manual_total_pages", 5_000),
    manual_total_seconds: () =>
      totalAsked(row, "manual_total_seconds", 360_000),
  };
  const result: Asked = { fields: {}, refused: new Map() };
  for (const [field, value] of Object.entries(ask)) {
    if (!(field in marfaField) && !changed.has(field)) continue;
    try {
      const wanted = value();
      if (wanted !== undefined)
        Object.assign(result.fields, { [field]: wanted });
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      result.refused.set(marfaFieldOf(field, changed), error.message);
    }
  }
  return result;
}

/** The row as Books holds it once `fields` are sent: each pair says both its fields, and what was cleared says so. */
export function held(
  { properties: row }: Item,
  changed: ReadonlySet<string>,
  fields: BookFields,
): Record<string, unknown> {
  const pairs: Record<string, unknown> = {
    ...(fields.status !== undefined && shelfPair(fields.status)),
    ...(fields.rating !== undefined && ratingPair(fields.rating)),
  };
  const properties: Record<string, unknown> = { ...row };
  for (const field of [...Object.keys(pairs), ...changed])
    // Where both of a pair were edited, one loses: the answer says it as edited, so the next read finds Books' own value new and writes it.
    properties[field] =
      (changed.has(field) ? row[field] : pairs[field]) ?? null;
  return properties;
}
