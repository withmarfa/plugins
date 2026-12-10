import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { appKey, GitHubStub } from "../../../scripts/proof/github-stub.js";

const built = resolve(import.meta.dirname, "../dist/main.js");
const secret = "github-test-webhook-secret";
const kinds = [
  "repository",
  "issue",
  "comment",
  "discussion",
  "pull_request",
  "notification",
  "repository_file",
  "directory",
  "file",
  "file_image",
];

let key: string;
let marfa: ScriptedServer;
let github: GitHubStub;

beforeAll(() => {
  key = appKey();
});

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
  github.appPem = key;
});

afterEach(async () => {
  await marfa.stop();
  await github.stop();
});

function only(...on: string[]): void {
  for (const kind of kinds) marfa.mapping.kinds[kind] = { enabled: false };
  marfa.mapping.kinds["release"] = { enabled: false };
  for (const kind of on) marfa.mapping.kinds[kind] = { enabled: true };
  marfa.mapping.version += 1;
}

function env(): Record<string, unknown> {
  return {
    PATH: process.env["PATH"],
    MARFA_API_URL: marfa.url,
    MARFA_API_KEY: marfa.key,
    github_app_id: "12345",
    github_private_key: key,
    github_webhook_secret: secret,
    ...github.settings,
  };
}

function deliver(event: string, payload: Record<string, unknown>): void {
  const body = JSON.stringify(payload);
  marfa.deliver(body, [
    ["Content-Type", "application/json"],
    ["X-GitHub-Event", event],
    ["X-GitHub-Delivery", crypto.randomUUID()],
    [
      "X-Hub-Signature-256",
      `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    ],
  ]);
}

async function until(holds: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error(`${what} never happened`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

// A run marks its deliveries before it reports itself, so a test that expects a
// run waits for the report too.
const processed = (count: number) => () =>
  marfa.deliveries.length === count &&
  marfa.deliveries.every((one) => one.outcome === "processed");

async function watching(body: () => Promise<void>): Promise<void> {
  const child = spawn("node", [built, "--every", "1h", "--look-every", "1s"], {
    env: marfa.processEnv(env()),
    stdio: "ignore",
  });
  const exited = new Promise<void>((done) =>
    child.once("exit", () => {
      done();
    }),
  );
  try {
    await until(() => marfa.runs.length > 0, "the scheduled run");
    await body();
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
}

describe("deliveries of events no enabled kind reads", () => {
  it("start no run and record nothing while only releases are on", async () => {
    only("release");
    const repo = github.addRepository("someone/tracker", { private: false });
    await watching(async () => {
      const before = marfa.runs.length;
      deliver("check_run", {
        check_run: { pull_requests: [{ node_id: "PR_1" }] },
        repository: { node_id: repo.node },
      });
      deliver("workflow_run", { repository: { node_id: repo.node } });
      deliver("push", { repository: { node_id: repo.node } });
      await until(processed(3), "the idle deliveries");
      await new Promise((done) => setTimeout(done, 2500));
      expect(marfa.runs).toHaveLength(before);
    });
  });

  it("start one run for a release delivery", async () => {
    only("release");
    const repo = github.addRepository("someone/tracker", { private: false });
    await watching(async () => {
      const before = marfa.runs.length;
      const release = github.addRelease(repo, { name: "Arrives" });
      deliver("release", {
        action: "published",
        release: { node_id: release.node },
        repository: { node_id: repo.node },
      });
      await until(processed(1), "the release delivery");
      await until(() => marfa.runs.length > before, "the run's report");
      expect(marfa.runs).toHaveLength(before + 1);
    });
  });

  it("start one run for a burst that mixes them with a release", async () => {
    only("release");
    const repo = github.addRepository("someone/tracker", { private: false });
    await watching(async () => {
      const before = marfa.runs.length;
      const release = github.addRelease(repo, { name: "Arrives" });
      deliver("push", { repository: { node_id: repo.node } });
      deliver("release", {
        action: "published",
        release: { node_id: release.node },
        repository: { node_id: repo.node },
      });
      deliver("check_suite", { repository: { node_id: repo.node } });
      await until(processed(3), "the burst");
      await until(() => marfa.runs.length > before, "the run's report");
      expect(marfa.runs).toHaveLength(before + 1);
    });
  });

  it("still start a run for an issues delivery while issues are on", async () => {
    only("release", "issue", "repository");
    const repo = github.addRepository("someone/tracker", { private: false });
    await watching(async () => {
      const before = marfa.runs.length;
      deliver("issues", {
        action: "opened",
        issue: { node_id: "I_1" },
        repository: { node_id: repo.node },
      });
      await until(processed(1), "the issues delivery");
      await until(() => marfa.runs.length > before, "the run's report");
      expect(marfa.runs.length).toBeGreaterThan(before);
    });
  });

  it("start no run for an issues delivery while issues are off", async () => {
    only("release");
    const repo = github.addRepository("someone/tracker", { private: false });
    await watching(async () => {
      const before = marfa.runs.length;
      deliver("issues", {
        action: "opened",
        issue: { node_id: "I_1" },
        repository: { node_id: repo.node },
      });
      await until(processed(1), "the issues delivery");
      await new Promise((done) => setTimeout(done, 2500));
      expect(marfa.runs).toHaveLength(before);
    });
  });

  it("still start a run for an installation change while a kind is on", async () => {
    only("release");
    await watching(async () => {
      const before = marfa.runs.length;
      deliver("installation_repositories", { action: "added" });
      await until(processed(1), "the installation delivery");
      await until(() => marfa.runs.length > before, "the run's report");
      expect(marfa.runs.length).toBeGreaterThan(before);
    });
  });
});
