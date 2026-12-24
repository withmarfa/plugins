import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import {
  appKey,
  GitHubStub,
  type Issue,
  type Repository,
} from "../../../scripts/proof/github-stub.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");
const bot = "marfa[bot]";

let key: string;
let marfa: ScriptedServer;
let github: GitHubStub;
let repository: Repository;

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
      "github.closes",
      "github.closed-by",
      "attached-to",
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
  repository = github.addRepository("someone/tracker");
});

afterEach(async () => {
  await marfa.stop();
  await github.stop();
});

async function ok(): Promise<string> {
  const { stderr } = await run("node", [built, "--once"], {
    env: marfa.processEnv({
      PATH: process.env["PATH"],
      MARFA_API_URL: marfa.url,
      MARFA_API_KEY: marfa.key,
      github_app_id: String(github.appId),
      github_private_key: key,
      github_webhook_secret: "github-test-webhook-secret",
      ...github.settings,
    }),
  });
  return stderr;
}

function row(link: string) {
  const found = marfa.rows.find((one) => one.properties["github_id"] === link);
  if (found === undefined) throw new Error(`no row holds ${link}`);
  return found;
}

function ours(issue: Issue, body: string) {
  const made = github.addComment(issue, body, bot);
  made.app = true;
  return made;
}

function unsettle(...nodes: string[]): void {
  const state = marfa.connectorState?.["state"] as Record<string, unknown>;
  state["unsettled"] = nodes;
}

const resources = ["core", "graphql"] as const;
const runLow = (installation = 1): void => {
  for (const resource of resources)
    github.budget(resource, installation).remaining = 400;
};
const refill = (): void => {
  for (const resource of resources) github.refill(resource);
};

const stops: Record<string, () => void> = {
  "read whole": () => undefined,
  "rate limited": () => {
    runLow();
  },
  "unsettled everywhere": () => {
    unsettle("*");
  },
  "unsettled there": () => {
    unsettle(repository.node);
  },
  refused: () => {
    github.pullListsRefused.add(repository.node);
  },
};

const copies = (type: string) =>
  marfa.rows.filter(
    (one) => one.type === type && one.properties["github_id"] === undefined,
  );

