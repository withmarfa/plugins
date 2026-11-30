import { describe, expect, it } from "vitest";
import { publishProblems } from "../src/prepare-state.js";
import {
  problemsForWire,
  sandboxKey,
  sandboxWarning,
} from "../src/sandbox-problems.js";
import { marfaAnswer } from "./helpers.js";

const origin = "https://marfa.example";
const key = "marfa_k1_connector";

function fixtureKey(): string {
  return `${"é".repeat(256 * 1024 - 4)}x`;
}

/** Marfa's connector doors, in memory, for one registration. */
function marfa(initial: Record<string, string> = {}) {
  const id = "connector-1";
  let registered = false;
  let holder: string | undefined;
  let problems = { ...initial };
  let state: Record<string, unknown> = { cursor: "page-7" };
  const sent: { method: string; url: string; body: unknown }[] = [];
  let holdRefused = false;
  let putProblems: unknown = "echo";
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const text = await request.text();
    const body: unknown = text === "" ? undefined : JSON.parse(text);
    const url = new URL(request.url);
    sent.push({ method: request.method, url: url.pathname + url.search, body });
    if (request.method === "POST" && url.pathname === "/connectors") {
      registered = true;
      return marfaAnswer(201, { id, name: "rss" });
    }
    if (
      request.method === "POST" &&
      url.pathname === `/connectors/${id}/hold`
    ) {
      if (holdRefused) {
        return marfaAnswer(409, {
          error: { code: "connector_held", message: "held" },
        });
      }
      holder = (body as { process: string }).process;
      return marfaAnswer(200, {
        expires_at: "2026-12-01T00:03:00.000Z",
        ttl_seconds: 180,
        renewed: false,
      });
    }
    if (
      request.method === "DELETE" &&
      url.pathname === `/connectors/${id}/hold`
    ) {
      if (url.searchParams.get("process") === holder) holder = undefined;
      return marfaAnswer(200, {});
    }
    if (
      request.method === "GET" &&
      url.pathname === `/connectors/${id}/state`
    ) {
      return marfaAnswer(200, { problems, state, updated_at: null });
    }
    if (
      request.method === "PUT" &&
      url.pathname === `/connectors/${id}/state`
    ) {
      const saved = body as {
        problems: Record<string, string>;
        state: Record<string, unknown>;
      };
      problems = saved.problems;
      state = saved.state;
      if (putProblems === "echo") {
        return marfaAnswer(200, {
          problems,
          state,
          updated_at: "2026-12-01T00:00:00.000Z",
        });
      }
      return marfaAnswer(200, {
        problems: putProblems,
        state,
        updated_at: "2026-12-01T00:00:00.000Z",
      });
    }
    return marfaAnswer(404, { code: "not_found" });
  };
  return {
    send,
    sent,
    get problems() {
      return problems;
    },
    get registered() {
      return registered;
    },
    get holder() {
      return holder;
    },
    refuseHold() {
      holdRefused = true;
    },
    echo(problemsEcho: unknown) {
      putProblems = problemsEcho;
    },
  };
}

const base = {
  origin,
  key,
  plugin: "rss",
  readOnlyTypes: ["common.rss.item"],
  registrationId: "connector-1" as string | null,
};

describe("publishing the sandbox problem before a start", () => {
  it("lets the connector start when registration gets no response", async () => {
    const result = await publishProblems({
      ...base,
      registrationId: null,
      warning: sandboxWarning,
      send: () => Promise.reject(new TypeError("connection closed")),
    });
    expect(result).toEqual({ wrote: false, reason: "Marfa did not answer" });
  });

  it("stores the warning and releases the hold", async () => {
    const server = marfa({ kept: "yes" });
    const published = await publishProblems({
      ...base,
      warning: sandboxWarning,
      send: server.send,
    });
    expect(published).toEqual({ wrote: true });
    expect(server.problems).toEqual({
      kept: "yes",
      [sandboxKey]: sandboxWarning,
    });
    expect(server.holder).toBeUndefined();
    expect(server.registered).toBe(false);
    expect(server.sent.map((one) => one.method)).toEqual([
      "POST",
      "GET",
      "PUT",
      "DELETE",
    ]);
  });

  it("registers when the connector has not, and still starts after a refusal", async () => {
    const server = marfa();
    server.refuseHold();
    const published = await publishProblems({
      ...base,
      registrationId: null,
      warning: sandboxWarning,
      send: server.send,
    });
    expect(published.wrote).toBe(false);
    expect(published.reason).toContain("connector_held");
    expect(server.registered).toBe(true);
    expect(server.sent.some((one) => one.method === "PUT")).toBe(false);
    expect(server.sent.some((one) => one.method === "DELETE")).toBe(false);
  });

  it("keeps the warning alone when the one-key fixture does not fit beside it", async () => {
    const fixture = { [fixtureKey()]: "" };
    const server = marfa(fixture);
    const published = await publishProblems({
      ...base,
      warning: sandboxWarning,
      send: server.send,
    });
    expect(published.wrote).toBe(true);
    expect(server.problems).toEqual(problemsForWire(fixture, sandboxWarning));
    expect(server.problems).toEqual({ [sandboxKey]: sandboxWarning });
  });

  it("does not write when the map already holds the warning and fits", async () => {
    const server = marfa({ [sandboxKey]: sandboxWarning, kept: "yes" });
    const published = await publishProblems({
      ...base,
      warning: sandboxWarning,
      send: server.send,
    });
    expect(published).toEqual({ wrote: true });
    expect(server.sent.map((one) => one.method)).toEqual([
      "POST",
      "GET",
      "DELETE",
    ]);
  });

  it("removes the warning when the sandbox is on, and treats a mismatched echo as a refusal", async () => {
    const server = marfa({ [sandboxKey]: sandboxWarning, kept: "yes" });
    const cleared = await publishProblems({
      ...base,
      warning: undefined,
      send: server.send,
    });
    expect(cleared.wrote).toBe(true);
    expect(server.problems).toEqual({ kept: "yes" });
    server.echo({ kept: "different" });
    const mismatched = await publishProblems({
      ...base,
      warning: sandboxWarning,
      send: server.send,
    });
    expect(mismatched).toEqual({
      wrote: false,
      reason: "Marfa's acknowledgment did not match",
    });
    expect(server.holder).toBeUndefined();
  });
});
