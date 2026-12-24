import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Refused, SettingsRefused, Unreachable } from "@withmarfa/connector";
import {
  connectGoogle,
  GoogleError,
  journaled,
  missingScopes,
  toChangeError,
  type GoogleOptions,
} from "../src/index.js";
import { captured, GoogleStub, refusedDoor } from "./stub.js";

const A = "https://www.googleapis.com/auth/a";
const B = "https://www.googleapis.com/auth/b";

let stub: GoogleStub;
let time: number;
beforeEach(async () => {
  stub = await new GoogleStub().start();
  stub.scope = `openid ${A} ${B}`;
  time = Date.parse("2026-10-23T09:00:00.000Z");
  stub.now = () => time;
});
afterEach(async () => {
  await stub.stop();
});

function options(extra: Partial<GoogleOptions> = {}): GoogleOptions {
  return { endpoints: stub.endpoints, now: () => time, ...extra };
}

const rowType = "google.test.entry";
const source = "google-test";

function needs(scopes: string[]) {
  return { plugin: source, source, scopes, types: [rowType] };
}

function own(...sourceIds: string[]) {
  return sourceIds.map((sourceId) => ({ source, source_id: sourceId }));
}

function run(state = new Map<string, unknown>()) {
  return captured(stub, state);
}

function watch(state = new Map<string, unknown>()) {
  return captured(stub, state, "watch");
}

