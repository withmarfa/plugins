import { Refused, Unreachable } from "@withmarfa/connector";

/**
 * - `sign-in`: the owner has not signed in to Google yet.
 * - `reconnect`: Google no longer accepts the grant (`invalid_grant`).
 * - `client`: Google does not accept the OAuth client (`invalid_client` or
 *   `unauthorized_client`), or Marfa cannot read the client's settings.
 * - `account`: the grant belongs to another Google account than the rows.
 * - `passing`: a rate limit, a server error or no answer; it can pass.
 * - `quota`: the usage limit, which lasts until Google resets it.
 * - `refused`: Google will not take the request as it stands.
 */
export type GoogleErrorKind =
  | "sign-in"
  | "reconnect"
  | "client"
  | "account"
  | "passing"
  | "quota"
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

const rateReasons = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);
const quotaReasons = new Set(["quotaExceeded", "dailyLimitExceeded"]);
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
    reason: reasons[0],
    tooMuch: reasons.includes("RATE_LIMIT_EXCEEDED")
      ? undefined
      : details
          .flatMap((one) => each(one, "violations"))
          .map((one) => member(one, "subject"))
          .filter((one) => typeof one === "string")
          .find((one) => sizeSubjects.has(one)),
  };
}

export function classify(
  status: number,
  body: unknown,
  retryHeader: string | null,
  now: number,
): GoogleError {
  const { message, tooMuch, reason: given } = said(body);
  const reason = status === 429 ? (tooMuch ?? given) : given;
  const kind: GoogleErrorKind =
    (status === 429 && tooMuch === undefined) ||
    status >= 500 ||
    (status === 403 && reason !== undefined && rateReasons.has(reason))
      ? "passing"
      : status === 403 && reason !== undefined && quotaReasons.has(reason)
        ? "quota"
        : "refused";
  const detail = [
    String(status),
    ...(reason === undefined ? [] : [reason]),
  ].join(" ");
  return new GoogleError(
    `Google answered ${detail}${message === undefined ? "" : `: ${message}`}`,
    kind,
    {
      status,
      reason,
      retryAt: kind === "passing" ? retryAfter(retryHeader, now) : undefined,
    },
  );
}

/**
 * What `onChange` throws for a Google error: `Unreachable` for one that can
 * pass or waits on the usage limit, `Refused` for one that sending again will
 * not change. Any other error, and one that ends the sign-in, returns
 * `undefined`, so the connector lets it fail the run.
 */
export function toChangeError(
  error: unknown,
): Unreachable | Refused | undefined {
  if (!(error instanceof GoogleError)) return undefined;
  if (error.kind === "passing" || error.kind === "quota") {
    return new Unreachable(
      error.message,
      error.retryAt === undefined ? undefined : { retryAt: error.retryAt },
    );
  }
  if (error.kind === "refused") return new Refused(error.message);
  return undefined;
}
