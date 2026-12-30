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

const kinds = [
  "repository",
  "issue",
  "comment",
  "pull_request",
  "discussion",
  "notification",
  "repository_file",
  "directory",
  "release",
];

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
      ...kinds.map((kind) => `github.${kind}`),
      "github.file",
      "github.file.image",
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
  repository = github.addRepository("someone/tracker");
});

afterEach(async () => {
  await marfa.stop();
  await github.stop();
});

async function ok(env: Record<string, unknown> = {}): Promise<string> {
  try {
    const { stderr } = await run("node", [built, "--once"], {
      env: marfa.processEnv({
        PATH: process.env["PATH"],
        MARFA_API_URL: marfa.url,
        MARFA_API_KEY: marfa.key,
        github_app_id: String(github.appId),
        github_private_key: key,
        github_webhook_secret: "github-test-webhook-secret",
        ...github.settings,
        ...env,
      }),
    });
    return stderr;
  } catch (error) {
    throw new Error((error as { stderr: string }).stderr, { cause: error });
  }
}

async function held(env: Record<string, unknown> = {}): Promise<{
  value: string;
  said: string;
}> {
  const said = await ok(env).then(
    () => "",
    (error: unknown) => (error as Error).message,
  );
  const value = /github_confirm_deletes=(\S+) for one run/.exec(said)?.[1];
  if (value === undefined) throw new Error(`nothing is held: ${said}`);
  expect(Object.keys(marfa.problems.get("github") ?? {})).toContain(
    "deletes-held",
  );
  return { value, said };
}

function row(link: string) {
  const found = marfa.rows.find((one) => one.properties["github_id"] === link);
  if (found === undefined) throw new Error(`no row holds ${link}`);
  return found;
}

const some = <T>(count: number, make: (at: number) => T): T[] =>
  Array.from({ length: count }, (_, at) => make(at));

const issuesIn = (home: Repository, count: number): Issue[] =>
  some(count, (at) => github.addIssue(home, { title: `T${String(at)}` }));

const ours = (issue: Issue, count: number) =>
  some(count, (at) =>
    Object.assign(github.addComment(issue, `C${String(at)}`, bot), {
      app: true,
    }),
  );

const trash = (things: readonly { node: string }[]): void => {
  for (const { node } of things) marfa.trash(row(node).id);
};

const left = (comments: readonly { deleted?: boolean }[]): number =>
  comments.filter(({ deleted }) => deleted !== true).length;

function failOnce(query: string): void {
  github.onAsked = ({ body }) => {
    const asked = (body as { query?: string } | undefined)?.query;
    if (asked?.startsWith(`query ${query}(`) !== true) return;
    github.onAsked = undefined;
    github.queriesFailing = 1;
  };
}

const open = (issues: readonly Issue[]): number =>
  issues.filter(({ state }) => state === "open").length;

