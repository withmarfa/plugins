import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defineConnector,
  type LocalCallback,
  type SettingsDeclaration,
  type SetupContext,
} from "../src/define.js";
import { start } from "./installed.js";
import { Harness, testFields, testType } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.settings = {};
});
afterEach(async () => {
  await harness.close();
});

const made = "pem_private_key_made_by_the_vendor";
const settings = [
  {
    name: "test_app_key",
    label: "Test app key",
    kind: "text",
    secret: true,
    required: true,
  },
  { name: "test_region", label: "Test region", kind: "text" },
] as const satisfies SettingsDeclaration;

interface Held {
  opened?: LocalCallback;
  endpoint?: { path: string; url: string };
  answer?: Record<string, string>;
}

function withSetup(
  held: Held,
  setup?: (
    context: SetupContext<typeof settings>,
  ) => Promise<Record<string, string>>,
) {
  return defineConnector({
    name: "test",
    source: "test",
    types: [{ type: testType, fields: testFields }],
    settings,
    async run() {
      // Nothing to read in these tests.
    },
    setup:
      setup ??
      (async (context) => {
        held.opened = await context.listen("<form>the manifest</form>");
        const query = await held.opened.redirected;
        held.endpoint = await context.endpoint({
          duplicateHeader: "X-GitHub-Delivery",
        });
        context.log.info(`the vendor posts to ${held.endpoint.url}`);
        context.secret(made);
        context.log.info(`code ${query.get("code") ?? ""} became ${made}`);
        return held.answer ?? { test_app_key: made };
      }),
  });
}

