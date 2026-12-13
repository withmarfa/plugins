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

function env(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    PATH: process.env["PATH"],
    MARFA_API_URL: marfa.url,
    MARFA_API_KEY: marfa.key,
    github_app_id: "12345",
    github_private_key: key,
    github_webhook_secret: secret,
    ...github.settings,
    ...extra,
  };
}

async function once(extra: Record<string, unknown> = {}): Promise<void> {
  await run("node", [built, "--once"], { env: marfa.processEnv(env(extra)) });
}

function noticeType(): void {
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
}

function asNotices(): void {
  noticeType();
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
}

function stateOf(node: string): string | undefined {
  return releaseRows().find((one) => one.properties["github_id"] === node)
    ?.state;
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

function queriesFor(part: string): boolean {
  return github.asked.some(
    (one) => one.path === "/graphql" && JSON.stringify(one.body).includes(part),
  );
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

describe("releases from now", () => {
  it("writes none of a repository's ten old releases at its first read", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    for (let at = 0; at < 10; at += 1)
      github.addRelease(repo, {
        published_at: github.ago(at + 1),
        created_at: github.ago(at + 1),
      });
    await once();
    expect(releaseRows()).toEqual([]);
    expect(asksFor("/releases")).toBe(true);
  });

  it("writes a release published after the first read on the next read, and no older one", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    github.addRelease(repo, { published_at: github.ago(3) });
    await once();
    const after = github.addRelease(repo, { name: "After" });
    await once();
    expect(releaseRows().map((one) => one.properties["github_id"])).toEqual([
      after.node,
    ]);
  });

  it("writes a release published after the first read when a delivery names it", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    github.addRelease(repo, { published_at: github.ago(3) });
    await watching(async () => {
      expect(releaseRows()).toEqual([]);
      const release = github.addRelease(repo, { name: "Arrives" });
      deliver({
        action: "published",
        release: { node_id: release.node },
        repository: { node_id: repo.node },
      });
      await until(
        () =>
          marfa.deliveries.length === 1 &&
          marfa.deliveries.every((one) => one.outcome === "processed"),
        "the release delivery",
      );
      expect(releaseRows().map((one) => one.properties["github_id"])).toEqual([
        release.node,
      ]);
    });
  });

  it("writes nothing for a repository newly included, and then its new releases", async () => {
    releasesOnly();
    const first = github.addRepository("someone/tracker", { private: false });
    const second = github.addRepository("someone/other", { private: false });
    github.addRelease(first);
    github.addRelease(second);
    await once({ github_repositories: "someone/tracker" });
    expect(releaseRows()).toEqual([]);
    const later = github.addRelease(first, { name: "Later" });
    github.addRelease(second, { published_at: github.ago(2) });
    await once({ github_repositories: "someone/*" });
    expect(releaseRows().map((one) => one.properties["github_id"])).toEqual([
      later.node,
    ]);
    const fresh = github.addRelease(second, { name: "Fresh" });
    await once({ github_repositories: "someone/*" });
    expect(
      releaseRows()
        .map((one) => one.properties["github_id"])
        .sort(),
    ).toEqual([later.node, fresh.node].sort());
  });

  it("writes none of a release published in the second of the first read, and the next one", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    github.addRelease(repo);
    await once();
    expect(releaseRows()).toEqual([]);
    await once();
    expect(releaseRows()).toEqual([]);
    const next = github.addRelease(repo, { name: "Next" });
    await once();
    expect(releaseRows().map((one) => one.properties["github_id"])).toEqual([
      next.node,
    ]);
  });

  it("writes a draft published after the first read, though it was created before", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    const draft = github.addRelease(repo, {
      draft: true,
      created_at: github.ago(30),
    });
    await once();
    expect(releaseRows()).toEqual([]);
    github.editRelease(draft, { draft: false, published_at: github.now() });
    await once();
    expect(releaseRows().map((one) => one.properties["github_id"])).toEqual([
      draft.node,
    ]);
  });

  it("takes the cutoff from GitHub's clock, so a clock behind the connector's loses no release", async () => {
    releasesOnly();
    github.runBehind(3_600_000);
    const repo = github.addRepository("someone/tracker", { private: false });
    github.addRelease(repo);
    await once();
    const after = github.addRelease(repo, { name: "After" });
    await once();
    expect(releaseRows().map((one) => one.properties["github_id"])).toEqual([
      after.node,
    ]);
  });

  // The stub lists by `created_at`, so a page of 100 newer releases pushes a release created long ago onto page 2.
  function aFullPageOfOlder(repo: Parameters<GitHubStub["addRelease"]>[0]) {
    for (let at = 0; at < 100; at += 1)
      github.addRelease(repo, {
        created_at: github.ago(10),
        published_at: github.ago(10),
        updated_at: github.ago(10),
      });
  }

  it("writes a release published in the cutoff's second between the first read's pages, on the next read", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    aFullPageOfOlder(repo);
    let between: ReturnType<GitHubStub["addRelease"]> | undefined;
    github.afterReleasesPage = (page) => {
      if (page !== 1 || between !== undefined) return;
      between = github.addRelease(repo, {
        name: "Between",
        created_at: github.ago(200),
        published_at: github.ago(0),
      });
    };
    await once();
    github.afterReleasesPage = undefined;
    expect(between).toBeDefined();
    await once();
    expect(releaseRows().map((one) => one.properties["github_id"])).toEqual([
      between?.node,
    ]);
  });

  it("writes a release published after the cutoff's second between the first read's pages", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    aFullPageOfOlder(repo);
    let between: ReturnType<GitHubStub["addRelease"]> | undefined;
    github.afterReleasesPage = (page) => {
      if (page !== 1 || between !== undefined) return;
      between = github.addRelease(repo, {
        name: "Between",
        created_at: github.ago(200),
        published_at: github.now(),
      });
    };
    await once();
    github.afterReleasesPage = undefined;
    expect(releaseRows().map((one) => one.properties["github_id"])).toEqual([
      between?.node,
    ]);
    await once();
    expect(releaseRows()).toHaveLength(1);
  });

  it.each(["missing", "unparsable"] as const)(
    "starts from the read's own start when GitHub's Date is %s, and loses no later release",
    async (kind) => {
      releasesOnly();
      github.dateHeader = kind;
      const repo = github.addRepository("someone/tracker", { private: false });
      github.addRelease(repo, { published_at: github.ago(3) });
      await once();
      expect(releaseRows()).toEqual([]);
      const after = github.addRelease(repo, { name: "After" });
      await once();
      expect(releaseRows().map((one) => one.properties["github_id"])).toEqual([
        after.node,
      ]);
    },
  );

  it("keeps the cutoff while the kind is off, so a release published meanwhile is written once it is on again", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    await once();
    marfa.mapping.kinds["release"] = { enabled: false };
    marfa.mapping.version += 1;
    const meanwhile = github.addRelease(repo, { name: "Meanwhile" });
    await once();
    expect(releaseRows()).toEqual([]);
    marfa.mapping.kinds["release"] = { enabled: true };
    marfa.mapping.version += 1;
    await once();
    expect(releaseRows().map((one) => one.properties["github_id"])).toEqual([
      meanwhile.node,
    ]);
  });
});

