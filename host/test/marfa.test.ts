import { describe, expect, it } from "vitest";
import { hostApi, redeem, RedeemRefused } from "../src/marfa.js";
import { assigned, marfaAnswer } from "./helpers.js";

function recorder(...answers: Response[]) {
  const sent: {
    method: string;
    url: string;
    auth: string | null;
    body: unknown;
  }[] = [];
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const text = await request.text();
    sent.push({
      method: request.method,
      url: request.url,
      auth: request.headers.get("authorization"),
      body: text === "" ? undefined : JSON.parse(text),
    });
    const answer = answers.shift();
    if (answer === undefined) throw new Error("no answer scripted");
    return answer;
  };
  return { send, sent };
}

describe("the connector host's calls to Marfa", () => {
  it("redeems a link's code with no credential, keeping the host's identity and key", async () => {
    const { send, sent } = recorder(
      marfaAnswer(201, {
        host: { id: "host-1", name: "Studio Mac" },
        key: "marfa_k1_host",
        key_id: "key-1",
      }),
    );
    await expect(
      redeem("https://marfa.example.com", "the-code", send),
    ).resolves.toEqual({
      host: { id: "host-1", name: "Studio Mac" },
      key: "marfa_k1_host",
    });
    expect(sent).toEqual([
      {
        method: "POST",
        url: "https://marfa.example.com/connector-hosts/redeem",
        auth: null,
        body: { code: "the-code" },
      },
    ]);
  });

  it.each([
    [
      404,
      "it was used already, it is more than 15 minutes old, or a newer link replaced it",
    ],
    [429, "too many tries from this address"],
    [400, "did not take the link's code"],
    [500, "answered 500 internal to the link"],
  ])("explains a refused redeem answered %i", async (status, said) => {
    const { send } = recorder(
      marfaAnswer(status, {
        error: { code: status === 500 ? "internal" : "x" },
      }),
    );
    const refused = await redeem(
      "https://marfa.example.com",
      "code",
      send,
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(RedeemRefused);
    expect((refused as Error).message).toContain(said);
  });

  it("explains a redeem that reached no server", async () => {
    const send: typeof fetch = () =>
      Promise.reject(new TypeError("fetch failed"));
    await expect(
      redeem("https://marfa.example.com", "code", send),
    ).rejects.toThrow(
      "Could not reach Marfa at https://marfa.example.com: fetch failed",
    );
  });

  it("asks for its connectors with its own key, and reads 401 as unlinked", async () => {
    const self = {
      id: "host-1",
      name: "Studio Mac",
      connectors: [assigned("rss", "0.0.1", undefined)],
    };
    const { send, sent } = recorder(
      marfaAnswer(200, self),
      marfaAnswer(401, { error: { code: "unauthorized" } }),
      marfaAnswer(503, { error: { code: "unavailable" } }),
    );
    const api = hostApi("https://marfa.example.com", "marfa_k1_host", send);
    await expect(api.self()).resolves.toEqual({ kind: "ok", self });
    await expect(api.self()).resolves.toEqual({ kind: "unlinked" });
    await expect(api.self()).resolves.toEqual({
      kind: "failed",
      reason: "503 unavailable",
    });
    expect(sent.map((one) => [one.method, one.url, one.auth])).toEqual(
      Array.from({ length: 3 }, () => [
        "GET",
        "https://marfa.example.com/connector-hosts/self",
        "Bearer marfa_k1_host",
      ]),
    );
  });

  it("mints a connector's key through its own door, and reads 404 as unassigned", async () => {
    const { send, sent } = recorder(
      marfaAnswer(201, {
        plugin: "rss",
        key: "marfa_k1_rss",
        key_id: "key-2",
        source: "rss",
      }),
      marfaAnswer(404, { error: { code: "plugin_not_found" } }),
    );
    const api = hostApi("https://marfa.example.com", "marfa_k1_host", send);
    await expect(api.mint("rss")).resolves.toEqual({
      kind: "ok",
      key: "marfa_k1_rss",
      keyId: "key-2",
    });
    await expect(api.mint("rss")).resolves.toEqual({ kind: "unassigned" });
    expect(sent[0]).toMatchObject({
      method: "POST",
      url: "https://marfa.example.com/connector-hosts/self/connectors/rss/key",
      auth: "Bearer marfa_k1_host",
    });
  });

  it("reports the observed mode with the host key and checks the acknowledgement", async () => {
    const { send, sent } = recorder(
      marfaAnswer(200, { mode: "on", warning: null }),
      marfaAnswer(200, { mode: "off", warning: "fallback" }),
      marfaAnswer(409, { error: { code: "conflict" } }),
    );
    const api = hostApi("https://marfa.example.com", "host-token", send);
    await api.reportSandbox("rss", "key-2", "on", 7);
    await expect(api.reportSandbox("rss", "key-2", "on", 7)).rejects.toThrow();
    await expect(api.reportSandbox("rss", "old-key", "off", 6)).resolves.toBe(
      "conflict",
    );
    expect(sent[0]).toEqual({
      method: "PUT",
      url: "https://marfa.example.com/connector-hosts/self/connectors/rss/sandbox",
      auth: "Bearer host-token",
      body: { key_id: "key-2", mode: "on", start_sequence: 7 },
    });
  });

  it("confirms a cached key's identity using that credential", async () => {
    const { send, sent } = recorder(marfaAnswer(200, { id: "held-id" }));
    const api = hostApi("https://marfa.example.com", "host-token", send);
    await expect(
      api.connectorKeyId("cached-token", new AbortController().signal),
    ).resolves.toBe("held-id");
    expect(sent[0]).toEqual({
      method: "GET",
      url: "https://marfa.example.com/keys/current",
      auth: "Bearer cached-token",
      body: undefined,
    });
  });

  it("registers with the connector's own key, as the kit does, and reports one failed run", async () => {
    const { send, sent } = recorder(
      marfaAnswer(201, { id: "reg-1", name: "rss" }),
      marfaAnswer(201, { id: "run-1" }),
    );
    const api = hostApi("https://marfa.example.com", "marfa_k1_host", send);
    await api.reportStartFailure({
      plugin: "rss",
      key: "marfa_k1_rss",
      readOnlyTypes: ["rss.entry"],
      at: new Date("2026-11-23T09:00:00Z"),
      error:
        "The connector's process exited 1 (it failed) before it registered",
    });
    expect(sent).toEqual([
      {
        method: "POST",
        url: "https://marfa.example.com/connectors",
        auth: "Bearer marfa_k1_rss",
        body: { name: "rss", read_only_types: ["rss.entry"] },
      },
      {
        method: "POST",
        url: "https://marfa.example.com/connectors/reg-1/runs",
        auth: "Bearer marfa_k1_rss",
        body: {
          outcome: "failed",
          started_at: "2026-11-23T09:00:00.000Z",
          finished_at: "2026-11-23T09:00:00.000Z",
          error:
            "The connector's process exited 1 (it failed) before it registered",
        },
      },
    ]);
  });

  describe("reading a connector's private hosts", () => {
    const setting = (over: Record<string, unknown>) => ({
      name: "rss_private_hosts",
      kind: "text",
      secret: false,
      required: false,
      multiline: false,
      value: "nas.example",
      set: true,
      unreadable: false,
      ...over,
    });
    const answered = async (settings: unknown[]) => {
      const { send, sent } = recorder(
        marfaAnswer(200, { plugin: "rss", settings, missing: [] }),
      );
      const value = await hostApi(
        "https://marfa.example.com",
        "marfa_k1_host",
        send,
      ).privateHosts(
        "reg-1",
        "marfa_k1_connector",
        "rss_private_hosts",
        AbortSignal.timeout(5000),
      );
      return { value, sent };
    };

    it("reads the connector's own settings with its own key, and gives the value", async () => {
      const { value, sent } = await answered([
        setting({ name: "rss_token", secret: true, value: "a secret" }),
        setting({}),
      ]);
      expect(value).toBe("nas.example");
      expect(sent).toEqual([
        {
          method: "GET",
          url: "https://marfa.example.com/connectors/reg-1/settings",
          auth: "Bearer marfa_k1_connector",
          body: undefined,
        },
      ]);
    });

    it.each([
      ["defaulted", { set: false, value: "nas.example" }],
      ["set but empty", { value: "" }],
      ["set to spaces", { value: "  " }],
      ["not text", { value: 1 }],
      ["unreadable", { set: false, value: null, unreadable: true }],
    ])("gives nothing while the setting is %s", async (_, over) => {
      expect((await answered([setting(over)])).value).toBeUndefined();
    });

    it("gives nothing when the setting is not there", async () => {
      expect(
        (await answered([setting({ name: "podcasts_private_hosts" })])).value,
      ).toBeUndefined();
    });

    it("throws when Marfa refuses the read", async () => {
      const { send } = recorder(
        marfaAnswer(404, { error: { code: "not_found", message: "no" } }),
      );
      await expect(
        hostApi(
          "https://marfa.example.com",
          "marfa_k1_host",
          send,
        ).privateHosts(
          "reg-1",
          "marfa_k1_connector",
          "rss_private_hosts",
          AbortSignal.timeout(5000),
        ),
      ).rejects.toThrow("404 not_found");
    });

    it("stops at its deadline", async () => {
      // A dependent signal that nothing holds can be collected before it aborts; fetch holds the one it is given.
      const held: AbortSignal[] = [];
      const send: typeof fetch = (input) =>
        new Promise((_, reject) => {
          const { signal } = input as Request;
          held.push(signal);
          signal.addEventListener("abort", () => {
            reject(signal.reason as Error);
          });
        });
      await expect(
        hostApi(
          "https://marfa.example.com",
          "marfa_k1_host",
          send,
        ).privateHosts(
          "reg-1",
          "marfa_k1_connector",
          "rss_private_hosts",
          AbortSignal.timeout(50),
        ),
      ).rejects.toThrow();
    });
  });
});
