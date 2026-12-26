import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { coreTask, ScriptedServer } from "../../../kit/test/scripted-server.js";
import {
  appKey,
  GitHubStub,
  type Discussion,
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

async function ok(settings: Record<string, string> = {}): Promise<string> {
  const { stderr } = await run("node", [built, "--once"], {
    env: marfa.processEnv({
      PATH: process.env["PATH"],
      MARFA_API_URL: marfa.url,
      MARFA_API_KEY: marfa.key,
      github_app_id: String(github.appId),
      github_private_key: key,
      github_webhook_secret: "github-test-webhook-secret",
      ...github.settings,
      ...settings,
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

function answer(discussion: Discussion, body: string) {
  const made = github.addDiscussionComment(discussion, body, bot);
  made.app = true;
  return made;
}

const unsettle = (...nodes: string[]): void => {
  const state = marfa.connectorState?.["state"] as Record<string, unknown>;
  state["unsettled"] = nodes;
};
const runLow = (...resources: ("core" | "graphql")[]): void => {
  for (const resource of resources) github.budget(resource).remaining = 400;
};

const stops: Record<string, () => void> = {
  "read whole": () => undefined,
  "rate limited": () => {
    runLow("core", "graphql");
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
  "read in another repository alone": () => {
    github.addIssue(github.addRepository("someone/other"));
    github.readFailure = repository.name;
  },
};
const mended = (): void => {
  github.refill("core");
  github.refill("graphql");
  github.pullListsRefused.clear();
  github.readFailure = undefined;
};
const problem = (key: string, link: string): string | undefined =>
  marfa.problems.get(marfa.keySource)?.[`${key}:${row(link).id}`];
const makeDaily = (): void => {
  const { repositories } = marfa.connectorState?.["state"] as {
    repositories: Record<string, { checked?: string }>;
  };
  for (const kept of Object.values(repositories)) kept.checked = github.ago(2);
};
const mapOntoTasks = (): void => {
  marfa.store(coreTask);
  marfa.kindTypes = { issue: "github.issue" };
  marfa.types.set("common.ticket", {
    id: "common.ticket",
    parent: "core.task",
    fields: {},
  });
  marfa.types.set("common.ticket.task", {
    id: "common.ticket.task",
    parent: "common.ticket",
    fields: {},
  });
  marfa.mapping.version += 1;
  marfa.mapping.kinds["issue"] = {
    enabled: true,
    target_type: "common.ticket.task",
    tier: "feed",
  };
};

describe("an edit of what GitHub changed since it was last read", () => {
  it.each(Object.keys(stops))(
    "gives way to GitHub's later change where the run is %s",
    async (how) => {
      const issue = github.addIssue(repository, { title: "First" });
      const comment = ours(issue, "Said first");
      const discussion = github.addDiscussion(repository, { title: "Asked" });
      const reply = answer(discussion, "Answered first");
      await ok();
      marfa.edit(row(issue.node).id, { body: "From Marfa" });
      marfa.edit(row(comment.node).id, { body: "Said in Marfa" });
      marfa.edit(row(discussion.node).id, { title: "Asked in Marfa" });
      marfa.edit(row(reply.node).id, { body: "Answered in Marfa" });
      github.edit(issue, { body: "From GitHub, later" });
      github.editComment(comment, "Said on GitHub, later");
      github.editDiscussion(discussion, { title: "Asked on GitHub, later" });
      github.editDiscussionComment(reply, "Answered on GitHub, later");
      const later = [
        "From GitHub, later",
        "Said on GitHub, later",
        "Asked on GitHub, later",
        "Answered on GitHub, later",
      ];
      stops[how]?.();
      await ok();
      expect([issue.body, comment.body, discussion.title, reply.body]).toEqual(
        later,
      );
      expect([
        row(issue.node).properties["body"],
        row(comment.node).properties["body"],
        row(discussion.node).properties["title"],
        row(reply.node).properties["body"],
      ]).toEqual(later);
      for (const { node } of [issue, comment, discussion, reply])
        expect(problem("conflict-lost", node)).toBeDefined();
      expect(
        marfa.rows
          .filter(
            ({ type, properties }) =>
              type === "github.issue" && properties["github_id"] === undefined,
          )
          .map(({ properties }) => properties["body"]),
      ).toEqual(["From Marfa"]);
    },
  );

  it("gives way to a later title and close reason in a repository that fails to list, while another reads", async () => {
    const other = github.addIssue(github.addRepository("someone/other"));
    const issue = github.addIssue(repository, { title: "First" });
    await ok();
    marfa.edit(row(issue.node).id, {
      title: "From Marfa",
      status: "canceled",
      labels: ["mine"],
    });
    github.edit(issue, {
      title: "From GitHub, later",
      state: "closed",
      state_reason: "completed",
      closed_at: github.now(),
    });
    github.edit(other, { title: "Read" });
    github.readFailure = repository.name;
    const said = await ok();
    expect(said).toContain("someone/tracker could not be read");
    expect(row(other.node).properties["title"]).toBe("Read");
    expect(issue).toMatchObject({
      title: "From GitHub, later",
      state_reason: "completed",
      labels: ["mine"],
    });
    expect(row(issue.node).properties).toMatchObject({
      title: "From GitHub, later",
      status: "completed",
    });
    expect(problem("conflict-lost", issue.node)).toMatch(/title.*status/);
  });

  it("gives way where GitHub changed it after the run read it", async () => {
    const issue = github.addIssue(repository, { title: "First" });
    await ok();
    marfa.edit(row(issue.node).id, { title: "From Marfa" });
    github.onAsked = ({ body }) => {
      const { query } = (body ?? {}) as { query?: string };
      // The last thing a run reads before it writes.
      if (query?.startsWith("query DiscussionList(") !== true) return;
      github.onAsked = undefined;
      github.edit(issue, { title: "From GitHub, later" });
    };
    await ok();
    expect(github.onAsked).toBeUndefined();
    expect(issue.title).toBe("From GitHub, later");
    expect(row(issue.node).properties["title"]).toBe("From GitHub, later");
  });

  it("gives way where GitHub closed it for another reason, though the issue is mapped onto a task", async () => {
    mapOntoTasks();
    const closed = { state: "closed", state_reason: "completed" } as const;
    const issue = github.addIssue(repository, {
      ...closed,
      closed_at: github.ago(1),
    });
    const left = github.addIssue(repository, {
      ...closed,
      closed_at: github.ago(1),
    });
    await ok();
    expect(row(issue.node)).toMatchObject({
      type: "common.ticket.task",
      properties: { status: "completed" },
    });
    for (const one of [issue, left])
      marfa.edit(row(one.node).id, { status: "not_started" });
    github.edit(issue, { state_reason: "not_planned" });
    unsettle("*");
    await ok();
    expect([issue.state, left.state]).toEqual(["closed", "open"]);
    expect(row(issue.node).properties["status"]).toBe("canceled");
  });

  it.each([true, false])(
    "keeps GitHub's own close reason where Marfa's word covers it, whether the run reads it: %s",
    async (reads) => {
      mapOntoTasks();
      const issue = github.addIssue(repository);
      await ok();
      marfa.edit(row(issue.node).id, { status: "canceled" });
      github.edit(issue, {
        state: "closed",
        state_reason: "duplicate",
        closed_at: github.now(),
      });
      if (!reads) unsettle("*");
      await ok();
      await ok();
      expect(issue.state_reason).toBe("duplicate");
      expect(row(issue.node).properties["status"]).toBe("canceled");
    },
  );

  it("gives way where only the daily check would read GitHub's change to a comment of a discussion", async () => {
    const discussion = github.addDiscussion(repository);
    const [changed, left] = [answer(discussion, "1"), answer(discussion, "2")];
    discussion.updated_at = github.ago(2);
    await ok();
    marfa.edit(row(changed.node).id, { body: "From Marfa" });
    marfa.edit(row(left.node).id, { body: "From Marfa" });
    github.editDiscussionComment(changed, "From GitHub, later");
    await ok();
    expect([changed.body, left.body]).toEqual([
      "From GitHub, later",
      "From Marfa",
    ]);
    expect(row(changed.node).properties["body"]).toBe("From GitHub, later");
  });

  it("goes where it is the later, and GitHub changed the comment while its issue was in the bin", async () => {
    const issue = github.addIssue(repository);
    const comment = ours(issue, "Said first");
    await ok();
    marfa.trash(row(issue.node).id);
    await ok();
    github.editComment(comment, "Said on GitHub");
    await ok();
    marfa.transition(row(issue.node).id, "active");
    await ok();
    marfa.advance(Date.now() - marfa.time + 60_000);
    marfa.edit(row(comment.node).id, { body: "Said in Marfa, later" });
    await ok();
    expect(comment.body).toBe("Said in Marfa, later");
    expect(row(comment.node).properties["body"]).toBe("Said in Marfa, later");
  });
});

it("reads a change made to a comment while its issue was in the bin with the daily check, where nothing is sent to GitHub", async () => {
  const readOnly = { github_read_only: "true" };
  const issue = github.addIssue(repository);
  const comment = github.addComment(issue, "Said first");
  await ok(readOnly);
  marfa.trash(row(issue.node).id);
  await ok(readOnly);
  github.editComment(comment, "Said on GitHub");
  await ok(readOnly);
  marfa.restore(row(issue.node).id);
  await ok(readOnly);
  makeDaily();
  await ok(readOnly);
  expect(row(comment.node).properties["body"]).toBe("Said on GitHub");
});

it("brings a change made to a comment while its issue was in the bin once the issue is restored", async () => {
  const issue = github.addIssue(repository);
  const comment = ours(issue, "Said first");
  await ok();
  marfa.trash(row(issue.node).id);
  await ok();
  github.editComment(comment, "Said on GitHub");
  await ok();
  marfa.transition(row(issue.node).id, "active");
  await ok();
  expect(row(comment.node).properties["body"]).toBe("Said on GitHub");
});

describe("an edit that GitHub took without an answer, and that was undone", () => {
  const texts = (...links: string[]) =>
    links.map((link) => {
      const { title, body } = row(link).properties;
      return title ?? body;
    });

  it.each([
    ...Object.entries(stops),
    [
      "read but for its discussions",
      () => {
        github.discussionsForbidden = true;
      },
    ],
    [
      "read with its issues off",
      () => {
        repository.issuesOff = true;
      },
    ],
  ] as [string, () => void][])(
    "stays undone after a run where the repository is %s",
    async (_, stop) => {
      const issue = github.addIssue(repository, { title: "First" });
      const comment = ours(issue, "Said first");
      const discussion = github.addDiscussion(repository, { title: "Asked" });
      const reply = answer(discussion, "Answered first");
      await ok();
      const nodes = [issue, comment, discussion, reply].map(({ node }) => node);
      const first = texts(...nodes);
      const onGitHub = () => [
        issue.title,
        comment.body,
        discussion.title,
        reply.body,
      ];
      expect(onGitHub()).toEqual(first);
      const say = (values: readonly unknown[]): void => {
        marfa.advance(Math.max(1000, Date.now() - marfa.time));
        nodes.forEach((node, at) => {
          const field = at % 2 === 0 ? "title" : "body";
          marfa.edit(row(node).id, { [field]: values[at] });
        });
      };
      const sent = ["Second", "Said second", "Asked twice", "Answered twice"];
      say(sent);
      github.losesEdits = true;
      await ok();
      github.losesEdits = false;
      expect(onGitHub()).toEqual(sent);
      say(first);
      stop();
      await ok();
      mended();
      github.discussionsForbidden = false;
      repository.issuesOff = false;
      await ok();
      makeDaily();
      await ok();
      await ok();
      expect(onGitHub()).toEqual(first);
      expect(texts(...nodes)).toEqual(first);
    },
  );
});

describe("what GitHub never took of an issue closed long ago, undone since", () => {
  const old = () => {
    const at = github.ago(120);
    const issue = github.addIssue(repository, {
      state: "closed",
      state_reason: "completed",
      closed_at: at,
    });
    issue.updated_at = at;
    return issue;
  };
  const later = (): void => {
    marfa.advance(Math.max(1000, Date.now() - marfa.time));
  };
  const imported = async (...issues: Issue[]): Promise<void> => {
    // Only what a listed issue is linked to is read so long after its close.
    const listed = github.addIssue(repository);
    listed.blocked_by = issues.map(({ node }) => node);
    await ok();
    listed.blocked_by = [];
    await ok();
    await ok();
  };

  it.each([
    ["", false],
    [" and the daily check", true],
  ])(
    "leaves it open once a collaborator reopens it after quiet runs%s",
    async (_, daily) => {
      const issue = old();
      await imported(issue);
      const { id } = row(issue.node);
      later();
      marfa.edit(id, { status: "open" });
      github.writesLimited = { left: 99, status: 403 };
      expect(await ok()).toContain("rate limit ran out");
      github.writesLimited = undefined;
      later();
      marfa.edit(id, { status: "completed" });
      await ok();
      if (daily) makeDaily();
      await ok();
      expect(issue.state).toBe("closed");
      later();
      github.edit(issue, {
        state: "open",
        state_reason: "reopened",
        closed_at: null,
      });
      await ok();
      await ok();
      expect([issue.state, row(issue.node).properties["status"]]).toEqual([
        "open",
        "open",
      ]);
    },
  );

  it("leaves a link that a collaborator draws after quiet runs", async () => {
    const type = "github.relates-to";
    const [one, other] = [old(), old()];
    await imported(one, other);
    later();
    marfa.drawEdge(row(one.node).id, row(other.node).id, type);
    github.mutationsFailing = 9;
    expect(await ok()).toContain("waits");
    github.mutationsFailing = 0;
    later();
    for (const edge of marfa.edges.filter((held) => held.edge_type === type))
      marfa.removeEdge(edge.id);
    await ok();
    await ok();
    one.relates_to = [other.node];
    other.relates_to = [one.node];
    github.edit(one, {});
    await ok();
    await ok();
    expect(one.relates_to).toEqual([other.node]);
    expect(marfa.edges.filter((held) => held.edge_type === type)).toHaveLength(
      1,
    );
  });
});

it("leaves an edit that a collaborator makes of a comment, as one that GitHub never took, where the mapping keeps no address", async () => {
  marfa.kindTypes = { comment: "github.comment" };
  marfa.mapping.version += 1;
  marfa.mapping.kinds["comment"] = {
    enabled: true,
    target_type: "github.comment",
    tier: "feed",
    fields: Object.fromEntries(
      ["body", "from", "github_id"].map((field) => [field, { from: field }]),
    ),
  };
  const comment = ours(github.addIssue(repository), "First");
  await ok();
  expect(row(comment.node).properties["url"]).toBeUndefined();
  const { id } = row(comment.node);
  marfa.advance(Math.max(1000, Date.now() - marfa.time));
  marfa.edit(id, { body: "Second" });
  github.mutationsLimited = 9;
  expect(await ok()).toContain("rate limit ran out");
  github.mutationsLimited = 0;
  marfa.edit(id, { body: "First" });
  await ok();
  // It may be of a discussion, whose comments only this reads.
  makeDaily();
  await ok();
  github.editComment(comment, "Second");
  await ok();
  await ok();
  expect([comment.body, marfa.byId(id).properties["body"]]).toEqual([
    "Second",
    "Second",
  ]);
});

it("an edit of a comment that GitHub took without an answer stays undone, though only the daily check reads the discussion", async () => {
  const discussion = github.addDiscussion(repository);
  const reply = answer(discussion, "First");
  discussion.updated_at = github.ago(2);
  await ok();
  const { id } = row(reply.node);
  marfa.advance(Math.max(1000, Date.now() - marfa.time));
  marfa.edit(id, { body: "Second" });
  github.losesEdits = true;
  await ok();
  github.losesEdits = false;
  expect(reply.body).toBe("Second");
  marfa.edit(id, { body: "First" });
  await ok();
  makeDaily();
  await ok();
  await ok();
  expect([reply.body, marfa.byId(id).properties["body"]]).toEqual([
    "First",
    "First",
  ]);
});

describe("an edit of what GitHub has not changed", () => {
  it.each(Object.keys(stops))("is sent where the run is %s", async (how) => {
    const issue = github.addIssue(repository, {
      title: "First",
      labels: ["bug"],
    });
    const comment = ours(issue, "Said first");
    const discussion = github.addDiscussion(repository, { title: "Asked" });
    const reply = answer(discussion, "Answered first");
    await ok();
    marfa.edit(row(issue.node).id, {
      title: "From Marfa",
      status: "canceled",
    });
    marfa.edit(row(comment.node).id, { body: "Said in Marfa" });
    marfa.edit(row(discussion.node).id, { title: "Asked in Marfa" });
    marfa.edit(row(reply.node).id, { body: "Answered in Marfa" });
    // The issue's own change is to a field that the edit leaves alone.
    github.edit(issue, { labels: ["bug", "urgent"] });
    stops[how]?.();
    await ok();
    expect(issue).toMatchObject({
      title: "From Marfa",
      state_reason: "not_planned",
      labels: ["bug", "urgent"],
    });
    expect([comment.body, discussion.title, reply.body]).toEqual([
      "Said in Marfa",
      "Asked in Marfa",
      "Answered in Marfa",
    ]);
  });

  it("is sent though GitHub changed the assignees, which the edit names none of", async () => {
    const issue = github.addIssue(repository, { title: "First" });
    await ok();
    const type = marfa.types.get("github.issue");
    if (type === undefined) throw new Error("no github.issue");
    // A row can hold what its type took before the entries had members.
    marfa.types.set("github.issue", {
      ...type,
      fields: { ...(type["fields"] as object), assignees: { type: "array" } },
    });
    marfa.edit(row(issue.node).id, { title: "From Marfa", assignees: [{}] });
    marfa.types.set("github.issue", type);
    github.edit(issue, { assignees: ["someone"] });
    unsettle("*");
    await ok();
    expect(issue).toMatchObject({
      title: "From Marfa",
      assignees: ["someone"],
    });
  });

  it.each([["core"], ["graphql"]] as const)(
    "is sent though the %s limit is low in every run",
    async (resource) => {
      const issue = github.addIssue(repository, { title: "First" });
      await ok();
      for (const title of ["Second", "Third"]) {
        marfa.edit(row(issue.node).id, { title });
        runLow(resource);
        await ok();
        expect(issue.title).toBe(title);
      }
    },
  );
});
