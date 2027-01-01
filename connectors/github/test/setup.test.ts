import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { appKey, GitHubStub } from "../../../scripts/proof/github-stub.js";
import { apiVersion } from "../src/github.js";
import { hookUrl, readOnly } from "../src/setup.js";

const built = resolve(import.meta.dirname, "../dist/main.js");

let marfa: ScriptedServer;
let github: GitHubStub;

beforeEach(async () => {
  marfa = await new ScriptedServer("github", {
    types: [
      "github.repository",
      "github.issue",
      "github.comment",
      "github.file",
      "github.file.image",
      "github.pull_request",
      "github.discussion",
      "github.notification",
      "github.repository_file",
      "github.directory",
      "github.release",
    ],
    edges: [
      "github.in-repository",
      "github.sub-issue-of",
      "github.blocked-by",
      "github.relates-to",
      "github.duplicate-of",
      "attached-to",
      "github.closes",
      "github.closed-by",
      "parent-of",
      "about",
      "references",
      "comments-on",
      "in-thread",
      "in-collection",
    ],
  }).start();
  github = await new GitHubStub().start();
  github.appId = 424242;
  github.appPem = appKey();
});

afterEach(async () => {
  await marfa.stop();
  await github.stop();
});

function setup(
  env: Record<string, unknown>,
  seen: (line: string) => void,
  stop?: AbortSignal,
): Promise<{ code: number | null; output: string; printed: string }> {
  const child = spawn("node", [built, "--setup"], {
    env: marfa.processEnv({
      PATH: process.env["PATH"],
      MARFA_API_URL: marfa.url,
      MARFA_API_KEY: marfa.key,
      ...github.settings,
      ...env,
    }),
  });
  stop?.addEventListener("abort", () => child.kill("SIGTERM"));
  let output = "";
  let printed = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    printed += chunk;
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    output += chunk;
    for (const line of chunk.split("\n")) if (line !== "") seen(line);
  });
  return new Promise((done) => {
    child.on("close", (code) => {
      done({ code, output, printed });
    });
  });
}

function decoded(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

interface CreationPage {
  html: string;
  action: string;
  manifest: Record<string, unknown>;
  onward: string | null;
}

async function createApp(
  opened: string,
  forged?: string,
): Promise<CreationPage> {
  const html = await (await fetch(opened)).text();
  const action = decoded(/action="([^"]+)"/.exec(html)?.[1] ?? "");
  const manifest = JSON.parse(
    decoded(/name="manifest" value="([^"]+)"/.exec(html)?.[1] ?? ""),
  ) as Record<string, unknown>;
  const back = new URL(String(manifest["redirect_url"]));
  expect(back.origin).toBe(new URL(opened).origin);
  const state = forged ?? new URL(action).searchParams.get("state");
  back.search = `?code=manifest-code&state=${String(state)}`;
  // Not followed: the setup sends the browser on to the App's page on github.com.
  const answer = await fetch(back, { redirect: "manual" });
  return { html, action, manifest, onward: answer.headers.get("location") };
}

async function setupCreatingApp(env: Record<string, unknown>, forged?: string) {
  const stop = new AbortController();
  let visited: Promise<CreationPage> | undefined;
  const seen = (line: string) => {
    const opened = / open (\S+) in a browser/.exec(line)?.[1];
    if (opened === undefined) return;
    visited = createApp(opened, forged);
    visited.catch(() => {
      stop.abort();
    });
  };
  const finished = await setup(env, seen, stop.signal);
  const page = await visited;
  if (page === undefined) throw new Error("the setup served no page");
  return { ...finished, page };
}

function confirmedOrigin(html = ""): string | undefined {
  return /<input type="checkbox" required>[^<]*<strong>([^<]*)<\/strong>/.exec(
    html,
  )?.[1];
}

describe("the webhook's address", () => {
  it("keeps the public address's own path before the endpoint's", () => {
    expect(hookUrl("https://marfa.example", "/inbound/in_1").href).toBe(
      "https://marfa.example/inbound/in_1",
    );
    expect(hookUrl("https://marfa.example/a/b/", "/inbound/in_1").href).toBe(
      "https://marfa.example/a/b/inbound/in_1",
    );
  });
});

