import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsRefused } from "@withmarfa/connector";
import {
  BridgeConflict,
  BridgeNotFound,
  BridgeOutcomeUnknown,
  BridgeRefused,
  BridgeRejected,
  BridgeSnapshotExpired,
  BridgeUnavailable,
  BridgeUnreachable,
  NotTheBridge,
  connectBridge,
  largestBody,
} from "../src/index.js";
import {
  BridgeStub,
  everything,
  thrown,
  vectorKey,
  type Answer,
} from "./stub.js";

const plugin = "apple-reminders";
const create = "/v1/reminders/reminders";
// Something of the owner's that no error may repeat.
const title = "Buy a present for Ada";
const body = { request: "0b6f3f0c-6a51-4a0e-9d0b-3c1f5a7e2d10", title };

let stub: BridgeStub;

beforeEach(async () => {
  stub = await new BridgeStub().start();
});
afterEach(async () => {
  await stub.stop();
});

function client(extra: Partial<Parameters<typeof connectBridge>[0]> = {}) {
  return connectBridge({
    plugin,
    key: vectorKey,
    port: stub.listening,
    signal: new AbortController().signal,
    ...extra,
  });
}

function signed(status: number, answer: object): Answer {
  return { status, body: JSON.stringify(answer) };
}

function quiet(error: unknown): unknown {
  expect(everything(error)).not.toContain(vectorKey);
  expect(everything(error)).not.toContain(vectorKey.slice(5));
  expect(everything(error)).not.toContain(title);
  return error;
}

const reminder = { etag: "e2", id: "6A2C", title: "As the phone left it" };

describe("a write the bridge answers", () => {
  it("returns the parsed body of a signed 200, whatever it holds", async () => {
    stub.answer = signed(200, { made: "new", notApplied: [], reminder });
    await expect(client().send(create, body)).resolves.toEqual({
      made: "new",
      notApplied: [],
      reminder,
    });
    stub.answer = signed(200, { reminder, restored: "already" });
    await expect(
      client().send("/v1/reminders/reminders/6A2C/restore", {
        request: body.request,
      }),
    ).resolves.toEqual({ reminder, restored: "already" });
  });

  it("signs the method, the target and the body as the protocol's vector does, and sends the body's bytes", async () => {
    const sent = { request: body.request, title: "Café" };
    await client({
      now: () => Date.parse("2025-12-05T12:00:00Z"),
      nonce: () => "00112233445566778899aabbccddeeff",
    }).send(create, sent);
    const seen = stub.seen[0];
    expect(seen?.method).toBe("POST");
    expect(seen?.target).toBe(create);
    expect(seen?.body.toString("utf8")).toBe(
      '{"request":"0b6f3f0c-6a51-4a0e-9d0b-3c1f5a7e2d10","title":"Café"}',
    );
    expect(seen?.headers.authorization).toBe(
      `MarfaBridge v1 plugin=${plugin}, ts=1764936000, nonce=00112233445566778899aabbccddeeff, sig=ck8_7NklbuL9bKP5NjO_hbfh2WJYZLPikTBjBuxalOU`,
    );
    expect(seen?.headers["content-length"]).toBe("66");
    expect(seen?.headers["content-type"]).toBe("application/json");
    expect(seen?.headers["transfer-encoding"]).toBeUndefined();
    expect(seen?.headers.origin).toBeUndefined();
    expect(seen?.headers.host).toBe(`127.0.0.1:${String(stub.listening)}`);
  });

  it("throws BridgeConflict for a 409 conflict, with the reminder or list the bridge holds now", async () => {
    stub.answer = signed(409, {
      error: "conflict",
      message: "The reminder changed in Reminders.",
      reminder,
    });
    const error = await thrown(
      client().send("/v1/reminders/reminders/6A2C/change", body),
    );
    expect(error).toBeInstanceOf(BridgeConflict);
    expect(error).toMatchObject({
      message: "The reminder changed in Reminders.",
      reminder,
      list: undefined,
    });
    quiet(error);

    const list = { etag: "l2", id: "0F8E", name: "Home" };
    stub.answer = signed(409, { error: "conflict", list });
    expect(
      await thrown(client().send("/v1/reminders/lists/0F8E/change", body)),
    ).toMatchObject({ list, reminder: undefined });
  });

  it("throws BridgeSnapshotExpired for a 409 snapshot_expired on a read, as a BridgeUnavailable that may be tried again", async () => {
    stub.answer = signed(409, {
      error: "snapshot_expired",
      message: "Read the library again from its first page.",
    });
    const error = await thrown(
      client().get("/v1/reminders/library?page=2&snapshot=a1"),
    );
    expect(error).toBeInstanceOf(BridgeSnapshotExpired);
    expect(error).toBeInstanceOf(BridgeUnavailable);
    expect(error).toMatchObject({
      reason: "snapshot_expired",
      retry: true,
      message: "Read the library again from its first page.",
    });
  });

  it("throws BridgeNotFound for a signed 404", async () => {
    stub.answer = signed(404, {
      error: "not_found",
      message: "Reminders holds no such reminder.",
    });
    const error = await thrown(
      client().send("/v1/reminders/reminders/6A2C/delete", body),
    );
    expect(error).toBeInstanceOf(BridgeNotFound);
    expect(error).toBeInstanceOf(BridgeUnavailable);
    expect(error).toMatchObject({
      reason: "not_found",
      retry: false,
      message: "Reminders holds no such reminder.",
    });
    quiet(error);
  });

  it("throws BridgeRejected for a signed 422, with the bridge's code and message", async () => {
    stub.answer = signed(422, {
      code: "shared_list",
      error: "rejected",
      message: "The list Family is shared, so Marfa does not change it.",
    });
    const error = await thrown(client().send(create, body));
    expect(error).toBeInstanceOf(BridgeRejected);
    expect(error).toMatchObject({
      code: "shared_list",
      message: "The list Family is shared, so Marfa does not change it.",
    });
    quiet(error);

    stub.answer = signed(422, { error: "repeating_needs_occurrence" });
    expect(await thrown(client().send(create, body))).toMatchObject({
      code: "repeating_needs_occurrence",
      message: "The Apple bridge answered 422 repeating_needs_occurrence.",
    });
  });

  it("keeps BridgeUnavailable for a 503, with the reason reminders_access, and for a replay and a full nonce cache", async () => {
    stub.answer = signed(503, {
      error: "unavailable",
      message: "Allow Apple Bridge to change Reminders.",
      reason: "reminders_access",
      retry: false,
    });
    const error = await thrown(client().send(create, body));
    expect(error).toBeInstanceOf(BridgeUnavailable);
    expect(error).toMatchObject({ reason: "reminders_access", retry: false });
    quiet(error);

    stub.answer = signed(401, { error: "replay" });
    expect(await thrown(client().send(create, body))).toMatchObject({
      reason: "replay",
      retry: true,
    });
    stub.answer = signed(429, { error: "rate_limited" });
    expect(await thrown(client().send(create, body))).toMatchObject({
      reason: "rate_limited",
      retry: true,
    });
  });

  it("refuses a signed 403 as the key's, so the process exits 4", async () => {
    stub.answer = signed(403, {
      error: "wrong_app",
      message: "apple-reminders may not change Notes.",
    });
    const error = await thrown(client().send(create, body));
    expect(error).toBeInstanceOf(BridgeRefused);
    expect(error).toBeInstanceOf(SettingsRefused);
  });
});

