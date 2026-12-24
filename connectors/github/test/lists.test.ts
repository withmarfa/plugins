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
import { changeOf } from "../src/lists.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");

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
  // The two clocks start months apart.
  marfa.advance(Date.now() - Date.parse("2026-09-25T00:00:00Z"));
  github = await new GitHubStub().start();
  github.appPem = key;
  repository = github.addRepository("someone/tracker");
});

afterEach(async () => {
  await marfa.stop();
  await github.stop();
});

function once() {
  return run("node", [built, "--once"], {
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
}

const ok = async (): Promise<string> => (await once()).stderr;

const isCreate = ({ method, path }: { method: string; path: string }) =>
  method === "POST" && path.endsWith("/issues");

const lost: Record<string, () => Promise<unknown>> = {
  "whose answer was lost": () => {
    github.loseNextCreate = true;
    github.listLate = true;
    return ok();
  },
  "whose run stopped once the row was linked": async () => {
    const stopped = once();
    github.onAsked = (one) => {
      if (!isCreate(one) && github.asked.some(isCreate))
        stopped.child.kill("SIGKILL");
    };
    await expect(stopped).rejects.toThrow();
    github.onAsked = undefined;
    marfa.holder = undefined;
  },
};

const row = (issue: Issue) => {
  const found = marfa.rows.find(
    (one) => one.properties["github_id"] === issue.node,
  );
  if (found === undefined) throw new Error(`no row holds ${issue.node}`);
  return found;
};

type Field = "labels" | "assignees";

const valueOf = (field: Field, names: readonly string[]): unknown =>
  field === "labels" ? names : names.map((name) => ({ name }));

function inMarfa(issue: Issue, field: Field): string[] {
  const value = (row(issue).properties[field] ?? []) as (
    string | { name: string }
  )[];
  return value.map((one) => (typeof one === "string" ? one : one.name)).sort();
}

const onGitHub = (issue: Issue, field: Field): string[] =>
  [...issue[field]].sort();

function edit(issue: Issue, field: Field, names: readonly string[]): void {
  marfa.advance(1000);
  marfa.edit(row(issue).id, { [field]: valueOf(field, names) });
}

const listWrites = (): string[] =>
  github
    .writes()
    .filter(({ path }) => /\/(?:labels|assignees)(?:\/|$)/.test(path))
    .map(
      ({ method, path, body }) =>
        `${method} ${path.replace(/^.*\/issues\/\d+\//, "")} ${JSON.stringify(body ?? null)}`,
    );

async function bothHold(
  issue: Issue,
  field: Field,
  names: string[],
): Promise<void> {
  await ok();
  expect(onGitHub(issue, field)).toEqual(names);
  expect(inMarfa(issue, field)).toEqual(names);
  const before = github.writes().length;
  await ok();
  expect(github.writes()).toHaveLength(before);
  expect(
    [...marfa.tags.values()].flat().filter((tag) => tag === "conflicted-copy"),
  ).toEqual([]);
}

describe.each<Field>(["labels", "assignees"])(
  "%s changed on both sides",
  (field) => {
    it.each(["GitHub's", "Marfa's"])(
      "are merged, with %s change the later",
      async (later) => {
        const issue = github.addIssue(repository, {
          [field]: ["both", "gone"],
        });
        await ok();
        const changes = [
          () => {
            github.edit(issue, { [field]: ["both", "gone", "theirs"] });
          },
          () => {
            edit(issue, field, ["both", "mine"]);
          },
        ];
        if (later === "GitHub's") changes.reverse();
        changes[0]?.();
        marfa.advance(60_000);
        for (let second = 0; second < 60; second += 1) github.now();
        changes[1]?.();
        const said = await ok();
        expect(onGitHub(issue, field)).toEqual(["both", "mine", "theirs"]);
        expect(said).toContain("conflicts 0");
        await bothHold(issue, field, ["both", "mine", "theirs"]);
      },
    );

    it("don't come back to GitHub with an edit of the others", async () => {
      const issue = github.addIssue(repository, { [field]: ["both", "gone"] });
      await ok();
      github.edit(issue, { [field]: ["both"] });
      edit(issue, field, ["both", "gone", "mine"]);
      await ok();
      await bothHold(issue, field, ["both", "mine"]);
    });

    it("keep one added on GitHub between the read and the write", async () => {
      const issue = github.addIssue(repository, { [field]: ["both", "gone"] });
      await ok();
      edit(issue, field, ["both", "mine"]);
      github.onAsked = ({ method, path }) => {
        if (method === "GET" || !path.endsWith(`/${field}`)) return;
        github.onAsked = undefined;
        github.edit(issue, { [field]: [...issue[field], "theirs"] });
      };
      await ok();
      expect(github.onAsked).toBeUndefined();
      await bothHold(issue, field, ["both", "mine", "theirs"]);
    });

    it("take off nothing for a name written in another case, and end in GitHub's", async () => {
      const issue = github.addIssue(repository, { [field]: ["bug", "gone"] });
      await ok();
      edit(issue, field, ["Bug", "New"]);
      await ok();
      expect(listWrites().map((one) => one.split(" ")[0])).toEqual([
        "DELETE",
        "POST",
      ]);
      await bothHold(issue, field, ["New", "bug"]);
    });

    it("lose none of GitHub's where Marfa no longer holds what was agreed", async () => {
      const issue = github.addIssue(repository, { [field]: ["one", "two"] });
      await ok();
      edit(issue, field, ["one", "mine"]);
      marfa.snapshots.delete(row(issue).id);
      await ok();
      await bothHold(issue, field, ["mine", "one", "two"]);
    });

    it.each(Object.keys(lost))("are merged for a create %s", async (how) => {
      await ok();
      const made = marfa.insert(
        undefined,
        { title: "Made", [field]: valueOf(field, ["both", "gone", "theirs"]) },
        "github.issue",
        "person",
      );
      marfa.drawEdge(
        made.id,
        marfa.rows.find((one) => one.type === "github.repository")?.id ?? "",
        "github.in-repository",
      );
      await lost[how]?.();
      const [issue] = github.issues;
      if (issue === undefined) throw new Error("nothing made");
      github.edit(issue, { [field]: ["both", "gone", "added"] });
      marfa.edit(made.id, {
        [field]: valueOf(field, ["both", "theirs", "mine"]),
      });
      await ok();
      expect(github.issues).toHaveLength(1);
      expect(onGitHub(issue, field)).toEqual(["added", "both", "mine"]);
      await bothHold(issue, field, ["added", "both", "mine"]);
    });
  },
);

it("tells of an assignee GitHub ignores once, takes it out in Marfa and unassigns nobody", async () => {
  const issue = github.addIssue(repository, { assignees: ["ann"] });
  await ok();
  edit(issue, "assignees", ["ann", "nobody-here", "bob"]);
  expect(await ok()).toContain("GitHub did not assign nobody-here");
  expect(onGitHub(issue, "assignees")).toEqual(["ann", "bob"]);
  expect(await ok()).toContain("cleared: GitHub did not assign nobody-here");
  await bothHold(issue, "assignees", ["ann", "bob"]);
  expect(listWrites()).toEqual([
    'POST assignees {"assignees":["nobody-here","bob"]}',
  ]);
});

it("takes an assignee GitHub ignores out in Marfa where no listing holds the issue any longer", async () => {
  const issue = github.addIssue(repository, {
    assignees: ["ann"],
    state: "closed",
    state_reason: "completed",
    closed_at: github.ago(1),
  });
  await ok();
  issue.unlisted = Infinity;
  edit(issue, "assignees", ["ann", "nobody-here"]);
  expect(await ok()).toContain("so the next run takes them out in Marfa");
  expect(inMarfa(issue, "assignees")).toEqual(["ann", "nobody-here"]);
  await bothHold(issue, "assignees", ["ann"]);
});

it("never sends the delete of a label named as a dot, which would take every label off", async () => {
  const issue = github.addIssue(repository, { labels: [".", "bug"] });
  await ok();
  edit(issue, "labels", ["bug"]);
  expect(await ok()).toContain("take it off on GitHub");
  await bothHold(issue, "labels", [".", "bug"]);
  expect(listWrites()).toEqual([]);
});

it("takes a label off whatever its name holds", async () => {
  const names = ["a/b", "50% off?", "good first issue", "🚀 launch#1"];
  const issue = github.addIssue(repository, { labels: [...names, "bug"] });
  await ok();
  edit(issue, "labels", ["bug"]);
  await ok();
  await bothHold(issue, "labels", ["bug"]);
});

it("changes nothing where both sides made the same change", () => {
  expect(changeOf("labels", ["a", "b"], ["a", "c"], ["a", "c"])).toEqual({
    field: "labels",
    add: [],
    remove: [],
  });
});
