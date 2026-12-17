import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsRefused } from "@withmarfa/connector";
import {
  connectGoogle,
  GoogleError,
  readForChanged,
  type GoogleLook,
  type GoogleOptions,
} from "../src/index.js";
import { captured, GoogleStub, refusedDoor } from "./stub.js";

const scope = "https://www.googleapis.com/auth/a";
const plugin = "google-test";

let stub: GoogleStub;
let time: number;
beforeEach(async () => {
  stub = await new GoogleStub().start();
  time = Date.parse("2026-10-23T09:00:00.000Z");
  stub.now = () => time;
});
afterEach(async () => {
  await stub.stop();
});

function options(extra: Partial<GoogleOptions> = {}): GoogleOptions {
  return { endpoints: stub.endpoints, now: () => time, ...extra };
}

function look(): ReturnType<typeof captured> {
  return captured(stub);
}

async function failed(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("it did not fail");
    },
    (error: unknown) => error,
  );
}

function google(
  seen: GoogleLook,
  url = `${stub.url}/things`,
): Promise<unknown> {
  return readForChanged(seen, plugin, url, options());
}

describe("readForChanged", () => {
  it("answers Google's JSON, and an empty body as undefined, with the token as a bearer", async () => {
    const seen = look();
    expect(await google(seen.context)).toEqual({ ok: true });
    expect(stub.api[0]?.authorization).toBe(
      "Bearer ya29.access-token-number-1",
    );
    stub.onApi = () => ({ status: 204, text: "" });
    expect(await google(seen.context)).toBeUndefined();
  });

  it("holds nothing: no condition, no state, no account check and no log line", async () => {
    const seen = look();
    await google(seen.context);
    expect(seen.conditions.size).toBe(0);
    expect(seen.state.size).toBe(0);
    expect(seen.lines).toEqual([]);
    expect(stub.userinfo).toHaveLength(0);
  });

  it("shares the process's grant, so a run after it asks Marfa for no new token", async () => {
    await google(look().context);
    await google(look().context);
    expect(stub.token).toHaveLength(1);
    const run = captured(stub);
    await connectGoogle(
      run.context,
      { plugin, source: plugin, scopes: [scope], types: ["google.test.entry"] },
      options(),
    ).ready();
    expect(stub.token).toHaveLength(1);
  });

  it("sends once more with a new token where Google answers 401", async () => {
    stub.onApi = (call) =>
      stub.api.length === 1
        ? { status: 401, json: {} }
        : { json: { ok: call.path } };
    expect(await google(look().context)).toEqual({ ok: "/things" });
    expect(stub.token).toHaveLength(2);
    expect(stub.api.map((call) => call.authorization)).toEqual([
      "Bearer ya29.access-token-number-1",
      "Bearer ya29.access-token-number-2",
    ]);
  });

  it("throws a GoogleError for a 401 that comes twice, after sending only twice", async () => {
    stub.onApi = () => ({
      status: 401,
      json: { error: { code: 401, message: "Invalid Credentials" } },
    });
    const error = await failed(google(look().context));
    expect(error).toBeInstanceOf(GoogleError);
    expect((error as GoogleError).kind).toBe("refused");
    expect((error as GoogleError).status).toBe(401);
    expect(stub.api).toHaveLength(2);
  });

  it("throws a GoogleError for another failure, naming what Google said", async () => {
    stub.onApi = () => ({
      status: 404,
      json: { error: { code: 404, message: "Not Found" } },
    });
    const error = await failed(google(look().context));
    expect((error as GoogleError).status).toBe(404);
    expect((error as GoogleError).message).toContain("Not Found");
  });

  it("sends the token only to Google's own hosts, and asks Marfa for none", async () => {
    const seen = look();
    for (const url of [
      "https://evil.example/steal",
      "http://www.googleapis.com/x",
      "https://googleapis.com.evil.example/x",
    ]) {
      await expect(google(seen.context, url)).rejects.toThrow(
        /will not send a Google access token/,
      );
    }
    expect(stub.token).toHaveLength(0);
    expect(stub.api).toHaveLength(0);
  });

  it("throws the sign-in refusal as a GoogleError, raising no condition and stopping nothing", async () => {
    const seen = look();
    stub.onToken = () => refusedDoor(409, "connector_not_signed_in");
    const error = await failed(google(seen.context));
    expect(error).toBeInstanceOf(GoogleError);
    expect(error).not.toBeInstanceOf(SettingsRefused);
    expect((error as GoogleError).kind).toBe("sign-in");
    expect(seen.conditions.size).toBe(0);
    expect(stub.api).toHaveLength(0);
  });

  it("throws the refusal of a grant Google ended, raising no condition", async () => {
    const seen = look();
    stub.onToken = () =>
      refusedDoor(409, "connector_sign_in_required", {
        reason: "invalid_grant",
      });
    const error = await failed(google(seen.context));
    expect((error as GoogleError).kind).toBe("reconnect");
    expect(seen.conditions.size).toBe(0);
  });

  it("throws what the kit throws where Marfa does not answer", async () => {
    stub.onToken = () => refusedDoor(503, "unavailable");
    const error = await failed(google(look().context));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(GoogleError);
    expect(stub.api).toHaveLength(0);
  });

  it("stops with the look's signal while the token is asked for", async () => {
    const control = new AbortController();
    const seen: GoogleLook = {
      accessToken: () =>
        new Promise((_resolve, reject) => {
          control.signal.addEventListener("abort", () => {
            reject(control.signal.reason as Error);
          });
        }),
      signal: control.signal,
    };
    const pending = failed(google(seen));
    setTimeout(() => {
      control.abort(new Error("ten seconds passed"));
    }, 20);
    expect(((await pending) as Error).message).toBe("ten seconds passed");
    expect(stub.api).toHaveLength(0);
  });

  it("stops with the look's signal while Google is asked", async () => {
    stub.onApi = () => ({ hang: true });
    const control = new AbortController();
    const pending = failed(
      google({ accessToken: () => stub.ask(), signal: control.signal }),
    );
    setTimeout(() => {
      control.abort(new Error("ten seconds passed"));
    }, 30);
    expect(((await pending) as Error).message).toBe("ten seconds passed");
  });

  it("leaves a refusal it saw for a run to see for itself, which asks Marfa and raises its condition", async () => {
    stub.onToken = () =>
      refusedDoor(
        503,
        "connector_sign_in_unavailable",
        { reason: "timeout" },
        { "Retry-After": "120" },
      );
    const error = await failed(google(look().context));
    expect((error as GoogleError).kind).toBe("passing");
    expect(stub.token).toHaveLength(1);

    stub.onToken = () => refusedDoor(409, "connector_not_signed_in");
    const run = captured(stub);
    const refused = await failed(
      connectGoogle(
        run.context,
        {
          plugin,
          source: plugin,
          scopes: [scope],
          types: ["google.test.entry"],
        },
        options(),
      ).ready(),
    );
    expect(refused).toBeInstanceOf(SettingsRefused);
    expect(stub.token).toHaveLength(2);
    expect(run.conditions.size).toBe(1);
  });

  it("honors a wait Marfa asked for in a run, and does not ask before it", async () => {
    stub.onToken = () =>
      refusedDoor(
        503,
        "connector_sign_in_unavailable",
        { reason: "timeout" },
        { "Retry-After": "120" },
      );
    await failed(
      connectGoogle(
        captured(stub).context,
        {
          plugin,
          source: plugin,
          scopes: [scope],
          types: ["google.test.entry"],
        },
        options(),
      ).ready(),
    );
    const error = await failed(google(look().context));
    expect((error as GoogleError).kind).toBe("passing");
    expect(stub.token).toHaveLength(1);
    time += 121_000;
    stub.onToken = () => undefined;
    expect(await google(look().context)).toEqual({ ok: true });
    expect(stub.token).toHaveLength(2);
  });
});