describe("a write whose outcome no signed answer gives", () => {
  it("throws BridgeOutcomeUnknown for a signed 504 outcome_unknown, with the bridge's words", async () => {
    stub.answer = signed(504, {
      error: "outcome_unknown",
      message: "Reminders did not finish in time.",
    });
    const error = await thrown(client().send(create, body));
    expect(error).toBeInstanceOf(BridgeOutcomeUnknown);
    expect((error as Error).message).toBe("Reminders did not finish in time.");
    quiet(error);
  });

  it("carries the identifier a signed 504 outcome_unknown names, and none from another answer", async () => {
    const id = "4D0A6B8C-1E2F-4A3B-9C4D-5E6F7A8B9C0D";
    for (const [answer, named] of [
      [signed(504, { error: "outcome_unknown", id }), id],
      [signed(504, { error: "outcome_unknown" }), undefined],
      [signed(504, { error: "gateway", id }), undefined],
    ] as const) {
      stub.answer = answer;
      const error = await thrown(client().send(create, body));
      expect(error).toBeInstanceOf(BridgeOutcomeUnknown);
      expect((error as BridgeOutcomeUnknown).id).toBe(named);
    }
  });

  it("throws it when no answer comes in time, where a read throws BridgeUnreachable", async () => {
    stub.answer = { status: 200, body: "{}", hang: true };
    const error = await thrown(client({ timeoutMs: 100 }).send(create, body));
    expect(error).toBeInstanceOf(BridgeOutcomeUnknown);
    quiet(error);
    expect(stub.seen[0]?.body.toString("utf8")).toBe(JSON.stringify(body));
    expect(
      await thrown(client({ timeoutMs: 100 }).get("/v1/status")),
    ).toBeInstanceOf(BridgeUnreachable);
  });

  it("throws it when the connection drops after the request arrived", async () => {
    stub.answer = { status: 200, body: "{}", drop: true };
    const error = await thrown(client().send(create, body));
    expect(error).toBeInstanceOf(BridgeOutcomeUnknown);
    quiet(error);
    expect(stub.seen[0]?.body.toString("utf8")).toBe(JSON.stringify(body));
  });

  it("throws it for a signed answer that is neither a JSON 200, a 4xx nor a 503", async () => {
    for (const answer of [
      { status: 200, body: "<html>" },
      { status: 204, body: "" },
      signed(500, { error: "internal", message: "Something broke." }),
      signed(504, { error: "gateway" }),
    ]) {
      stub.answer = answer;
      const error = await thrown(client().send(create, body));
      expect(error, String(answer.status)).toBeInstanceOf(BridgeOutcomeUnknown);
      expect((error as Error).message).toBe(
        "The Apple bridge did not say whether it made the change, so it may or may not be in the app.",
      );
    }
  });

  it("throws BridgeUnreachable when nothing listens, since nothing was sent", async () => {
    const port = stub.listening;
    await stub.stop();
    const error = await thrown(client({ port }).send(create, body));
    expect(error).toBeInstanceOf(BridgeUnreachable);
    quiet(error);
    stub = await new BridgeStub().start();
  });
});

