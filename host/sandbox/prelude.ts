import { isDeepStrictEqual } from "node:util";
import {
  problemsForWire,
  sandboxKey,
  sandboxWarning,
  stringMap,
} from "../src/sandbox-problems.ts";

const statePath = /^\/connectors\/[^/]+\/state$/;

type Input = Parameters<typeof fetch>[0];
type Init = Parameters<typeof fetch>[1];

function originOf(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

function urlOf(input: Input): URL | undefined {
  try {
    if (typeof input === "string" || input instanceof URL)
      return new URL(input);
    return new URL(input.url);
  } catch {
    return undefined;
  }
}

function methodOf(input: Input, init: Init): string {
  const named = init?.method;
  if (named !== undefined) return named.toUpperCase();
  if (typeof input !== "string" && !(input instanceof URL)) {
    return input.method.toUpperCase();
  }
  return "GET";
}

async function textOf(input: Input, init: Init): Promise<string | undefined> {
  const body =
    init?.body ?? (input instanceof Request ? input.body : undefined);
  if (body == null) return "";
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.text();
  if (typeof body === "object" && "getReader" in body) {
    return new Response(body as ReadableStream<Uint8Array>).text();
  }
  if (typeof body === "object" && Symbol.asyncIterator in body) {
    return undefined;
  }
  return undefined;
}

function carried(response: Response, body: string): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonBody(value: unknown, response: Response): Response {
  return carried(response, JSON.stringify(value));
}

/**
 * Replaces `fetch` so a fallback connector keeps `host.sandbox` without the
 * bundle having to know the sandbox is off. A request for any other origin
 * is forwarded with its body unread.
 */
export function installPrelude(base: typeof fetch = globalThis.fetch): void {
  const origin = originOf(process.env["MARFA_API_URL"]);
  const wrapped: typeof fetch = async (input, init) => {
    const url = urlOf(input);
    const matched =
      origin !== undefined &&
      url?.origin === origin &&
      statePath.test(url.pathname);
    if (!matched) return base(input, init);
    const method = methodOf(input, init);
    if (method === "GET") {
      const response = await base(input, init);
      if (response.status !== 200) return response;
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        return carried(response, text);
      }
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed)
      ) {
        return carried(response, text);
      }
      const record = parsed as Record<string, unknown>;
      const problems = stringMap(record["problems"]);
      if (problems === undefined || !Object.hasOwn(problems, sandboxKey)) {
        return carried(response, text);
      }
      const cleared: Record<string, string> = {};
      for (const [key, value] of Object.entries(problems)) {
        if (key !== sandboxKey) cleared[key] = value;
      }
      record["problems"] = cleared;
      return jsonBody(record, response);
    }
    if (method !== "PUT") return base(input, init);
    const text = await textOf(input, init);
    if (text === undefined) return base(input, init);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return forward(base, input, init, text);
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      return forward(base, input, init, text);
    }
    const record = parsed as Record<string, unknown>;
    const sent = stringMap(record["problems"]);
    if (sent === undefined) return forward(base, input, init, text);
    const wire = problemsForWire(sent, sandboxWarning);
    const outbound =
      wire === sent ? text : JSON.stringify({ ...record, problems: wire });
    const response = await forward(base, input, init, outbound);
    if (response.status !== 200) return response;
    const answered = await response.text();
    let body: unknown;
    try {
      body = JSON.parse(answered) as unknown;
    } catch {
      return carried(response, answered);
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return carried(response, answered);
    }
    const ack = body as Record<string, unknown>;
    if (!Object.hasOwn(ack, "problems")) return carried(response, answered);
    const returned = ack["problems"];
    if (isDeepStrictEqual(returned, wire)) {
      ack["problems"] = sent;
      return jsonBody(ack, response);
    }
    if (isDeepStrictEqual(returned, sent) && !isDeepStrictEqual(sent, wire)) {
      ack["problems"] = wire;
      return jsonBody(ack, response);
    }
    return carried(response, answered);
  };
  globalThis.fetch = wrapped;
}

function forward(
  base: typeof fetch,
  input: Input,
  init: Init,
  body: string,
): Promise<Response> {
  if (typeof input === "string" || input instanceof URL) {
    return base(input, { ...init, body });
  }
  const headers = new Headers(input.headers);
  if (init?.headers !== undefined) {
    new Headers(init.headers).forEach((value, key) => {
      headers.set(key, value);
    });
  }
  return base(
    new Request(input.url, {
      method: init?.method ?? input.method,
      headers,
      body,
      signal: init?.signal ?? input.signal,
    }),
  );
}

installPrelude();
