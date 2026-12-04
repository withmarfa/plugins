import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AccessTokenRefused,
  accessTokenRefused,
  type AccessToken,
} from "../src/access-token.js";
import { Refusal } from "../src/marfa.js";
import { Harness, vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

function refused(
  status: number,
  code: string,
  details: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  harness.server.accessToken = () => ({
    status,
    body: { error: { code, message: `${code} said so`, details } },
    headers,
  });
}

async function asked(): Promise<{ held?: AccessToken; error?: unknown }> {
  const held = vendor();
  const outcome: { held?: AccessToken; error?: unknown } = {};
  held.read = async (context) => {
    try {
      outcome.held = await context.accessToken();
    } catch (error) {
      outcome.error = error;
    }
  };
  expect(await harness.once(held)).toBe(0);
  return outcome;
}

describe("the access token Marfa gives a connector", () => {
  it("is the token, its end and the scopes Marfa answered, asked of the connector's own door", async () => {
    harness.server.accessToken = () => ({
      status: 200,
      body: {
        access_token: "ya29.token-for-the-connector",
        expires_at: "2026-09-25T10:00:00.000Z",
        scopes: ["openid", "https://www.googleapis.com/auth/calendar"],
      },
    });
    const { held, error } = await asked();
    expect(error).toBeUndefined();
    expect(held).toEqual({
      token: "ya29.token-for-the-connector",
      expiresAt: "2026-09-25T10:00:00.000Z",
      scopes: ["openid", "https://www.googleapis.com/auth/calendar"],
    });
    expect(harness.server.accessTokenCalls).toBe(1);
    expect(
      harness.server.requests.filter((one) =>
        one.path.endsWith("/access-token"),
      ),
    ).toHaveLength(1);
  });

  it("is kept out of the log from the moment it is given", async () => {
    const held = vendor();
    held.read = async (context) => {
      const { token } = await context.accessToken();
      context.log.info(`calling with ${token}`);
    };
    expect(await harness.once(held)).toBe(0);
    expect(harness.lines.join("\n")).not.toContain("ya29.scripted-token-1");
    // The witness: a line that holds no token is kept as it is.
    expect(harness.lines.join("\n")).toContain("calling with");
  });

  it("asks Marfa each time, since Marfa holds the cache", async () => {
    const held = vendor();
    held.read = async (context) => {
      await context.accessToken();
      await context.accessToken();
    };
    expect(await harness.once(held)).toBe(0);
    expect(harness.server.accessTokenCalls).toBe(2);
  });

  it.each([
    ["connector_not_signed_in", 409, {}],
    ["connector_sign_in_settings_missing", 409, { settings: ["a", "b"] }],
    ["connector_sign_in_required", 409, { reason: "invalid_grant" }],
    ["connector_sign_in_not_declared", 409, {}],
    ["connector_sign_in_unavailable", 503, { reason: "timeout" }],
  ] as [string, number, { settings?: string[]; reason?: string }][])(
    "throws AccessTokenRefused for %s",
    async (code, status, details) => {
      refused(status, code, details);
      const { error } = await asked();
      const said = accessTokenRefused(error);
      expect(said).toBeInstanceOf(AccessTokenRefused);
      expect(said?.code).toBe(code);
      expect(said?.message).toContain(`${code} said so`);
      expect(said?.settings).toEqual(details.settings ?? []);
      expect(said?.reason).toBe(details.reason);
    },
  );

  it("says when Marfa will ask the provider again, from Retry-After", async () => {
    refused(
      503,
      "connector_sign_in_unavailable",
      { reason: "status_503" },
      { "Retry-After": "90" },
    );
    const { error } = await asked();
    expect(accessTokenRefused(error)?.retryAt).toBe(
      new Date(harness.clock.now().getTime() + 90_000).toISOString(),
    );
  });

  it("leaves retryAt unset where the answer has no Retry-After", async () => {
    refused(503, "connector_sign_in_unavailable", { reason: "timeout" });
    const { error } = await asked();
    expect(accessTokenRefused(error)?.retryAt).toBeUndefined();
  });

  it("throws any other refusal as the kit throws it, not as AccessTokenRefused", async () => {
    refused(403, "forbidden");
    const { error } = await asked();
    expect(error).toBeInstanceOf(Refusal);
    expect((error as Refusal).code).toBe("forbidden");
    expect(accessTokenRefused(error)).toBeUndefined();
  });

  it("is found on a refusal from another copy of the package, and not on an ordinary error", () => {
    expect(accessTokenRefused(new Error("plain"))).toBeUndefined();
    expect(accessTokenRefused("text")).toBeUndefined();
    const own = new AccessTokenRefused(
      "x",
      "connector_not_signed_in",
      undefined,
      [],
      undefined,
    );
    expect(accessTokenRefused(own)).toBe(own);
  });
});