describe("a large batch of closes and comment deletes", () => {
  it("sends nothing until the owner sets the value, which lets it through once", async () => {
    const issues = issuesIn(repository, 30);
    await ok();
    const batch = issues.slice(0, 25);
    trash(batch);
    const { value, said } = await held();
    expect(said).toContain(
      "25 of the 30 items among the open issues in someone/tracker",
    );
    expect(open(issues)).toBe(30);
    expect(github.writes()).toEqual([]);

    await ok({ github_confirm_deletes: value });
    expect(open(issues)).toBe(5);

    for (const { node } of batch) marfa.restore(row(node).id);
    await ok({ github_confirm_deletes: value });
    expect(open(issues)).toBe(30);
    trash(batch);
    expect((await held({ github_confirm_deletes: value })).value).not.toBe(
      value,
    );
    expect(open(issues)).toBe(30);
  });

  it("asks for a new value once the batch grows", async () => {
    const issues = issuesIn(repository, 30);
    await ok();
    trash(issues.slice(0, 25));
    const { value } = await held();
    trash(issues.slice(25, 26));
    const grown = await held({ github_confirm_deletes: value });
    expect(open(issues)).toBe(30);
    await ok({ github_confirm_deletes: grown.value });
    expect(open(issues)).toBe(4);
  });

  it("is counted for each repository", async () => {
    const other = github.addRepository("someone/other");
    const [here, there] = [issuesIn(repository, 15), issuesIn(other, 15)];
    await ok();
    trash([...here, ...there]);
    await ok();
    expect(open([...here, ...there])).toBe(0);
  });

  it("counts the comments it would delete, on an issue or in a discussion", async () => {
    const issue = github.addIssue(repository);
    const talk = github.addDiscussion(repository);
    const comments = ours(issue, 15);
    const said = some(10, (at) =>
      Object.assign(github.addDiscussionComment(talk, `D${String(at)}`, bot), {
        app: true,
      }),
    );
    await ok();
    trash([...comments, ...said]);
    const { value, said: why } = await held();
    expect(why).toContain(
      "25 of the 25 items among the comments in someone/tracker",
    );
    expect(left([...comments, ...said])).toBe(25);
    await ok({ github_confirm_deletes: value });
    expect(left([...comments, ...said])).toBe(0);
  });

  it("counts closes and comment deletes together where neither alone is over", async () => {
    const issues = issuesIn(repository, 18);
    const comments = ours(github.addIssue(repository), 18);
    await ok();
    trash([...issues.slice(0, 15), ...comments.slice(0, 15)]);
    expect((await held()).said).toContain(
      "30 of the 37 items among the open issues and comments in someone/tracker",
    );
  });

  it.each(["Comments", "Repositories"])(
    "keeps the owner's value for a run that can use it, where the query %s gets no answer",
    async (query) => {
      const comments = ours(github.addIssue(repository), 25);
      await ok();
      trash(comments);
      const env = { github_confirm_deletes: (await held()).value };
      failOnce(query);
      expect(await ok(env)).toContain("25 changes wait: GitHub could not");
      expect(left(comments)).toBe(25);
      await ok(env);
      expect(left(comments)).toBe(0);
    },
  );

  it("waits in a repository GitHub doesn't count, and holds up no other", async () => {
    const other = github.addRepository("someone/other");
    const closes = issuesIn(repository, 1);
    const comments = ours(github.addIssue(other), 25);
    await ok();
    trash([...closes, ...comments]);
    failOnce("Repositories");
    expect(await ok({ github_confirm_deletes: "1:for another" })).toContain(
      "25 changes wait: GitHub could not count the open issues and comments in someone/other (GitHub's GraphQL API answered SERVICE_UNAVAILABLE)",
    );
    expect(open(closes)).toBe(0);
    expect(left(comments)).toBe(25);
    const { value } = await held();
    await ok({ github_confirm_deletes: value });
    expect(left(comments)).toBe(0);
  });

  it("waits whole where GitHub answers for the closes and not for the comments", async () => {
    const issues = issuesIn(repository, 15);
    const comments = ours(github.addIssue(repository), 15);
    await ok();
    trash([...issues, ...comments]);
    failOnce("Comments");
    expect(await ok()).toContain("30 changes wait: GitHub could not say");
    expect([open(issues), left(comments)]).toEqual([15, 15]);
    await held();
  });

  it("says what a held batch leaves out, and takes the value for all of it later", async () => {
    const other = github.addRepository("someone/other");
    const closes = issuesIn(repository, 5);
    const comments = ours(github.addIssue(other), 25);
    await ok();
    trash([...closes, ...comments]);
    const { value } = await held();
    failOnce("Repositories");
    const part = await held({ github_confirm_deletes: value });
    expect(part.said).toContain("up to 5 of the items in GitHub");
    expect(
      marfa.problems.get("github")?.[`deletes-uncounted:${other.node}`],
    ).toContain(
      "GitHub could not count the open issues and comments in someone/other",
    );
    await ok({ github_confirm_deletes: value });
    expect([open(closes), left(comments)]).toEqual([0, 0]);
  });

  it("keeps the owner's value where GitHub makes the App no token for now", async () => {
    const issues = issuesIn(repository, 30);
    await ok();
    trash(issues.slice(0, 25));
    const env = { github_confirm_deletes: (await held()).value };
    github.exhaust("core", 0);
    expect(await ok(env)).toContain("25 changes wait: GitHub could not");
    github.refill("core", 0);
    await ok(env);
    expect(open(issues)).toBe(5);
  });

  it("stops nothing for the owner's value where GitHub refuses the count", async () => {
    const other = github.addRepository("someone/other");
    const edited = github.addIssue(repository, { title: "Before" });
    const comments = ours(github.addIssue(other), 25);
    await ok();
    trash(comments);
    marfa.edit(row(edited.node).id, { title: "After" });
    github.readsFailing.set("/repos/someone/other/issues/comments", 403);
    expect(await ok({ github_confirm_deletes: "25:for this" })).toMatch(
      /25 changes wait: GitHub could not count .* someone\/other \(Not now/,
    );
    expect(edited.title).toBe("After");
    expect(left(comments)).toBe(25);
  });

  it("asks for a value for what is left of a held batch, however few", async () => {
    const issues = issuesIn(repository, 30);
    await ok();
    trash(issues.slice(0, 25));
    const { value } = await held();
    for (const { node } of issues.slice(5, 25)) marfa.restore(row(node).id);
    const rest = await held({ github_confirm_deletes: value });
    expect(rest.said).toContain("up to 5 of the items in GitHub");
    expect(open(issues)).toBe(30);
    await ok({ github_confirm_deletes: rest.value });
    expect(open(issues)).toBe(25);
  });

  it("needs no value for what is left where none of it would close anything", async () => {
    const issues = issuesIn(repository, 30);
    const closed = github.addIssue(repository, {
      state: "closed",
      state_reason: "completed",
      closed_at: github.ago(1),
    });
    await ok();
    trash([...issues.slice(0, 25), closed]);
    await held();
    for (const { node } of issues.slice(0, 25)) marfa.restore(row(node).id);
    await ok();
    expect(open(issues)).toBe(30);
  });

  it("counts no row whose trash sends nothing", async () => {
    const issues = issuesIn(repository, 20);
    const closed = some(10, () =>
      github.addIssue(repository, {
        state: "closed",
        state_reason: "completed",
        closed_at: github.ago(1),
      }),
    );
    const talks = some(10, () => github.addDiscussion(repository));
    const blank = talks.map((talk) => {
      const comment = github.addDiscussionComment(talk, "Ours", bot);
      github.addDiscussionComment(talk, "A reply", "ana", comment);
      return comment;
    });
    const last = github.addIssue(repository);
    const theirs = some(10, () => github.addComment(last, "Theirs"));
    await ok();
    for (const comment of blank) github.removeDiscussionComment(comment);
    trash([...issues, ...closed, ...blank, ...talks, ...theirs]);
    await ok();
    expect(open(issues)).toBe(0);
    expect(theirs.some((one) => one.deleted === true)).toBe(false);
  });

  it("counts nothing in a repository that github_repositories leaves out, and holds nothing else for it", async () => {
    const other = github.addRepository("someone/other");
    const [here, there] = [issuesIn(repository, 1), issuesIn(other, 25)];
    await ok();
    trash([...here, ...there]);
    const only = { github_repositories: "someone/tracker" };
    expect(await ok(only)).toContain("left out by github_repositories");
    expect(open(here)).toBe(0);
    expect(open(there)).toBe(25);
    await held();
  });

  it("counts nothing of a kind that is read only", async () => {
    const issues = issuesIn(repository, 25);
    await ok();
    for (const { node } of issues) {
      marfa.trash(row(node).id);
      marfa.purgeById(row(node).id);
    }
    await ok({ github_read_only: "issue" });
    expect(open(issues)).toBe(25);
  });

  it("counts an issue in the repository GitHub shows it in, where the mapping keeps none", async () => {
    marfa.kindTypes = {
      ...Object.fromEntries(kinds.map((kind) => [kind, `github.${kind}`])),
      file: "github.file",
      file_image: "github.file.image",
    };
    marfa.types.set("owner.plain", {
      id: "owner.plain",
      fields: { title: { type: "string" } },
    });
    marfa.mapping.version += 1;
    marfa.mapping.kinds["issue"] = {
      enabled: true,
      target_type: "owner.plain",
      tier: "feed",
    };
    const issues = issuesIn(repository, 30);
    await ok();
    const rows = marfa.rows.filter((one) => one.type === "owner.plain");
    expect(rows).toHaveLength(30);
    expect(rows[0]?.properties).not.toHaveProperty("repository");
    for (const { id } of rows.slice(0, 25)) marfa.trash(id);
    expect((await held()).said).toContain("in someone/tracker");
    expect(open(issues)).toBe(30);
  });

  it("waits, and holds nothing else back, while GitHub doesn't answer for what it holds", async () => {
    const issues = issuesIn(repository, 30);
    const edited = github.addIssue(repository, { title: "Before" });
    await ok();
    trash(issues.slice(0, 25));
    marfa.edit(row(edited.node).id, { title: "After" });
    github.queriesFailing = 1;
    expect(await ok()).toContain(
      "25 changes wait: GitHub could not say what each trash and purge would close or delete (GitHub's GraphQL API answered SERVICE_UNAVAILABLE)",
    );
    expect(open(issues)).toBe(30);
    expect(edited.title).toBe("After");
    await held();
  });

  it("never closes an issue it didn't count, such as one reopened during the run", async () => {
    const issues = issuesIn(repository, 20);
    const other = github.addRepository("someone/other");
    const late = github.addIssue(other, {
      state: "closed",
      state_reason: "completed",
      closed_at: github.ago(1),
    });
    await ok();
    trash([...issues, late]);
    github.onAsked = ({ path }) => {
      if (!path.endsWith("/issues")) return;
      github.onAsked = undefined;
      github.edit(late, { state: "open", state_reason: "reopened" });
    };
    expect(await ok()).toContain("so the next run counts it");
    expect(open(issues)).toBe(0);
    expect(late.state).toBe("open");
  });
});
