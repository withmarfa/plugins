import { describe, expect, it, vi } from "vitest";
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

  describe("asking what the host runs", () => {
    const origin = "https://marfa.example.com";
    const ours = "019f0000-0000-7000-8000-000000000001";
    const self = {
      id: "host-1",
      name: "Studio Mac",
      connectors: [assigned("rss", "0.0.1", undefined)],
    };
    const accepted = () => marfaAnswer(200, self);
    const refused = () => marfaAnswer(401, { error: { code: "unauthorized" } });
    const named = (id: unknown) =>
      marfaAnswer(200, { name: "Marfa", instance_id: id });
    const asking = (id: string | undefined, ...answers: Response[]) => {
      const { send, sent } = recorder(...answers);
      const kept: string[] = [];
      const api = hostApi(origin, "marfa_k1_host", send, {
        id,
        keep: (one) => kept.push(one),
      });
      return {
        api,
        kept,
        asked: () => sent.map((one) => [one.method, one.url, one.auth]),
      };
    };
    const own = [
      "GET",
      `${origin}/connector-hosts/self`,
      "Bearer marfa_k1_host",
    ];
    const root = ["GET", `${origin}/`, null];

    it("asks with its own key, and only once while Marfa accepts it", async () => {
      const { api, asked } = asking(
        ours,
        accepted(),
        marfaAnswer(503, { error: { code: "unavailable" } }),
      );
      await expect(api.self()).resolves.toEqual({ kind: "ok", self });
      await expect(api.self()).resolves.toEqual({
        kind: "failed",
        reason: "503 unavailable",
      });
      expect(asked()).toEqual([own, own]);
    });

    it("keeps the ID of the Marfa that accepts its key, once", async () => {
      const { api, asked, kept } = asking(
        undefined,
        accepted(),
        named(ours),
        accepted(),
        accepted(),
      );
      await expect(api.self()).resolves.toEqual({ kind: "ok", self });
      await expect(api.self()).resolves.toEqual({ kind: "ok", self });
      expect(kept).toEqual([ours]);
      expect(asked()).toEqual([own, root, own, own]);
    });

    it("keeps no ID that another Marfa can have given, and none it was not given", async () => {
      const { api, kept } = asking(
        undefined,
        ...[accepted(), named("another"), refused()],
        ...[accepted(), named(undefined)],
        ...[accepted(), marfaAnswer(500, { error: { code: "internal" } })],
      );
      for (let n = 0; n < 3; n++)
        await expect(api.self()).resolves.toEqual({ kind: "ok", self });
      expect(kept).toEqual([]);
    });

    it("reads a refusal as unlinked only from the Marfa it is linked to", async () => {
      const { api, asked } = asking(ours, refused(), named(ours), refused());
      await expect(api.self()).resolves.toEqual({ kind: "unlinked" });
      expect(asked()).toEqual([own, root, own]);
    });

    it.each([
      ["another ID", ours, named("another"), "another Marfa answers at"],
      ["no ID", ours, named(undefined), "its answer named no instance_id"],
      [
        "an error",
        ours,
        marfaAnswer(503, { error: { code: "unavailable" } }),
        "did not say which Marfa it is (503 unavailable)",
      ],
      [
        "another server's page",
        ours,
        new Response("<h1>Hello</h1>", { status: 200 }),
        "but not as Marfa",
      ],
      [
        "any ID while the host knows none",
        undefined,
        named(ours),
        "does not know which Marfa it is linked to",
      ],
    ])(
      "reads a refusal as a stranger's when the address gives %s",
      async (_, id, root, reason) => {
        const { api, kept } = asking(id, refused(), root, refused());
        await expect(api.self()).resolves.toEqual({
          kind: "stranger",
          reason: expect.stringContaining(reason) as string,
        });
        expect(kept).toEqual([]);
      },
    );

    it("goes on when its own Marfa takes the other's place between two requests", async () => {
      const { api } = asking(ours, refused(), named(ours), accepted());
      await expect(api.self()).resolves.toEqual({ kind: "ok", self });
    });

    it("reads nothing into a refusal when nothing answers the second time", async () => {
      const { api } = asking(ours, refused(), named(ours));
      await expect(api.self()).resolves.toEqual({
        kind: "failed",
        reason: "no answer scripted",
      });
    });

    it("gives all the requests of one poll a single deadline", async () => {
      const deadlines: AbortController[] = [];
      const timeout = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementation(() => {
          const deadline = new AbortController();
          deadlines.push(deadline);
          return deadline.signal;
        });
      try {
        let asked = 0;
        const api = hostApi(
          origin,
          "marfa_k1_host",
          (input) => {
            asked += 1;
            if (asked === 1) return Promise.resolve(refused());
            const { signal } = input as Request;
            return new Promise((_, reject) => {
              const end = (): void => {
                reject(new Error("the deadline passed"));
              };
              if (signal.aborted) end();
              signal.addEventListener("abort", end);
              deadlines[0]?.abort();
            });
          },
          { id: ours, keep: () => undefined },
        );
        await expect(api.self()).resolves.toEqual({
          kind: "failed",
          reason: "the deadline passed",
        });
      } finally {
        timeout.mockRestore();
      }
    });
  });

  describe("when another server answers in Marfa's place", () => {
    const html = (status: number) => (): Promise<Response> =>
      Promise.resolve(
        new Response("<h1>Sign in</h1>", {
          status,
          headers: { "Content-Type": "text/html" },
        }),
      );
    const origin = "https://marfa.example.com";
    const answered = (status: number): string =>
      `${origin} answered ${String(status)}, but not as Marfa`;

    it.each([200, 401, 403, 404, 409, 502])(
      "takes its %i for no answer about the host or a connector, and says what answered",
      async (status) => {
        const api = hostApi(origin, "marfa_k1_host", html(status));
        for (const answer of [await api.self(), await api.mint("rss")]) {
          expect(answer.kind).toBe("failed");
          expect(answer).toHaveProperty(
            "reason",
            expect.stringContaining(answered(status)),
          );
        }
        const signal = AbortSignal.timeout(5000);
        for (const asked of [
          api.connectorKeyId("marfa_k1_rss", signal),
          api.reportSandbox("rss", "key-2", "on", 1),
          api.registration("reg-1", "marfa_k1_rss"),
          api.settingsDigest("reg-1", "marfa_k1_rss", signal),
          api.signInAnswer("reg-1", "marfa_k1_rss", signal),
          api.privateHosts(
            "reg-1",
            "marfa_k1_rss",
            "rss_private_hosts",
            signal,
          ),
          api.reportStartFailure({
            key: "marfa_k1_rss",
            registration: { name: "rss", description: null, readOnlyTypes: [] },
            at: new Date(),
            version: "0.0.1",
            error: "it failed",
            ran: true,
          }),
        ])
          await expect(asked).rejects.toThrow(answered(status));
        await expect(redeem(origin, "code", html(status))).rejects.toThrow(
          answered(status),
        );
      },
    );

    it.each([200, 401, 403, 404])(
      "says of its %i to let this host reach Marfa directly",
      async (status) => {
        await expect(redeem(origin, "code", html(status))).rejects.toThrow(
          "removing the header. Let this host reach Marfa there directly. Install again with the same link once Marfa answers there.",
        );
      },
    );

    it.each([409, 413, 502])(
      "says of its %i only where it comes from",
      async (status) => {
        await expect(redeem(origin, "code", html(status))).rejects.toThrow(
          `${answered(status)}: the answer has no X-Marfa-Contract header, so it came from a proxy in front of Marfa or from another server at this address. Install again with the same link once Marfa answers there.`,
        );
      },
    );

    it.each([
      ["another code", { error: { code: "setup_proof_invalid" } }],
      ["no code", undefined],
    ])(
      "takes a 401 of Marfa's with %s for no refusal of the key",
      async (_, body) => {
        const api = hostApi(origin, "marfa_k1_host", () =>
          Promise.resolve(marfaAnswer(401, body)),
        );
        expect((await api.self()).kind).toBe("failed");
        expect((await api.mint("rss")).kind).toBe("failed");
      },
    );

    it("says why nothing answered", async () => {
      const api = hostApi(origin, "marfa_k1_host", () =>
        Promise.reject(
          new TypeError("fetch failed", {
            cause: new Error("unexpected redirect"),
          }),
        ),
      );
      await expect(api.self()).resolves.toEqual({
        kind: "failed",
        reason: "fetch failed: unexpected redirect",
      });
    });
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

  describe("reporting a start that failed", () => {
    interface Run {
      outcome: string;
      error?: string;
      summary?: string;
      reported_at: string;
    }
    interface Held {
      id: string;
      key_id: string;
      name: string;
      description: string | null;
      read_only_types: string[];
      updated_at: string;
      last_run: Run | null;
    }

    // The doors of Marfa's that a connector's key reaches to report. The key sees another connector too, as one the owner gave more access does.
    function standIn() {
      let ticks = Date.parse("2026-11-23T09:00:00Z");
      const now = (): string => new Date((ticks += 1000)).toISOString();
      const row = (id: string, key_id: string): Held => ({
        id,
        key_id,
        name: "rss",
        description: null,
        read_only_types: [],
        updated_at: now(),
        last_run: null,
      });
      const held = [row("other", "key-9")];
      const runs: Run[] = [];
      const own = () => held.find((one) => one.key_id === "key-1");
      const register = (body: Partial<Held>): Held => {
        const mine =
          held.find((one) => one.id === "reg-1") ?? row("reg-1", "key-1");
        if (!held.includes(mine)) held.unshift(mine);
        return Object.assign(mine, {
          key_id: "key-1",
          description: null,
          read_only_types: [],
          updated_at: now(),
          ...body,
        });
      };
      const run = (body: Omit<Run, "reported_at">): void => {
        const mine = held.find((one) => one.id === "reg-1");
        if (mine === undefined) throw new Error("nothing is registered");
        mine.last_run = { ...body, reported_at: now() };
        runs.unshift(mine.last_run);
      };
      const send: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        expect(request.headers.get("authorization")).toBe(
          "Bearer marfa_k1_rss",
        );
        const text = await request.text();
        const body: unknown = text === "" ? {} : JSON.parse(text);
        const { pathname } = new URL(request.url);
        const posted = request.method === "POST";
        switch (pathname) {
          case "/keys/current":
            return marfaAnswer(200, { id: "key-1" });
          case "/connectors":
            return posted
              ? marfaAnswer(201, register(body as Partial<Held>))
              : marfaAnswer(200, { data: held });
          case "/connectors/reg-1":
            return marfaAnswer(200, own());
          case "/connectors/reg-1/runs":
            if (posted) run(body as Run);
            return marfaAnswer(200, posted ? { ok: true } : { data: runs });
          default:
            throw new Error(`${request.method} ${pathname} was not expected`);
        }
      };
      const api = hostApi("https://marfa.example.com", "marfa_k1_host", send);
      const report = (
        reason: string,
        {
          ran = false,
          version = "0.0.1",
          description = null,
        }: {
          ran?: boolean;
          version?: string;
          description?: string | null;
        } = {},
      ) =>
        api.reportStartFailure({
          key: "marfa_k1_rss",
          registration: {
            name: "rss",
            description,
            readOnlyTypes: ["rss.entry"],
          },
          at: new Date("2026-11-23T09:00:00Z"),
          version,
          error: `Version ${version} ${reason}`,
          ran,
        });
      return { api, report, register, run, runs, own };
    }

    it("registers with the connector's own key, and tells each error once until a run succeeds", async () => {
      const { report, run, runs, own } = standIn();
      expect(await report("no code")).toBe("reported");
      expect(own()).toMatchObject({
        name: "rss",
        description: null,
        read_only_types: ["rss.entry"],
        last_run: {
          outcome: "failed",
          started_at: "2026-11-23T09:00:00.000Z",
          finished_at: "2026-11-23T09:00:00.000Z",
          summary: "Reported by the connector host.",
          error: "Version 0.0.1 no code",
        },
      });
      expect(await report("no sandbox")).toBe("reported");
      expect(await report("no code")).toBe("known");
      run({ outcome: "succeeded" });
      expect(await report("no code")).toBe("reported");
      expect(runs).toHaveLength(4);
    });

    it("takes over what the last key registered as it was", async () => {
      const { api, report, register, run, runs, own } = standIn();
      register({ description: "Its own", read_only_types: ["rss.entry"] });
      expect(await api.registration("reg-1", "marfa_k1_rss")).toEqual({
        name: "rss",
        description: "Its own",
        readOnlyTypes: ["rss.entry"],
      });
      run({ outcome: "failed", error: "its own words" });
      Object.assign(own() ?? {}, { key_id: "key-0" });
      expect(await report("no code", { description: "Its own" })).toBe(
        "reported",
      );
      expect(own()).toMatchObject({ id: "reg-1", description: "Its own" });
      expect(runs).toHaveLength(2);
    });

    it("tells each version's failure, also one that an earlier version had or that it had before another version", async () => {
      const { report } = standIn();
      for (const version of ["0.0.2", "0.0.20", "0.0.2"]) {
        expect(await report("no code", { version })).toBe("reported");
        expect(await report("no sandbox", { version })).toBe("reported");
        expect(await report("no code", { version })).toBe("known");
      }
    });

    it("tells that a process ended until the connector has reported a failure since it registered", async () => {
      const { report, register, run } = standIn();
      const ended = (code: number) =>
        report(`exited ${String(code)}`, { ran: true });
      await report("no code");
      expect(await ended(1)).toBe("reported");
      register({ description: "Its own" });
      expect(await ended(2)).toBe("reported");
      register({ description: "Its own" });
      run({ outcome: "failed", error: "its own words" });
      expect(await ended(3)).toBe("known");
      run({ outcome: "succeeded" });
      expect(await ended(3)).toBe("reported");
      expect(await ended(3)).toBe("known");
      expect(await report("no sandbox")).toBe("reported");
    });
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

  describe("reading what a held connector waits on", () => {
    const origin = "https://marfa.example.com";
    const setting = (over: Record<string, unknown> = {}) => ({
      name: "rss_token",
      kind: "text",
      secret: true,
      required: true,
      multiline: false,
      value: "a secret",
      set: true,
      unreadable: false,
      ...over,
    });
    const digestOf = async (...settings: unknown[]) => {
      const { send, sent } = recorder(
        marfaAnswer(200, { plugin: "rss", settings, missing: [] }),
      );
      const digest = await hostApi(origin, "key", send).settingsDigest(
        "reg-1",
        "marfa_k1_connector",
        AbortSignal.timeout(5000),
      );
      return { digest, sent };
    };

    it("answers a digest of the settings, read with the connector's own key", async () => {
      const { digest, sent } = await digestOf(setting());
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      expect(sent).toEqual([
        {
          method: "GET",
          url: `${origin}/connectors/reg-1/settings`,
          auth: "Bearer marfa_k1_connector",
          body: undefined,
        },
      ]);
    });

    it.each([
      ["name", { name: "rss_other" }],
      ["value", { value: "another secret" }],
      ["set mark", { set: false }],
      ["unreadable mark", { unreadable: true }],
    ])("answers another digest for another %s", async (_, over) => {
      expect((await digestOf(setting(over))).digest).not.toBe(
        (await digestOf(setting())).digest,
      );
    });

    it("answers the same digest whatever order the settings come in", async () => {
      const other = setting({ name: "rss_url", value: "nas.example" });
      expect((await digestOf(other, setting())).digest).toBe(
        (await digestOf(setting(), other)).digest,
      );
    });

    it("answers a token or what the owner has to mend, and never the token", async () => {
      const { send, sent } = recorder(
        marfaAnswer(200, {
          access_token: "ya29.token",
          expires_at: "2026-11-23T10:00:00.000Z",
          scopes: [],
        }),
        marfaAnswer(409, { error: { code: "connector_sign_in_required" } }),
      );
      const api = hostApi(origin, "key", send);
      const ask = () =>
        api.signInAnswer(
          "reg-1",
          "marfa_k1_connector",
          AbortSignal.timeout(5000),
        );
      await expect(ask()).resolves.toBe("token");
      await expect(ask()).resolves.toBe("connector_sign_in_required");
      expect(sent[0]).toMatchObject({
        method: "POST",
        url: `${origin}/connectors/reg-1/access-token`,
        auth: "Bearer marfa_k1_connector",
      });
    });

    it.each([
      [503, "connector_sign_in_unavailable"],
      [409, "connector_sign_in_not_declared"],
      [401, "unauthorized"],
    ])("proves nothing by a %i %s to a sign-in", async (status, code) => {
      const { send } = recorder(marfaAnswer(status, { error: { code } }));
      await expect(
        hostApi(origin, "key", send).signInAnswer(
          "reg-1",
          "marfa_k1_connector",
          AbortSignal.timeout(5000),
        ),
      ).rejects.toThrow(`${String(status)} ${code}`);
    });

    it("quotes nothing of an answer it cannot read, which can hold a secret", async () => {
      const broken = (): Promise<Response> =>
        Promise.resolve(
          new Response('hunter2-secret"', {
            headers: marfaAnswer(200, {}).headers,
          }),
        );
      const api = hostApi(origin, "key", broken);
      const signal = AbortSignal.timeout(5000);
      for (const read of [
        api.settingsDigest("reg-1", "marfa_k1_connector", signal),
        api.signInAnswer("reg-1", "marfa_k1_connector", signal),
        api.privateHosts("reg-1", "marfa_k1_connector", "rss_token", signal),
      ])
        await expect(read).rejects.toThrow(
          /^it did not answer, or its answer could not be read$/,
        );
    });
  });
});
