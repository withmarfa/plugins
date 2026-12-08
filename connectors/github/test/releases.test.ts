import { execFile, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { Delivery } from "@withmarfa/connector";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { appKey, GitHubStub } from "../../../scripts/proof/github-stub.js";
import { hints } from "../src/hooks.js";

const run = promisify(execFile);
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

function releasesOnly(): void {
  for (const kind of kinds) marfa.mapping.kinds[kind] = { enabled: false };
  marfa.mapping.kinds["release"] = { enabled: true };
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

async function once(): Promise<void> {
  await run("node", [built, "--once"], { env: marfa.processEnv(env()) });
}

function deliver(payload: Record<string, unknown>): void {
  const body = JSON.stringify(payload);
  marfa.deliver(body, [
    ["Content-Type", "application/json"],
    ["X-GitHub-Event", "release"],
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

function releaseRows() {
  return marfa.rows.filter((one) => one.type === "github.release");
}

function paths(): string[] {
  return github.asked.map((one) => one.path);
}

function asksFor(part: string): boolean {
  return paths().some((one) => one.includes(part));
}

describe("a release's hints", () => {
  const delivery = (payload: unknown): Delivery => ({
    id: "d",
    endpointId: "e",
    receivedAt: "2026-09-29T00:00:00Z",
    headers: [["X-GitHub-Event", "release"]],
    header: (name) =>
      name.toLowerCase() === "x-github-event" ? "release" : undefined,
    query: "",
    body: new TextEncoder().encode(JSON.stringify(payload)),
  });

  it("name the release and its repository, by node id", () => {
    expect(
      hints(
        delivery({
          action: "published",
          release: { node_id: "RE_1" },
          repository: { node_id: "R_a" },
        }),
      ),
    ).toEqual([
      { type: "github.release", id: "repository:R_a" },
      { type: "github.release", id: "RE_1" },
    ]);
  });
});

describe("releases", () => {
  it("writes each published release once, with its fields, and never a draft", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    const first = github.addRelease(repo, {
      tag: "v1.0.0",
      name: "First",
      body: "## Notes",
      author: "octo",
    });
    const bare = github.addRelease(repo, {
      tag: "v1.1.0",
      name: null,
      body: "",
      prerelease: true,
    });
    github.addRelease(repo, { draft: true });
    await once();
    const rows = releaseRows();
    expect(rows).toHaveLength(2);
    const row = rows.find((one) => one.properties["github_id"] === first.node);
    expect(row?.properties).toMatchObject({
      title: "First",
      tag: "v1.0.0",
      repository: "someone/tracker",
      body: "## Notes",
      url: "https://github.com/someone/tracker/releases/tag/v1.0.0",
      prerelease: false,
      author: "octo",
    });
    const other = rows.find((one) => one.properties["github_id"] === bare.node);
    expect(other?.properties["title"]).toBe("v1.1.0");
    expect(other?.properties["prerelease"]).toBe(true);
  });

  it("writes nothing on a second run with nothing changed", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    github.addRelease(repo);
    await once();
    const before = marfa.log.length;
    await once();
    expect(marfa.log.slice(before)).toEqual([]);
    expect(releaseRows()).toHaveLength(1);
  });

  it("updates the same item when a release is edited", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    const release = github.addRelease(repo, { name: "Before" });
    await once();
    const id = releaseRows()[0]?.id;
    github.editRelease(release, { name: "After", body: "Changed" });
    await once();
    expect(releaseRows()).toHaveLength(1);
    expect(releaseRows()[0]?.id).toBe(id);
    expect(releaseRows()[0]?.properties["title"]).toBe("After");
    expect(releaseRows()[0]?.properties["body"]).toBe("Changed");
  });

  it("archives a release deleted on GitHub, and one turned back into a draft", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    const deleted = github.addRelease(repo);
    const drafted = github.addRelease(repo);
    const stays = github.addRelease(repo);
    await once();
    deleted.deleted = true;
    github.editRelease(drafted, { draft: true });
    await once();
    const state = (node: string) =>
      releaseRows().find((one) => one.properties["github_id"] === node)?.state;
    expect(state(deleted.node)).toBe("archived");
    expect(state(drafted.node)).toBe("archived");
    expect(state(stays.node)).toBe("active");
  });

  it("holds back a release first published before the ninety day window", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    const recent = github.addRelease(repo, {
      published_at: github.ago(10),
      created_at: github.ago(10),
      updated_at: github.ago(10),
    });
    github.addRelease(repo, {
      published_at: github.ago(200),
      created_at: github.ago(200),
      updated_at: github.ago(200),
    });
    await once();
    expect(releaseRows().map((one) => one.properties["github_id"])).toEqual([
      recent.node,
    ]);
  });

  it("fills an update notice from a release and leaves the status its reader set", async () => {
    marfa.installType({
      id: "common.notice.update",
      label: "Update notice",
      parent: "core.task",
      fields: {
        title: { type: "string" },
        body: { type: "string" },
        url: { type: "string" },
        origin: { type: "string" },
      },
      display_hints: { title_field: "title" },
    });
    releasesOnly();
    marfa.mapping.kinds["release"] = {
      enabled: true,
      target_type: "common.notice.update",
      tier: "feed",
      fields: {
        title: { template: "{{ repository }} {{ title }}" },
        body: { from: "body" },
        url: { from: "url" },
        origin: { fixed: "GitHub" },
      },
    };
    const repo = github.addRepository("someone/tracker", { private: false });
    const release = github.addRelease(repo, { name: "First", tag: "v1" });
    await once();
    const notice = marfa.rows.find(
      (one) => one.type === "common.notice.update",
    );
    if (notice === undefined) throw new Error("no notice");
    expect(notice.properties).toMatchObject({
      title: "someone/tracker First",
      body: "Notes",
      url: "https://github.com/someone/tracker/releases/tag/v1",
      origin: "GitHub",
    });
    marfa.edit(notice.id, { status: "completed" });
    github.editRelease(release, { name: "Second", body: "Changed" });
    await once();
    const after = marfa.byId(notice.id);
    expect(after.properties["title"]).toBe("someone/tracker Second");
    expect(after.properties["body"]).toBe("Changed");
    expect(after.properties["status"]).toBe("completed");
    expect(
      marfa.rows.filter((one) => one.type === "common.notice.update"),
    ).toHaveLength(1);
  });

  it("asks for no issue, pull request, file or notification where only releases are on", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    github.addIssue(repo);
    github.addPullRequest(repo);
    github.addRelease(repo);
    await once();
    expect(releaseRows()).toHaveLength(1);
    expect(asksFor("/releases")).toBe(true);
    expect(asksFor("/issues")).toBe(false);
    expect(asksFor("/pulls")).toBe(false);
    expect(asksFor("/contents")).toBe(false);
    expect(asksFor("/notifications")).toBe(false);
    expect(asksFor("/graphql")).toBe(false);
    expect(marfa.rows.filter((one) => one.type !== "github.release")).toEqual(
      [],
    );
  });

  it("asks for issues where another kind is on, as the witness", async () => {
    marfa.mapping.kinds["release"] = { enabled: true };
    const repo = github.addRepository("someone/tracker", { private: false });
    github.addIssue(repo);
    github.addRelease(repo);
    await once();
    await once();
    expect(releaseRows()).toHaveLength(1);
    expect(asksFor("/graphql") || asksFor("/issues")).toBe(true);
  });

  it("gives one item for three deliveries of the same release", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    await watching(async () => {
      const release = github.addRelease(repo, { name: "Burst" });
      for (const action of ["created", "published", "released"]) {
        deliver({
          action,
          release: { node_id: release.node },
          repository: { node_id: repo.node },
        });
      }
      await until(
        () =>
          marfa.deliveries.length === 3 &&
          marfa.deliveries.every((one) => one.outcome === "processed"),
        "the release deliveries",
      );
      expect(releaseRows()).toHaveLength(1);
      expect(releaseRows()[0]?.properties["title"]).toBe("Burst");
    });
  });
});