async function thrown(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

async function failure(promise: Promise<unknown>): Promise<GoogleError> {
  const error = await thrown(promise);
  if (error instanceof SettingsRefused && error.cause instanceof GoogleError) {
    return error.cause;
  }
  if (!(error instanceof GoogleError)) throw new Error("it did not fail");
  return error;
}

async function refusal(promise: Promise<unknown>): Promise<SettingsRefused> {
  const error = await thrown(promise);
  if (!(error instanceof SettingsRefused)) {
    throw new Error("it did not stop for the settings");
  }
  return error;
}

function everything(seen: ReturnType<typeof run>, ...errors: Error[]): string {
  return [
    ...seen.lines,
    ...seen.conditions.values(),
    ...errors.map((error) => error.message),
  ].join("\n");
}

describe("the access token", () => {
  it("is asked of Marfa when missing, kept until near its end, and asked for again then", async () => {
    const seen = run();
    const google = connectGoogle(seen.context, needs([A]), options());
    await google.ready();
    await google.ready();
    expect(stub.token).toHaveLength(1);
    await google.json(`${stub.url}/things`);
    expect(stub.api[0]?.authorization).toBe(
      "Bearer ya29.access-token-number-1",
    );
    time += 3600_000 - 30_000;
    await google.json(`${stub.url}/things`);
    expect(stub.token).toHaveLength(2);
    expect(stub.api[1]?.authorization).toBe(
      "Bearer ya29.access-token-number-2",
    );
  });

  it("is kept for the whole process, so a later run's handle does not ask for it again", async () => {
    await connectGoogle(run().context, needs([A]), options()).ready();
    await connectGoogle(run().context, needs([A]), options()).ready();
    expect(stub.token).toHaveLength(1);
  });

  it("holds the connector's secret settings no longer: it reads no setting, only what Marfa answers", async () => {
    const seen = run();
    expect("env" in seen.context).toBe(false);
    await connectGoogle(seen.context, needs([A]), options()).ready();
    expect(stub.token).toHaveLength(1);
  });

  it("replaced once and the call sent once more where Google answers 401, never in a loop", async () => {
    const seen = run();
    const google = connectGoogle(seen.context, needs([A]), options());
    stub.onApi = (call) =>
      stub.api.length === 1
        ? { status: 401, json: {} }
        : { json: { ok: call.path } };
    expect(await google.json(`${stub.url}/things`)).toEqual({ ok: "/things" });
    expect(stub.token).toHaveLength(2);
    expect(stub.api.map((call) => call.authorization)).toEqual([
      "Bearer ya29.access-token-number-1",
      "Bearer ya29.access-token-number-2",
    ]);

    stub.onApi = () => ({
      status: 401,
      json: { error: { code: 401, message: "Invalid Credentials" } },
    });
    const error = await failure(google.json(`${stub.url}/things`));
    expect(error.kind).toBe("access");
    expect(error.status).toBe(401);
    expect(error.message).toContain("`marfa plugins sign-in google-test`");
    expect(stub.token).toHaveLength(3);
    expect(stub.api).toHaveLength(4);
  });

  it("is sent only to Google's own API hosts", async () => {
    const seen = run();
    const google = connectGoogle(seen.context, needs([A]), options());
    await expect(google.fetch("https://evil.example/steal")).rejects.toThrow(
      /will not send a Google access token to https:\/\/evil\.example/,
    );
    await expect(google.fetch("http://www.googleapis.com/x")).rejects.toThrow(
      /will not send/,
    );
    await expect(
      google.fetch("https://googleapis.com.evil.example/x"),
    ).rejects.toThrow(/will not send/);
    expect(stub.token).toHaveLength(0);
    expect(stub.api).toHaveLength(0);
  });

  it("gives up on a call that outlasts its time limit, as a passing failure", async () => {
    const seen = run();
    const google = connectGoogle(
      seen.context,
      needs([A]),
      options({ timeoutMs: 80 }),
    );
    await google.ready();
    stub.onApi = () => ({ hang: true });
    const error = await failure(google.json(`${stub.url}/slow`));
    expect(error.kind).toBe("passing");
    expect(error.message).toMatch(/did not answer/);
  });

  it("stops with the run's own signal, not as a Google failure", async () => {
    const seen = run();
    const google = connectGoogle(seen.context, needs([A]), options());
    await google.ready();
    stub.onApi = () => ({ hang: true });
    const pending = google.json(`${stub.url}/slow`).catch((e: unknown) => e);
    setTimeout(() => {
      seen.abort();
    }, 30);
    const error = await pending;
    expect(error).not.toBeInstanceOf(GoogleError);
  });
});

describe("a sign-in Marfa will not give a token for", () => {
  it("raises one condition to reconnect where Google refused the grant, and fails the run", async () => {
    stub.onToken = () =>
      refusedDoor(409, "connector_sign_in_required", {
        reason: "invalid_grant",
      });
    const seen = run();
    const google = connectGoogle(seen.context, needs([A]), options());
    const refused = await refusal(google.ready());
    expect(refused.cause).toBeInstanceOf(GoogleError);
    expect((refused.cause as GoogleError).kind).toBe("reconnect");
    expect([...seen.conditions.keys()]).toEqual(["google:reconnect"]);
    const text = seen.conditions.get("google:reconnect") ?? "";
    expect(refused.message).toBe(text);
    expect(text).toContain("`marfa plugins sign-in google-test`");
    expect(stub.api).toHaveLength(0);
    expect(stub.userinfo).toHaveLength(0);

    // The witness: once Marfa gives a token again, the same process goes on.
    stub.onToken = () => undefined;
    await connectGoogle(run().context, needs([A]), options()).ready();
    expect(stub.token).toHaveLength(2);
  });

  it("stops at a refusal that comes where a 401 asks for a new token too", async () => {
    const seen = run();
    const google = connectGoogle(seen.context, needs([A]), options());
    await google.ready();
    stub.onApi = () => ({ status: 401, json: {} });
    stub.onToken = () =>
      refusedDoor(409, "connector_sign_in_required", {
        reason: "invalid_grant",
      });
    const error = await failure(google.json(`${stub.url}/things`));
    expect(error.kind).toBe("reconnect");
    expect(seen.conditions.has("google:reconnect")).toBe(true);
    expect(stub.api).toHaveLength(1);
  });

  it("treats a reason it does not know as a grant to sign in again", async () => {
    stub.onToken = () =>
      refusedDoor(409, "connector_sign_in_required", { reason: "something" });
    const seen = run();
    const error = await failure(
      connectGoogle(seen.context, needs([A]), options()).ready(),
    );
    expect(error.kind).toBe("reconnect");
    expect([...seen.conditions.keys()]).toEqual(["google:reconnect"]);
  });

  it("names its own condition for invalid_client", async () => {
    stub.onToken = () =>
      refusedDoor(409, "connector_sign_in_required", {
        reason: "invalid_client",
      });
    const seen = run();
    const error = await failure(
      connectGoogle(seen.context, needs([A]), options()).ready(),
    );
    expect(error.kind).toBe("client");
    expect([...seen.conditions.keys()]).toEqual(["google:client"]);
    const text = seen.conditions.get("google:client") ?? "";
    expect(text).toContain("google_client_id");
    expect(text).toContain("google_client_secret");
    expect(text).toContain("Web application client");
    expect(text).not.toContain("Desktop");
    expect(text).not.toMatch(/reconnect/i);
  });

  it("treats unauthorized_client as the client condition too", async () => {
    stub.onToken = () =>
      refusedDoor(409, "connector_sign_in_required", {
        reason: "unauthorized_client",
      });
    const seen = run();
    const error = await failure(
      connectGoogle(seen.context, needs([A]), options()).ready(),
    );
    expect(error.kind).toBe("client");
    expect(seen.conditions.get("google:client")).toContain(
      "unauthorized_client",
    );
  });

  it("raises the client settings condition, naming each setting Marfa cannot read", async () => {
    stub.onToken = () =>
      refusedDoor(409, "connector_sign_in_settings_missing", {
        settings: ["google_client_secret"],
      });
    const seen = run();
    const error = await failure(
      connectGoogle(seen.context, needs([A]), options()).ready(),
    );
    expect(error.kind).toBe("client");
    expect([...seen.conditions.keys()]).toEqual(["google:client-settings"]);
    expect(seen.conditions.get("google:client-settings")).toContain(
      "google_client_secret",
    );
  });

  it("raises the sign-in condition where the owner has not signed in, and the run waits for them", async () => {
    stub.onToken = () => refusedDoor(409, "connector_not_signed_in");
    const seen = run();
    const refused = await refusal(
      connectGoogle(seen.context, needs([A]), options()).ready(),
    );
    expect((refused.cause as GoogleError).kind).toBe("sign-in");
    expect([...seen.conditions.keys()]).toEqual(["google:sign-in"]);
    expect(seen.conditions.get("google:sign-in")).toContain(
      "`marfa plugins sign-in google-test`",
    );
    expect(stub.api).toHaveLength(0);
  });

  it("fails the run, with no condition, where the connector declares no sign-in", async () => {
    stub.onToken = () => refusedDoor(409, "connector_sign_in_not_declared");
    const seen = run();
    const error = await thrown(
      connectGoogle(seen.context, needs([A]), options()).ready(),
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(GoogleError);
    expect(error).not.toBeInstanceOf(SettingsRefused);
    expect((error as Error).message).toMatch(/declares no signIn/);
    expect(seen.conditions.size).toBe(0);
  });

  it("passes where Google did not answer Marfa, waiting out its Retry-After before asking again", async () => {
    const seen = run();
    const google = connectGoogle(seen.context, needs([A]), options());
    stub.onToken = () =>
      refusedDoor(
        503,
        "connector_sign_in_unavailable",
        { reason: "timeout" },
        { "Retry-After": "120" },
      );
    const error = await failure(google.ready());
    expect(error.kind).toBe("passing");
    expect(error.retryAt).toBe(new Date(time + 120_000).toISOString());
    expect(seen.conditions.size).toBe(0);
    expect(toChangeError(error)).toBeInstanceOf(Unreachable);
    time += 60_000;
    const again = await failure(google.ready());
    expect(again.retryAt).toBe(error.retryAt);
    expect(stub.token).toHaveLength(1);
    time += 61_000;
    stub.onToken = () => undefined;
    await google.ready();
    expect(stub.token).toHaveLength(2);
  });

  it("passes where the unavailable answer carries no Retry-After, asking again next time", async () => {
    const seen = run();
    const google = connectGoogle(seen.context, needs([A]), options());
    stub.onToken = () =>
      refusedDoor(503, "connector_sign_in_unavailable", {
        reason: "status_503",
      });
    const error = await failure(google.ready());
    expect(error.kind).toBe("passing");
    expect(error.retryAt).toBeUndefined();
    stub.onToken = () => undefined;
    await google.ready();
    expect(stub.token).toHaveLength(2);
  });

  it("lets a failure to reach Marfa pass as the kit throws it, with no Google condition", async () => {
    stub.onToken = () => ({ status: 502, body: {} });
    const seen = run();
    const error = await thrown(
      connectGoogle(seen.context, needs([A]), options()).ready(),
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(GoogleError);
    expect(seen.conditions.size).toBe(0);
  });
});

describe("the scopes granted", () => {
  it("raises one condition for each wanted scope Google did not grant, naming it and the setup that fixes it", async () => {
    stub.scope = `openid ${A}`;
    const seen = run();
    const google = connectGoogle(seen.context, needs([A, B]), options());
    const access = await google.ready();
    expect(access.missing).toEqual([B]);
    expect(access.has(A)).toBe(true);
    expect(access.has(B)).toBe(false);
    expect([...seen.conditions.keys()]).toEqual([`google:scope:${B}`]);
    const text = seen.conditions.get(`google:scope:${B}`) ?? "";
    expect(text).toContain(B);
    expect(text).toContain("`marfa plugins sign-in google-test`");
  });

  it("raises none where every wanted scope was granted", async () => {
    const seen = run();
    const access = await connectGoogle(
      seen.context,
      needs([A, B]),
      options(),
    ).ready();
    expect(access.missing).toEqual([]);
    expect(seen.conditions.size).toBe(0);
  });

  it("goes on where Google sends no scope, saying it could not check", async () => {
    stub.scope = undefined;
    const seen = run();
    const access = await connectGoogle(
      seen.context,
      needs([A, B]),
      options(),
    ).ready();
    expect(access.missing).toEqual([]);
    expect(access.granted).toBeUndefined();
    expect(seen.conditions.size).toBe(0);
    expect(seen.lines.join("\n")).toMatch(/did not say which permissions/);
  });

  it("answers which scopes are missing without Google", () => {
    expect(missingScopes(new Set([A]), [A, B])).toEqual([B]);
    expect(missingScopes(undefined, [A, B])).toEqual([]);
  });
});

describe("the Google account", () => {
  it("keeps the first sub in the connector's state and accepts it on later runs", async () => {
    const state = new Map<string, unknown>();
    const first = run(state);
    const access = await connectGoogle(
      first.context,
      needs([A]),
      options(),
    ).ready();
    expect(access.account).toBe(stub.sub);
    expect([...state.values()]).toEqual([stub.sub]);
    const second = run(state);
    await connectGoogle(second.context, needs([A]), options()).ready();
    expect(second.conditions.size).toBe(0);
  });

  it("refuses a grant that belongs to a different account before anything is read, with a condition", async () => {
    const state = new Map<string, unknown>();
    await connectGoogle(run(state).context, needs([A]), options()).ready();
    stub.sub = "sub-2222222222";
    time += 3600_000;
    const seen = run(state);
    const google = connectGoogle(seen.context, needs([A]), options());
    const error = await failure(google.ready());
    expect(error.kind).toBe("account");
    expect(seen.conditions.get("google:account")).toMatch(
      /different Google account/,
    );
    expect(stub.api).toHaveLength(0);
    expect([...state.values()]).toEqual(["sub-1111111111"]);
  });

  it("asks Google's userinfo for the account, since Marfa's answer names none", async () => {
    stub.sub = "sub-3333333333";
    const state = new Map<string, unknown>();
    const seen = run(state);
    const access = await connectGoogle(
      seen.context,
      needs([A]),
      options(),
    ).ready();
    expect(access.account).toBe("sub-3333333333");
    expect(stub.userinfo).toHaveLength(1);
    expect(stub.userinfo[0]?.authorization).toMatch(/^Bearer ya29\./);
    expect([...state.values()]).toEqual(["sub-3333333333"]);
  });

  it("asks userinfo again where Marfa gives a different token, and not while it is the same one", async () => {
    await connectGoogle(run().context, needs([A]), options()).ready();
    await connectGoogle(run().context, needs([A]), options()).ready();
    expect(stub.userinfo).toHaveLength(1);
    time += 3600_000;
    await connectGoogle(run().context, needs([A]), options()).ready();
    expect(stub.token).toHaveLength(2);
    expect(stub.userinfo).toHaveLength(2);
  });

  it("fails clearly where userinfo does not say who the account is", async () => {
    stub.onUserinfo = () => ({ json: {} });
    const error = await failure(
      connectGoogle(run().context, needs([A]), options()).ready(),
    );
    expect(error.message).toMatch(/which Google account/);
  });

  it("refuses, where no account is kept, rows the connector wrote for another account, as after its state was cleared", async () => {
    const seen = run();
    seen.rows.set(rowType, own("sub-2222222222:event-1"));
    const error = await failure(
      connectGoogle(seen.context, needs([A]), options()).ready(),
    );
    expect(error.kind).toBe("account");
    expect(seen.conditions.has("google:account")).toBe(true);
    expect(seen.state.size).toBe(0);
    // The witness: rows of its own account, or without one, are taken.
    const mine = run();
    mine.rows.set(rowType, own(`${stub.sub}:event-1`, "made-by-hand"));
    await connectGoogle(mine.context, needs([A]), options()).ready();
    expect([...mine.state.values()]).toEqual([stub.sub]);
  });

  it("judges only rows of the connector's own source, whatever another source puts in its source_id", async () => {
    const seen = run();
    seen.rows.set(rowType, [
      { source: "person", source_id: "ios:ABC-123" },
      { source: "another-connector", source_id: "sub-2222222222:event-1" },
      { source: "person" },
    ]);
    await connectGoogle(seen.context, needs([A]), options()).ready();
    expect([...seen.state.values()]).toEqual([stub.sub]);
    // The witness: the same source_id under the connector's own source is
    // another account's row.
    const refused = run();
    refused.rows.set(rowType, own("sub-2222222222:event-1"));
    const error = await failure(
      connectGoogle(refused.context, needs([A]), options()).ready(),
    );
    expect(error.kind).toBe("account");
    expect(refused.state.size).toBe(0);
  });

  it("refuses a scoped context, which cannot keep the account, when the handle is made", () => {
    const seen = run();
    const scoped = { ...seen.context, forScope: undefined };
    expect(() => connectGoogle(scoped, needs([A]), options())).toThrow(
      /the run's own context/,
    );
    // The witness: the run's own context makes a handle.
    expect(() =>
      connectGoogle(seen.context, needs([A]), options()),
    ).not.toThrow();
  });

  it("refuses needs that name no scope, no type or no source, so the account check has rows to read", () => {
    const { context } = run();
    const made = (changed: object) => () =>
      connectGoogle(context, { ...needs([A]), ...changed }, options());
    expect(made({ scopes: [] })).toThrow(/each scope it needs/);
    expect(made({ scopes: [`${A} ${B}`] })).toThrow(/each scope it needs/);
    expect(made({ types: [] })).toThrow(/its own types/);
    expect(made({ types: [""] })).toThrow(/its own types/);
    expect(made({ source: "" })).toThrow(/its source/);
    // The witness: the same needs, whole, make a handle.
    expect(made({})).not.toThrow();
  });

  it("does not keep an account in a run started between scheduled runs", async () => {
    const seen = run();
    const context = { ...seen.context, hints: new Map() };
    await expect(
      connectGoogle(context, needs([A]), options()).ready(),
    ).rejects.toThrow(/next scheduled run keeps it/);
    expect(seen.state.size).toBe(0);
  });

  it("fails before reading where the instance would not keep the account", async () => {
    const seen = run();
    const context = {
      ...seen.context,
      forScope: () => ({
        state: {
          checkpoint: () =>
            Promise.resolve({ committed: false, reason: "state-oversized" }),
        },
      }),
    };
    const google = connectGoogle(context, needs([A]), options());
    await expect(google.ready()).rejects.toThrow(/state-oversized/);
    await expect(google.json(`${stub.url}/items`)).rejects.toThrow(
      /state-oversized/,
    );
    expect(stub.api).toHaveLength(0);
  });
});

describe("a call outside a run", () => {
  it("is not sent, and raises the account condition, where the grant is another account's than the one kept", async () => {
    const state = new Map<string, unknown>([["google_account", "sub-a"]]);
    const seen = watch(state);
    const google = connectGoogle(seen.context, needs([A]), options());
    const error = await failure(
      google.json(`${stub.url}/items`, { method: "POST", body: "{}" }),
    );
    expect(error.kind).toBe("account");
    expect(toChangeError(error)).toBeUndefined();
    expect(seen.conditions.has("google:account")).toBe(true);
    expect(stub.api).toHaveLength(0);
    // The witness: the kept account's own call is sent.
    const own = watch(new Map([["google_account", stub.sub]]));
    await connectGoogle(own.context, needs([A]), options()).json(
      `${stub.url}/items`,
      { method: "POST", body: "{}" },
    );
    expect(stub.api).toHaveLength(1);
  });

  it("waits, unsent, until a run keeps an account, and keeps none itself", async () => {
    const state = new Map<string, unknown>();
    const seen = watch(state);
    const google = connectGoogle(seen.context, needs([A]), options());
    const error = await google
      .fetch(`${stub.url}/items`, { method: "POST" })
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
    expect(error).toBeInstanceOf(Unreachable);
    expect((error as Unreachable).scope).toBe("google:account");
    expect(stub.api).toHaveLength(0);
    expect(state.size).toBe(0);
    await connectGoogle(run(state).context, needs([A]), options()).ready();
    await google.fetch(`${stub.url}/items`, { method: "POST" });
    expect(stub.api).toHaveLength(1);
  });

  it("checks the account once for a handle, before its first call", async () => {
    const state = new Map<string, unknown>([["google_account", stub.sub]]);
    const seen = watch(state);
    const google = connectGoogle(seen.context, needs([A]), options());
    await Promise.all([
      google.json(`${stub.url}/one`),
      google.json(`${stub.url}/two`),
    ]);
    await google.json(`${stub.url}/three`);
    expect(stub.userinfo).toHaveLength(1);
    expect(stub.api).toHaveLength(3);
  });
});

describe("what Google answers to an API call", () => {
  const cases: [string, number, unknown, string][] = [
    ["a rate limit", 429, {}, "passing"],
    ["a rate limit by 403", 403, reason("rateLimitExceeded"), "passing"],
    [
      "a user rate limit by 403",
      403,
      reason("userRateLimitExceeded"),
      "passing",
    ],
    ["more than one contact may hold", 429, size("DATA_TOO_LARGE"), "refused"],
    ["more than one value may hold", 429, size("QUOTA_EXCEEDED"), "refused"],
    [
      "a rate limit that names a quota",
      429,
      size("QUOTA_EXCEEDED", "RATE_LIMIT_EXCEEDED"),
      "passing",
    ],
    ["a limit it doesn't know", 429, size("SOMETHING_ELSE"), "passing"],
    ["a server error", 500, {}, "passing"],
    ["an unavailable backend", 503, reason("backendError"), "passing"],
    ["the usage limit", 403, reason("quotaExceeded"), "quota"],
    ["a day's limit", 403, reason("dailyLimitExceeded"), "quota"],
    [
      "a permission the sign-in lacks",
      403,
      reason("insufficientPermissions"),
      "access",
    ],
    [
      "a permission the sign-in lacks, named only in the details",
      403,
      { error: { details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } },
      "access",
    ],
    ...[
      "ACCOUNT_STATE_INVALID",
      "CONSUMER_INVALID",
      "CONSUMER_SUSPENDED",
      "USER_BLOCKED_BY_ADMIN",
    ].map((exact): [string, number, unknown, string] => [
      `${exact}, beside a general reason`,
      403,
      {
        error: {
          errors: [{ reason: "forbidden" }],
          details: [{ reason: exact }],
        },
      },
      "access",
    ]),
    [
      "an API the project hasn't turned on",
      403,
      reason("accessNotConfigured"),
      "access",
    ],
    [
      "an event another person organizes",
      403,
      reason("forbiddenForNonOrganizer"),
      "refused",
    ],
    ["a 403 with no reason", 403, {}, "refused"],
    ["a forbidden call", 403, reason("forbidden"), "refused"],
    ["a missing row", 404, reason("notFound"), "refused"],
    ["a bad request", 400, reason("invalid"), "refused"],
    ["a body that is not JSON", 502, "<html>bad gateway</html>", "passing"],
    ["a refusal that is not JSON", 400, "<html>no</html>", "refused"],
  ];
  function reason(value: string): unknown {
    return {
      error: {
        code: 403,
        message: `because ${value}`,
        errors: [{ reason: value }],
      },
    };
  }
  function size(subject: string, reason?: string): unknown {
    return {
      error: {
        code: 429,
        message: "Resource has been exhausted",
        details: [
          ...(reason === undefined ? [] : [{ reason }]),
          { violations: [{ subject, description: "FBS limit" }] },
        ],
      },
    };
  }
  it.each(cases)("classifies %s", async (_name, status, body, kind) => {
    const seen = run();
    const google = connectGoogle(seen.context, needs([A]), options());
    stub.onApi = () =>
      typeof body === "string"
        ? { status, text: body }
        : { status, json: body };
    const error = await failure(google.json(`${stub.url}/things`));
    expect(error.kind).toBe(kind);
    expect(error.status).toBe(status);
    const said = everything(seen, error);
    expect(said).not.toContain("Bearer");
    expect(said).not.toContain("ya29.");
    expect(said).not.toContain("<html>");
  });

  it("names Google's reason and message, and honors Retry-After in seconds and as a date", async () => {
    const seen = run();
    const google = connectGoogle(seen.context, needs([A]), options());
    stub.onApi = () => ({
      status: 429,
      headers: { "Retry-After": "30" },
      json: {
        error: {
          code: 429,
          message: "Too many requests",
          errors: [{ reason: "rateLimitExceeded" }],
        },
      },
    });
    let error = await failure(google.json(`${stub.url}/things`));
    expect(error.reason).toBe("rateLimitExceeded");
    expect(error.message).toContain("Too many requests");
    expect(error.retryAt).toBe(new Date(time + 30_000).toISOString());

    const at = new Date(time + 90_000).toUTCString();
    stub.onApi = () => ({
      status: 503,
      headers: { "Retry-After": at },
      json: {},
    });
    error = await failure(google.json(`${stub.url}/things`));
    expect(error.retryAt).toBe(new Date(time + 90_000).toISOString());

    stub.onApi = () => ({
      status: 503,
      headers: { "Retry-After": "soon" },
      json: {},
    });
    error = await failure(google.json(`${stub.url}/things`));
    expect(error.retryAt).toBeUndefined();
  });

  it("names the limit on size a 429 gives, with no time to try again", async () => {
    const google = connectGoogle(run().context, needs([A]), options());
    stub.onApi = () => ({
      status: 429,
      headers: { "Retry-After": "30" },
      json: size("DATA_TOO_LARGE"),
    });
    const error = await failure(google.json(`${stub.url}/things`));
    expect(error.reason).toBe("DATA_TOO_LARGE");
    expect(error.retryAt).toBeUndefined();
  });

  it("becomes what onChange throws: a passing failure Unreachable with its deadline, a refusal Refused", async () => {
    const seen = run();
    const google = connectGoogle(seen.context, needs([A]), options());
    stub.onApi = () => ({
      status: 429,
      headers: { "Retry-After": "30" },
      json: {},
    });
    const passing = toChangeError(await failure(google.json(`${stub.url}/x`)));
    expect(passing).toBeInstanceOf(Unreachable);
    expect((passing as Unreachable).retryAt).toBe(
      new Date(time + 30_000).toISOString(),
    );
    stub.onApi = () => ({ status: 404, json: reason("notFound") });
    expect(
      toChangeError(await failure(google.json(`${stub.url}/x`))),
    ).toBeInstanceOf(Refused);
    stub.onApi = () => ({ status: 403, json: reason("quotaExceeded") });
    expect(
      toChangeError(await failure(google.json(`${stub.url}/x`))),
    ).toBeInstanceOf(Unreachable);
    expect(toChangeError(new Error("not Google's"))).toBeUndefined();
    time += 3600_000;
    stub.onToken = () =>
      refusedDoor(409, "connector_sign_in_required", {
        reason: "invalid_grant",
      });
    const reconnect = await refusal(
      connectGoogle(run().context, needs([A]), options()).ready(),
    );
    expect(toChangeError(reconnect)).toBeUndefined();
  });

  it.each([
    ["a refused sign-in", 401, "authError", undefined],
    ["a permission it lacks", 403, "insufficientPermissions", undefined],
    ["the usage limit", 403, "quotaExceeded", undefined],
    ["a rate limit that names no wait", 403, "rateLimitExceeded", 60_000],
  ])(
    "tells the journal that nothing was done with a request that met %s",
    async (_, status, why, waitMs) => {
      const google = connectGoogle(run().context, needs([A]), options());
      stub.onApi = () => ({ status, json: reason(why) });
      const error = await thrown(
        journaled(google.json(`${stub.url}/x`), () => time),
      );
      expect(error).toBeInstanceOf(Unreachable);
      expect(error).toMatchObject({
        requestNotApplied: true,
        retryAt: new Date(
          waitMs === undefined ? 0 : time + waitMs,
        ).toISOString(),
      });
    },
  );

  it.each([
    ["a server error", 503, "backendError"],
    ["a refused change", 403, "forbidden"],
  ])("leaves %s as it is for the journal", async (_, status, why) => {
    const google = connectGoogle(run().context, needs([A]), options());
    stub.onApi = () => ({ status, json: reason(why) });
    expect(
      await thrown(journaled(google.json(`${stub.url}/x`), () => time)),
    ).toBeInstanceOf(GoogleError);
  });

  it("answers JSON, and an empty body as undefined", async () => {
    const seen = run();
    const google = connectGoogle(seen.context, needs([A]), options());
    expect(await google.json(`${stub.url}/x`)).toEqual({ ok: true });
    stub.onApi = () => ({ status: 204, text: "" });
    expect(await google.json(`${stub.url}/x`)).toBeUndefined();
  });
});

describe("secrets", () => {
  it("never reach a log line, a condition or an error, and every token is handed to the kit's secret first", async () => {
    const seen = run();
    const google = connectGoogle(
      seen.context,
      needs([A, "https://www.googleapis.com/auth/c"]),
      options(),
    );
    await google.ready();
    stub.onApi = () => ({ status: 403, json: reason403() });
    const error = await failure(google.json(`${stub.url}/x`));
    function reason403(): unknown {
      return {
        error: {
          code: 403,
          message: "nope",
          errors: [{ reason: "forbidden" }],
        },
      };
    }
    const said = everything(seen, error);
    expect(said).not.toContain("ya29.access-token-number-1");
    expect(seen.secrets).toEqual(["ya29.access-token-number-1"]);
    // The witness: the same text does hold a token where one is put there.
    expect(`${said}ya29.access-token-number-1`).toContain(
      "ya29.access-token-number-1",
    );
  });
});
