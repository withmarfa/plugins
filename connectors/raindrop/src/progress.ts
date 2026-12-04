import type { ThumbnailRefusals } from "@withmarfa/connector/thumbnails";
import { everything, trash } from "./client.js";

/** What `/user/stats` said when a read started, and when that was. */
export interface Read {
  at: string;
  all: number;
  trash: number;
  changed: string | null;
}

/** A sweep under way: where it got to, how many bookmarks it listed, and
 *  the held bookmarks it passed without listing. */
export interface Sweep {
  started: Read;
  space: number;
  page: number;
  /** Which pass of this sweep it is: one during which anything changed is
   *  read again. */
  pass: number;
  /** How many bookmarks this pass listed outside Trash and in it. */
  listed: [number, number];
  /** The `created` time, in milliseconds, of the last bookmark of the last
   *  page read in `space`. */
  cursor?: number;
  /** The held bookmarks saved before `cursor` that this pass has not listed,
   *  packed as `pack` packs them, each asked about once the pass adds up. */
  candidates: string;
  /** Set where more were passed than `candidates` keeps. */
  more?: true;
}

/** A bookmark's copy or file waiting to be fetched, and when to try again
 *  where a try failed. */
export interface Retry {
  n: number;
  due: string;
}

/** The ids of the bookmarks whose copy, and whose file, is still to be
 *  fetched, each packed as `pack` packs them, and the tries that failed, by
 *  the copy's or file's key. `more` is set where more waited than were kept,
 *  so the next sweep finds the rest. */
export interface FilesState {
  copies: string;
  uploads: string;
  retries: Record<string, Retry>;
  more?: true;
}

export interface Progress {
  account?: string;
  /** The last read that finished, a sweep or a read of what changed. */
  read?: Read;
  /** When the last finished sweep started. */
  swept?: string;
  sweep?: Sweep;
  /** The fields the kit wrote when the last sweep finished: one that has
   *  changed since, with a kind turned on, is read in full again. */
  mark?: string;
  files?: FilesState;
  /** The covers that gave no thumbnail, by bookmark. */
  thumbs?: ThumbnailRefusals;
  /** The bookmark whose cover had the last turn, which the next run's turns
   *  start after. */
  thumbsCursor?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isTime = (value: unknown): value is string =>
  typeof value === "string" && !Number.isNaN(Date.parse(value));

function isRead(value: unknown): value is Read {
  if (!isObject(value)) return false;
  return (
    isTime(value["at"]) &&
    typeof value["all"] === "number" &&
    typeof value["trash"] === "number" &&
    (value["changed"] === null || typeof value["changed"] === "string")
  );
}

function isSweep(value: unknown): value is Sweep {
  if (!isObject(value)) return false;
  const listed = value["listed"];
  return (
    isRead(value["started"]) &&
    (value["space"] === everything || value["space"] === trash) &&
    Number.isInteger(value["page"]) &&
    Number.isInteger(value["pass"]) &&
    Array.isArray(listed) &&
    listed.length === 2 &&
    listed.every((count) => Number.isInteger(count)) &&
    (value["cursor"] === undefined || Number.isFinite(value["cursor"])) &&
    typeof value["candidates"] === "string" &&
    (value["more"] === undefined || value["more"] === true)
  );
}

function filesOf(value: unknown): FilesState | undefined {
  if (
    !isObject(value) ||
    typeof value["copies"] !== "string" ||
    typeof value["uploads"] !== "string"
  ) {
    return undefined;
  }
  const retries: Record<string, Retry> = {};
  const given = value["retries"];
  if (isObject(given)) {
    for (const [id, retry] of Object.entries(given)) {
      if (
        isObject(retry) &&
        Number.isInteger(retry["n"]) &&
        isTime(retry["due"])
      ) {
        retries[id] = { n: retry["n"] as number, due: retry["due"] };
      }
    }
  }
  return {
    copies: value["copies"],
    uploads: value["uploads"],
    retries,
    ...(value["more"] === true && { more: true }),
  };
}

function thumbsOf(value: unknown): ThumbnailRefusals | undefined {
  if (!isObject(value)) return undefined;
  const kept: ThumbnailRefusals = {};
  for (const [id, one] of Object.entries(value)) {
    if (isObject(one) && typeof one["key"] === "string") {
      kept[id] = {
        key: one["key"],
        ...(isTime(one["until"]) && { until: one["until"] }),
        ...(isTime(one["at"]) && { at: one["at"] }),
      };
    }
  }
  return kept;
}

/** The progress without the named fields. */
export function without(
  progress: Progress,
  ...fields: (keyof Progress)[]
): Progress {
  return Object.fromEntries(
    Object.entries(progress).filter(
      ([name]) => !fields.some((field) => field === name),
    ),
  );
}

/** What the state holds, with anything it cannot read left out, so a read
 *  begins again rather than trusting it. */
export function progressOf(value: unknown): Progress {
  if (!isObject(value)) return {};
  const files = filesOf(value["files"]);
  const thumbs = thumbsOf(value["thumbs"]);
  return {
    ...(typeof value["account"] === "string" && { account: value["account"] }),
    ...(isRead(value["read"]) && { read: value["read"] }),
    ...(isTime(value["swept"]) && { swept: value["swept"] }),
    ...(isSweep(value["sweep"]) && { sweep: value["sweep"] }),
    ...(typeof value["mark"] === "string" && { mark: value["mark"] }),
    ...(files !== undefined && { files }),
    ...(thumbs !== undefined && { thumbs }),
    ...(typeof value["thumbsCursor"] === "string" && {
      thumbsCursor: value["thumbsCursor"],
    }),
  };
}
