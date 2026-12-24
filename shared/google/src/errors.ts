import { Refused, Unreachable } from "@withmarfa/connector";
import type { Settings } from "./endpoints.js";

/**
 * - `sign-in`: the owner has not signed in to Google yet.
 * - `reconnect`: Google no longer accepts the grant (`invalid_grant`).
 * - `client`: Google does not accept the OAuth client (`invalid_client` or
 *   `unauthorized_client`), or Marfa cannot read the client's settings.
 * - `account`: the grant belongs to another Google account than the rows.
 * - `passing`: a rate limit, a server error or no answer; it can pass.
 * - `quota`: the usage limit, which lasts until Google resets it.
 * - `access`: Google turns away every request of the connector: a token refused
 *   again after one refresh, a missing permission, or an account, project or API
 *   that is blocked or turned off.
 * - `refused`: Google will not take the request as it stands.
 */
export type GoogleErrorKind =
  | "sign-in"
  | "reconnect"
  | "client"
  | "account"
  | "passing"
  | "quota"
  | "access"
  | "refused";

export interface Condition {
  readonly key: string;
  readonly message: string;
}

export interface GoogleErrorDetail {
  readonly status?: number | undefined;
  readonly reason?: string | undefined;
  readonly retryAt?: string | undefined;
  readonly condition?: Condition | undefined;
  readonly cause?: unknown;
}

/** The message never holds a token or an `Authorization` header. */
export class GoogleError extends Error {
  override name = "GoogleError";
  readonly status: number | undefined;
  readonly reason: string | undefined;
  readonly retryAt: string | undefined;
  readonly condition: Condition | undefined;

  constructor(
    message: string,
    readonly kind: GoogleErrorKind,
    detail: GoogleErrorDetail = {},
  ) {
    super(
      message,
      detail.cause === undefined ? undefined : { cause: detail.cause },
    );
    this.status = detail.status;
    this.reason = detail.reason;
    this.retryAt = detail.retryAt;
    this.condition = detail.condition;
  }
}

// A longer wait than this is not believed.
const longestWaitMs = 24 * 60 * 60 * 1000;

/**
 * `Retry-After` as an ISO time, or `undefined` when missing, past or not a
 * time.
 */
export function retryAfter(
  header: string | null,
  now: number,
): string | undefined {
  if (header === null) return undefined;
  const text = header.trim();
  const at = /^\d+$/.test(text) ? now + Number(text) * 1000 : Date.parse(text);
  if (!Number.isFinite(at) || at <= now) return undefined;
  return new Date(Math.min(at, now + longestWaitMs)).toISOString();
}

export function brief(text: string, limit = 200): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= limit ? one : `${one.slice(0, limit - 1)}…`;
}

// Google names the reasons of a 403 in two lists, read 2026-12-24:
// developers.google.com/webmaster-tools/v1/errors and google/api/error_reason.proto.
const kindsOf403 = new Map<string, GoogleErrorKind>([
  ["rateLimitExceeded", "passing"],
  ["userRateLimitExceeded", "passing"],
  ["concurrentLimitExceeded", "passing"],
  ["servingLimitExceeded", "passing"],
  ["RATE_LIMIT_EXCEEDED", "passing"],
  ["quotaExceeded", "quota"],
  ["dailyLimitExceeded", "quota"],
  ["RESOURCE_QUOTA_EXCEEDED", "quota"],
  ["accessNotConfigured", "access"],
  ["accountDeleted", "access"],
  ["accountDisabled", "access"],
  ["accountUnverified", "access"],
  ["insufficientPermissions", "access"],
  ["ACCESS_TOKEN_SCOPE_INSUFFICIENT", "access"],
  ["ACCOUNT_STATE_INVALID", "access"],
  ["CONSUMER_INVALID", "access"],
  ["CONSUMER_SUSPENDED", "access"],
  ["SERVICE_DISABLED", "access"],
  ["USER_BLOCKED_BY_ADMIN", "access"],
]);
// The People API answers 429 to more text than one contact or value may hold,
// and answers it again however long it is left (live check 2026-12-17).
const sizeSubjects = new Set(["DATA_TOO_LARGE", "QUOTA_EXCEEDED"]);

interface Said {
  readonly message: string | undefined;
  readonly reason: string | undefined;
  readonly tooMuch: string | undefined;
}

function member(from: unknown, key: string): unknown {
  return typeof from === "object" && from !== null
    ? Reflect.get(from, key)
    : undefined;
}