describe("read-only kinds", () => {
  it("accepts individual kinds while preserving the other kind's writes", () => {
    expect(readOnly("issue", "issue")).toBe(true);
    expect(readOnly("issue", "comment")).toBe(false);
    expect(readOnly("pull_request")).toBe(false);
    expect(readOnly("pull_request", "pull_request")).toBe(true);
    expect(readOnly("pull_request", "issue")).toBe(false);
    expect(readOnly(" issue, comment, discussion ")).toBe(true);
    expect(readOnly("issue, comment")).toBe(false);
    expect(readOnly("discussion", "discussion")).toBe(true);
    expect(readOnly("discussion", "comment")).toBe(false);
    expect(readOnly("true", "comment")).toBe(true);
    expect(readOnly("false", "issue")).toBe(false);
    expect(readOnly(undefined, "issue")).toBe(false);
  });

  it("rejects unknown kinds and empty list members", () => {
    expect(() => readOnly("isssue")).toThrow("github_read_only");
    expect(() => readOnly("issue,,comment")).toThrow("github_read_only");
    expect(() => readOnly("discussions")).toThrow("unknown kind (discussions)");
    expect(readOnly("discussions", "issue")).toBe(false);
  });
});

describe("setup", () => {
  it("registers the App from a manifest, with its webhook at the instance's public address, and prints the commands that set its settings in Marfa", async () => {
    const { page, ...finished } = await setupCreatingApp({
      github_public_url: "https://marfa.example/behind/a/prefix/",
    });
    expect(finished.code).toBe(0);
    expect(confirmedOrigin(page.html)).toBe("https://marfa.example");
    expect(finished.output).toContain(
      "GitHub is to deliver to https://marfa.example,",
    );
    expect(finished.output).not.toContain("behind/a/prefix");
    expect(page.action).toMatch(
      new RegExp(`^${github.url}/settings/apps/new\\?state=[0-9a-f-]{36}$`),
    );
    expect(page.manifest).toMatchObject({
      name: "Marfa",
      url: "https://github.com/withmarfa/plugins",
      hook_attributes: { active: true },
      public: false,
      default_permissions: {
        issues: "write",
        discussions: "write",
        pull_requests: "read",
        checks: "read",
        statuses: "read",
        contents: "read",
        metadata: "read",
      },
      default_events: [
        "issues",
        "issue_comment",
        "discussion",
        "discussion_comment",
        "sub_issues",
        "issue_dependencies",
        "issue_relates_to",
        "repository",
        "pull_request",
        "check_run",
        "check_suite",
        "status",
        "release",
      ],
    });
    const hook = (page.manifest["hook_attributes"] as { url: string }).url;
    expect(hook).toMatch(
      /^https:\/\/marfa\.example\/behind\/a\/prefix\/inbound\/in_/,
    );
    expect(finished.printed).toBe(
      [
        "marfa plugins settings github --set github_app_id=424242",
        `printf '%s' '${github.appPem}' | marfa plugins secret github github_private_key`,
        "printf '%s' stub-webhook-secret-from-github | marfa plugins secret github github_webhook_secret",
        "",
      ].join("\n"),
    );
    expect(finished.output).toContain(
      "install it on the repositories to sync at https://github.com/apps/marfa-sync-test/installations/new",
    );
    expect(page.onward).toBe(
      "https://github.com/apps/marfa-sync-test/installations/new",
    );
    expect(finished.output).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(finished.output).not.toContain("stub-webhook-secret-from-github");
    expect(
      github.asked
        .filter((one) => one.path.startsWith("/app-manifests/"))
        .map((one) => one.version),
    ).toEqual([apiVersion]);
  });

  it("asks only to read where the connector runs read only, and leaves the webhook off without a public address", async () => {
    const { page, ...finished } = await setupCreatingApp({
      github_read_only: "true",
    });
    expect(page.html).not.toContain("checkbox");
    expect(finished.code).toBe(0);
    expect(page.manifest).toMatchObject({
      hook_attributes: { active: false },
      default_permissions: {
        issues: "read",
        pull_requests: "read",
        checks: "read",
        statuses: "read",
        contents: "read",
        metadata: "read",
      },
    });
    expect(finished.output).toContain("its webhook is off");
  });

  it.each([
    [
      "a github_api_url that is not GitHub's",
      { github_api_url: "https://github.example" },
    ],
    [
      "a stand-in where the process allows none",
      { MARFA_CONNECTOR_STAND_INS: undefined },
    ],
  ])("serves no page for %s, naming the setting", async (_, env) => {
    const { code, output, printed } = await setup(env, () => undefined);
    expect(code).not.toBe(0);
    expect(output).toContain("github_api_url must be an address at");
    expect(output).not.toContain("in a browser");
    expect(printed).toBe("");
  });

  it("uses no code GitHub sent back with another state, and prints nothing", async () => {
    const finished = await setupCreatingApp({}, "forged");
    expect(finished.code).toBe(1);
    expect(finished.output).toContain("carried another state");
    expect(finished.printed).toBe("");
    expect(github.manifestCode).toBe("manifest-code");
  });

  it("points an App already in its settings at this instance, with a new secret, once the person confirms the origin", async () => {
    let visited: Promise<void> | undefined;
    let html = "";
    let before: unknown;
    const finished = await setup(
      {
        github_app_id: "424242",
        github_private_key: github.appPem,
        github_public_url: "https://user:word@marfa.example.com/prefix",
      },
      (line) => {
        const opened = / open (\S+) in a browser/.exec(line)?.[1];
        if (opened === undefined) return;
        visited = (async () => {
          html = await (await fetch(opened)).text();
          before = github.hook;
          await fetch(decoded(/action="([^"]+)"/.exec(html)?.[1] ?? ""));
        })();
      },
    );
    await visited;
    expect(finished.code).toBe(0);
    expect(confirmedOrigin(html)).toBe("https://marfa.example.com");
    expect(html).not.toContain("prefix");
    expect(before).toBeUndefined();
    expect(finished.output).toContain(
      "GitHub is to deliver to https://marfa.example.com,",
    );
    expect(finished.output).not.toMatch(/prefix|user:word/);
    const secret =
      /^printf '%s' (\S+) \| marfa plugins secret github github_webhook_secret\n$/.exec(
        finished.printed,
      )?.[1];
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(String(github.hook?.["url"])).toMatch(
      /^https:\/\/user:word@marfa\.example\.com\/prefix\/inbound\/in_/,
    );
    expect(github.hook?.["content_type"]).toBe("json");
    expect(github.hook?.["secret"]).toBe(secret);
    expect(finished.output).not.toContain(secret);
  });

  it("moves no webhook while the person has not confirmed", async () => {
    const stopped = new AbortController();
    const finished = await setup(
      {
        github_app_id: "424242",
        github_private_key: github.appPem,
        github_public_url: "https://marfa.example",
      },
      (line) => {
        if (line.includes("in a browser")) stopped.abort();
      },
      stopped.signal,
    );
    expect(finished.code).toBe(1);
    expect(finished.printed).toBe("");
    expect(github.hook).toBeUndefined();
    expect(marfa.endpoints.at(-1)?.retired_at).not.toBeNull();
  });

  it.each(["marfa.example", "blob:https://marfa.example/x"])(
    "refuses %s as github_public_url, naming the setting",
    async (address) => {
      const finished = await setup(
        { github_public_url: address },
        () => undefined,
      );
      expect(finished.code).toBe(1);
      expect(finished.output).toContain(
        "github_public_url must be an http or https address",
      );
      expect(finished.output).not.toContain("in a browser");
    },
  );

  it("with a personal token set, requires no setup and exits cleanly", async () => {
    const finished = await setup(
      { github_personal_token: "github_pat_test_12345678" },
      () => undefined,
    );
    expect(finished.code).toBe(0);
    expect(finished.output).toContain("personal access token");
    expect(finished.printed).toBe("");
    expect(marfa.endpoints).toHaveLength(1);
    expect(github.asked).toEqual([]);
  });

  it.each([
    ["issue", { issues: "write", discussions: "write" }],
    ["issue,comment", { issues: "read", discussions: "write" }],
    ["discussion,comment", { issues: "write", discussions: "read" }],
    ["discussion", { issues: "write", discussions: "write" }],
  ])(
    "asks to write what comments still need with %s read only",
    async (github_read_only, permissions) => {
      const { code, page } = await setupCreatingApp({ github_read_only });
      expect(code).toBe(0);
      expect(page.manifest).toMatchObject({ default_permissions: permissions });
    },
  );
});