async function until(holds: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error("the condition never held");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe("--setup", () => {
  it("sets the connector up through a local redirect and its own endpoint, and prints the commands that give Marfa what it made, writing no file", async () => {
    const held: Held = {};
    const exit = start(withSetup(held), harness.runtime(["--setup"]));
    await until(() => held.opened !== undefined);
    const local = held.opened;
    if (local === undefined) throw new Error("setup listened nowhere");
    expect(await (await fetch(local.url)).text()).toBe(
      "<form>the manifest</form>",
    );
    expect(local.callback).toBe(`${local.url}/callback`);
    const root = new URL("/", local.url).toString();
    expect((await fetch(root)).status).toBe(404);
    expect((await fetch(`${root}callback?code=forged`)).status).toBe(404);
    expect((await fetch(`${local.callback}?code=abc`)).status).toBe(200);
    expect(await exit).toBe(0);

    expect(harness.printed).toEqual([
      `printf '%s' ${made} | marfa plugins secret test test_app_key`,
    ]);
    expect(held.endpoint?.path).toMatch(/^\/inbound\/in_/);
    expect(held.endpoint?.url).toBe(
      new URL(held.endpoint?.path ?? "", harness.server.url).toString(),
    );
    expect(
      harness.server.requestsTo("POST", "/connectors/connector-1/endpoints")[0]
        ?.body,
    ).toEqual({
      label: "test, set up 2026-09-25T09:00:00.000Z",
      duplicate_header: "X-GitHub-Delivery",
    });
    const lines = harness.lines.join("\n");
    expect(lines).toContain(`open ${local.url} in a browser`);
    const { port } = new URL(local.url);
    expect(lines).toContain(
      `if the browser is on another computer, first run \`ssh -N -L ${port}:127.0.0.1:${port} <this machine>\` there, then open the same address`,
    );
    expect(lines).toContain("code abc became [redacted]");
    expect(lines).toContain(
      "setup made test_app_key: run the commands it printed on standard output",
    );
    const endpoint = harness.server.endpoints.at(-1);
    expect(endpoint?.retired_at).toBeNull();
    expect(lines).toContain(
      `setup made the inbound endpoint ${endpoint?.id ?? ""} (test, set up 2026-09-25T09:00:00.000Z)`,
    );
    expect(lines).not.toContain(made);
    expect(lines).not.toContain(held.endpoint?.path ?? "");
    expect(harness.server.runs).toEqual([]);
    expect(harness.server.holds).toEqual([]);
  });

  it("serves a page made from the address the vendor sends the browser back to", async () => {
    const held: Held = {};
    const exit = start(
      withSetup(held, async (context) => {
        held.opened = await context.listen(
          (callback) => `<form data-redirect="${callback}"></form>`,
        );
        await held.opened.redirected;
        return { test_app_key: made };
      }),
      harness.runtime(["--setup"]),
    );
    await until(() => held.opened !== undefined);
    const local = held.opened;
    if (local === undefined) throw new Error("setup listened nowhere");
    expect(await (await fetch(local.url)).text()).toBe(
      `<form data-redirect="${local.callback}"></form>`,
    );
    await fetch(`${local.callback}?code=abc`);
    expect(await exit).toBe(0);
  });

  it("sends the browser the vendor redirected on to where setup says, once it knows", async () => {
    const held: Held = {};
    const exit = start(
      withSetup(held, async (context) => {
        held.opened = await context.listen("<form></form>");
        const query = await held.opened.redirected;
        held.opened.onward(
          `https://vendor.example/apps/${query.get("code") ?? ""}/install`,
        );
        return { test_app_key: made };
      }),
      harness.runtime(["--setup"]),
    );
    await until(() => held.opened !== undefined);
    const local = held.opened;
    if (local === undefined) throw new Error("setup listened nowhere");
    const answer = await fetch(`${local.callback}?code=abc`, {
      redirect: "manual",
    });
    expect(answer.status).toBe(303);
    expect(answer.headers.get("location")).toBe(
      "https://vendor.example/apps/abc/install",
    );
    expect(await exit).toBe(0);
  });

  it("tells a browser held at the callback that setup failed", async () => {
    const held: Held = {};
    const exit = start(
      withSetup(held, async (context) => {
        held.opened = await context.listen("<form></form>");
        await held.opened.redirected;
        throw new Error("the vendor refused the code");
      }),
      harness.runtime(["--setup"]),
    );
    await until(() => held.opened !== undefined);
    const answer = await fetch(`${held.opened?.callback ?? ""}?code=abc`);
    expect(await answer.text()).toContain("Setup failed");
    expect(await exit).toBe(1);
  });

  it("tells the browser setup failed where it failed after the browser arrived, and answers the callback once", async () => {
    const held: Held = {};
    let answered: Promise<Response> | undefined;
    const exit = start(
      withSetup(held, async (context) => {
        held.opened = await context.listen("<form></form>");
        answered = fetch(`${held.opened.callback}?code=abc`);
        await held.opened.redirected;
        throw new Error("the vendor refused the code");
      }),
      harness.runtime(["--setup"]),
    );
    expect(await exit).toBe(1);
    expect(await (await answered)?.text()).toContain("Setup failed");
    const again = await fetch(`${held.opened?.callback ?? ""}?code=abc`).catch(
      () => undefined,
    );
    expect(again?.status ?? 404).toBe(404);
  });

  it("says done to a browser setup did not send on, and fails a setup sending it somewhere not on the web, or before it arrives", async () => {
    const plain: Held = {};
    const exit = start(
      withSetup(plain, async (context) => {
        plain.opened = await context.listen("<form></form>");
        await plain.opened.redirected;
        return { test_app_key: made };
      }),
      harness.runtime(["--setup"]),
    );
    await until(() => plain.opened !== undefined);
    const done = await fetch(`${plain.opened?.callback ?? ""}?code=abc`);
    expect(await done.text()).toContain("Done: go back to the terminal");
    expect(await exit).toBe(0);

    const early: Held = {};
    expect(
      await start(
        withSetup(early, async (context) => {
          const local = await context.listen("<form></form>");
          local.onward("https://vendor.example/next");
          return { test_app_key: made };
        }),
        harness.runtime(["--setup"]),
      ),
    ).toBe(1);
    expect(harness.lines.join("\n")).toContain("which has not arrived");

    const elsewhere: Held = {};
    const refused = start(
      withSetup(elsewhere, async (context) => {
        elsewhere.opened = await context.listen("<form></form>");
        await elsewhere.opened.redirected;
        elsewhere.opened.onward("javascript:alert(1)");
        return { test_app_key: made };
      }),
      harness.runtime(["--setup"]),
    );
    await until(() => elsewhere.opened !== undefined);
    const told = await fetch(`${elsewhere.opened?.callback ?? ""}?code=abc`);
    expect(await told.text()).toContain("Setup failed");
    expect(await refused).toBe(1);
    expect(harness.lines.join("\n")).toContain(
      "onward sends the browser only to a web address",
    );
  });

  it("fails, printing nothing, where the page cannot be made", async () => {
    const exit = start(
      withSetup({}, async (context) => {
        await context.listen(() => {
          throw new Error("the manifest could not be written");
        });
        return { test_app_key: made };
      }),
      harness.runtime(["--setup"]),
    );
    expect(await exit).toBe(1);
    expect(harness.printed).toEqual([]);
    expect(harness.lines.join("\n")).toContain(
      "the manifest could not be written",
    );
  });

  it("is refused for a connector without a setup", async () => {
    const without = { ...withSetup({}) };
    Reflect.deleteProperty(without, "setup");
    expect(await start(without, harness.runtime(["--setup"]))).toBe(2);
    expect(harness.lines.join("\n")).toContain(
      "--setup is for a connector with a setup",
    );
    expect(harness.server.requests).toEqual([]);
  });

  it("prints nothing where setup fails", async () => {
    const failing = withSetup({}, () =>
      Promise.reject(new Error("the vendor refused the manifest")),
    );
    expect(await start(failing, harness.runtime(["--setup"]))).toBe(1);
    expect(harness.printed).toEqual([]);
    expect(harness.lines.join("\n")).toContain(
      "setup failed: the vendor refused the manifest",
    );
  });

  it("reads the settings Marfa holds, a required one unset included, and hands them to setup", async () => {
    let seen: unknown;
    harness.server.settings = { test_region: "north" };
    expect(
      await start(
        withSetup({}, (context) => {
          seen = { ...context.env };
          return Promise.resolve({ test_region: "south side" });
        }),
        harness.runtime(["--setup"]),
      ),
    ).toBe(0);
    expect(seen).toEqual({ test_app_key: undefined, test_region: "north" });
    expect(harness.printed).toEqual([
      "marfa plugins settings test --set 'test_region=south side'",
    ]);
  });

  it("refuses a stored secret too short to keep out of the logs, with exit 4, never handing it to setup", async () => {
    let called = false;
    harness.server.settings = { test_app_key: "abc12" };
    expect(
      await start(
        withSetup({}, () => {
          called = true;
          return Promise.resolve({});
        }),
        harness.runtime(["--setup"]),
      ),
    ).toBe(4);
    expect(called).toBe(false);
    expect(harness.printed).toEqual([]);
    const said = harness.lines.join("\n");
    expect(said).toContain("Test app key (test_app_key) is shorter than 8");
    expect(said).not.toContain("abc12");
  });

  it("keeps the read-only types the registration holds, which a connector running beside it set", async () => {
    const quiet = withSetup({}, () => Promise.resolve({}));
    expect(await start(quiet, harness.runtime(["--setup"]))).toBe(0);
    // Witness: with nothing registered, every type is held read only.
    expect(harness.server.readOnlyTypes).toEqual([testType.id]);
    harness.server.readOnlyTypes = [];
    expect(await start(quiet, harness.runtime(["--setup"]))).toBe(0);
    expect(harness.server.readOnlyTypes).toEqual([]);
  });

  it("quotes a value with characters a shell would read, so the command sets it as made", async () => {
    const pem = "-----BEGIN KEY-----\nit's $HOME `x`\n-----END KEY-----";
    expect(
      await start(
        withSetup({}, (context) => {
          context.secret(pem);
          return Promise.resolve({ test_app_key: pem });
        }),
        harness.runtime(["--setup"]),
      ),
    ).toBe(0);
    expect(harness.printed).toEqual([
      `printf '%s' '-----BEGIN KEY-----\nit'\\''s $HOME \`x\`\n-----END KEY-----' | marfa plugins secret test test_app_key`,
    ]);
  });

  it("retires the endpoints it made where setup fails, so no address it handed out stays live", async () => {
    const failing = withSetup({}, async (context) => {
      await context.endpoint({ label: "vendor" });
      await context.endpoint();
      throw new Error("the vendor refused the manifest");
    });
    const before = harness.server.endpoints.length;
    expect(await start(failing, harness.runtime(["--setup"]))).toBe(1);
    const made = harness.server.endpoints.slice(before);
    expect(made).toHaveLength(2);
    expect(made.every((endpoint) => endpoint.retired_at !== null)).toBe(true);
    expect(
      harness.server
        .requestsTo("POST", "/connectors/connector-1/endpoints")
        .map((request) => (request.body as { label?: string }).label),
    ).toEqual([
      "vendor, set up 2026-09-25T09:00:00.000Z",
      "test, set up 2026-09-25T09:00:00.000Z",
    ]);
    expect(harness.server.endpoints[0]?.retired_at).toBeNull();
    const lines = harness.lines.join("\n");
    for (const endpoint of made) {
      expect(lines).toContain(
        `the inbound endpoint ${endpoint.id} it made was retired`,
      );
    }
  });

  it("names an endpoint it could not retire, and how to retire it by hand", async () => {
    const failing = withSetup({}, async (context) => {
      await context.endpoint();
      throw new Error("the vendor refused the manifest");
    });
    harness.server.beforeAnswer = (request) => {
      if (request.method === "DELETE") {
        harness.server.refuseNext(
          `DELETE ${request.path}`,
          503,
          "unavailable",
          "Down for a moment",
        );
      }
    };
    expect(await start(failing, harness.runtime(["--setup"]))).toBe(1);
    const endpoint = harness.server.endpoints.at(-1);
    expect(endpoint?.retired_at).toBeNull();
    expect(harness.lines.join("\n")).toContain(
      `marfa connectors endpoints retire connector-1 ${endpoint?.id ?? ""}`,
    );
  });

  it("prints nothing for a name the connector does not declare, and says so", async () => {
    const exit = start(
      withSetup({}, () => Promise.resolve({ OTHER_KEY: made })),
      harness.runtime(["--setup"]),
    );
    expect(await exit).toBe(1);
    expect(harness.printed).toEqual([]);
    expect(harness.lines.join("\n")).toContain(
      "setup answered OTHER_KEY, which the connector does not declare",
    );
  });
});

describe("a secret made at run time", () => {
  it("never reaches a log line, a condition or the report", async () => {
    const token = "installation_token_value_1234";
    const connector = defineConnector({
      name: "test",
      source: "test",
      types: [{ type: testType, fields: testFields }],
      settings: [],
      run(context) {
        context.secret(token);
        context.log.warn(`holding ${token}`);
        context.log.condition(`token:${token}`, `made ${token}`);
        return Promise.reject(new Error(`the vendor refused ${token}`));
      },
    });
    expect(await start(connector, harness.runtime(["--once"]))).toBe(1);
    const run = harness.lastRun();
    expect(`${run.summary ?? ""} ${run.error ?? ""}`).not.toContain(token);
    expect(run.error).toContain("the vendor refused [redacted]");
    expect(harness.lines.join("\n")).not.toContain(token);
    expect(JSON.stringify(harness.kept())).not.toContain(token);
  });
});
