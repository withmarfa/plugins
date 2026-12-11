import { createHash } from "node:crypto";
import { Malformed, noteOf, type Note } from "./library.js";

export interface Answer {
  readonly id: string | undefined;
  readonly made: string | undefined;
  readonly restored: string | undefined;
  readonly deleted: boolean;
  readonly note: Note | null;
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function answerOf(value: unknown): Answer {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Malformed("a write");
  const body = value as Readonly<Record<string, unknown>>;
  return {
    id: textOf(body["id"]),
    made: textOf(body["made"]),
    restored: textOf(body["restored"]),
    deleted: body["deleted"] === true,
    note:
      body["note"] === undefined || body["note"] === null
        ? null
        : noteOf(body["note"]),
  };
}

// A UUID made from its parts, so the same write sent again carries the same `request`.
export function uuidFor(...parts: readonly string[]): string {
  const digest = createHash("sha1").update(parts.join("\u0000")).digest("hex");
  const variant = ((parseInt(digest[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  const hex = `${digest.slice(0, 12)}5${digest.slice(13, 16)}${variant}${digest.slice(17, 32)}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A short hash of a body, as the connector remembers it between runs. */
export function bodyHash(body: string | null): string {
  return createHash("sha256")
    .update(body ?? "\u0000")
    .digest("base64url")
    .slice(0, 22);
}