describe("releases", () => {
  it("writes each published release once, with its fields, and never a draft", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    await once();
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
    await once();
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
    await once();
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
    await once();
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

  it("fills an update notice from a release and leaves the status its reader set", async () => {
    asNotices();
    const repo = github.addRepository("someone/tracker", { private: false });
    await once();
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
    await once();
    github.addIssue(repo);
    github.addPullRequest(repo);
    github.addRelease(repo);
    await once();
    expect(releaseRows()).toHaveLength(1);
    expect(asksFor("/releases")).toBe(true);
    expect(asksFor("/issues")).toBe(false);
    expect(asksFor("/graphql")).toBe(false);
    expect(asksFor("/git/")).toBe(false);
    expect(asksFor("/notifications")).toBe(false);
    expect(marfa.rows.filter((one) => one.type !== "github.release")).toEqual(
      [],
    );
  });

  it("asks for issues, pull requests, files and notifications where those kinds are on, as the witness", async () => {
    marfa.mapping.kinds["release"] = { enabled: true };
    github.notifications.token = "ghp_notifications_token_0123456789";
    const repo = github.addRepository("someone/tracker", {
      private: false,
      files: new Map([["docs/guide.md", "# Guide\n"]]),
    });
    github.addIssue(repo);
    github.addPullRequest(repo);
    const settings = {
      github_files: "someone/tracker:docs",
      github_notifications_token: github.notifications.token,
    };
    await once(settings);
    github.addRelease(repo);
    await once(settings);
    expect(releaseRows()).toHaveLength(1);
    expect(asksFor("/issues")).toBe(true);
    expect(queriesFor("pullRequests")).toBe(true);
    expect(asksFor("/git/trees")).toBe(true);
    expect(asksFor("/notifications")).toBe(true);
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

  it("archives a deleted release mapped onto an update notice", async () => {
    asNotices();
    const repo = github.addRepository("someone/tracker", { private: false });
    await once();
    const deleted = github.addRelease(repo);
    github.addRelease(repo);
    await once();
    const notices = () =>
      marfa.rows.filter((one) => one.type === "common.notice.update");
    expect(notices()).toHaveLength(2);
    deleted.deleted = true;
    await once();
    expect(
      notices()
        .map((one) => one.state)
        .sort(),
    ).toEqual(["active", "archived"]);
    const gone = notices().find((one) => one.state === "archived");
    expect(gone?.properties["url"]).toBe(
      `https://github.com/someone/tracker/releases/tag/${deleted.tag}`,
    );
  });

  it("reads every page, so a release behind a page of older ones is written, and archived once deleted", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    await once();
    // The stub lists by `created_at`, so a release made long ago and published now sorts behind a full page of older releases.
    const late = github.addRelease(repo, {
      created_at: github.ago(200),
      published_at: github.now(),
      updated_at: github.now(),
    });
    for (let at = 0; at < 100; at += 1)
      github.addRelease(repo, {
        created_at: github.ago(150),
        published_at: github.ago(150),
        updated_at: github.ago(150),
      });
    await once();
    expect(releaseRows().map((one) => one.properties["github_id"])).toEqual([
      late.node,
    ]);
    late.deleted = true;
    await once();
    expect(stateOf(late.node)).toBe("archived");
  });

  it("archives a release missing from the listing only once GitHub answers it 404", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    await once();
    const release = github.addRelease(repo, { name: "Kept" });
    await once();
    release.hiddenFromListing = true;
    github.editRelease(release, { name: "Still here" });
    await once();
    expect(stateOf(release.node)).toBe("active");
    expect(releaseRows()[0]?.properties["title"]).toBe("Still here");
    expect(asksFor(`/releases/${String(release.id)}`)).toBe(true);
    // 422 is one the retry plugin does not retry, so the answer is immediate.
    github.releaseAnswers.set(release.id, 422);
    await once();
    expect(stateOf(release.node)).toBe("active");
    github.releaseAnswers.clear();
    release.deleted = true;
    await once();
    expect(stateOf(release.node)).toBe("archived");
  });

  it("keeps reading a release it holds once it is older than the cutoff", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    await once();
    const release = github.addRelease(repo, { name: "Recent" });
    await once();
    // Stands in for the months that pass after the first read: the release now lies before the cutoff.
    github.editRelease(release, {
      name: "Edited",
      published_at: github.ago(200),
    });
    await once();
    expect(releaseRows()[0]?.properties["title"]).toBe("Edited");
    release.deleted = true;
    await once();
    expect(stateOf(release.node)).toBe("archived");
  });

  it("never writes a release published before the first read's cutoff, even once edited", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    await once();
    github.addRelease(repo);
    await once();
    const old = github.addRelease(repo, {
      created_at: github.ago(200),
      published_at: github.ago(200),
      updated_at: github.ago(200),
    });
    await once();
    github.editRelease(old, { name: "Edited" });
    await once();
    expect(stateOf(old.node)).toBeUndefined();
    expect(releaseRows()).toHaveLength(1);
  });

  it("marks its releases private when a repository turns private while its releases cannot be read", async () => {
    marfa.mapping.kinds["release"] = { enabled: true };
    const repo = github.addRepository("someone/tracker", { private: false });
    await once();
    const release = github.addRelease(repo);
    await once();
    expect(releaseRows()[0]?.properties["private"]).toBe(false);
    repo.private = true;
    github.releasesRefused.set("someone/tracker", 403);
    await once();
    expect(stateOf(release.node)).toBe("active");
    expect(releaseRows()[0]?.properties["private"]).toBe(true);
  });

  it("marks its releases private when a repository left out of github_repositories turns private", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    github.addRepository("someone/other", { private: false });
    await once({ github_repositories: "someone/*" });
    const release = github.addRelease(repo);
    await once({ github_repositories: "someone/*" });
    expect(releaseRows()[0]?.properties["private"]).toBe(false);
    repo.private = true;
    await once({ github_repositories: "someone/other" });
    expect(stateOf(release.node)).toBe("active");
    expect(releaseRows()[0]?.properties["private"]).toBe(true);
  });

  it("archives its releases when a repository is taken out of the installation", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    github.addRepository("someone/other", { private: false });
    await once();
    const release = github.addRelease(repo);
    await once();
    expect(stateOf(release.node)).toBe("active");
    github.repositories = github.repositories.filter((one) => one !== repo);
    await once();
    expect(stateOf(release.node)).toBe("archived");
  });

  it("keeps a delivery run going when one repository refuses its releases", async () => {
    releasesOnly();
    const refused = github.addRepository("someone/locked", { private: false });
    const open = github.addRepository("someone/tracker", { private: false });
    await watching(async () => {
      github.releasesRefused.set("someone/locked", 403);
      const release = github.addRelease(open, { name: "Arrives" });
      github.addRelease(refused);
      const before = marfa.runs.length;
      deliver({
        action: "published",
        release: { node_id: "RE_unknown" },
        repository: { node_id: refused.node },
      });
      deliver({
        action: "published",
        release: { node_id: release.node },
        repository: { node_id: open.node },
      });
      await until(
        () =>
          marfa.deliveries.length === 2 &&
          marfa.deliveries.every((one) => one.outcome === "processed"),
        "the release deliveries",
      );
      expect(stateOf(release.node)).toBe("active");
      expect(
        marfa.runs.slice(before).filter((one) => one.outcome === "failed"),
      ).toEqual([]);
      expect(marfa.problems.get("github")).toHaveProperty(
        `releases-unreadable:${refused.node}`,
      );
    });
  });

  it("holds a release a delivery wrote, so the repository leaving the installation archives it", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    github.addRepository("someone/other", { private: false });
    github.addRelease(repo);
    let arrived: string | undefined;
    await watching(async () => {
      const release = github.addRelease(repo, { name: "Arrives" });
      arrived = release.node;
      deliver({
        action: "published",
        release: { node_id: release.node },
        repository: { node_id: repo.node },
      });
      await until(
        () =>
          marfa.deliveries.length === 1 &&
          marfa.deliveries.every((one) => one.outcome === "processed"),
        "the release delivery",
      );
      expect(stateOf(release.node)).toBe("active");
    });
    github.repositories = github.repositories.filter((one) => one !== repo);
    await once();
    expect(stateOf(arrived ?? "")).toBe("archived");
  });

  it("holds again a release row it wrote before its saved releases were lost, so its visibility still follows", async () => {
    marfa.mapping.kinds["release"] = { enabled: true };
    const repo = github.addRepository("someone/tracker", { private: false });
    await once();
    const release = github.addRelease(repo);
    await once();
    const saved = marfa.connectorState as {
      state: { repositories: Record<string, { releases?: unknown }> };
    };
    Reflect.deleteProperty(
      saved.state.repositories[repo.node] ?? {},
      "releases",
    );
    github.editRelease(release, { published_at: github.ago(200) });
    await once();
    repo.private = true;
    github.releasesRefused.set("someone/tracker", 403);
    await once();
    expect(releaseRows()[0]?.properties["private"]).toBe(true);
  });

  it("reads at most twenty pages a run, and archives nothing from a listing it did not finish", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    await once();
    const held = github.addRelease(repo);
    for (let at = 0; at < 2000; at += 1)
      github.addRelease(repo, {
        created_at: github.ago(150),
        published_at: github.ago(150),
        updated_at: github.ago(150),
      });
    const base = github.asked.filter((one) =>
      one.path.endsWith("/releases"),
    ).length;
    const listings = () =>
      github.asked.filter((one) => one.path.endsWith("/releases")).length -
      base;
    await once();
    expect(listings()).toBe(20);
    expect(marfa.problems.get("github")).toHaveProperty(
      `releases-incomplete:${repo.node}`,
    );
    held.deleted = true;
    await once();
    expect(listings()).toBe(40);
    expect(stateOf(held.node)).toBe("active");
    // The witness: once the listing ends within the cap, the deleted release is archived.
    github.releases = github.releases.filter((one) => one === held);
    await once();
    expect(stateOf(held.node)).toBe("archived");
    expect(marfa.problems.get("github") ?? {}).not.toHaveProperty(
      `releases-incomplete:${repo.node}`,
    );
  });

  it("asks GitHub for at most twenty-five missing releases a run", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    await once();
    const made = Array.from({ length: 30 }, () => github.addRelease(repo));
    await once();
    for (const one of made) one.deleted = true;
    const confirms = () =>
      github.asked.filter((one) => /\/releases\/\d+$/.test(one.path)).length;
    await once();
    expect(confirms()).toBe(25);
    expect(
      releaseRows().filter((one) => one.state === "archived"),
    ).toHaveLength(25);
    await once();
    expect(confirms()).toBe(30);
    expect(releaseRows().every((one) => one.state === "archived")).toBe(true);
  });

  it("asks the missing releases it asked least recently first, so ones that keep erroring starve none", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    await once();
    const made = Array.from({ length: 30 }, () => github.addRelease(repo));
    await once();
    for (const one of made) {
      one.hiddenFromListing = true;
      github.releaseAnswers.set(one.id, 422);
    }
    const confirmed = () =>
      new Set(
        github.asked
          .filter((one) => /\/releases\/\d+$/.test(one.path))
          .map((one) => one.path),
      );
    await once();
    expect(releaseRows().every((one) => one.state === "active")).toBe(true);
    const asked = confirmed();
    expect(asked.size).toBe(25);
    github.releaseAnswers.clear();
    for (const one of made) one.deleted = true;
    await once();
    const starved = made.filter(
      (one) => !asked.has(`/repos/someone/tracker/releases/${String(one.id)}`),
    );
    expect(starved).toHaveLength(5);
    for (const one of starved) expect(stateOf(one.node)).toBe("archived");
    expect(
      releaseRows().filter((one) => one.state === "archived"),
    ).toHaveLength(25);
    await once();
    expect(releaseRows().every((one) => one.state === "archived")).toBe(true);
  });

  it("asks a delivery run's unchanged pages conditionally", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", { private: false });
    await once();
    for (let at = 0; at < 150; at += 1) github.addRelease(repo);
    await watching(async () => {
      await until(
        () => releaseRows().length === 150,
        "the scheduled run's releases",
      );
      const before = github.asked.length;
      deliver({
        action: "edited",
        release: { node_id: "RE_unchanged" },
        repository: { node_id: repo.node },
      });
      await until(
        () =>
          marfa.deliveries.length === 1 &&
          marfa.deliveries.every((one) => one.outcome === "processed"),
        "the release delivery",
      );
      const listed = github.asked
        .slice(before)
        .filter((one) => one.path.endsWith("/releases"));
      expect(listed.map((one) => one.status)).toEqual([304, 304]);
    });
  });
});

