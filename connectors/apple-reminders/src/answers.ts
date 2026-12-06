import { createHash } from "node:crypto";
import {
  listOf,
  Malformed,
  reminderOf,
  type List,
  type Reminder,
} from "./library.js";

export interface NotApplied {
  readonly part: string;
  readonly code: string;
  readonly message: string;
}

/** A write's answer, read as the protocol's "Reminders writes" gives it. */
export interface Answer {
  readonly id: string | undefined;
  readonly made: string | undefined;
  readonly restored: string | undefined;
  readonly deleted: boolean;
  readonly reminder: Reminder | null;
  readonly list: List | null;
  readonly notApplied: readonly NotApplied[];
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function answerOf(value: unknown): Answer {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Malformed("a write");
  const body = value as Readonly<Record<string, unknown>>;
  const notApplied = body["notApplied"];
  if (notApplied !== undefined && !Array.isArray(notApplied))
    throw new Malformed("a write");
  return {
    id: textOf(body["id"]),
    made: textOf(body["made"]),
    restored: textOf(body["restored"]),
    deleted: body["deleted"] === true,
    reminder:
      body["reminder"] === undefined || body["reminder"] === null
        ? null
        : reminderOf(body["reminder"]),
    list:
      body["list"] === undefined || body["list"] === null
        ? null
        : listOf(body["list"]),
    notApplied: ((notApplied ?? []) as unknown[]).map((one) => {
      const part =
        typeof one === "object" && one !== null
          ? (one as Readonly<Record<string, unknown>>)
          : {};
      return {
        part: textOf(part["part"]) ?? "a part",
        code: textOf(part["code"]) ?? "not_changed",
        message: textOf(part["message"]) ?? "Reminders didn't keep it.",
      };
    }),
  };
}

/** A UUID made from its parts, so the same write sent again carries the same `request`. */
export function uuidFor(...parts: readonly string[]): string {
  const digest = createHash("sha1").update(parts.join("\u0000")).digest("hex");
  const variant = ((parseInt(digest[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  const hex = `${digest.slice(0, 12)}5${digest.slice(13, 16)}${variant}${digest.slice(17, 32)}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
