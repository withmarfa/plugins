import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FetchTimedOut } from "@withmarfa/connector/fetch";
import { mark } from "../../../kit/src/agreement.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { markedFor, markOf, unmarked } from "../src/entries.js";
import { mayHaveLanded } from "../src/github.js";
import { unreachable } from "../src/write.js";
import {
  appKey,
  GitHubStub,
  type Issue,
  type Repository,
} from "../../../scripts/proof/github-stub.js";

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
  github = await new GitHubStub().start();
  github.appPem = key;
  repository = github.addRepository("someone/tracker");
});

afterEach(async () => {
  await marfa.stop();
  await github.stop();
});

function started(env: Record<string, unknown> = {}) {
  return run("node", [built, "--once"], {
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
}

async function ok(env: Record<string, unknown> = {}): Promise<string> {
  try {
    const { stderr } = await started(env);
    return stderr;
  } catch (error) {
    const failed = error as { code: number; stderr: string };
    throw new Error(`the run exited ${String(failed.code)}: ${failed.stderr}`, {
      cause: error,
    });
  }
}

const bot = "marfa[bot]";

describe("per-kind read-only App runs", () => {
  it.each(["issue", "comment"])(
    "mirrors %s edits while carrying the other kind",
    async (readOnly) => {
      const issue = github.addIssue(repository, { title: "Original" });
      const comment = github.addComment(issue, "Original comment", bot);
      comment.app = true;
      await ok();
      marfa.edit(row(issue.node).id, { title: "New title" });
      marfa.edit(row(comment.node).id, { body: "New body" });
      await ok({ github_read_only: readOnly });
      expect(issue.title).toBe(readOnly === "issue" ? "Original" : "New title");
      expect(comment.body).toBe(
        readOnly === "comment" ? "Original comment" : "New body",
      );
      expect(row(issue.node).properties["title"]).toBe(issue.title);
      expect(row(comment.node).properties["body"]).toBe(comment.body);
    },
  );
});

function ours(issue: Issue, body: string) {
  const made = github.addComment(issue, body, bot);
  made.app = true;
  return made;
}

function row(link: string) {
  const found = marfa.rows.find((one) => one.properties["github_id"] === link);
  if (found === undefined) throw new Error(`no row holds ${link}`);
  return found;
}

// A row can hold what its type took before the entries had members.
function beforeMembers(write: () => void): void {
  const type = marfa.types.get("github.issue");
  if (type === undefined) throw new Error("no github.issue");
  marfa.types.set("github.issue", {
    ...type,
    fields: { ...(type["fields"] as object), assignees: { type: "array" } },
  });
  write();
  marfa.types.set("github.issue", type);
}

function copies() {
  return marfa.rows.filter((one) =>
    (marfa.tags.get(one.id) ?? []).includes("conflicted-copy"),
  );
}

function written(): string[] {
  return github
    .writes()
    .map((one) =>
      one.path === "/graphql"
        ? String(
            /mutation (\w+)/.exec((one.body as { query: string }).query)?.[1],
          )
        : `${one.method} ${one.path.replace(/^\/repos\/[^/]+\/[^/]+/, "")}`,
    );
}

function writeMints(after: number): unknown[] {
  return github.asked
    .slice(after)
    .filter(
      (one) =>
        one.path.endsWith("/access_tokens") &&
        (one.body as { permissions?: { issues?: string } } | undefined)
          ?.permissions?.issues === "write",
    )
    .map((one) => one.body);
}

async function settled(env: Record<string, unknown> = {}): Promise<string> {
  const output = await ok(env);
  const before = github.writes().length;
  await ok(env);
  expect(github.writes().slice(before)).toEqual([]);
  return output;
}

function mapped(
  kind: "issue" | "comment" | "discussion",
  entry: Record<string, unknown>,
): void {
  const target_type = `github.${kind}`;
  marfa.kindTypes = { ...marfa.kindTypes, [kind]: target_type };
  marfa.mapping.version = 1;
  marfa.mapping.kinds[kind] = {
    enabled: true,
    target_type,
    tier: "feed",
    ...entry,
  };
  marfa.saveMapping();
}

describe("an issue changed in Marfa", () => {
  it("keeps a change waiting when its lookup runs out of GitHub's limit", async () => {
    const issue = github.addIssue(repository, { title: "Before" });
    await ok();
    marfa.edit(row(issue.node).id, { title: "After" });
    const other = github.addRepository("someone/other");
    github.addIssue(other);
    github.budget("graphql").remaining = 0;
    const output = await ok();
    expect(output).toContain("rate limit ran out");
    expect(issue.title).toBe("Before");
    expect(row(issue.node).properties["title"]).toBe("After");
    github.refill("graphql");
    await ok();
    expect(issue.title).toBe("After");
  });

  it("is carried with a token that names its own repository by id, and may write only issues", async () => {
    github.addRepository("someone/other");
    const issue = github.addIssue(repository, { title: "Before" });
    await ok();
    const before = github.asked.length;
    marfa.edit(row(issue.node).id, { title: "After" });
    await ok();
    expect(issue.title).toBe("After");
    expect(writeMints(before)).toEqual([
      {
        repository_ids: [repository.id],
        permissions: { issues: "write", metadata: "read" },
      },
    ]);
  });

  it("is carried with a token that names the repository at the other end of a relation it draws too", async () => {
    const other = github.addRepository("someone/other");
    const child = github.addIssue(repository, { title: "Child" });
    const blocker = github.addIssue(other, { title: "Blocker" });
    await ok();
    const before = github.asked.length;
    marfa.drawEdge(
      row(child.node).id,
      row(blocker.node).id,
      "github.blocked-by",
    );
    await ok();
    expect(child.blocked_by).toEqual([blocker.node]);
    expect(writeMints(before)).toContainEqual({
      repository_ids: [repository.id, other.id],
      permissions: { issues: "write", metadata: "read" },
    });
    for (const minted of writeMints(before)) {
      expect([[repository.id], [repository.id, other.id]]).toContainEqual(
        (minted as { repository_ids: number[] }).repository_ids,
      );
    }
  });

  it("is carried with a token that never names a paused repository", async () => {
    const other = github.addRepository("someone/other");
    const child = github.addIssue(repository, { title: "Child" });
    const blocker = github.addIssue(other, { title: "Blocker" });
    await ok();
    const only = { github_repositories: "someone/tracker" };
    await ok(only);
    const before = github.asked.length;
    marfa.edit(row(child.node).id, { title: "Child, edited" });
    marfa.drawEdge(
      row(child.node).id,
      row(blocker.node).id,
      "github.blocked-by",
    );
    const output = await ok(only);
    expect(child.title).toBe("Child, edited");
    expect(child.blocked_by).toEqual([]);
    expect(output).toContain("left out by github_repositories");
    expect(writeMints(before)).toEqual([
      {
        repository_ids: [repository.id],
        permissions: { issues: "write", metadata: "read" },
      },
    ]);
  });

  it("has its title, body, labels and assignees carried to GitHub, once", async () => {
    const issue = github.addIssue(repository, { title: "Before" });
    await ok();
    marfa.edit(row(issue.node).id, {
      title: "After",
      body: "Now with a body",
      labels: ["bug"],
      assignees: [{ name: "someone" }],
    });
    await settled();
    expect(issue).toMatchObject({
      title: "After",
      body: "Now with a body",
      labels: ["bug"],
      assignees: ["someone"],
    });
    const at = `/issues/${String(issue.number)}`;
    expect(written()).toEqual([
      `PATCH ${at}`,
      `POST ${at}/labels`,
      `POST ${at}/assignees`,
    ]);
  });

  it.each(["", null])(
    "keeps a body put back once an emptied one, sent as %j, lost its answer",
    async (emptied) => {
      const issue = github.addIssue(repository, { title: "One", body: "Old" });
      await ok();
      marfa.edit(row(issue.node).id, { body: emptied });
      github.losesEdits = true;
      await ok();
      expect(issue.body ?? "").toBe("");
      github.losesEdits = false;
      marfa.edit(row(issue.node).id, { body: "Old" });
      await ok();
      await settled();
      expect(row(issue.node).properties["body"]).toBe("Old");
      expect(issue.body).toBe("Old");
    },
  );

  it("sends an assignee by name", async () => {
    const issue = github.addIssue(repository, { title: "Owned" });
    await ok();
    marfa.edit(row(issue.node).id, { assignees: [{ name: "someone" }] });
    await ok();
    expect(issue.assignees).toEqual(["someone"]);
  });

  it("sends no assignees on an update when an entry has no name, so no one GitHub holds is unassigned", async () => {
    const issue = github.addIssue(repository, {
      title: "Owned",
      assignees: ["alice"],
    });
    await ok();
    marfa.edit(row(issue.node).id, {
      assignees: [{ name: "bob" }, { email: "x@example.com" }],
    });
    const output = await ok();
    expect(issue.assignees).toEqual(["alice"]);
    expect(output).toContain(
      "no assignee is sent and GitHub keeps the ones it holds",
    );
  });

  it("sends no assignees for a list with a bare login among its entries, and puts the row back from GitHub", async () => {
    const issue = github.addIssue(repository, {
      title: "Owned",
      assignees: ["alice"],
    });
    await ok();
    beforeMembers(() =>
      marfa.edit(row(issue.node).id, {
        assignees: ["alice", { name: "bob" }],
      }),
    );
    await settled();
    expect(issue.assignees).toEqual(["alice"]);
    expect(row(issue.node).properties["assignees"]).toEqual([
      { name: "alice" },
    ]);
    expect(
      github
        .writes()
        .filter((one) => JSON.stringify(one.body).includes('"assignees"')),
    ).toEqual([]);
  });

  it("keeps GitHub's assignees when no entry has a name", async () => {
    const issue = github.addIssue(repository, {
      title: "Owned",
      assignees: ["someone"],
    });
    await ok();
    marfa.edit(row(issue.node).id, { assignees: [{ email: "x@example.com" }] });
    const output = await ok();
    expect(issue.assignees).toEqual(["someone"]);
    expect(output).toContain("has no name");
  });

  it("rewrites assignees stored as bare logins in the core shape and unassigns no one", async () => {
    const issue = github.addIssue(repository, {
      title: "Owned",
      assignees: ["someone"],
    });
    await ok();
    beforeMembers(() =>
      marfa.edit(row(issue.node).id, { assignees: ["someone"] }),
    );
    await settled();
    expect(row(issue.node).properties["assignees"]).toEqual([
      { name: "someone" },
    ]);
    expect(issue.assignees).toEqual(["someone"]);
    expect(
      github
        .writes()
        .filter((one) => JSON.stringify(one.body).includes('"assignees"')),
    ).toEqual([]);
  });

  it("sends no assignees for an unrelated change on a row stored as bare logins", async () => {
    const issue = github.addIssue(repository, {
      title: "Owned",
      assignees: ["someone"],
    });
    await ok();
    beforeMembers(() =>
      marfa.edit(row(issue.node).id, {
        title: "Renamed",
        assignees: ["someone"],
      }),
    );
    await settled();
    expect(issue.title).toBe("Renamed");
    expect(issue.assignees).toEqual(["someone"]);
    expect(
      github.writes().filter((one) => one.method === "PATCH"),
    ).toHaveLength(1);
    expect(
      github
        .writes()
        .filter((one) => JSON.stringify(one.body).includes('"assignees"')),
    ).toEqual([]);
  });

  it("does not close an issue when a title edit is the only change", async () => {
    const issue = github.addIssue(repository, { title: "Open" });
    await ok();
    const held = row(issue.node);
    const record = marfa.agreements.get(held.id)?.record as {
      vendor: Record<string, string>;
      marfa: Record<string, string>;
    };
    const completed = mark("completed");
    marfa.agreements.set(held.id, {
      waiting: false,
      updated_at: held.updated_at,
      record: {
        ...record,
        vendor: { ...record.vendor, status: completed },
        marfa: { ...record.marfa, status: completed },
      },
    });
    marfa.edit(held.id, { status: "completed", title: "Renamed" });
    await ok();
    expect(issue.state).toBe("open");
    expect(issue.title).toBe("Renamed");
  });

  it("closes as a duplicate when its status says duplicate", async () => {
    const issue = github.addIssue(repository, { title: "Twice" });
    await ok();
    marfa.edit(row(issue.node).id, { status: "duplicate" });
    await settled();
    expect(issue).toMatchObject({ state: "closed", state_reason: "duplicate" });
    expect(row(issue.node).properties["status"]).toBe("duplicate");
  });

  it("closes as completed or not planned as its status says, and keeps a status GitHub cannot tell from open", async () => {
    const done = github.addIssue(repository, { title: "Done" });
    const dropped = github.addIssue(repository, { title: "Dropped" });
    const going = github.addIssue(repository, { title: "Going" });
    await ok();
    marfa.edit(row(done.node).id, { status: "completed" });
    marfa.edit(row(dropped.node).id, { status: "canceled" });
    marfa.edit(row(going.node).id, { status: "in_progress" });
    await settled();
    expect(done).toMatchObject({ state: "closed", state_reason: "completed" });
    expect(dropped).toMatchObject({
      state: "closed",
      state_reason: "not_planned",
    });
    expect(going.state).toBe("open");
    expect(row(going.node).properties["status"]).toBe("in_progress");
    expect(row(dropped.node).properties["state_reason"]).toBe("not_planned");
  });

  it("goes to the later change where both sides changed the same field, and the run says so", async () => {
    const issue = github.addIssue(repository, { title: "Before" });
    await ok();
    marfa.edit(row(issue.node).id, { title: "From Marfa" });
    github.edit(issue, { title: "From GitHub" });
    const output = await ok();
    expect(issue.title).toBe("From GitHub");
    expect(row(issue.node).properties["title"]).toBe("From GitHub");
    expect(output).toContain("conflicts 1");
  });

  it("keeps a body Marfa lost as a conflicted copy, and writes GitHub's", async () => {
    const issue = github.addIssue(repository, { title: "Before", body: "Old" });
    await ok();
    marfa.edit(row(issue.node).id, { body: "Written in Marfa" });
    github.edit(issue, { body: "Written in GitHub" });
    await ok();
    expect(issue.body).toBe("Written in GitHub");
    expect(row(issue.node).properties["body"]).toBe("Written in GitHub");
    expect(github.writes()).toEqual([]);
    expect(copies().map((copy) => copy.properties["body"])).toEqual([
      "Written in Marfa",
    ]);
    expect(github.issues).toHaveLength(1);
  });

  it("keeps no copy of a body GitHub changed alone", async () => {
    const issue = github.addIssue(repository, { title: "Before", body: "Old" });
    await ok();
    github.edit(issue, { body: "Written in GitHub" });
    await ok();
    expect(row(issue.node).properties["body"]).toBe("Written in GitHub");
    expect(copies()).toEqual([]);
  });

  it("is put back and sent nowhere where the connector runs read only", async () => {
    const issue = github.addIssue(repository, { title: "Before" });
    await ok({ github_read_only: "true" });
    marfa.edit(row(issue.node).id, { title: "From Marfa" });
    const output = await ok({ github_read_only: "true" });
    expect(github.writes()).toEqual([]);
    expect(row(issue.node).properties["title"]).toBe("Before");
    expect(output).toContain("put back");
  });
});

describe("a trash", () => {
  it("a closed issue stays closed across restore after an inbound-only open edit", async () => {
    const issue = github.addIssue(repository, {
      title: "Settled",
      state: "closed",
      state_reason: "completed",
      closed_at: github.ago(1),
      updated_at: github.ago(1),
    });
    marfa.mapping.version = 1;
    marfa.mapping.kinds["issue"] = {
      enabled: true,
      target_type: "github.issue",
      status_overrides: { open: "in_progress" },
      fields: Object.fromEntries(
        [
          "title",
          "body",
          "status",
          "github_id",
          "state_reason",
          "github_updated_at",
          "number",
          "url",
        ].map((f) => [f, { from: f }]),
      ),
    };
    await ok();
    const id = row(issue.node).id;
    marfa.edit(id, { status: "open" });
    await ok();
    expect(issue.state).toBe("closed");
    expect(row(issue.node).properties["status"]).toBe("open");
    marfa.trash(id);
    await ok();
    expect(issue.state).toBe("closed");
    marfa.restore(id);
    await ok();
    expect(issue.state).toBe("closed");
  });
  it("leaves an issue closed as a duplicate a duplicate through a trash and a restore", async () => {
    const issue = github.addIssue(repository, {
      title: "Twice",
      state: "closed",
      state_reason: "duplicate",
      closed_at: github.ago(1),
      updated_at: github.ago(1),
    });
    await ok();
    expect(row(issue.node).properties["status"]).toBe("duplicate");
    marfa.trash(row(issue.node).id);
    await settled();
    marfa.restore(row(issue.node).id);
    await settled();
    expect(issue).toMatchObject({
      state: "closed",
      state_reason: "duplicate",
    });
    expect(written()).toEqual([]);
  });

  it("closes the issue as not planned, stays, comes back on GitHub's activity, and a restore reopens it", async () => {
    const issue = github.addIssue(repository, { title: "Maybe" });
    await ok();
    marfa.trash(row(issue.node).id);
    await settled();
    expect(issue).toMatchObject({
      state: "closed",
      state_reason: "not_planned",
    });
    expect(row(issue.node).state).toBe("trashed");
    github.addComment(issue, "Actually, still wanted");
    const output = await ok();
    expect(row(issue.node).state).toBe("active");
    expect(output).toContain("brought back");
    expect(row(issue.node).properties["status"]).toBe("canceled");

    marfa.edit(row(issue.node).id, { status: "open" });
    await ok();
    expect(issue.state).toBe("open");
    marfa.trash(row(issue.node).id);
    await ok();
    expect(issue).toMatchObject({
      state: "closed",
      state_reason: "not_planned",
    });
    marfa.restore(row(issue.node).id);
    await settled();
    expect(issue).toMatchObject({ state: "open", state_reason: "reopened" });
  });

  it.each(["trash", "purge"] as const)(
    "leaves an issue open that someone reopened after its %s got no answer",
    async (act) => {
      const issue = github.addIssue(repository, { title: "Maybe" });
      await ok();
      const { id } = row(issue.node);
      // GitHub's clock is this machine's, and the purge came after.
      marfa.advance(Math.max(0, Date.now() - Date.parse("2026-09-25")));
      marfa.trash(id);
      if (act === "purge") marfa.purgeById(id);
      github.losesCloses = true;
      await ok();
      github.losesCloses = false;
      expect(issue.state).toBe("closed");
      github.edit(issue, {
        state: "open",
        state_reason: "reopened",
        closed_at: null,
      });
      const output = await ok();
      expect(output).toContain(
        act === "trash" ? "brought back" : "was reopened or changed",
      );
      await settled();
      expect(issue.state).toBe("open");
      if (act === "trash") expect(marfa.byId(id).state).toBe("active");
    },
  );

  it("lets go of the purge of an old issue that was edited on GitHub a moment before the run", async () => {
    const issue = github.addIssue(repository, { title: "Old" });
    const other = github.addIssue(repository, { title: "Untouched" });
    for (const one of [issue, other])
      one.created_at = one.updated_at = github.ago(3);
    await ok();
    marfa.advance(Math.max(0, Date.now() - Date.parse("2026-09-25")) - 60_000);
    for (const one of [issue, other]) {
      const { id } = row(one.node);
      marfa.trash(id);
      marfa.purgeById(id);
    }
    github.edit(issue, { title: "Edited" });
    await ok();
    expect([issue.state, other.state]).toEqual(["open", "closed"]);
    expect(row(issue.node)).toMatchObject({ state: "active" });
  });

  it("leaves an issue open that was reopened once before its purge and changed after a close that never reached GitHub, and says so", async () => {
    const issue = github.addIssue(repository, { title: "Maybe" });
    github.edit(issue, { state_reason: "reopened" });
    await ok();
    const { id } = row(issue.node);
    marfa.advance(Math.max(0, Date.now() - Date.parse("2026-09-25")));
    marfa.trash(id);
    marfa.purgeById(id);
    github.failsCloses = true;
    await ok();
    github.failsCloses = false;
    expect(issue.state).toBe("open");
    github.edit(issue, { title: "Maybe not" });
    const output = await ok();
    expect(output).toContain(
      "was reopened or changed on GitHub after Marfa tried to close it",
    );
    await settled();
    expect(issue.state).toBe("open");
  });

  it("does not copy an excluded close reason when a trashed issue is restored", async () => {
    const issue = github.addIssue(repository, { title: "Open" });
    await ok();
    const held = row(issue.node);
    const record = marfa.agreements.get(held.id)?.record as {
      vendor: Record<string, string>;
      marfa: Record<string, string>;
    };
    const duplicate = mark("duplicate");
    marfa.agreements.set(held.id, {
      waiting: false,
      updated_at: held.updated_at,
      record: {
        ...record,
        vendor: { ...record.vendor, status: duplicate },
        marfa: { ...record.marfa, status: duplicate },
      },
    });
    marfa.edit(held.id, { status: "duplicate" });
    marfa.trash(held.id);
    await settled();
    expect(issue).toMatchObject({
      state: "closed",
      state_reason: "not_planned",
    });
    marfa.restore(held.id);
    await settled();
    expect(issue).toMatchObject({ state: "open", state_reason: "reopened" });
  });

  it("applies a close reason on restore when that status is still to send", async () => {
    const issue = github.addIssue(repository, { title: "Open" });
    await ok();
    const held = row(issue.node);
    marfa.trash(held.id);
    await settled();
    expect(issue).toMatchObject({
      state: "closed",
      state_reason: "not_planned",
    });
    marfa.edit(held.id, { status: "duplicate" });
    marfa.restore(held.id);
    await settled();
    expect(issue).toMatchObject({
      state: "closed",
      state_reason: "duplicate",
    });
  });

  const withoutStatus = {
    fields: { title: { from: "title" }, github_id: { from: "github_id" } },
  };

  async function throughTheBin(id: string): Promise<string> {
    marfa.trash(id);
    await ok();
    marfa.restore(id);
    return ok();
  }

  it.each([
    ["the mapping leaves its status out", withoutStatus],
    [
      "a status override lands open elsewhere",
      { status_overrides: { open: "in_progress" } },
    ],
  ])("reopens an issue restored from the bin when %s", async (_, entry) => {
    mapped("issue", entry);
    const issue = github.addIssue(repository, { title: "Two" });
    const done = github.addIssue(repository, {
      title: "Done",
      state: "closed",
      state_reason: "not_planned",
      closed_at: github.ago(1),
    });
    await ok();
    const { id } = row(issue.node);
    const closed = row(done.node).id;
    marfa.trash(closed);
    await throughTheBin(id);
    marfa.restore(closed);
    await ok();
    expect(issue.state).toBe("open");
    expect(done).toMatchObject({
      state: "closed",
      state_reason: "not_planned",
    });
    expect(row(issue.node).properties["status"]).toBe(
      "fields" in entry ? undefined : "in_progress",
    );
  });

  it("takes the closing word of an issue GitHub's activity brings back, where a status override lands open elsewhere", async () => {
    mapped("issue", { status_overrides: { open: "in_progress" } });
    const issue = github.addIssue(repository, { title: "Maybe" });
    await ok();
    marfa.trash(row(issue.node).id);
    await ok();
    github.addComment(issue, "Actually, still wanted");
    await ok();
    expect(row(issue.node).state).toBe("active");
    expect(row(issue.node).properties["status"]).toBe("canceled");
    await ok();
    expect(issue.state).toBe("closed");
    expect(row(issue.node).properties["status"]).toBe("canceled");
  });

  it.each([
    ["in the bin, before a run", false, true],
    ["in the bin, with no run before the restore", false, false],
    ["just before the trash", true, true],
    ["just before the trash, with no run before the restore", true, false],
  ])(
    "leaves an issue closed that the person canceled %s",
    async (_, before, between) => {
      const issue = github.addIssue(repository, { title: "Two" });
      await ok();
      const { id } = row(issue.node);
      if (before) marfa.edit(id, { status: "canceled" });
      marfa.trash(id);
      if (!before) {
        await ok();
        marfa.edit(id, { status: "canceled" });
      }
      if (between) await ok();
      marfa.restore(id);
      await settled();
      expect(issue).toMatchObject({
        state: "closed",
        state_reason: "not_planned",
      });
      expect(row(issue.node).properties["status"]).toBe("canceled");
    },
  );

  it.each([
    ["reopened and closed it again", "not_planned"],
    ["closed it for another reason", "completed"],
  ])(
    "leaves an issue as somebody on GitHub made it, who %s while it was in the bin",
    async (_, state_reason) => {
      mapped("issue", withoutStatus);
      const issue = github.addIssue(repository, { title: "Two" });
      await ok();
      const { id } = row(issue.node);
      marfa.trash(id);
      await ok();
      if (state_reason === "not_planned")
        github.edit(issue, {
          state: "open",
          state_reason: "reopened",
          closed_at: null,
        });
      github.edit(issue, {
        state: "closed",
        state_reason,
        closed_at: github.ago(-1),
      });
      marfa.restore(id);
      await ok();
      expect(issue).toMatchObject({ state: "closed", state_reason });
    },
  );

  describe.each([
    ["with no mapping", undefined],
    [
      "where a status override lands open elsewhere",
      { status_overrides: { open: "in_progress" } },
    ],
  ])("a close on GitHub that no run read, %s", (_, entry) => {
    it.each([
      ["completed", "before the trash", "completed"],
      ["not_planned", "before the trash", "canceled"],
      ["not_planned", "in the bin", "canceled"],
    ])(
      "as %s, %s, is on the row after the restore",
      async (state_reason, when, status) => {
        if (entry !== undefined) mapped("issue", entry);
        const issue = github.addIssue(repository, { title: "Two" });
        await ok();
        const { id } = row(issue.node);
        const close = () => {
          if (issue.state === "closed")
            github.edit(issue, {
              state: "open",
              state_reason: "reopened",
              closed_at: null,
            });
          github.edit(issue, {
            state: "closed",
            state_reason,
            closed_at: github.ago(-1),
          });
        };
        if (when === "before the trash") close();
        marfa.trash(id);
        await ok();
        if (when === "in the bin") close();
        marfa.restore(id);
        await ok();
        await settled();
        expect(issue).toMatchObject({ state: "closed", state_reason });
        expect(row(issue.node).properties["status"]).toBe(status);
      },
    );
  });

  it.each([
    ["completed", "completed", false],
    ["not_planned", "canceled", true],
  ])(
    "leaves an issue closed that somebody closed on GitHub as %s, whose row went to the bin and came back before its trash was sent",
    async (reason, status, said) => {
      const issue = github.addIssue(repository, { title: "Two" });
      await ok();
      const { id } = row(issue.node);
      github.edit(issue, {
        state: "closed",
        state_reason: reason,
        closed_at: github.ago(-1),
      });
      marfa.beforeAnswer = ({ path }) => {
        if (path !== "/items/lookup") return;
        marfa.beforeAnswer = undefined;
        marfa.trash(id);
      };
      await ok();
      expect(marfa.byId(id).state).toBe("trashed");
      // Longer ago than a run reads again.
      issue.updated_at = github.ago(1);
      marfa.restore(id);
      const output = await settled();
      expect(issue).toMatchObject({ state: "closed", state_reason: reason });
      expect(marfa.byId(id).properties["status"]).toBe(status);
      expect(output.includes("isn't known, so the restore leaves it")).toBe(
        said,
      );
    },
  );

  it("reopens an issue the bin closed in a run that stopped before it settled the trash", async () => {
    mapped("issue", withoutStatus);
    const issue = github.addIssue(repository, { title: "Two" });
    await ok();
    const { id } = row(issue.node);
    marfa.trash(id);
    await ok();
    expect(issue.state).toBe("closed");
    // As a run that stopped before it settled the trash leaves it.
    const held = marfa.agreements.get(id);
    marfa.agreements.set(id, {
      updated_at: marfa.byId(id).updated_at,
      waiting: true,
      record: {
        ...held?.record,
        state: "active",
        waiting: { "@state": marfa.byId(id).updated_at },
      },
    });
    await ok();
    expect(marfa.agreements.get(id)?.record["state"]).toBe("trashed");
    marfa.restore(id);
    await ok();
    expect(issue.state).toBe("open");
  });

  describe("whose close GitHub didn't answer", () => {
    const inProgress = { status_overrides: { open: "in_progress" } };
    let issue: Issue;
    let id: string;
    const setUp = async (entry?: Record<string, unknown>): Promise<void> => {
      if (entry !== undefined) mapped("issue", entry);
      issue = github.addIssue(repository, { title: "Maybe" });
      await ok();
      ({ id } = row(issue.node));
      marfa.advance(Math.max(0, Date.now() - marfa.time));
    };
    const closesUnheard = async (how: "lost" | "down"): Promise<void> => {
      marfa.trash(id);
      github.losesCloses = how === "lost";
      github.failsCloses = how === "down";
      expect(await ok()).toContain("GitHub answered 502");
      github.losesCloses = github.failsCloses = false;
      expect(issue.state).toBe(how === "lost" ? "closed" : "open");
    };
    const somebody = (
      state: "open" | "closed",
      state_reason = state === "open" ? "reopened" : "not_planned",
    ): void => {
      github.edit(issue, {
        state,
        state_reason,
        closed_at: state === "open" ? null : github.now(),
      });
    };
    const stands = () => [
      issue.state,
      marfa.byId(id).state,
      marfa.byId(id).properties["status"],
    ];

    it.each([
      ["with no mapping", undefined, undefined],
      ["mapped onto another word", inProgress, undefined],
      ["with a word of the item's own", inProgress, "open"],
      ["where the mapping leaves out its status", withoutStatus, undefined],
    ])(
      "is open with the status it had after a restore: %s",
      async (_, entry, own) => {
        await setUp(entry);
        if (own !== undefined) {
          marfa.edit(id, { status: own });
          await ok();
        }
        const { status } = marfa.byId(id).properties;
        await closesUnheard("lost");
        marfa.restore(id);
        await settled();
        expect(stands()).toEqual(["open", "active", status]);
        expect(marfa.byId(id).properties["completed_at"]).toBeUndefined();
      },
    );

    it.each([
      ["as not planned", "not_planned", false],
      ["as not planned, with no answer", "not_planned", true],
      ["as completed", "completed", false],
      ["as completed, with no answer", "completed", true],
    ])(
      "stays closed where somebody closed it just before the connector did %s, and says so",
      async (_, reason, lost) => {
        await setUp();
        marfa.trash(id);
        github.losesCloses = lost;
        github.onAsked = ({ method }) => {
          if (method !== "PATCH") return;
          github.onAsked = undefined;
          somebody("closed", reason);
        };
        await ok();
        github.losesCloses = false;
        marfa.restore(id);
        expect(await ok()).toContain(`somebody else closed ${id} on GitHub`);
        await settled();
        expect(stands()).toEqual(["closed", "active", "canceled"]);
      },
    );

    it("is not said to wait where GitHub took it and then failed", async () => {
      await setUp();
      marfa.trash(id);
      github.onAsked = ({ method }) => {
        if (method === "PATCH") github.readsFailing.set("/app", 502);
      };
      expect(await ok()).not.toContain("waits");
      github.onAsked = undefined;
      github.readsFailing.clear();
      marfa.restore(id);
      await settled();
      expect(stands()).toEqual(["open", "active", "open"]);
    });

    it("is open after a restore where the run ended with the close", async () => {
      await setUp();
      marfa.trash(id);
      const stopped = started();
      github.onAsked = ({ method }) => {
        if (method === "PATCH") stopped.child.kill("SIGKILL");
      };
      await expect(stopped).rejects.toThrow();
      github.onAsked = undefined;
      expect(issue.state).toBe("closed");
      marfa.restore(id);
      marfa.holder = undefined;
      await settled();
      expect(stands()).toEqual(["open", "active", "open"]);
    });

    it.each([
      ["commented", () => github.addComment(issue, "Why?")],
      [
        "reopened it",
        () => {
          somebody("open");
        },
      ],
    ])("is open after a restore though somebody %s since", async (_, act) => {
      await setUp();
      await closesUnheard("lost");
      act();
      marfa.restore(id);
      await settled();
      expect(stands()).toEqual(["open", "active", "open"]);
    });

    it.each([
      ["read", undefined],
      [
        "not read",
        () => {
          github.readFailure = repository.name;
        },
      ],
    ])(
      "tells its own close from somebody else's where the repository is %s",
      async (_, stop) => {
        github.addIssue(github.addRepository("someone/other"));
        await setUp();
        await closesUnheard("lost");
        const ours = [issue, id] as const;
        issue = github.addIssue(repository, { title: "Theirs" });
        await ok();
        ({ id } = row(issue.node));
        await closesUnheard("down");
        somebody("closed");
        marfa.restore(ours[1]);
        marfa.restore(id);
        stop?.();
        const said = await ok();
        github.readFailure = undefined;
        await settled();
        expect(said).toContain(
          `somebody else closed ${id} on GitHub, so the restore leaves it closed`,
        );
        expect(said).not.toContain(`closed ${ours[1]}`);
        expect(stands()).toEqual(["closed", "active", "canceled"]);
        [issue, id] = ours;
        expect(stands()).toEqual(["open", "active", "open"]);
      },
    );

    it("stays closed where somebody reopened and closed it again since, and says so", async () => {
      await setUp();
      await closesUnheard("lost");
      somebody("open");
      somebody("closed");
      marfa.restore(id);
      expect(await settled()).toContain("somebody else closed");
      expect(stands()).toEqual(["closed", "active", "canceled"]);
    });

    it.each([
      ["names nobody", () => (issue.history = [])],
      [
        "names an account that is gone",
        () => (issue.history = [{ event: "closed", actor: null }]),
      ],
      ["refuses to say", () => (github.historyRefused = true)],
    ])(
      "stays closed where GitHub %s when asked who closed it, and says how to open it",
      async (_, act) => {
        await setUp();
        await closesUnheard("lost");
        act();
        marfa.restore(id);
        expect(await ok()).toContain(
          `GitHub doesn't say who closed ${id}, so the restore leaves it closed there. To open it, reopen it on GitHub or give it an open status in Marfa`,
        );
        await settled();
        expect(stands()).toEqual(["closed", "active", "canceled"]);
        marfa.advance(Math.max(1000, Date.now() - marfa.time));
        marfa.edit(id, { status: "open" });
        await settled();
        expect(stands()).toEqual(["open", "active", "open"]);
      },
    );

    it("is open once GitHub answers who closed it", async () => {
      await setUp();
      await closesUnheard("lost");
      marfa.restore(id);
      github.onAsked = ({ body }) => {
        if ((body as { query?: string } | undefined)?.query?.includes("Closes"))
          github.queriesFailing = 1;
      };
      expect(await ok()).toContain(`the change to ${id} waits`);
      expect(stands()).toEqual(["closed", "active", "open"]);
      github.onAsked = undefined;
      await settled();
      expect(stands()).toEqual(["open", "active", "open"]);
    });

    it("is open once GitHub takes a restore that it limited", async () => {
      await setUp();
      await closesUnheard("lost");
      marfa.restore(id);
      github.writesLimited = { left: 100, status: 429 };
      expect(await ok()).toContain("rate limit ran out");
      expect(stands()).toEqual(["closed", "active", "open"]);
      github.writesLimited = undefined;
      await settled();
      expect(stands()).toEqual(["open", "active", "open"]);
    });

    it("stays closed where the person canceled it before the restore", async () => {
      await setUp();
      await closesUnheard("lost");
      marfa.edit(id, { status: "canceled" });
      marfa.restore(id);
      expect(await settled()).not.toContain("leaves it closed");
      expect(stands()).toEqual(["closed", "active", "canceled"]);
    });
  });

  it.each([
    ["the mapping leaves its status out", withoutStatus],
    ["the row has its status", {}],
  ])(
    "says that an issue stays closed where nobody kept whether it was open and %s",
    async (_, entry) => {
      mapped("issue", entry);
      const issue = github.addIssue(repository, { title: "Two" });
      await ok();
      const { id } = row(issue.node);
      marfa.trash(id);
      await ok();
      Reflect.deleteProperty(
        marfa.agreements.get(id)?.record ?? {},
        "beforeTrash",
      );
      marfa.restore(id);
      expect(await ok()).toContain("isn't known, so the restore leaves it");
      expect(issue.state).toBe("closed");
    },
  );

  it("makes a comment again with the text that it was given on GitHub just before the bin, which no run had read, on its row too", async () => {
    const issue = github.addIssue(repository);
    const comment = ours(issue, "Old");
    await ok();
    const { id } = row(comment.node);
    github.editComment(comment, "Written on GitHub");
    await throughTheBin(id);
    await ok();
    expect(comment.deleted).toBe(true);
    expect(
      github.comments
        .filter(({ deleted }) => !deleted)
        .map(({ body }) => body.split("\n")[0]),
    ).toEqual(["Written on GitHub"]);
    expect(marfa.byId(id).properties["body"]).toBe("Written on GitHub");
  });

  it("makes a comment again with the text its mapping leaves out", async () => {
    await ok();
    // The stub answers a type without its parent's fields, unlike Marfa.
    const type = marfa.types.get("github.comment");
    marfa.types.set("github.comment", {
      ...(type ?? { id: "github.comment" }),
      fields: {
        ...(type?.["fields"] as Record<string, unknown> | undefined),
        body: { type: "string" },
        from: { type: "string" },
      },
    });
    mapped("comment", { fields: { github_id: { from: "github_id" } } });
    const issue = github.addIssue(repository);
    const comment = ours(issue, "Keep this");
    await ok();
    expect(row(comment.node).properties["body"]).toBeUndefined();
    await throughTheBin(row(comment.node).id);
    expect(comment.deleted).toBe(true);
    expect(
      github.comments
        .filter((one) => !one.deleted)
        .map((one) => unmarked(one.body)),
    ).toEqual(["Keep this"]);
  });

  it("of a comment the App wrote deletes it on GitHub, and a restore makes it again in its issue's thread", async () => {
    const issue = github.addIssue(repository);
    const comment = ours(issue, "Keep this");
    await ok();
    marfa.trash(row(comment.node).id);
    await settled();
    expect(comment.deleted).toBe(true);
    const id = row(comment.node).id;
    marfa.restore(id);
    await settled();
    const again = github.comments.find(
      (one) => !one.deleted && unmarked(one.body) === "Keep this",
    );
    expect(again?.issue).toBe(issue.node);
    expect(marfa.byId(id).properties["github_id"]).toBe(again?.node);
  });
});

describe("a comment someone else wrote on GitHub", () => {
  it("keeps its text there: an edit in Marfa is put back, and the run says so", async () => {
    const issue = github.addIssue(repository);
    const comment = github.addComment(issue, "Said");
    await ok();
    marfa.edit(row(comment.node).id, { body: "Said, edited in Marfa" });
    const output = await settled();
    expect(comment.body).toBe("Said");
    expect(row(comment.node).properties["body"]).toBe("Said");
    expect(output).toContain("its edit in Marfa is not sent");
    expect(written()).toEqual([]);
  });

  it("stays on GitHub when its row is binned, which stays binned, and a restore brings the row back", async () => {
    const issue = github.addIssue(repository);
    const comment = github.addComment(issue, "Keep this");
    await ok();
    const id = row(comment.node).id;
    marfa.trash(id);
    const output = await settled();
    expect(comment.deleted).toBeUndefined();
    expect(marfa.byId(id).state).toBe("trashed");
    expect(output).toContain("so it stays there though it is in the bin");
    marfa.restore(id);
    await settled();
    expect(marfa.byId(id).state).toBe("active");
    expect(github.comments.filter((one) => !one.deleted)).toHaveLength(1);
    expect(written()).toEqual([]);
  });

  it("has what they changed while its row was in the bin once that is restored", async () => {
    const issue = github.addIssue(repository);
    const comment = github.addComment(issue, "First");
    await ok();
    const { id } = row(comment.node);
    marfa.trash(id);
    await ok();
    github.editComment(comment, "Theirs");
    await ok();
    // Longer ago than a run reads again.
    for (const one of [issue, comment]) one.updated_at = github.ago(1);
    await ok();
    marfa.restore(id);
    await ok();
    expect(marfa.byId(id).properties["body"]).toBe("Theirs");
    expect(written()).toEqual([]);
  });
});

describe("a row made in Marfa", () => {
  it("becomes an issue in the repository it names, linked to it, with its relations", async () => {
    const parent = github.addIssue(repository, { title: "Parent" });
    const blocker = github.addIssue(repository, { title: "Blocker" });
    await ok();
    const made = marfa.insert(
      undefined,
      { title: "Made in Marfa", body: "From an agent", labels: ["idea"] },
      "github.issue",
      "person",
    );
    marfa.drawEdge(made.id, row(repository.node).id, "github.in-repository");
    marfa.drawEdge(made.id, row(parent.node).id, "github.sub-issue-of");
    marfa.drawEdge(made.id, row(blocker.node).id, "github.blocked-by");
    await settled();
    const issue = github.issues.find((one) => one.title === "Made in Marfa");
    expect(issue).toMatchObject({
      body: `From an agent\n\n${markOf(made.id)}`,
      labels: ["idea"],
      parent: parent.node,
      blocked_by: [blocker.node],
      app: true,
    });
    expect(marfa.byId(made.id).properties["github_id"]).toBe(issue?.node);
    expect(marfa.byId(made.id).properties["body"]).toBe("From an agent");
    expect(marfa.byId(made.id).properties["number"]).toBe(issue?.number);
  });

  it("is created with the assignees it names and says so for one it cannot read", async () => {
    await ok();
    beforeMembers(() =>
      marfa.insert(
        undefined,
        { title: "Owned", assignees: [{ name: "someone" }, "other"] },
        "github.issue",
        "person",
      ),
    );
    marfa.drawEdge(
      marfa.rows.at(-1)?.id ?? "",
      row(repository.node).id,
      "github.in-repository",
    );
    const output = await ok();
    const issue = github.issues.find((one) => one.title === "Owned");
    expect(issue?.assignees).toEqual(["someone"]);
    expect(output).toContain("no name that can be read");
  });

  it("as a conflicted copy of an issue is not sent, and stays in Marfa with a condition", async () => {
    const issue = github.addIssue(repository, {
      title: "Before",
      body: "Mine",
    });
    await ok();
    const original = row(issue.node);
    const copy = marfa.conflictedCopy(original.id, { body: "Theirs" });
    marfa.drawEdge(copy.id, row(repository.node).id, "github.in-repository");

    const output = await ok();
    await ok();
    expect(github.writes()).toEqual([]);
    expect(github.issues).toHaveLength(1);
    expect(output).toContain(
      `"Before" holds a change to an issue that GitHub did not take`,
    );
    expect(marfa.byId(copy.id).state).toBe("active");
    expect(marfa.byId(copy.id).properties["body"]).toBe("Theirs");
    expect(marfa.byId(copy.id).properties["github_id"]).toBeUndefined();
  });

  it("naming no repository is not sent, and the run says why; drawing one sends it", async () => {
    await ok();
    const made = marfa.insert(
      undefined,
      { title: "Nowhere yet" },
      "github.issue",
      "person",
    );
    const output = await ok();
    expect(github.writes()).toEqual([]);
    expect(output).toContain("names no repository the App reads");
    marfa.drawEdge(made.id, row(repository.node).id, "github.in-repository");
    await ok();
    expect(github.issues.some((one) => one.title === "Nowhere yet")).toBe(true);
  });

  it("as a comment in an issue's thread is posted there, and its edit follows", async () => {
    const issue = github.addIssue(repository);
    await ok();
    const made = marfa.insert(
      undefined,
      { body: "From Marfa", from: "me" },
      "github.comment",
      "person",
    );
    marfa.drawEdge(made.id, row(issue.node).id, "comments-on");
    await settled();
    const comment = github.comments.find(
      (one) => unmarked(one.body) === "From Marfa",
    );
    expect(comment?.issue).toBe(issue.node);
    expect(marfa.byId(made.id).properties["from"]).toBe("marfa[bot]");
    marfa.edit(made.id, { body: "From Marfa, edited" });
    await settled();
    expect(unmarked(comment?.body ?? "")).toBe("From Marfa, edited");
  });

  it("as a new comment waits, rather than settling as gone, where its issue's repository turned issues off", async () => {
    const issue = github.addIssue(repository);
    await ok();
    const made = marfa.insert(
      undefined,
      { body: "While issues are off", from: "me" },
      "github.comment",
      "person",
    );
    marfa.drawEdge(made.id, row(issue.node).id, "comments-on");
    repository.issuesOff = true;
    const output = await ok();
    expect(output).toContain("has its issues turned off");
    expect(output).not.toContain("GitHub no longer shows");
    expect(marfa.agreements.get(made.id)?.waiting).toBe(true);
    expect(github.comments).toEqual([]);
    repository.issuesOff = false;
    await ok();
    expect(
      github.comments.some(
        (one) => unmarked(one.body) === "While issues are off",
      ),
    ).toBe(true);
  });
});

describe("relations drawn in Marfa", () => {
  let child: Issue;
  let parent: Issue;

  beforeEach(() => {
    parent = github.addIssue(repository, { title: "Parent" });
    child = github.addIssue(repository, { title: "Child" });
  });

  it("reach GitHub, and their removal too", async () => {
    await ok();
    marfa.drawEdge(
      row(child.node).id,
      row(parent.node).id,
      "github.sub-issue-of",
    );
    marfa.drawEdge(
      row(child.node).id,
      row(parent.node).id,
      "github.blocked-by",
    );
    await settled();
    expect(child.parent).toBe(parent.node);
    expect(child.blocked_by).toEqual([parent.node]);
    for (const edge of marfa.edges.filter(
      (one) => one.from_id === row(child.node).id,
    )) {
      if (edge.edge_type !== "github.in-repository") marfa.removeEdge(edge.id);
    }
    await settled();
    expect(child.parent).toBeNull();
    expect(child.blocked_by).toEqual([]);
  });

  it("that GitHub refuses are taken back in Marfa, and the run says why", async () => {
    const other = github.addRepository("another/elsewhere");
    const outsider = github.addIssue(other, { title: "Elsewhere" });
    await ok();
    marfa.drawEdge(
      row(child.node).id,
      row(outsider.node).id,
      "github.sub-issue-of",
    );
    const output = await ok();
    expect(child.parent).toBeNull();
    expect(marfa.targetsOf(row(child.node).id, "github.sub-issue-of")).toEqual(
      [],
    );
    expect(output).toContain("same owner");
  });

  it("put the repository back where a person moves an issue in Marfa", async () => {
    const other = github.addRepository("someone/other");
    await ok();
    const edge = marfa.edges.find(
      (one) =>
        one.from_id === row(child.node).id &&
        one.edge_type === "github.in-repository",
    );
    marfa.removeEdge(edge?.id ?? "");
    marfa.drawEdge(
      row(child.node).id,
      row(other.node).id,
      "github.in-repository",
    );
    const output = await ok();
    expect(github.writes()).toEqual([]);
    expect(marfa.targetsOf(row(child.node).id, "github.in-repository")).toEqual(
      [row(repository.node).id],
    );
    expect(output).toContain("put back");
  });
});

describe("what the write review found", () => {
  it("takes GitHub's refusal of one row as a condition, and the run goes on", async () => {
    const archived = github.addRepository("someone/old", { archived: true });
    const stuck = github.addIssue(archived, { title: "Stuck" });
    const other = github.addIssue(repository, { title: "Other" });
    await ok();
    marfa.edit(row(stuck.node).id, { title: "Stuck, edited" });
    github.edit(other, { title: "Other, edited on GitHub" });
    const output = await ok();
    expect(output).toContain("GitHub refused the change");
    expect(stuck.title).toBe("Stuck");
    expect(row(other.node).properties["title"]).toBe("Other, edited on GitHub");
  });

  it("names a create GitHub refuses, and leaves it unsent", async () => {
    await ok();
    const made = marfa.insert(
      undefined,
      { title: "Labelled", labels: ["x".repeat(60)] },
      "github.issue",
      "person",
    );
    marfa.drawEdge(made.id, row(repository.node).id, "github.in-repository");
    const output = await ok();
    expect(output).toContain(made.id);
    expect(output).toContain("GitHub refused the new issue in someone/tracker");
    expect(github.issues.some((one) => one.title === "Labelled")).toBe(false);
  });

  it("finds an issue and a comment a lost answer made, and makes no second", async () => {
    const issue = github.addIssue(repository, { title: "Home" });
    await ok();
    const made = marfa.insert(
      undefined,
      { title: "Made once" },
      "github.issue",
      "person",
    );
    marfa.drawEdge(made.id, row(repository.node).id, "github.in-repository");
    github.loseNextCreate = true;
    github.listLate = true;
    expect(await ok()).toContain("waits");
    await ok();
    expect(
      github.issues.filter((one) => one.title === "Made once"),
    ).toHaveLength(1);
    const said = marfa.insert(
      undefined,
      { body: "Said once", from: "me" },
      "github.comment",
      "person",
    );
    marfa.drawEdge(said.id, row(issue.node).id, "comments-on");
    github.loseNextCreate = true;
    github.listLate = true;
    expect(await ok()).toContain("waits");
    await ok();
    expect(
      github.comments.filter((one) => unmarked(one.body) === "Said once"),
    ).toHaveLength(1);
    expect(marfa.byId(said.id).properties["github_id"]).toBe(
      github.comments.find((one) => unmarked(one.body) === "Said once")?.node,
    );
  });

  describe("found again after its create lost its answer", () => {
    interface Found {
      readonly type: "issue" | "comment" | "discussion";
      readonly made: Readonly<Record<string, unknown>>;
      /** What it is made in, and by which connection. */
      readonly on: () => readonly [node: string, connection: string];
      readonly there: () => readonly { node: string; body?: string | null }[];
    }
    const issue: Found = {
      type: "issue",
      made: { title: "Made once", body: "What I wrote", labels: ["bug"] },
      on: () => [repository.node, "github.in-repository"],
      there: () => github.issues,
    };
    const kinds = {
      issue,
      discussion: {
        type: "discussion",
        made: { title: "Made once", body: "What I wrote", category: "General" },
        on: issue.on,
        there: () => github.discussions,
      },
      "comment on an issue": {
        type: "comment",
        made: { body: "What I wrote", from: "me" },
        on: () => [github.addIssue(repository).node, "comments-on"],
        there: () => github.comments,
      },
      "comment on a discussion": {
        type: "comment",
        made: { body: "What I wrote", from: "me" },
        on: () => [github.addDiscussion(repository).node, "comments-on"],
        there: () => github.discussionComments,
      },
    } satisfies Record<string, Found>;
    type Named = keyof typeof kinds;
    const named = Object.keys(kinds) as Named[];

    // Takes each of these fields to a new place, which the owner has just added.
    function move(name: Named, fields: readonly string[]): void {
      const { type: kind, made }: Found = kinds[name];
      const id = `github.${kind}`;
      const type = marfa.owned.get(id)?.own;
      const aside = (field: string) => `${field}_aside`;
      marfa.store({
        ...type,
        id,
        fields: {
          ...(type?.["fields"] as object),
          [aside("title")]: { type: "string" },
          [aside("body")]: { type: "string" },
          [aside("labels")]: { type: "array", items: { type: "string" } },
          [aside("status")]: { type: "string" },
        },
      });
      const own = [
        ...Object.keys(marfa.types.get(id)?.["fields"] ?? {}),
        // The test server doesn't know the parent of every type.
        ...Object.keys(made),
      ].filter((field) => !field.endsWith("_aside"));
      mapped(kind, {
        fields: Object.fromEntries(
          own.map((field) => [
            fields.includes(field) ? aside(field) : field,
            { from: field },
          ]),
        ),
      });
    }

    async function lost(name: Named, more: Record<string, unknown> = {}) {
      const { type, made, on }: Found = kinds[name];
      const [node, connection] = on();
      await ok();
      const item = marfa.insert(
        undefined,
        { ...made, ...more },
        `github.${type}`,
        "person",
      );
      marfa.drawEdge(item.id, row(node).id, connection);
      github.loseNextCreate = true;
      github.listLate = true;
      expect(await ok()).toContain("waits");
      return item.id;
    }

    // What GitHub holds of the one that was made.
    function there(name: Named) {
      const all = kinds[name].there();
      expect(all).toHaveLength(1);
      const { node, body } = all[0] ?? { node: "", body: "" };
      return { node, body: unmarked(body ?? "") };
    }

    it.each(named)(
      "keeps the text of its %s that the mapping has moved since",
      async (name) => {
        const id = await lost(name);
        const fields = Object.keys(kinds[name].made).filter((field) =>
          ["title", "body", "labels"].includes(field),
        );
        move(name, fields);
        const output = await settled();
        const { node, body } = there(name);
        expect(body).toBe("What I wrote");
        const { properties } = marfa.byId(id);
        expect(properties["github_id"]).toBe(node);
        for (const field of fields)
          expect(properties[`${field}_aside`], field).toEqual(
            properties[field],
          );
        expect(output).not.toContain("a change made in Marfa");
        expect(
          Object.keys(marfa.problems.get("github") ?? {}).filter((one) =>
            one.startsWith("edit"),
          ),
        ).toEqual([]);
        if (name === "issue")
          expect(github.issues[0]).toMatchObject({
            title: "Made once",
            labels: ["bug"],
          });
      },
    );

    it.each(named)(
      "takes from its %s what the person has emptied since",
      async (name) => {
        const id = await lost(name);
        // GitHub refuses a comment with no text.
        const now = kinds[name].type === "comment" ? "Reworded" : "";
        marfa.edit(id, { body: now });
        await settled();
        expect(there(name).body).toBe(now);
        expect(marfa.byId(id).properties["body"]).toBe(now);
      },
    );

    // As somebody with write access to the repository does there.
    function edits(name: Named, body: string): void {
      const { node } = there(name);
      const keepsMark = (held: string): string =>
        held.replace("What I wrote", body);
      const of = <T extends { node: string }>(all: readonly T[]): T => {
        const found = all.find((one) => one.node === node);
        if (found === undefined) throw new Error(name);
        return found;
      };
      switch (name) {
        case "issue": {
          const one = of(github.issues);
          github.edit(one, { body: keepsMark(one.body ?? "") });
          return;
        }
        case "discussion": {
          const one = of(github.discussions);
          github.editDiscussion(one, { body: keepsMark(one.body) });
          return;
        }
        case "comment on an issue": {
          const one = of(github.comments);
          github.editComment(one, keepsMark(one.body));
          return;
        }
        case "comment on a discussion": {
          const one = of(github.discussionComments);
          github.editDiscussionComment(one, keepsMark(one.body));
          return;
        }
      }
    }

    it.each(named)(
      "keeps what somebody changed of its %s on GitHub since",
      async (name) => {
        const id = await lost(name);
        edits(name, "What they wrote");
        const isTitled = "title" in kinds[name].made;
        if (isTitled) marfa.edit(id, { title: "Renamed" });
        const output = await settled();
        expect(there(name).body).toBe("What they wrote");
        expect(marfa.byId(id).properties).toMatchObject({
          body: "What they wrote",
          ...(isTitled && { title: "Renamed" }),
        });
        if (isTitled)
          expect(kinds[name].there()[0]).toMatchObject({ title: "Renamed" });
        expect(copies()).toEqual([]);
        expect(output).toContain("conflicts 0");
      },
    );

    it("keeps what somebody changed of a restored comment on GitHub since", async () => {
      const issue = github.addIssue(repository);
      const comment = ours(issue, "What I wrote");
      await ok();
      const { id } = row(comment.node);
      marfa.trash(id);
      await ok();
      github.comments.length = 0;
      marfa.restore(id);
      github.loseNextCreate = true;
      github.listLate = true;
      expect(await ok()).toContain("waits");
      edits("comment on an issue", "What they wrote");
      const output = await settled();
      expect(there("comment on an issue").body).toBe("What they wrote");
      expect(marfa.byId(id).properties["body"]).toBe("What they wrote");
      expect(output).toContain("conflicts 0");
    });

    it.each(named)(
      "names the conflict where both have changed the text of its %s since",
      async (name) => {
        const id = await lost(name);
        edits(name, "What they wrote");
        marfa.advance(Date.now() + 3_600_000 - marfa.time);
        marfa.edit(id, { body: "What I meant" });
        const output = await settled();
        expect(there(name).body).toBe("What I meant");
        expect(output).toContain(
          `the change made in Marfa to body on ${id} is the later one`,
        );
      },
    );

    it("sends a status set since, and closes it", async () => {
      const id = await lost("issue");
      marfa.edit(id, { status: "completed" });
      await settled();
      expect(github.issues[0]).toMatchObject({
        state: "closed",
        title: "Made once",
        labels: ["bug"],
      });
      expect(marfa.byId(id).properties["status"]).toBe("completed");
    });

    const closes = {
      issue: () => {
        const one = github.issues[0];
        if (one !== undefined)
          github.edit(one, { state: "closed", state_reason: "completed" });
      },
      discussion: () => {
        const one = github.discussions[0];
        if (one !== undefined) github.editDiscussion(one, { state: "closed" });
      },
    };
    const words = { issue: "completed", discussion: "closed" };

    describe.each(["issue", "discussion"] as const)(
      "the status of its %s",
      (name) => {
        const state = () =>
          (name === "issue" ? github.issues : github.discussions)[0]?.state;
        const status = (id: string) => marfa.byId(id).properties["status"];

        it.each(["open", undefined])(
          "is closed here where somebody closed it there, and was made as %s",
          async (made) => {
            const id = await lost(name, { status: made });
            closes[name]();
            const before = github.writes().length;
            const output = await settled();
            expect(state()).toBe("closed");
            expect(status(id)).toBe(words[name]);
            expect(github.writes().slice(before)).toEqual([]);
            expect(output).toContain("conflicts 0");
          },
        );

        it.each(["open", undefined])(
          "is closed there where the person closed it here, and made it as %s",
          async (made) => {
            const id = await lost(name, { status: made });
            marfa.edit(id, { status: words[name] });
            // The one time that GitHub gives the item is then later than the close.
            edits(name, "What they wrote");
            const output = await settled();
            expect(state()).toBe("closed");
            expect(status(id)).toBe(words[name]);
            expect(output).toContain("conflicts 0");
          },
        );

        it("is closed there where it was made closed", async () => {
          const id = await lost(name, { status: words[name] });
          expect(state()).toBe("open");
          const output = await settled();
          expect(state()).toBe("closed");
          expect(status(id)).toBe(words[name]);
          expect(output).toContain("conflicts 0");
        });

        it("stays open where the person opened what they made closed", async () => {
          const id = await lost(name, { status: words[name] });
          marfa.edit(id, { status: "open" });
          const before = github.writes().length;
          const output = await settled();
          expect(state()).toBe("open");
          expect(status(id)).toBe("open");
          expect(github.writes().slice(before)).toEqual([]);
          expect(output).toContain("conflicts 0");
        });

        // The connector sends the close of a new one only once its row is linked.
        it("is closed here where somebody closed it after the person opened what they made closed", async () => {
          const id = await lost(name, { status: words[name] });
          marfa.edit(id, { status: "open" });
          // GitHub's clock is a minute on, so the close is the later change.
          github.runBehind(-60_000);
          closes[name]();
          const output = await settled();
          expect(state()).toBe("closed");
          expect(status(id)).toBe(words[name]);
          expect(output).toContain(
            `the vendor's change to status on ${id} is the later one`,
          );
        });
      },
    );

    it("keeps the reason that somebody closed on GitHub an issue made closed for", async () => {
      const id = await lost("issue", { status: "completed" });
      const one = github.issues[0];
      if (one !== undefined)
        github.edit(one, { state: "closed", state_reason: "not_planned" });
      const before = github.writes().length;
      const output = await settled();
      expect(marfa.byId(id).properties["status"]).toBe("canceled");
      expect(github.writes().slice(before)).toEqual([]);
      expect(output).toContain("conflicts 0");
    });

    // A try that looks for what the first made, and can't.
    async function outOfReach(id: string): Promise<void> {
      repository.hidden = true;
      await ok();
      repository.hidden = false;
      expect(marfa.byId(id).properties["github_id"]).toBeUndefined();
    }

    it.each([
      [
        "sends each label that a person added before and after a try, and keeps somebody's",
        { made: [], first: ["a"], theirs: ["x"], then: ["a", "b"] },
        ["a", "b", "x"],
      ],
      [
        "takes off a label that a person took off before a try, and keeps somebody's",
        { made: ["a"], first: ["b"], theirs: ["a", "x"], then: ["c"] },
        ["c", "x"],
      ],
    ])("%s", async (_, { made, first, theirs, then }, labels) => {
      const id = await lost("issue", { labels: made });
      marfa.edit(id, { labels: first });
      await outOfReach(id);
      const one = github.issues[0];
      if (one !== undefined) github.edit(one, { labels: theirs });
      marfa.edit(id, { labels: then });
      const output = await settled();
      expect([...(github.issues[0]?.labels ?? [])].sort()).toEqual(labels);
      expect(marfa.byId(id).properties["labels"]).toEqual(labels);
      expect(output).toContain("conflicts 0");
    });

    it("names the assignee that GitHub ignored", async () => {
      const id = await lost("issue", { assignees: [{ name: "nobody-here" }] });
      await ok();
      expect(marfa.problems.get("github")).toHaveProperty(
        `assignees-dropped:${id}`,
      );
    });

    it("keeps what somebody wrote on GitHub though the read of what it found fails", async () => {
      const id = await lost("issue");
      edits("issue", "What they wrote");
      github.onAsked = ({ method, path }) => {
        if (method !== "GET" || !path.endsWith("/issues")) return;
        github.onAsked = undefined;
        github.queriesFailing = 1;
      };
      await ok();
      expect(github.onAsked).toBeUndefined();
      const output = await settled();
      expect(there("issue").body).toBe("What they wrote");
      expect(marfa.byId(id).properties["body"]).toBe("What they wrote");
      expect(output).toContain("conflicts 0");
    });

    it("keeps the line end that a text ends in", async () => {
      const id = await lost("issue", { body: "What I wrote\n" });
      const before = github.writes().length;
      await settled();
      expect(there("issue").body).toBe("What I wrote\n");
      expect(marfa.byId(id).properties["body"]).toBe("What I wrote\n");
      expect(github.writes().slice(before)).toEqual([]);
    });

    it("names a text emptied before the mapping moved its field, and keeps GitHub's", async () => {
      const id = await lost("issue");
      marfa.edit(id, { body: "" });
      move("issue", ["body"]);
      await settled();
      expect(there("issue").body).toBe("What I wrote");
      expect(marfa.byId(id).properties["body_aside"]).toBe("What I wrote");
      expect(Object.keys(marfa.problems.get("github") ?? {})).toContain(
        `edit-left:${id}`,
      );
    });

    it("sends a text emptied where a second try had sent it from its new place", async () => {
      const id = await lost("issue");
      github.issues.length = 0;
      move("issue", ["body"]);
      marfa.edit(id, { body_aside: "What I meant" });
      github.loseNextCreate = true;
      github.listLate = true;
      await ok();
      expect(there("issue").body).toBe("What I meant");
      marfa.edit(id, { body_aside: "" });
      await settled();
      expect(there("issue").body).toBe("");
      expect(marfa.byId(id).properties["body_aside"] ?? "").toBe("");
    });

    it("sends no value that stood where the mapping has moved a field to", async () => {
      const id = await lost("issue", { body_aside: "Not for GitHub" });
      move("issue", ["body"]);
      await settled();
      expect(there("issue").body).toBe("What I wrote");
      expect(marfa.byId(id).properties["body_aside"]).toBe("What I wrote");
      expect(copies().map((one) => one.properties["body_aside"])).toEqual([
        "Not for GitHub",
      ]);
    });

    it("sends an edit made where the mapping has moved a field to", async () => {
      const id = await lost("issue");
      move("issue", ["body"]);
      repository.hidden = true;
      await ok();
      expect(marfa.byId(id).properties["github_id"]).toBeUndefined();
      marfa.advance(Date.now() + 60_000 - marfa.time);
      marfa.edit(id, { body_aside: "What I meant" });
      repository.hidden = false;
      await ok();
      await settled();
      expect(there("issue").body).toBe("What I meant");
      expect(marfa.byId(id).properties["body_aside"]).toBe("What I meant");
    });

    it.each(["issue", "discussion"] as const)(
      "makes no %s with no title where nothing had landed",
      async (name) => {
        const id = await lost(name);
        github.issues.length = 0;
        github.discussions.length = 0;
        move(name, ["title"]);
        expect(await settled()).toContain(
          `${id} has no title, which GitHub requires`,
        );
        expect(kinds[name].there()).toEqual([]);
      },
    );

    it("makes it as the row stands where nothing had landed", async () => {
      const id = await lost("issue", { status: "completed" });
      github.issues.length = 0;
      move("issue", ["body", "status"]);
      marfa.edit(id, { body_aside: "What I meant", status_aside: "completed" });
      await settled();
      expect(there("issue").body).toBe("What I meant");
      expect(github.issues[0]).toMatchObject({
        title: "Made once",
        labels: ["bug"],
        state: "closed",
      });
    });
  });

  it("finds what a lost answer made where GitHub's clock is minutes behind this one, and makes no second", async () => {
    github.runBehind(9 * 60 * 1000);
    const issue = github.addIssue(repository, { title: "Home" });
    await ok();
    const made = marfa.insert(
      undefined,
      { title: "Made behind" },
      "github.issue",
      "person",
    );
    marfa.drawEdge(made.id, row(repository.node).id, "github.in-repository");
    github.loseNextCreate = true;
    await ok();
    await ok();
    const said = marfa.insert(
      undefined,
      { body: "Said behind", from: "me" },
      "github.comment",
      "person",
    );
    marfa.drawEdge(said.id, row(issue.node).id, "comments-on");
    github.loseNextCreate = true;
    await ok();
    await ok();
    expect(github.asked.filter((one) => one.status === 502)).toHaveLength(2);
    const issues = github.issues.filter((one) => one.title === "Made behind");
    const comments = github.comments.filter(
      (one) => unmarked(one.body) === "Said behind",
    );
    expect(issues).toHaveLength(1);
    expect(comments).toHaveLength(1);
    expect(marfa.byId(made.id).properties["github_id"]).toBe(issues[0]?.node);
    expect(marfa.byId(said.id).properties["github_id"]).toBe(comments[0]?.node);
  });

  it("carries an edit made beside an archive, and does not reopen an issue restored from archive", async () => {
    const issue = github.addIssue(repository, {
      title: "Done",
      state: "closed",
      state_reason: "completed",
      closed_at: github.ago(1),
    });
    await ok();
    const id = row(issue.node).id;
    marfa.edit(id, { title: "Done, renamed" });
    marfa.transition(id, "archived");
    await ok();
    expect(issue.title).toBe("Done, renamed");
    marfa.transition(id, "active");
    await ok();
    expect(issue).toMatchObject({ state: "closed", state_reason: "completed" });
  });

  it("names an assignee GitHub would not assign", async () => {
    const issue = github.addIssue(repository);
    await ok();
    marfa.edit(row(issue.node).id, {
      assignees: [{ name: "someone" }, { name: "nobody-here" }],
    });
    const output = await ok();
    expect(issue.assignees).toEqual(["someone"]);
    expect(output).toContain("GitHub did not assign nobody-here");
  });
});

describe("what the adversarial review found", () => {
  for (const how of ["uninstalled", "refused", "hidden"] as const) {
    it(`keeps an edit made while the App's access is ${how} waiting, runs on, and carries it once access is back`, async () => {
      const issue = github.addIssue(repository, { title: "Before" });
      const comment = ours(issue, "Said");
      const other = github.addRepository("someone/elsewhere", {
        installation: 2,
      });
      github.installations.push({ id: 2, login: "someone-else" });
      const beside = github.addIssue(other, { title: "Beside" });
      await ok();
      const installations = github.installations;
      if (how === "uninstalled") {
        github.installations = installations.filter((one) => one.id !== 1);
      }
      const [first] = installations;
      if (how === "refused" && first !== undefined) first.lost = true;
      if (how === "hidden") repository.hidden = true;
      marfa.edit(row(issue.node).id, { title: "Edited in Marfa" });
      marfa.edit(row(comment.node).id, { body: "Said, edited" });
      marfa.edit(row(beside.node).id, { title: "Beside, edited" });
      const output = await ok();
      expect(output).toMatch(/changes? waits?/);
      expect(beside.title).toBe("Beside, edited");
      github.installations = installations;
      if (first !== undefined) first.lost = false;
      repository.hidden = false;
      await ok();
      expect([issue.title, comment.body]).toEqual([
        "Edited in Marfa",
        "Said, edited",
      ]);
    });
  }

  it("names a create whose answer was lost and whose row was trashed before the retry, and a trash of what GitHub made closes it", async () => {
    await ok();
    const made = marfa.insert(
      undefined,
      { title: "Lost, then binned" },
      "github.issue",
      "person",
    );
    marfa.drawEdge(made.id, row(repository.node).id, "github.in-repository");
    github.loseNextCreate = true;
    github.listLate = true;
    expect(await ok()).toContain("waits");
    marfa.trash(made.id);
    expect(await ok()).toContain("trashed before GitHub answered its create");
    const [onGitHub, ...more] = github.issues.filter(
      (one) => one.title === "Lost, then binned",
    );
    expect(more).toEqual([]);
    const theirs = row(onGitHub?.node ?? "");
    expect(theirs.id).not.toBe(made.id);
    marfa.trash(theirs.id);
    await ok();
    expect([onGitHub?.state, onGitHub?.state_reason]).toEqual([
      "closed",
      "not_planned",
    ]);
  });

  it("names a comment whose answer was lost and whose row was trashed before the retry, and a trash of what GitHub made deletes it", async () => {
    const issue = github.addIssue(repository);
    await ok();
    const said = marfa.insert(
      undefined,
      { body: "Said once", from: "someone" },
      "github.comment",
      "person",
    );
    marfa.drawEdge(said.id, row(issue.node).id, "comments-on");
    github.loseNextCreate = true;
    github.listLate = true;
    expect(await ok()).toContain("waits");
    marfa.trash(said.id);
    expect(await ok()).toContain("trashed before GitHub answered its create");
    const [onGitHub, ...more] = github.comments.filter(
      (one) => unmarked(one.body) === "Said once",
    );
    expect(more).toEqual([]);
    marfa.trash(row(onGitHub?.node ?? "").id);
    await ok();
    expect(onGitHub?.deleted).toBe(true);
  });

  it("links a lost create to its own issue where another row made one of the same title", async () => {
    await ok();
    const place = (title: string) => {
      const made = marfa.insert(undefined, { title }, "github.issue", "person");
      marfa.drawEdge(made.id, row(repository.node).id, "github.in-repository");
      return made;
    };
    const first = place("Same");
    await ok();
    const second = place("Same");
    github.loseNextCreate = true;
    github.listLate = true;
    expect(await ok()).toContain("waits");
    await ok();
    await ok();
    const made = github.issues.filter((one) => one.title === "Same");
    expect(made).toHaveLength(2);
    const links = [first.id, second.id].map((id) =>
      String(marfa.byId(id).properties["github_id"]),
    );
    expect(links.sort()).toEqual(made.map((one) => one.node).sort());
    expect(
      marfa.rows.filter((one) => one.properties["title"] === "Same"),
    ).toHaveLength(2);
  });

  it("finds what a lost create made though its title changed before the retry", async () => {
    await ok();
    const made = marfa.insert(
      undefined,
      { title: "First name" },
      "github.issue",
      "person",
    );
    marfa.drawEdge(made.id, row(repository.node).id, "github.in-repository");
    github.loseNextCreate = true;
    github.listLate = true;
    expect(await ok()).toContain("waits");
    marfa.edit(made.id, { title: "Second name" });
    await ok();
    await ok();
    expect(github.issues.map((one) => one.title)).toEqual(["Second name"]);
    expect(
      marfa.rows
        .filter((one) => one.type === "github.issue")
        .map((one) => one.id),
    ).toEqual([made.id]);
  });

  it("makes a restored comment once where the remake's answer was lost", async () => {
    const issue = github.addIssue(repository);
    const comment = ours(issue, "Keep this");
    await ok();
    const id = row(comment.node).id;
    marfa.trash(id);
    await ok();
    marfa.restore(id);
    github.loseNextCreate = true;
    github.listLate = true;
    expect(await ok()).toContain("waits");
    await ok();
    await ok();
    expect(
      github.comments.filter(
        (one) => !one.deleted && unmarked(one.body) === "Keep this",
      ),
    ).toHaveLength(1);
    expect(
      marfa.rows
        .filter((one) => one.properties["body"] === "Keep this")
        .map((one) => one.state),
    ).toEqual(["active"]);
  });

  describe("a comment that went to the bin with its issue", () => {
    async function binned(by: "the App" | "someone else") {
      const issue = github.addIssue(repository);
      const lost =
        by === "the App"
          ? ours(issue, "Lost")
          : github.addComment(issue, "Lost");
      const kept = ours(issue, "Kept");
      await ok();
      const [issueId, lostId, keptId] = [issue, lost, kept].map(
        ({ node }) => row(node).id,
      ) as [string, string, string];
      marfa.trash(issueId);
      await ok();
      const states = () =>
        [issueId, lostId, keptId].map((id) => marfa.byId(id).state);
      const posts = () =>
        github.writes().filter(({ path }) => path.endsWith("/comments"));
      return { issue, lost, issueId, lostId, states, posts };
    }

    it.each(["the App", "someone else"] as const)(
      "is archived after the issue is restored, where somebody deleted it on GitHub meanwhile and %s wrote it",
      async (by) => {
        const { lost, issueId, states, posts } = await binned(by);
        lost.deleted = true;
        await ok();
        marfa.restore(issueId);
        await ok();
        await ok();
        expect(states()).toEqual(["active", "archived", "active"]);
        expect(posts()).toEqual([]);
        expect(marfa.problems.get("github") ?? {}).toEqual({});
      },
    );

    it("is posted again where it is restored by itself", async () => {
      const { lost, lostId, posts } = await binned("the App");
      lost.deleted = true;
      await ok();
      marfa.restore(lostId);
      await ok();
      await ok();
      expect(marfa.byId(lostId).state).toBe("active");
      expect(posts()).toHaveLength(1);
    });

    it("is not taken for deleted where the issue was transferred meanwhile", async () => {
      const { issue, issueId, states, posts } = await binned("the App");
      github.transfer(issue, github.addRepository("someone/other"));
      marfa.restore(issueId);
      await ok();
      await ok();
      await ok();
      expect(states()).toEqual(["active", "active", "active"]);
      expect(posts()).toEqual([]);
    });
  });

  it("leaves a completed issue completed through a trash and a restore", async () => {
    const issue = github.addIssue(repository, {
      title: "Done",
      state: "closed",
      state_reason: "completed",
      closed_at: github.ago(1),
    });
    await ok();
    const id = row(issue.node).id;
    marfa.trash(id);
    await ok();
    expect([issue.state, issue.state_reason]).toEqual(["closed", "completed"]);
    marfa.restore(id);
    await ok();
    expect([issue.state, issue.state_reason]).toEqual(["closed", "completed"]);
    expect(marfa.byId(id).properties["status"]).toBe("completed");
  });

  it("draws a blocker beside a field GitHub refuses", async () => {
    const child = github.addIssue(repository, { title: "Child" });
    const blocker = github.addIssue(repository, { title: "Blocker" });
    await ok();
    marfa.edit(row(child.node).id, { labels: ["x".repeat(60)] });
    marfa.drawEdge(
      row(child.node).id,
      row(blocker.node).id,
      "github.blocked-by",
    );
    await ok();
    expect(child.blocked_by).toEqual([blocker.node]);
    expect(marfa.targetsOf(row(child.node).id, "github.blocked-by")).toEqual([
      row(blocker.node).id,
    ]);
  });
});

describe("what the fix review found", () => {
  it("keeps a create and an edit waiting through GitHub's secondary limit, and carries them after", async () => {
    const issue = github.addIssue(repository, { title: "Before" });
    await ok();
    const made = marfa.insert(
      undefined,
      { title: "Made in Marfa" },
      "github.issue",
      "person",
    );
    marfa.drawEdge(made.id, row(repository.node).id, "github.in-repository");
    marfa.edit(row(issue.node).id, { title: "After" });
    github.writesLimited = { left: 100, status: 403 };
    expect(await ok()).toContain("waits");
    github.writesLimited = undefined;
    await ok();
    expect(issue.title).toBe("After");
    expect(
      github.issues.filter((one) => one.title === "Made in Marfa"),
    ).toHaveLength(1);
  });

  it("keeps a relation waiting through GitHub's GraphQL limit, and the run goes on", async () => {
    const child = github.addIssue(repository, { title: "Child" });
    const blocker = github.addIssue(repository, { title: "Blocker" });
    await ok();
    github.mutationsLimited = 100;
    marfa.drawEdge(
      row(child.node).id,
      row(blocker.node).id,
      "github.blocked-by",
    );
    expect(await ok()).toContain("waits");
    github.mutationsLimited = 0;
    await ok();
    expect(child.blocked_by).toEqual([blocker.node]);
  });

  it("keeps a restore from the bin waiting while the repository is out of reach", async () => {
    const issue = github.addIssue(repository, { title: "Open one" });
    await ok();
    const id = row(issue.node).id;
    marfa.trash(id);
    await ok();
    repository.hidden = true;
    marfa.restore(id);
    expect(await ok()).toContain("waits");
    repository.hidden = false;
    await ok();
    expect(issue.state).toBe("open");
  });

  it("never takes another row's lost create for a create still waiting", async () => {
    await ok();
    github.writesLimited = { left: 100, status: 429, title: "Row A" };
    const first = marfa.insert(
      undefined,
      { title: "Row A" },
      "github.issue",
      "person",
    );
    marfa.drawEdge(first.id, row(repository.node).id, "github.in-repository");
    await ok();
    const second = marfa.insert(
      undefined,
      { title: "Row B", body: "B's own words" },
      "github.issue",
      "person",
    );
    marfa.drawEdge(second.id, row(repository.node).id, "github.in-repository");
    github.loseNextCreate = true;
    github.listLate = true;
    expect(await ok()).toContain("waits");
    const made = github.issues.find((one) => one.title === "Row B");
    github.writesLimited = undefined;
    await ok();
    await ok();
    expect(made?.title).toBe("Row B");
    expect(marfa.byId(second.id).properties["github_id"]).toBe(made?.node);
    expect(marfa.byId(first.id).properties["github_id"]).not.toBe(made?.node);
    expect(github.issues.map((one) => one.title).sort()).toEqual([
      "Row A",
      "Row B",
    ]);
  });

  it("does not ask GitHub again for a comment's remake it refused, and makes it once the row changes", async () => {
    const issue = github.addIssue(repository);
    const comment = ours(issue, "Keep this");
    await ok();
    const id = row(comment.node).id;
    marfa.trash(id);
    await ok();
    repository.archived = true;
    marfa.restore(id);
    expect(await ok()).toContain("Repository was archived");
    repository.archived = false;
    const before = github.writes().length;
    await ok();
    expect(github.writes().slice(before)).toEqual([]);
    marfa.edit(id, { body: "Keep this, again" });
    await ok();
    expect(
      github.comments.filter(
        (one) => !one.deleted && unmarked(one.body) === "Keep this, again",
      ),
    ).toHaveLength(1);
  });
});

describe("a repository github_repositories leaves out", () => {
  it("holds a change made in Marfa to its rows until it is named again", async () => {
    const issue = github.addIssue(repository, { title: "Before" });
    await ok();
    marfa.edit(row(issue.node).id, { title: "Edited while left out" });
    const output = await ok({ github_repositories: "someone/other" });
    expect(output).toContain(
      "1 change waits: someone/tracker is left out by github_repositories",
    );
    expect(issue.title).toBe("Before");
    await ok({ github_repositories: "someone/tracker" });
    expect(issue.title).toBe("Edited while left out");
  });

  it("says once how many changes wait on it, and stops once they are carried", async () => {
    const first = github.addIssue(repository, { title: "First" });
    const second = github.addIssue(repository, { title: "Second" });
    await ok();
    marfa.edit(row(first.node).id, { title: "First, edited" });
    marfa.edit(row(second.node).id, { title: "Second, edited" });
    const output = await ok({ github_repositories: "someone/other" });
    expect(output).toContain(
      "2 changes wait: someone/tracker is left out by github_repositories",
    );
    expect(output.match(/changes? waits?:/g)).toHaveLength(1);
    const back = await ok({ github_repositories: "someone/tracker" });
    expect(back).toContain("cleared: 2 changes wait: someone/tracker");
    expect([first.title, second.title]).toEqual([
      "First, edited",
      "Second, edited",
    ]);
  });

  it("takes no relation to its issues, and says why", async () => {
    const elsewhere = github.addRepository("someone/elsewhere");
    const child = github.addIssue(repository, { title: "Child" });
    const parent = github.addIssue(elsewhere, { title: "Parent" });
    await ok();
    const only = { github_repositories: "someone/tracker" };
    await ok(only);
    marfa.drawEdge(
      row(child.node).id,
      row(parent.node).id,
      "github.sub-issue-of",
    );
    const output = await ok(only);
    expect(output).toContain(
      "someone/elsewhere is left out by github_repositories",
    );
    expect(child.parent).toBeNull();
    expect(marfa.targetsOf(row(child.node).id, "github.sub-issue-of")).toEqual(
      [],
    );
  });
});

describe("a repository left out and then renamed on GitHub", () => {
  it("still holds a change made in Marfa to its rows, and takes no relation to them", async () => {
    const elsewhere = github.addRepository("someone/elsewhere");
    const issue = github.addIssue(elsewhere, { title: "Before" });
    const child = github.addIssue(repository, { title: "Child" });
    await ok();
    const only = { github_repositories: "someone/tracker" };
    await ok(only);
    elsewhere.name = "renamed";
    await ok(only);
    marfa.edit(row(issue.node).id, { title: "Edited while left out" });
    marfa.drawEdge(
      row(child.node).id,
      row(issue.node).id,
      "github.sub-issue-of",
    );
    const output = await ok(only);
    expect(output).toContain(
      "1 change waits: someone/elsewhere is left out by github_repositories",
    );
    expect(issue.title).toBe("Before");
    expect(child.parent).toBeNull();
    await ok({ github_repositories: "someone/tracker someone/renamed" });
    expect(issue.title).toBe("Edited while left out");
  });
});

describe("where a write lands", () => {
  function byHand(properties: Record<string, unknown>) {
    return marfa.insert(
      undefined,
      { title: "By hand", ...properties },
      "github.issue",
      "person",
    );
  }

  it("is never an issue a row made by hand names, as the end of a relation", async () => {
    const elsewhere = github.addRepository("someone/elsewhere");
    const outside = github.addIssue(elsewhere, { title: "Outside" });
    const child = github.addIssue(repository, { title: "Child" });
    const only = { github_repositories: "someone/tracker" };
    await ok(only);
    const named = byHand({
      github_id: outside.node,
      repository: "someone/tracker",
      number: outside.number,
    });
    marfa.drawEdge(row(child.node).id, named.id, "github.blocked-by");
    marfa.drawEdge(row(child.node).id, named.id, "github.sub-issue-of");
    await ok(only);
    await ok(only);
    expect(child.blocked_by).toEqual([]);
    expect(child.parent).toBeNull();
    expect(written()).toEqual([]);
  });

  it("is never the thread a row made by hand names, for a comment", async () => {
    const target = github.addIssue(repository, { title: "Target" });
    await ok();
    const named = byHand({
      github_id: "I_unknown",
      repository: "someone/tracker",
      number: target.number,
    });
    const said = marfa.insert(
      undefined,
      { body: "Posted where?", from: "me" },
      "github.comment",
      "person",
    );
    marfa.drawEdge(said.id, named.id, "comments-on");
    const output = await ok();
    await ok();
    expect(github.comments).toEqual([]);
    expect(output).toContain(`${said.id} is not sent to the vendor until`);
  });

  it("is the issue the row was agreed for when its number and repository are edited before a trash", async () => {
    const kept = github.addIssue(repository, { title: "Kept" });
    const binned = github.addIssue(repository, { title: "Binned" });
    const elsewhere = github.addRepository("someone/elsewhere");
    const far = github.addIssue(elsewhere, { title: "Far" });
    await ok();
    const id = row(binned.node).id;
    marfa.edit(id, { number: kept.number });
    marfa.trash(id);
    await ok();
    expect(kept.state).toBe("open");
    expect([binned.state, binned.state_reason]).toEqual([
      "closed",
      "not_planned",
    ]);
    const other = row(kept.node).id;
    marfa.edit(other, {
      repository: "someone/elsewhere",
      number: far.number,
    });
    marfa.trash(other);
    await ok();
    expect(far.state).toBe("open");
    expect(kept.state).toBe("closed");
  });

  function quiet(issue: Issue): void {
    Object.assign(issue, {
      state: "closed",
      state_reason: "completed",
      closed_at: github.ago(200),
      updated_at: github.ago(200),
    });
  }

  it("follows a repository renamed on GitHub where another takes its old name", async () => {
    const issue = github.addIssue(repository, { title: "Original" });
    await ok();
    quiet(issue);
    repository.name = "tracker-old";
    const reused = github.addRepository("someone/tracker");
    const decoy = github.addIssue(reused, { title: "Decoy" });
    await ok();
    marfa.edit(row(issue.node).id, { title: "Edited in Marfa" });
    await ok();
    expect(issue.title).toBe("Edited in Marfa");
    expect(decoy.title).toBe("Decoy");
  });

  it("follows an issue transferred to another repository the App reads, and its comments", async () => {
    const other = github.addRepository("someone/other");
    const issue = github.addIssue(repository, { title: "Original" });
    const comment = ours(issue, "Said");
    await ok();
    const moved = github.transfer(issue, other);
    const copy = github.comments.find((one) => one.issue === moved.node);
    marfa.edit(row(issue.node).id, { title: "Edited in Marfa" });
    marfa.edit(row(comment.node).id, { body: "Said, edited" });
    await ok();
    expect(moved.title).toBe("Edited in Marfa");
    expect(copy?.body).toBe("Said, edited");
    expect(issue.title).toBe("Original");
    expect(written()).not.toHaveLength(0);
    expect(
      github.writes().every((one) => !one.path.includes("/someone/tracker/")),
    ).toBe(true);
  });

  it("holds a change waiting, and says so, where GitHub shows the App nothing the row is linked to", async () => {
    const issue = github.addIssue(repository, { title: "Before" });
    await ok();
    repository.hidden = true;
    marfa.edit(row(issue.node).id, { title: "After" });
    const output = await ok();
    expect(output).toContain(
      "someone/tracker is out of the App's reach, so the changes whose targets GitHub shows nowhere wait",
    );
    repository.hidden = false;
    await ok();
    expect(issue.title).toBe("After");
  });
});

describe("a repository taken out of the App while it keeps another", () => {
  const waits = "someone/tracker isn't among the repositories";
  let issue: Issue;
  let comment: ReturnType<typeof ours>;
  let near: Issue;

  beforeEach(async () => {
    const other = github.addRepository("someone/other");
    near = github.addIssue(other, { title: "Near" });
    issue = github.addIssue(repository, { title: "Before", labels: ["old"] });
    comment = ours(issue, "Said");
    await ok();
  });

  const takeOut = () => {
    repository.installation = 2;
  };
  const putBack = () => {
    repository.installation = 1;
  };
  const conditions = () => Object.keys(marfa.problems.get("github") ?? {});

  it("has the edits of what is in it wait under one condition, looking none up to send it, and sent once it's back", async () => {
    const discussion = github.addDiscussion(repository, { title: "Talk" });
    const answer = github.addDiscussionComment(discussion, "Yes", bot);
    const gone = github.addIssue(repository, { title: "Goes" });
    await ok();
    marfa.edit(row(issue.node).id, { title: "Mine", labels: ["mine"] });
    marfa.edit(row(comment.node).id, { body: "Said, edited" });
    marfa.edit(row(discussion.node).id, { title: "Talk, edited" });
    marfa.edit(row(answer.node).id, { body: "Yes, edited" });
    marfa.edit(row(gone.node).id, { title: "Goes, edited" });
    marfa.edit(row(near.node).id, { title: "Near, edited" });
    takeOut();
    expect(await ok()).toContain(`5 changes wait: ${waits}`);
    expect(near.title).toBe("Near, edited");
    const before = github.asked.length;
    await ok();
    expect(conditions()).toEqual([`unreachable-in:${repository.node}`]);
    const asked = JSON.stringify(github.asked.slice(before));
    for (const { node } of [comment, discussion, answer])
      expect(asked).not.toContain(`"${node}"`);
    gone.deleted = true;
    putBack();
    expect(await settled()).toContain(
      `GitHub no longer shows what ${row(gone.node).id} is linked to`,
    );
    expect(issue).toMatchObject({ title: "Mine", labels: ["mine"] });
    expect([comment.body, discussion.title, answer.body]).toEqual([
      "Said, edited",
      "Talk, edited",
      "Yes, edited",
    ]);
    expect(conditions()).toEqual([]);
  });

  it("has a trash wait, then a restore, and each carried once it's back", async () => {
    const ids = [row(issue.node).id, row(comment.node).id];
    for (const id of ids.toReversed()) marfa.trash(id);
    takeOut();
    expect(await ok()).toContain(`2 changes wait: ${waits}`);
    putBack();
    await ok();
    await settled();
    expect([issue.state, comment.deleted]).toEqual(["closed", true]);
    takeOut();
    await ok();
    for (const id of ids) marfa.restore(id);
    expect(await ok()).toContain(`2 changes wait: ${waits}`);
    putBack();
    await ok();
    await settled();
    expect(issue.state).toBe("open");
    expect(unmarked(github.comments.at(-1)?.body ?? "")).toBe("Said");
    expect(ids.map((id) => marfa.byId(id).state)).toEqual(["active", "active"]);
  });

  it("settles an edit that waited as a conflict where GitHub changed the same field meanwhile", async () => {
    marfa.edit(row(issue.node).id, { title: "Mine" });
    takeOut();
    await ok();
    github.edit(issue, { title: "Theirs" });
    putBack();
    await settled();
    expect(issue.title).toBe("Theirs");
    expect(row(issue.node).properties["title"]).toBe("Theirs");
    expect(copies().map((one) => one.properties["title"])).toEqual(["Mine"]);
  });

  const make = (kind: string) => {
    const { id } = marfa.insert(
      undefined,
      { title: "New", ...(kind === "discussion" && { category: "General" }) },
      `github.${kind}`,
    );
    marfa.drawEdge(id, row(repository.node).id, "github.in-repository");
    return id;
  };

  it("has a new issue and a new discussion in it wait as an edit does, run after run", async () => {
    takeOut();
    await ok();
    make("issue");
    make("discussion");
    for (let runs = 0; runs < 2; runs += 1) {
      await ok();
      expect(marfa.problems.get("github")).toEqual({
        [`unreachable-in:${repository.node}`]: expect.stringContaining(
          `2 changes wait: ${waits}`,
        ) as unknown,
      });
    }
  });

  it.each(["issue", "discussion", "comment"])(
    "gives the %s that was posted without an answer before it was taken out to its own row once it's back",
    async (kind) => {
      const id = kind === "comment" ? row(comment.node).id : make(kind);
      if (kind === "comment") {
        marfa.trash(id);
        await ok();
        marfa.restore(id);
      }
      github.loseNextCreate = true;
      github.listLate = true;
      await ok();
      const all = () => [
        ...github.issues,
        ...github.discussions,
        ...github.comments,
      ];
      const posted = all().find((one) => one.body?.includes(markOf(id)));
      const { length } = all();
      takeOut();
      expect(await ok()).toContain("someone/tracker is out of the App's reach");
      expect(await ok()).toContain(`1 change waits: ${waits}`);
      putBack();
      await ok();
      await settled();
      expect(all()).toHaveLength(length);
      expect(posted).toBeDefined();
      expect(marfa.byId(id).properties["github_id"]).toBe(posted?.node);
    },
  );

  it.each(["left out by github_repositories", "in an App installed again"])(
    "is read again after it was %s, though an issue made in it meanwhile waits, which is then posted once",
    async (how) => {
      const isLeftOut = how.startsWith("left out");
      if (!isLeftOut) github.installations = [];
      const away = isLeftOut ? { github_repositories: "someone/other" } : {};
      await ok(away);
      make("issue");
      await ok(away);
      await ok(away);
      if (!isLeftOut) {
        github.installations = [{ id: 7, login: "someone" }];
        for (const one of github.repositories) one.installation = 7;
      }
      github.edit(issue, { title: "Edited on GitHub" });
      await ok();
      await settled();
      expect(row(issue.node).properties["title"]).toBe("Edited on GitHub");
      expect(github.issues.filter(({ title }) => title === "New")).toHaveLength(
        1,
      );
    },
  );

  it("is read again once it's back, though an issue made in it meanwhile waits, which is then posted once", async () => {
    takeOut();
    await ok();
    const made = marfa.insert(undefined, { title: "New" }, "github.issue");
    marfa.drawEdge(made.id, row(repository.node).id, "github.in-repository");
    await ok();
    putBack();
    await ok();
    await settled();
    expect(row(issue.node).state).toBe("active");
    expect(github.issues.filter(({ title }) => title === "New")).toHaveLength(
      1,
    );
  });
});

describe("a delete GitHub answers as not found", () => {
  it("is not taken as done while the comment is still there: the trash waits, and lands once GitHub takes it", async () => {
    const issue = github.addIssue(repository);
    const comment = ours(issue, "Stays");
    await ok();
    github.deletesRefused = true;
    const id = row(comment.node).id;
    marfa.trash(id);
    const output = await ok();
    expect(comment.deleted).toBeUndefined();
    expect(output).toContain(`its trash waits`);
    expect(marfa.agreements.get(id)?.waiting).toBe(true);
    github.deletesRefused = false;
    await settled();
    expect(comment.deleted).toBe(true);
    expect(marfa.agreements.get(id)?.waiting).toBe(false);
  });
});

describe("a target GitHub no longer has", () => {
  it("takes an edit of a deleted issue as not sent, names it, and settles", async () => {
    const issue = github.addIssue(repository, { title: "Before" });
    await ok();
    const id = row(issue.node).id;
    issue.deleted = true;
    marfa.edit(id, { title: "After" });
    const output = await settled();
    expect(output).toContain(`GitHub no longer shows what ${id} is linked to`);
    expect(marfa.agreements.get(id)?.waiting).toBe(false);
  });

  it("takes a restore of a deleted issue as not sent, names it, and settles", async () => {
    const issue = github.addIssue(repository, { title: "Binned" });
    await ok();
    const id = row(issue.node).id;
    marfa.trash(id);
    await ok();
    issue.deleted = true;
    marfa.restore(id);
    const output = await settled();
    expect(output).toContain(`GitHub no longer shows what ${id} is linked to`);
    expect(marfa.agreements.get(id)?.waiting).toBe(false);
  });

  it("takes an edit of a deleted comment as not sent, names it, and settles", async () => {
    const issue = github.addIssue(repository);
    const comment = ours(issue, "Said");
    await ok();
    const id = row(comment.node).id;
    comment.deleted = true;
    marfa.edit(id, { body: "Said, edited" });
    const output = await settled();
    expect(output).toContain(`GitHub no longer shows what ${id} is linked to`);
    expect(marfa.agreements.get(id)?.waiting).toBe(false);
  });
});

describe("telling a target GitHub dropped from one out of reach", () => {
  it("waits for a binned row whose repository text names another repository that reads", async () => {
    const other = github.addRepository("someone/other");
    github.addIssue(other, { title: "Elsewhere" });
    const issue = github.addIssue(repository, { title: "Binned" });
    await ok();
    const id = row(issue.node).id;
    marfa.edit(id, { repository: "someone/other" });
    marfa.trash(id);
    repository.hidden = true;
    const output = await ok();
    expect(output).toContain("waits");
    expect(output).not.toContain("GitHub no longer shows");
    expect(marfa.agreements.get(id)?.waiting).toBe(true);
    repository.hidden = false;
    await ok();
    expect([issue.state, issue.state_reason]).toEqual([
      "closed",
      "not_planned",
    ]);
  });

  it("waits where the repository went out of reach and another took its name", async () => {
    const issue = github.addIssue(repository, { title: "Before" });
    await ok();
    const id = row(issue.node).id;
    repository.name = "tracker-old";
    repository.hidden = true;
    github.addRepository("someone/tracker");
    marfa.edit(id, { title: "After" });
    const output = await ok();
    expect(output).not.toContain("GitHub no longer shows");
    expect(marfa.agreements.get(id)?.waiting).toBe(true);
    repository.hidden = false;
    await ok();
    expect(issue.title).toBe("After");
  });
});

describe("an installation that refuses the App", () => {
  it("does not hold back a write to a repository under another", async () => {
    const lost = github.addRepository("gone/away", { installation: 2 });
    github.installations.unshift({ id: 2, login: "gone" });
    github.addIssue(lost, { title: "Unreachable" });
    const issue = github.addIssue(repository, { title: "Home" });
    await ok();
    const [first] = github.installations;
    if (first !== undefined) first.lost = true;
    const said = marfa.insert(
      undefined,
      { body: "Posted beside a lost installation", from: "me" },
      "github.comment",
      "person",
    );
    marfa.drawEdge(said.id, row(issue.node).id, "comments-on");
    await ok();
    expect(
      github.comments.some((one) =>
        one.body.startsWith("Posted beside a lost installation"),
      ),
    ).toBe(true);
  });
});

describe("a create GitHub made but answered with a server error", () => {
  it("is found at once and linked, made once, and the run goes on", async () => {
    const issue = github.addIssue(repository, { title: "Home" });
    await ok();
    const made = marfa.insert(
      undefined,
      { title: "Made once" },
      "github.issue",
      "person",
    );
    marfa.drawEdge(made.id, row(repository.node).id, "github.in-repository");
    github.loseNextCreate = true;
    await settled();
    const said = marfa.insert(
      undefined,
      { body: "Said once", from: "me" },
      "github.comment",
      "person",
    );
    marfa.drawEdge(said.id, row(issue.node).id, "comments-on");
    github.loseNextCreate = true;
    await settled();
    const issues = github.issues.filter((one) => one.title === "Made once");
    const comments = github.comments.filter(
      (one) => unmarked(one.body) === "Said once",
    );
    expect([issues.length, comments.length]).toEqual([1, 1]);
    expect(marfa.byId(made.id).properties["github_id"]).toBe(issues[0]?.node);
    expect(marfa.byId(said.id).properties["github_id"]).toBe(comments[0]?.node);
  });
});

describe("a change GitHub does not take", () => {
  it("is not taken as agreed when refused: it is not asked again as it stands, and lands whole once the row changes", async () => {
    const archived = github.addRepository("someone/old", { archived: true });
    const stuck = github.addIssue(archived, { title: "Stuck" });
    await ok();
    const id = row(stuck.node).id;
    marfa.edit(id, { title: "Stuck, edited" });
    const output = await ok();
    expect(output).toContain("Repository was archived");
    const before = github.writes().length;
    await ok();
    expect(github.writes().slice(before)).toEqual([]);
    expect(marfa.byId(id).properties["title"]).toBe("Stuck, edited");
    archived.archived = false;
    marfa.edit(id, { body: "Now with a body" });
    await ok();
    expect([stuck.title, stuck.body]).toEqual([
      "Stuck, edited",
      "Now with a body",
    ]);
  });

  it("waits, rather than settling as gone, where the repository turned issues off", async () => {
    const issue = github.addIssue(repository, { title: "Before" });
    await ok();
    const id = row(issue.node).id;
    repository.issuesOff = true;
    marfa.edit(id, { title: "After" });
    const output = await ok();
    expect(output).not.toContain("GitHub no longer shows");
    expect(marfa.agreements.get(id)?.waiting).toBe(true);
    repository.issuesOff = false;
    await ok();
    expect(issue.title).toBe("After");
  });

  it("does not post again under the App a comment whose author in Marfa is not the one GitHub gave", async () => {
    const issue = github.addIssue(repository);
    const comment = github.addComment(issue, "Theirs");
    await ok();
    const id = row(comment.node).id;
    marfa.edit(id, { from: bot });
    marfa.trash(id);
    await ok();
    comment.deleted = true;
    marfa.restore(id);
    marfa.refuseNext(`PATCH /items/${id}`, 409, "version_conflict");
    const output = await ok();
    expect(github.comments.filter((one) => !one.deleted)).toEqual([]);
    expect(output).toContain("waits");
  });
});

describe("a create GitHub may have made, while looking for it fails", () => {
  function place(title: string) {
    const made = marfa.insert(undefined, { title }, "github.issue", "person");
    marfa.drawEdge(made.id, row(repository.node).id, "github.in-repository");
    return made;
  }

  function once(title: string) {
    expect(github.issues.filter((one) => one.title === title)).toHaveLength(1);
    expect(
      marfa.rows.filter(
        (one) =>
          one.type === "github.issue" && one.properties["title"] === title,
      ),
    ).toHaveLength(1);
  }

  it("is neither read in as a new row nor sent again, where the look at once fails", async () => {
    await ok();
    place("Made once, unseen");
    github.loseNextCreate = true;
    github.listingsFailing = 1;
    expect(await ok()).toContain("waits");
    await ok();
    await ok();
    once("Made once, unseen");
  });

  it("is neither read in as a new row nor sent again, where a later run's look fails", async () => {
    await ok();
    place("Made once, later");
    github.loseNextCreate = true;
    github.listLate = true;
    expect(await ok()).toContain("waits");
    github.listingsFailing = 1;
    await ok();
    expect(github.listingsFailing).toBe(0);
    once("Made once, later");
    await ok();
    await ok();
    once("Made once, later");
  });

  it("leaves only its own repository unread, and the rest of the run goes on", async () => {
    const other = github.addRepository("someone/other");
    const elsewhere = github.addIssue(other, { title: "Elsewhere" });
    await ok();
    place("Stuck in a 502");
    github.loseNextCreate = true;
    github.listLate = true;
    github.edit(elsewhere, { title: "Elsewhere, edited on GitHub" });
    expect(await ok()).toContain("waits");
    expect(row(elsewhere.node).properties["title"]).toBe(
      "Elsewhere, edited on GitHub",
    );
    await ok();
    once("Stuck in a 502");
  });
});

describe("a target GitHub shows nowhere beside a repository with issues turned off", () => {
  it("settles as gone where its own repository has issues on, and waits under one condition where it is the one with them off", async () => {
    const off = github.addRepository("someone/quiet");
    const first = github.addIssue(off, { title: "First" });
    const second = github.addIssue(off, { title: "Second" });
    const gone = github.addIssue(repository, { title: "Gone" });
    await ok();
    off.issuesOff = true;
    gone.deleted = true;
    marfa.edit(row(gone.node).id, { title: "Gone, edited" });
    marfa.edit(row(first.node).id, { title: "First, edited" });
    marfa.edit(row(second.node).id, { title: "Second, edited" });
    const output = await ok();
    expect(output).toContain(
      `GitHub no longer shows what ${row(gone.node).id} is linked to`,
    );
    expect(marfa.agreements.get(row(gone.node).id)?.waiting).toBe(false);
    expect(output).toContain("2 changes wait");
    expect(marfa.agreements.get(row(first.node).id)?.waiting).toBe(true);
  });
});

describe("a relation GitHub could not make for a passing fault", () => {
  it("waits rather than being taken back, and lands after", async () => {
    const child = github.addIssue(repository, { title: "Child" });
    const blocker = github.addIssue(repository, { title: "Blocker" });
    await ok();
    marfa.drawEdge(
      row(child.node).id,
      row(blocker.node).id,
      "github.blocked-by",
    );
    github.mutationsFailing = 1;
    expect(await ok()).toContain("waits");
    expect(marfa.targetsOf(row(child.node).id, "github.blocked-by")).toEqual([
      row(blocker.node).id,
    ]);
    await ok();
    expect(child.blocked_by).toEqual([blocker.node]);
  });
});

it("takes no answer in time as a write that waits, and as a create that may have landed", () => {
  const late = new FetchTimedOut("first_byte");
  expect(unreachable(late)).toBe("GitHub did not answer in time");
  expect(mayHaveLanded(late)).toBe(true);
});

describe("the mark a create leaves", () => {
  it("names its row only at the end of a body", () => {
    expect(markedFor(`Text\n\n${markOf("row-1")}`, "row-1")).toBe(true);
    expect(markedFor(`Quoted ${markOf("row-1")} in the middle`, "row-1")).toBe(
      false,
    );
    expect(markedFor(`Text\n\n${markOf("row-2")}`, "row-1")).toBe(false);
  });
});

describe("a comment made or restored in Marfa that waits to be posted", () => {
  const threads = ["issue", "discussion", "discussion comment"] as const;
  type Thread = (typeof threads)[number];
  let near: Issue;
  let issue: Issue;
  let on: Record<Thread, { node: string; deleted?: boolean }>;

  beforeEach(async () => {
    near = github.addIssue(github.addRepository("someone/other"));
    issue = github.addIssue(repository);
    const discussion = github.addDiscussion(repository, { title: "Talk" });
    on = {
      issue,
      discussion,
      "discussion comment": github.addDiscussionComment(discussion, "Theirs"),
    };
    await ok();
  });

  const say = (thread: Thread, body = "Ours"): string => {
    const { id } = marfa.insert(undefined, { body }, "github.comment");
    marfa.drawEdge(id, row(on[thread].node).id, "comments-on");
    return id;
  };
  const onGitHub = (): string[] =>
    [...github.comments, ...github.discussionComments]
      .filter((one) => one.deleted !== true && one.body !== "Theirs")
      .map((one) => unmarked(one.body));
  const inMarfa = (): unknown[] =>
    marfa.rows
      .filter((one) => one.type === "github.comment")
      .filter((one) => one.properties["body"] !== "Theirs")
      .map((one) => [one.id, one.state]);
  const conditions = () => Object.keys(marfa.problems.get("github") ?? {});
  const unanswered = async () => {
    github.loseNextCreate = true;
    github.listLate = true;
    expect(await ok()).toContain("lists nothing it made yet");
  };
  it.each(threads)(
    "waits on the %s while the repository is out of the App, and is posted once it's back",
    async (thread) => {
      repository.installation = 2;
      say(thread, "First");
      await ok();
      say(thread, "Second");
      expect(await ok()).toContain(
        "2 changes wait: someone/tracker isn't among the repositories",
      );
      expect(conditions()).toEqual([`unreachable-in:${repository.node}`]);
      expect(github.writes()).toEqual([]);
      repository.installation = 1;
      await ok();
      await settled();
      expect(onGitHub().toSorted()).toEqual(["First", "Second"]);
      expect(conditions()).toEqual([]);
    },
  );

  it.each([
    ["issue", "sent without an answer"],
    ["discussion", "never sent"],
    ["discussion comment", "never sent"],
    ["discussion comment", "sent without an answer"],
  ] as const)(
    "is posted once on the %s after the App was installed again, %s before, and holds back its own repository alone",
    async (thread, before) => {
      let id = "";
      if (before !== "never sent") {
        id = say(thread);
        await unanswered();
      }
      github.installations = [];
      await ok();
      if (before === "never sent") id = say(thread);
      await ok();
      await ok();
      github.installations = [{ id: 7, login: "someone" }];
      for (const one of github.repositories) one.installation = 7;
      for (const one of [near, issue]) github.edit(one, { title: "Edited" });
      await ok();
      expect(row(near.node).properties["title"]).toBe("Edited");
      expect(conditions()).toContain(`unsettled:${repository.node}`);
      await ok();
      await settled();
      expect(row(issue.node).properties["title"]).toBe("Edited");
      expect(onGitHub()).toEqual(["Ours"]);
      expect(inMarfa()).toEqual([[id, "active"]]);
      expect(conditions()).toEqual([]);
    },
  );

  it.each(threads)(
    "isn't sent, and doesn't wait, where the %s was deleted on GitHub",
    async (thread) => {
      on[thread].deleted = true;
      const id = say(thread);
      expect(await ok()).toContain(
        `GitHub no longer shows what ${id} is linked to`,
      );
      await settled();
      expect(conditions()).toEqual([]);
    },
  );
});
