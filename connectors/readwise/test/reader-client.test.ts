import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ReaderClient,
  RateLimited,
  ReadwiseThrottleError,
  ReadwiseAuthorizationError,
} from "../src/readwise.js";
import { BodyTooLarge, type GuardedRequest } from "@withmarfa/connector/fetch";

// The connector's requests go to this stand-in in place of the network.
const vendor = vi.hoisted(() => ({
  fetch: undefined as
    ((input: URL, init?: GuardedRequest) => Promise<Response>) | undefined,
}));
vi.mock("@withmarfa/connector/fetch", async (original) => ({
  ...(await original<typeof import("@withmarfa/connector/fetch")>()),
  guardedFetch: (input: URL, init?: GuardedRequest) => {
    if (vendor.fetch === undefined) throw new Error("no stand-in vendor");
    return vendor.fetch(input, init);
  },
}));
afterEach(() => {
  vendor.fetch = undefined;
  vi.useRealTimers();
});
function respond(response: Response) {
  const mock = vi.fn<NonNullable<typeof vendor.fetch>>(() =>
    Promise.resolve(response),
  );
  vendor.fetch = mock;
  return mock;
}
/** The pacer is shared by every client of a token, so each client takes a
 *  token of its own. */
let tokens = 0;
function client(options = {}) {
  return new ReaderClient(
    "https://readwise.io/api/v3/",
    `secret-${String((tokens += 1))}`,
    new AbortController().signal,
    options,
  );
}
describe("Reader GET transport", () => {
  it("counts each retried GET against the shared LIST budget", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const mock = vi
      .fn<NonNullable<typeof vendor.fetch>>()
      .mockImplementation(() =>
        Promise.resolve(
          Response.json({ count: 0, nextPageCursor: null, results: [] }),
        ),
      );
    mock.mockImplementationOnce(() =>
      Promise.resolve(
        new Response(null, { status: 429, headers: { "Retry-After": "0" } }),
      ),
    );
    vendor.fetch = mock;
    const reader = new ReaderClient(
      "https://readwise.io/api/v3/",
      "retry-budget",
      new AbortController().signal,
      {
        waitUntil: () => Promise.resolve(),
      },
    );
    await reader.page();
    for (let index = 0; index < 18; index++)
      await reader.document(String(index));
    expect(mock).toHaveBeenCalledTimes(20);
    let complete = false;
    const next = reader.page().then(() => {
      complete = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(mock).toHaveBeenCalledTimes(20);
    expect(complete).toBe(false);
    await vi.advanceTimersByTimeAsync(60_001);
    await next;
    expect(mock).toHaveBeenCalledTimes(21);
  });
  it("uses bounded authenticated direct lookup and rejects unrelated rows", async () => {
    const mock = respond(
      new Response(
        JSON.stringify({
          count: 1,
          nextPageCursor: null,
          results: [{ id: "wrong", category: "article" }],
        }),
      ),
    );
    await expect(client().document("wanted")).rejects.toThrow(/unrelated/);
    expect(mock.mock.calls[0]?.[0]).toBeInstanceOf(URL);
    expect(mock.mock.calls[0]?.[0].searchParams.get("id")).toBe("wanted");
    const init = mock.mock.calls[0]?.[1];
    expect(init).toMatchObject({ redirect: "manual" });
    expect(new Headers(init?.headers).get("Authorization")).toMatch(
      /^Token secret-\d+$/,
    );
  });
  it("distinguishes empty success, unauthorized response and rate limits", async () => {
    respond(
      new Response(
        JSON.stringify({ count: 0, nextPageCursor: null, results: [] }),
      ),
    );
    await expect(client().document("missing")).resolves.toBeUndefined();
    respond(new Response("", { status: 401 }));
    await expect(client().document("missing")).rejects.toMatchObject({
      status: 401,
    });
    const mock = respond(
      new Response("", { status: 429, headers: { "Retry-After": "60" } }),
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    const limited = client();
    await expect(limited.document("missing")).rejects.toMatchObject({
      until: "1970-01-01T00:01:00.000Z",
    });
    // The pause holds the token's next request, which is never sent.
    await expect(limited.document("missing")).rejects.toBeInstanceOf(
      RateLimited,
    );
    expect(mock).toHaveBeenCalledTimes(1);
  });
  it.each([
    { count: 1, results: [] },
    { count: 0, results: [{ id: "wanted", category: "article" }] },
    { count: 2, results: [{ id: "wanted", category: "article" }] },
  ])("rejects an inconsistent direct lookup count: %j", async (answer) => {
    respond(new Response(JSON.stringify({ ...answer, nextPageCursor: null })));
    await expect(client().document("wanted")).rejects.toThrow(/direct lookup/);
  });
  it("accepts exactly one matching document", async () => {
    respond(
      new Response(
        JSON.stringify({
          count: 1,
          nextPageCursor: null,
          results: [{ id: "wanted", category: "article" }],
        }),
      ),
    );
    await expect(client().document("wanted")).resolves.toMatchObject({
      id: "wanted",
    });
  });
  it.each([401, 403] as const)(
    "classifies HTTP %s as a global authentication failure",
    async (status) => {
      respond(new Response("", { status }));
      await expect(client().document("id")).rejects.toBeInstanceOf(
        ReadwiseAuthorizationError,
      );
    },
  );
  it("waits the default when a throttle response has no usable Retry-After", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    respond(new Response("", { status: 429 }));
    const error = await client()
      .document("id")
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(RateLimited);
    expect(error).toBeInstanceOf(ReadwiseThrottleError);
    expect(error).toMatchObject({ until: "1970-01-01T00:01:00.000Z" });
  });
  it("does not follow redirects or accept over-limit responses", async () => {
    respond(
      new Response("", {
        status: 302,
        headers: { Location: "https://elsewhere.example.com/" },
      }),
    );
    await expect(client().document("id")).rejects.toThrow("HTTP 302");
    // The kit's guarded fetch caps the body at the limit the client hands it.
    vendor.fetch = (_input, init) =>
      init?.maxBytes === 4
        ? Promise.reject(new BodyTooLarge(4))
        : Promise.resolve(new Response("12345"));
    await expect(client({ maxBytes: 4 }).document("id")).rejects.toThrow(
      "size limit",
    );
  });
});
