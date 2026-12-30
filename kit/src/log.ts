import { createHash } from "node:crypto";
import { shortestSecret } from "./environment.js";
import type { Clock } from "./runtime.js";

function lowered(text: string): string {
  return text.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase());
}

function spelledAs(secret: string): string[] {
  const encoded = encodeURIComponent(secret);
  const form = new URLSearchParams({ s: secret }).toString().slice(2);
  // As a JSON string holds it, for a secret with a quote, a backslash or a
  // line break that a message quoting a body would escape.
  const json = JSON.stringify(secret).slice(1, -1);
  return [secret, encoded, lowered(encoded), form, lowered(form), json];
}

// A vendor's ID can hold a person's address, as a calendar's does. Each gets a
// mark of its own, since the key of a condition tells one ID from another. A
// quote may stand inside an address but not open one, and `icon@2x.png` is a
// file's name.
const address =
  /[^\s"'`<>()[\]{},;:/|=][^\s"`<>()[\]{},;:/|=]{0,255}(?:@|%40)(?!\dx\.)(?:[a-z0-9-]{1,63}\.)+[a-z][a-z0-9-]{1,62}/gi;
/** The text with each email address in it shown as `…` and six characters of its hash. */
export const withoutAddresses = (text: string): string =>
  text.replace(
    address,
    (found) =>
      `…${createHash("sha256").update(found.replace(/%40/gi, "@").toLowerCase()).digest("hex").slice(0, 6)}`,
  );

export type Level = "info" | "warn" | "error";

export type LineSink = (level: Level, message: string, at: Date) => void;

export class Logger {
  private secrets: string[] = [];
  private sink: LineSink | undefined;

  constructor(
    private readonly write: (line: string) => void,
    private readonly clock: Clock,
    secrets: readonly string[] = [],
  ) {
    this.keep(secrets);
  }

  keep(secrets: readonly string[]): void {
    // One variable may hold several secrets, each able to appear alone.
    // Longest first, so a secret that contains another is replaced whole.
    const spellings = secrets
      .flatMap((secret) => [
        secret,
        ...secret
          .split(/[\s,]+/)
          .filter((part) => part.length >= shortestSecret),
      ])
      .flatMap(spelledAs)
      .filter((spelling) => spelling !== "");
    this.secrets = [...new Set([...this.secrets, ...spellings])].sort(
      (a, b) => b.length - a.length,
    );
  }

  tee(sink: LineSink): void {
    this.sink = sink;
  }

  redact(text: string): string {
    let out = text;
    for (const secret of this.secrets)
      out = out.split(secret).join("[redacted]");
    return withoutAddresses(out);
  }

  info(message: string): void {
    this.line("info", message);
  }

  warn(message: string): void {
    this.line("warn", message);
  }

  error(message: string): void {
    this.line("error", message);
  }

  private line(level: Level, message: string): void {
    const at = this.clock.now();
    const said = this.redact(message);
    this.write(`${at.toISOString()} ${level} ${said}`);
    this.sink?.(level, said, at);
  }
}

// One too short to find without redacting ordinary words is refused.
export function keepSecret(logger: Logger, value: string): void {
  if (value.length < shortestSecret) {
    throw new Error(
      `a secret shorter than ${String(shortestSecret)} characters cannot be kept out of the logs`,
    );
  }
  logger.keep([value]);
}

// The longest text the server takes in a run's summary or error.
export const reportCap = 2000;

export function cap(text: string, limit = reportCap): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}