describe("a write's answer the key did not sign", () => {
  it("throws NotTheBridge for an unsigned or wrongly signed answer, and for a body changed after signing", async () => {
    for (const answer of [
      { status: 200, body: '{"made":"new"}', signature: "none" },
      { status: 200, body: '{"made":"new"}', signature: "wrong" },
      { status: 409, body: '{"error":"conflict"}', signature: "none" },
      { status: 422, body: '{"code":"shared_list"}', signature: "wrong" },
      {
        status: 200,
        body: '{"made":"new","reminder":{"title":"Forged"}}',
        signedBody: '{"made":"new","reminder":{"title":"True"}}',
      },
    ] satisfies Answer[]) {
      stub.answer = answer;
      const error = await thrown(client().send(create, body));
      expect(error, JSON.stringify(answer)).toBeInstanceOf(NotTheBridge);
      quiet(error);
    }
    stub.answer = signed(200, { made: "new" });
    await expect(client().send(create, body)).resolves.toEqual({ made: "new" });
  });

  it("refuses an unsigned 401 as the key being refused", async () => {
    stub.answer = {
      status: 401,
      body: '{"error":"not_approved"}',
      signature: "none",
    };
    expect(await thrown(client().send(create, body))).toBeInstanceOf(
      BridgeRefused,
    );
  });
});

describe("a write that is not sent", () => {
  it("refuses a body over 64 KiB as BridgeRejected, and sends one of exactly 64 KiB", async () => {
    const padded = (bytes: number): { title: string } => ({
      title: title + "x".repeat(bytes - title.length - '{"title":""}'.length),
    });
    const error = await thrown(client().send(create, padded(largestBody + 1)));
    expect(error).toBeInstanceOf(BridgeRejected);
    expect(error).toMatchObject({ code: "too_large" });
    quiet(error);
    expect(stub.seen).toHaveLength(0);

    await client().send(create, padded(largestBody));
    expect(stub.seen[0]?.body.byteLength).toBe(65_536);
  });

  it("counts a body's bytes, not its characters", async () => {
    const error = await thrown(
      client().send(create, { title: "é".repeat(largestBody / 2) }),
    );
    expect(error).toBeInstanceOf(BridgeRejected);
    expect(stub.seen).toHaveLength(0);
  });

  it("refuses a body that is not a JSON value, without naming what it holds", async () => {
    const circular: Record<string, unknown> = {};
    circular["ownersSecretKey"] = circular;
    for (const bad of [undefined, () => 1, circular, { size: 1n }]) {
      const error = await thrown(client().send(create, bad));
      expect((error as Error).message).toBe(
        "an Apple bridge request body is a JSON value",
      );
      expect(everything(error)).not.toContain("ownersSecretKey");
    }
    expect(stub.seen).toHaveLength(0);
  });

  it("refuses a target the bridge would not take", async () => {
    await expect(client().send("/v1/reminders/../notes", body)).rejects.toThrow(
      /target/,
    );
    expect(stub.seen).toHaveLength(0);
  });
});

describe("the run's stop during a write", () => {
  const stopping = new Error("stopping");

  it("is thrown as itself, over every error the write would have thrown", async () => {
    const answers: Record<string, Answer> = {
      conflict: signed(409, { error: "conflict", reminder }),
      rejected: signed(422, { code: "shared_list" }),
      "not found": signed(404, { error: "not_found" }),
      "outcome unknown": signed(504, { error: "outcome_unknown" }),
      unavailable: signed(503, { reason: "reminders_access" }),
      unsigned: { status: 200, body: "{}", signature: "none" },
      dropped: { status: 200, body: "{}", drop: true },
      silent: { status: 200, body: "{}", hang: true },
    };
    for (const [name, answer] of Object.entries(answers)) {
      const stop = new AbortController();
      stub.answer = answer;
      stub.arrived = () => {
        stop.abort(stopping);
      };
      const error = await thrown(
        client({ signal: stop.signal }).send(create, body),
      );
      expect(error, name).toBe(stopping);
    }
    expect(stub.seen).toHaveLength(Object.keys(answers).length);
  });

  it("is thrown as itself when nothing listens", async () => {
    const port = stub.listening;
    await stub.stop();
    const stop = new AbortController();
    stop.abort(stopping);
    expect(
      await thrown(client({ port, signal: stop.signal }).send(create, body)),
    ).toBe(stopping);
    stub = await new BridgeStub().start();
  });
});