function each(from: unknown, key: string): unknown[] {
  const list = member(from, key);
  return Array.isArray(list) ? (list as unknown[]) : [];
}

// `errors` can hold a general reason, and `details` the exact one (live checks 2026-12-24).
// Google's error body: `{error:{code,message,errors:[{reason}],details:[{reason,violations:[{subject}]}]}}`.
function said(body: unknown): Said {
  const error = member(body, "error");
  const message = member(error, "message");
  const details = each(error, "details");
  const reasons = [...each(error, "errors"), ...details]
    .map((one) => member(one, "reason"))
    .filter((one) => typeof one === "string");
  return {
    message: typeof message === "string" ? brief(message) : undefined,
    reason: reasons.find((one) => kindsOf403.has(one)) ?? reasons[0],
    tooMuch: reasons.includes("RATE_LIMIT_EXCEEDED")
      ? undefined
      : details
          .flatMap((one) => each(one, "violations"))
          .map((one) => member(one, "subject"))
          .filter((one) => typeof one === "string")
          .find((one) => sizeSubjects.has(one)),
  };
}

function kindOf(
  status: number,
  reason: string | undefined,
  tooMuch: string | undefined,
): GoogleErrorKind {
  if (status === 401) return "access";
  if (status === 429) return tooMuch === undefined ? "passing" : "refused";
  if (status === 403) return kindsOf403.get(reason ?? "") ?? "refused";
  return status >= 500 ? "passing" : "refused";
}

export function classify(
  { plugin, now }: Pick<Settings, "plugin" | "now">,
  status: number,
  body: unknown,
  retryHeader: string | null,
): GoogleError {
  const { message, tooMuch, reason: given } = said(body);
  const reason = status === 429 ? (tooMuch ?? given) : given;
  const kind = kindOf(status, reason, tooMuch);
  const answered = `Google answered ${String(status)}${reason === undefined ? "" : ` ${reason}`}${message === undefined ? "" : `: ${message}`}`;
  return new GoogleError(
    status === 401
      ? `Google doesn't accept this connector's sign-in, so nothing is read or changed until it does. If you removed its access, sign in again with \`marfa plugins sign-in ${plugin}\`. ${answered}`
      : answered,
    kind,
    {
      status,
      reason,
      retryAt: kind === "passing" ? retryAfter(retryHeader, now()) : undefined,
    },
  );
}

/** Whether an error is Google's own answer that it did nothing with a request. */
export const didNothing = (error: unknown): error is GoogleError =>
  error instanceof GoogleError &&
  error.status !== undefined &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408;

/**
 * What `onChange` throws for a Google error: `Unreachable` for one that can
 * pass, waits on the usage limit or turns away every request, `Refused` for one
 * that sending again will not change. Any other error, and one that ends the
 * sign-in, returns `undefined`, so the connector lets it fail the run.
 */
export function toChangeError(
  error: unknown,
): Unreachable | Refused | undefined {
  if (!(error instanceof GoogleError)) return undefined;
  switch (error.kind) {
    case "passing":
    case "quota":
      return new Unreachable(
        error.message,
        error.retryAt === undefined ? undefined : { retryAt: error.retryAt },
      );
    case "access":
      return new Unreachable(error.message, { scope: "google:access" });
    case "refused":
      return new Refused(error.message);
    default:
      return undefined;
  }
}

// Google counts its rate limits by the minute, and doesn't always say how long
// to wait (People API, live check 2026-12-17).
const rateWaitMs = 60_000;

/**
 * Awaits the answer to a request kept in the outbound journal. Where Google
 * answers that it did nothing with it for now, throws an `Unreachable` that says
 * so to the journal; rethrows any other error.
 */
export async function journaled<T>(
  answer: Promise<T>,
  now: () => number,
): Promise<T> {
  try {
    return await answer;
  } catch (error) {
    if (!didNothing(error)) throw error;
    const waits = toChangeError(error);
    if (!(waits instanceof Unreachable)) throw error;
    // The kit takes this evidence only with a deadline, and pauses every change
    // until then, so what has no wait of its own gets one long past.
    const until = error.kind === "passing" ? now() + rateWaitMs : 0;
    throw new Unreachable(waits.message, {
      ...(waits.scope !== undefined && { scope: waits.scope }),
      retryAt: waits.retryAt ?? new Date(until).toISOString(),
      requestNotApplied: true,
    });
  }
}
