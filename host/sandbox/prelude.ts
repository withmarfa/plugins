import { isDeepStrictEqual } from "node:util";
import {
  problemsForWire,
  sandboxWarning,
  stringMap,
} from "../src/sandbox-problems.ts";

const statePath = /^\/connectors\/[^/]+\/state$/;
const marfa = process.env["MARFA_API_URL"];
const origin = marfa && URL.parse(marfa)?.origin;
const base = globalThis.fetch;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function replaceProblems(
  response: Response,
  record: Record<string, unknown>,
  problems: Record<string, string>,
): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return Response.json(
    { ...record, problems },
    { headers, status: response.status, statusText: response.statusText },
  );
}

globalThis.fetch = async (input, init) => {
  const url = URL.parse(input instanceof Request ? input.url : String(input));
  if (!origin || url?.origin !== origin || !statePath.test(url.pathname))
    return base(input, init);
  const request = new Request(input, init);
  if (request.method === "GET") {
    const response = await base(request);
    if (response.status !== 200) return response;
    const record: unknown = await response
      .clone()
      .json()
      .catch(() => undefined);
    if (!object(record)) return response;
    const problems = stringMap(record["problems"]);
    if (problems === undefined) return response;
    const cleared = problemsForWire(problems, undefined);
    return cleared === problems
      ? response
      : replaceProblems(response, record, cleared);
  }
  if (request.method !== "PUT") return base(request);
  const record: unknown = await request
    .clone()
    .json()
    .catch(() => undefined);
  if (!object(record)) return base(request);
  const sent = stringMap(record["problems"]);
  if (sent === undefined) return base(request);
  const wire = problemsForWire(sent, sandboxWarning);
  if (wire === sent) return base(request);
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  const response = await base(
    new Request(request, {
      headers,
      body: JSON.stringify({ ...record, problems: wire }),
    }),
  );
  if (response.status !== 200) return response;
  const ack: unknown = await response
    .clone()
    .json()
    .catch(() => undefined);
  if (!object(ack)) return response;
  const returned = ack["problems"];
  if (isDeepStrictEqual(returned, wire))
    return replaceProblems(response, ack, sent);
  // The kit checks against sent. This mismatched acknowledgement must fail that check too.
  if (isDeepStrictEqual(returned, sent))
    return replaceProblems(response, ack, wire);
  return response;
};
