import type { ThumbnailRefusals } from "@withmarfa/connector/thumbnails";
import { everything, trash } from "./client.js";

export interface Read {
  at: string;
  all: number;
  trash: number;
  changed: string | null;
}

export interface Sweep {
  started: Read;
  space: number;
  page: number;
  pass: number;
  listed: [number, number];
  cursor?: number;
  candidates: string;
  more?: true;
}

export interface Retry {
  n: number;
  due: string;
}

export interface FilesState {
  copies: string;
  uploads: string;
  retries: Record<string, Retry>;
  more?: true;
}

export interface Progress {
  account?: string;
  read?: Read;
  // From when the next read is to read again, though `read` is later.
  left?: string;
  swept?: string;
  sweep?: Sweep;
  mark?: string;
  files?: FilesState;
  thumbs?: ThumbnailRefusals;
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

export function progressOf(value: unknown): Progress {
  if (!isObject(value)) return {};
  const files = filesOf(value["files"]);
  const thumbs = thumbsOf(value["thumbs"]);
  return {
    ...(typeof value["account"] === "string" && { account: value["account"] }),
    ...(isRead(value["read"]) && { read: value["read"] }),
    ...(isTime(value["left"]) && { left: value["left"] }),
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