describe("a connector set up for releases alone", () => {
  const problems = (): Record<string, string> =>
    marfa.problems.get("github") ?? {};

  it("raises no condition about issues or about the fields its notice leaves out", async () => {
    asNotices();
    const repo = github.addRepository("someone/tracker", {
      private: false,
      issuesOff: true,
    });
    await once();
    github.addRelease(repo, { name: "First", tag: "v1" });
    await once();
    expect(marfa.rows.some((one) => one.type === "common.notice.update")).toBe(
      true,
    );
    expect(Object.keys(problems())).toEqual([]);
  });

  it("raises issues-off once the issue kind is on, and not again once it is off", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", {
      private: false,
      issuesOff: true,
    });
    await once();
    expect(problems()).not.toHaveProperty(`issues-off:${repo.node}`);
    marfa.mapping.kinds["issue"] = { enabled: true };
    marfa.mapping.version += 1;
    await once();
    expect(problems()).toHaveProperty(`issues-off:${repo.node}`);
    marfa.mapping.kinds["issue"] = { enabled: false };
    marfa.mapping.version += 1;
    await once();
    expect(problems()).not.toHaveProperty(`issues-off:${repo.node}`);
  });

  it("raises issues-off while only the comment kind is on", async () => {
    releasesOnly();
    const repo = github.addRepository("someone/tracker", {
      private: false,
      issuesOff: true,
    });
    marfa.mapping.kinds["comment"] = { enabled: true };
    marfa.mapping.version += 1;
    await once();
    expect(problems()).toHaveProperty(`issues-off:${repo.node}`);
  });
});