describe("an edit of what a run did not read", () => {
  it.each(Object.keys(stops))(
    "gives way to GitHub's later change where the run is %s",
    async (how) => {
      const issue = github.addIssue(repository, { title: "First" });
      const comment = ours(issue, "Said first");
      const discussion = github.addDiscussion(repository, { title: "Asked" });
      await ok();
      marfa.edit(row(issue.node).id, { body: "From Marfa" });
      marfa.edit(row(comment.node).id, { body: "Said in Marfa" });
      marfa.edit(row(discussion.node).id, { title: "Asked in Marfa" });
      github.edit(issue, { body: "From GitHub, later" });
      github.editComment(comment, "Said on GitHub, later");
      github.editDiscussion(discussion, { title: "Asked on GitHub, later" });
      stops[how]?.();
      await ok();
      const later = [
        "From GitHub, later",
        "Said on GitHub, later",
        "Asked on GitHub, later",
      ];
      expect([issue.body, comment.body, discussion.title]).toEqual(later);
      refill();
      github.pullListsRefused.clear();
      await ok();
      expect([
        row(issue.node).properties["body"],
        row(comment.node).properties["body"],
        row(discussion.node).properties["title"],
      ]).toEqual(later);
      expect(
        copies("github.issue").map((one) => one.properties["body"]),
      ).toEqual(["From Marfa"]);
    },
  );

  it.each(["unsettled everywhere", "unsettled there", "refused"])(
    "is sent where GitHub changed nothing and the run is %s",
    async (how) => {
      const issue = github.addIssue(repository, { title: "First" });
      const comment = ours(issue, "Said first");
      const discussion = github.addDiscussion(repository, { title: "Asked" });
      const reply = github.addDiscussionComment(discussion, "Answered", bot);
      reply.app = true;
      await ok();
      marfa.edit(row(issue.node).id, { title: "From Marfa" });
      marfa.edit(row(comment.node).id, { body: "Said in Marfa" });
      marfa.edit(row(discussion.node).id, { title: "Asked in Marfa" });
      marfa.edit(row(reply.node).id, { body: "Answered in Marfa" });
      stops[how]?.();
      await ok();
      expect([issue.title, comment.body, discussion.title, reply.body]).toEqual(
        ["From Marfa", "Said in Marfa", "Asked in Marfa", "Answered in Marfa"],
      );
    },
  );

  it.each(["as they are", "without a connection", "without a repository"])(
    "waits only where the limit stopped the read, with comments mapped %s",
    async (how) => {
      if (how !== "as they are") {
        const text = { type: "string" };
        const fields = {
          body: text,
          ...(how === "without a connection" && { url: text }),
        };
        marfa.types.set("owner.message", { id: "owner.message", fields });
        marfa.mapping.version += 1;
        marfa.mapping.kinds["comment"] = {
          enabled: true,
          target_type: "owner.message",
          tier: "feed",
        } as (typeof marfa.mapping.kinds)[string];
      }
      const second = github.addRepository("someone/unreached");
      const read = ours(github.addIssue(repository), "Read");
      const unread = ours(github.addIssue(second), "Not read");
      await ok();
      marfa.edit(row(read.node).id, { body: "Read, from Marfa" });
      marfa.edit(row(unread.node).id, { body: "Not read, from Marfa" });
      github.onAsked = ({ path }) => {
        if (path === "/repos/someone/unreached/issues")
          github.budget("core").remaining = 400;
      };
      const output = await ok();
      expect([read.body, unread.body]).toEqual([
        "Read, from Marfa",
        "Not read",
      ]);
      expect(output).toContain(
        "1 change waits: this run did not read all of someone/unreached",
      );
      github.onAsked = undefined;
      refill();
      await ok();
      expect(unread.body).toBe("Not read, from Marfa");
    },
  );

  it("asks nothing of GitHub for it while the hourly limit is low", async () => {
    const issue = github.addIssue(repository, { title: "First" });
    await ok();
    marfa.edit(row(issue.node).id, { title: "From Marfa" });
    runLow();
    const before = github.asked.length;
    await ok();
    expect(
      github.asked.slice(before).filter(({ path }) => path === "/graphql"),
    ).toEqual([]);
    expect(issue.title).toBe("First");
  });

  it("is named while GitHub does not show the item, and is sent once it does", async () => {
    const issue = github.addIssue(repository, { title: "First" });
    await ok();
    marfa.edit(row(issue.node).id, { title: "From Marfa" });
    repository.hidden = true;
    const waits =
      "1 change waits: this run did not read all of someone/tracker";
    expect(await ok()).toContain(waits);
    repository.hidden = false;
    expect(await ok()).toContain(`cleared: ${waits}`);
    expect(issue.title).toBe("From Marfa");
  });

  it("takes its turn where more wait than a run reads by ID", async () => {
    const issues = Array.from({ length: 101 }, (_, at) =>
      github.addIssue(repository, { title: `Issue ${String(at)}` }),
    );
    await ok();
    for (const issue of issues)
      marfa.edit(row(issue.node).id, { title: "From Marfa" });
    const sent = () =>
      issues.filter(({ title }) => title === "From Marfa").length;
    unsettle(repository.node);
    await ok();
    expect(sent()).toBe(100);
    unsettle(repository.node);
    await ok();
    expect(sent()).toBe(101);
  }, 60_000);

  it("gives way to a later edit of a discussion's comment, which does not show in the discussion's time", async () => {
    const discussion = github.addDiscussion(repository);
    const [first, second] = ["First", "Second"].map((body) => {
      const made = github.addDiscussionComment(discussion, body, bot);
      made.app = true;
      return made;
    });
    if (first === undefined || second === undefined) throw new Error("none");
    discussion.updated_at = github.ago(2);
    await ok();
    marfa.edit(row(first.node).id, { body: "From Marfa" });
    marfa.edit(row(second.node).id, { body: "From Marfa" });
    github.editDiscussionComment(first, "From GitHub, later");
    await ok();
    expect([first.body, second.body]).toEqual([
      "From GitHub, later",
      "From Marfa",
    ]);
    expect(row(first.node).properties["body"]).toBe("From GitHub, later");
  });
});
