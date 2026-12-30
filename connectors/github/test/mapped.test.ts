import { execFile, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { resolve } from "node:path";
import { promisify } from "node:util";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { coreTask, ScriptedServer } from "../../../kit/test/scripted-server.js";
import { unmarked } from "../src/entries.js";
import {
  appKey,
  GitHubStub,
  type Issue,
} from "../../../scripts/proof/github-stub.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");
const kinds = [
  "repository",
  "issue",
  "comment",
  "discussion",
  "pull_request",
  "notification",
  "repository_file",
  "directory",
  "release",
];

const text = { type: "string" };
// What Marfa's own types and a plugin's keep of each kind.
const targets: Readonly<Record<string, Record<string, unknown>>> = {
  repository: { id: "owner.project", fields: { name: text, url: text } },
  issue: { id: "common.ticket.task", parent: "common.ticket", fields: {} },
  comment: { id: "owner.message", fields: { body: text, from: text } },
  discussion: {
    id: "owner.page",
    fields: { title: text, body: text, url: text },
  },
  pull_request: { id: "owner.change", fields: { title: text, url: text } },
};

let key: string;
let marfa: ScriptedServer;
let github: GitHubStub;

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
  marfa.kindTypes = {
    ...Object.fromEntries(kinds.map((kind) => [kind, `github.${kind}`])),
    file: "github.file",
    file_image: "github.file.image",
  };
  marfa.store(coreTask);
  marfa.types.set("common.ticket", {
    id: "common.ticket",
    parent: "core.task",
    fields: {},
  });
  github = await new GitHubStub().start();
  github.appPem = key;
});

afterEach(async () => {
  await marfa.stop();
  await github.stop();
});

function map(
  kind: string,
  target = targets[kind],
  fields?: Record<string, unknown>,
): void {
  if (target === undefined) throw new Error(`no target for ${kind}`);
  const id = String(target["id"]);
  marfa.types.set(id, target);
  marfa.mapping.version += 1;
  marfa.mapping.kinds[kind] = {
    enabled: true,
    target_type: id,
    tier: "feed",
    ...(fields !== undefined && { fields }),
  } as (typeof marfa.mapping.kinds)[string];
}

const secret = "github-test-webhook-secret";
const env = () =>
  marfa.processEnv({
    PATH: process.env["PATH"],
    MARFA_API_URL: marfa.url,
    MARFA_API_KEY: marfa.key,
    github_app_id: String(github.appId),
    github_private_key: key,
    github_webhook_secret: secret,
    ...github.settings,
  });

async function ok(): Promise<string> {
  try {
    const { stderr } = await run("node", [built, "--once"], { env: env() });
    return stderr;
  } catch (error) {
    const failed = error as { code: number; stderr: string };
    throw new Error(`the run exited ${String(failed.code)}: ${failed.stderr}`, {
      cause: error,
    });
  }
}

function row(link: string) {
  const found = marfa.rows.find((one) => one.properties["github_id"] === link);
  if (found === undefined) throw new Error(`no row holds ${link}`);
  return found;
}

const archived = (): unknown[] =>
  marfa.rows
    .filter((one) => one.state === "archived")
    .map((one) => one.properties["github_id"])
    .sort();

const dropped = (key: string): boolean => key.startsWith("mapping-connection:");
const conditions = (): string[] =>
  Object.keys(marfa.problems.get("github") ?? {});
const problems = (): string[] => conditions().filter((one) => !dropped(one));

function checkDue(): void {
  const state = marfa.states.get("github")?.["state"] as
    { repositories?: Record<string, Record<string, unknown>> } | undefined;
  for (const repository of Object.values(state?.repositories ?? {}))
    Reflect.deleteProperty(repository, "checked");
}

const repositories = (): Record<string, unknown> =>
  (
    marfa.states.get("github")?.["state"] as
      { repositories?: Record<string, unknown> } | undefined
  )?.repositories ?? {};

// Closed for longer than the connector lists.
function age(issue: Issue): void {
  const then = github.ago(100);
  issue.updated_at = then;
  Object.assign(row(issue.node).properties, {
    github_updated_at: then,
    completed_at: then,
  });
}

const closed = () => ({
  state: "closed" as const,
  state_reason: "completed" as const,
  closed_at: github.ago(5),
  updated_at: github.ago(5),
});

function unmap(kind: string): void {
  Reflect.deleteProperty(marfa.mapping.kinds, kind);
  marfa.mapping.version += 1;
}

describe("a kind mapped onto a type its connections do not take", () => {
  it.each([
    [[]],
    [["repository"]],
    [["issue"]],
    [["comment"]],
    [["discussion"]],
    [["pull_request"]],
    [Object.keys(targets)],
  ])(
    "with %j mapped, reads quietly, sends what a person changes, and archives only what GitHub says is gone",
    async (mapped) => {
      for (const kind of mapped) map(kind);
      const tracker = github.addRepository("someone/tracker");
      const other = github.addRepository("someone/other");
      const stays = github.addIssue(tracker, { title: "Stays" });
      const goes = github.addIssue(tracker, { title: "Goes" });
      const closed = github.addIssue(tracker, {
        title: "Closed",
        state: "closed",
        state_reason: "completed",
        closed_at: github.ago(5),
        updated_at: github.ago(5),
        parent: stays.node,
      });
      const kept = github.addComment(stays, "Kept", "marfa[bot]");
      kept.app = true;
      const gone = github.addComment(stays, "Gone");
      const orphan = github.addComment(goes, "On the one that goes");
      const talk = github.addDiscussion(tracker, { title: "Talk" });
      const said = github.addDiscussionComment(talk, "Said");
      const answered = github.addDiscussionComment(talk, "Yes", "bob", said);
      const over = github.addDiscussion(tracker, { title: "Over" });
      const last = github.addDiscussionComment(over, "Last word");
      const away = github.addIssue(other, { title: "Away" });
      const there = [
        other.node,
        away.node,
        github.addComment(away, "There").node,
        github.addDiscussion(other, { title: "Also away" }).node,
        github.addPullRequest(other, { title: "Unmerged" }).node,
      ];
      for (let runs = 0; runs < 3; runs += 1) {
        await ok();
        checkDue();
      }
      for (const kind of mapped)
        expect(
          marfa.rows.some((one) => one.type === targets[kind]?.["id"]),
          kind,
        ).toBe(true);
      expect(conditions().some(dropped)).toBe(mapped.length > 0);
      expect(archived()).toEqual([]);
      expect(problems()).toEqual([]);
      expect(github.writes()).toEqual([]);

      const edit = (link: string, field: string, value: string): void => {
        const { id, properties } = row(link);
        marfa.edit(id, { ...properties, [field]: value });
      };
      edit(stays.node, "title", "Renamed");
      edit(kept.node, "body", "Reworded");
      edit(talk.node, "title", "Talked");
      await ok();
      expect([stays.title, kept.body, talk.title]).toEqual([
        "Renamed",
        "Reworded",
        "Talked",
      ]);

      for (const one of [goes, closed, gone, orphan, answered, over, last])
        one.deleted = true;
      other.installation = 2;
      checkDue();
      const output = await ok();
      const expected = [
        ...[goes, closed, gone, orphan, answered, over, last].map(
          (one) => one.node,
        ),
        ...there,
      ].sort();
      expect(archived(), output).toEqual(expected);
      checkDue();
      await ok();
      expect(archived()).toEqual(expected);
      expect(problems()).toEqual([]);
    },
    60_000,
  );

  it("keeps the text of the owner's own item that the mapping leaves out before its lost create is found", async () => {
    const note = {
      id: "owner.note",
      fields: { title: text, heading: text, body: text, repository: text },
    };
    const synced = (fields: Record<string, string>): void => {
      map(
        "issue",
        note,
        Object.fromEntries(
          Object.entries(fields).map(([field, from]) => [field, { from }]),
        ),
      );
      Object.assign(marfa.mapping.kinds["issue"] ?? {}, { owner_items: true });
      marfa.saveMapping();
    };
    synced({ title: "title", body: "body", repository: "repository" });
    github.addRepository("someone/tracker");
    await ok();
    const { id } = marfa.insert(
      undefined,
      {
        title: "Made once",
        body: "What I wrote",
        repository: "someone/tracker",
      },
      "owner.note",
      "person",
    );
    github.loseNextCreate = true;
    github.listLate = true;
    expect(await ok()).toContain("waits");
    // A mapping that renames nothing would still show the connector the text.
    synced({ heading: "title", repository: "repository" });
    await ok();
    await ok();
    expect(github.issues).toHaveLength(1);
    expect(github.issues[0]?.title).toBe("Made once");
    expect(unmarked(github.issues[0]?.body ?? "")).toBe("What I wrote");
    expect(marfa.byId(id).properties).toMatchObject({
      heading: "Made once",
      body: "What I wrote",
      github_id: github.issues[0]?.node,
    });
  });

  // An issue's open status has another name there. A discussion's status is no
  // status to Marfa, so its words stand in a field of text as they are.
  describe.each([
    {
      kind: "issue",
      open: "todo",
      closed: "completed",
      status: {
        type: "status",
        status_values: [
          { value: "todo", group: "not_started" },
          { value: "someday", group: "not_started" },
          { value: "completed", group: "completed" },
        ],
      },
    },
    { kind: "discussion", open: "open", closed: "closed", status: text },
  ] as const)(
    "the status of the owner's own item that a lost create made an $kind of",
    ({ kind, open, closed, status }) => {
      const there = () =>
        kind === "issue" ? github.issues : github.discussions;

      async function lost(made?: string): Promise<string> {
        const fields = {
          title: text,
          body: text,
          repository: text,
          url: text,
          category: text,
          status,
        };
        map(
          kind,
          { id: "owner.job", fields },
          Object.fromEntries(
            Object.keys(fields)
              .filter((field) => field !== "category" || kind !== "issue")
              .map((field) => [field, { from: field }]),
          ),
        );
        Object.assign(marfa.mapping.kinds[kind] ?? {}, { owner_items: true });
        marfa.saveMapping();
        github.addRepository("someone/tracker");
        await ok();
        const { id } = marfa.insert(
          undefined,
          {
            title: "Made once",
            body: "What I wrote",
            repository: "someone/tracker",
            category: "General",
            ...(made !== undefined && { status: made }),
          },
          "owner.job",
          "person",
        );
        github.loseNextCreate = true;
        github.listLate = true;
        expect(await ok()).toContain("waits");
        expect(there()).toHaveLength(1);
        return id;
      }

      function edits(fields: { state?: "closed"; title?: string }): void {
        const [issue] = github.issues;
        const [discussion] = github.discussions;
        if (issue !== undefined)
          github.edit(issue, {
            ...fields,
            ...(fields.state !== undefined && { state_reason: "completed" }),
          });
        if (discussion !== undefined) github.editDiscussion(discussion, fields);
      }

      async function ends(id: string, state: string, word: string) {
        const output = [await ok(), await ok()].join("\n");
        const before = github.writes().length;
        await ok();
        expect(github.writes().slice(before)).toEqual([]);
        expect(there()[0]?.state).toBe(state);
        expect(marfa.byId(id).properties["status"]).toBe(word);
        expect(output).not.toContain("the later one");
        expect(problems()).toEqual([]);
      }

      it.each([open, undefined])(
        "is closed here where somebody closed it there, and was made as %s",
        async (made) => {
          const id = await lost(made);
          edits({ state: "closed" });
          const before = github.writes().length;
          await ends(id, "closed", closed);
          expect(github.writes().slice(before)).toEqual([]);
        },
      );

      it.each([open, undefined])(
        "is closed there where the person closed it here, and made it as %s",
        async (made) => {
          const id = await lost(made);
          marfa.edit(id, { status: closed });
          // The one time that GitHub gives the item is then later than the close.
          edits({ title: "Renamed" });
          await ends(id, "closed", closed);
        },
      );

      it("is closed there where it was made closed", async () => {
        await ends(await lost(closed), "closed", closed);
      });

      it("stays open where nobody closed it", async () => {
        const id = await lost(open);
        const before = github.writes().length;
        await ends(id, "open", open);
        expect(github.writes().slice(before)).toEqual([]);
      });

      if (kind !== "issue") return;

      it("keeps the owner's finer word for open, until somebody closes it there", async () => {
        const id = await lost("someday");
        await ends(id, "open", "someday");
        edits({ state: "closed" });
        await ends(id, "closed", closed);
      });

      it("is closed here where it was made at a finer word and somebody closed it since", async () => {
        const id = await lost("someday");
        edits({ state: "closed" });
        await ends(id, "closed", closed);
      });
    },
  );

  it("keeps an issue that is a ticket, and its comments, when it is transferred", async () => {
    map("issue");
    const source = github.addRepository("someone/source");
    const target = github.addRepository("someone/target");
    const moving = github.addIssue(source, { title: "Moving" });
    const comment = github.addComment(moving, "With it", "alice");
    await ok();
    const ids = [row(moving.node).id, row(comment.node).id];
    const moved = github.transfer(moving, target);
    await ok();
    expect(row(moved.node).id).toBe(ids[0]);
    expect(row(moved.node).properties["url"]).toContain("someone/target");
    const copy = github.comments.find((one) => one.issue === moved.node);
    expect(row(copy?.node ?? "").id).toBe(ids[1]);
    expect(archived()).toEqual([]);
  });

  it("leaves another repository's rows alone where a new repository takes its old name", async () => {
    map("repository");
    const old = github.addRepository("someone/app");
    const issue = github.addIssue(old, { title: "Old", ...closed() });
    const comment = github.addComment(issue, "On the old one");
    await ok();
    age(issue);
    old.name = "app-old";
    const taker = github.addRepository("someone/app");
    const mine = github.addIssue(taker, { title: "Mine" });
    await ok();
    taker.private = false;
    checkDue();
    await ok();
    const hidden = (node: string) => row(node).properties["private"];
    expect([issue, comment, mine].map(({ node }) => hidden(node))).toEqual([
      true,
      true,
      false,
    ]);
    taker.installation = 2;
    checkDue();
    await ok();
    expect(archived()).toEqual([mine.node, taker.node].sort());
  });

  it("leaves rows alone that a repository in another installation may hold, and settles them once that one answers", async () => {
    map("repository");
    const old = github.addRepository("someone/app");
    const issue = github.addIssue(old, { title: "Old", ...closed() });
    const comment = github.addComment(issue, "On the old one");
    const talk = github.addDiscussion(old, { title: "Old talk" });
    const said = github.addDiscussionComment(talk, "Said");
    await ok();
    age(issue);
    const away = { id: 2, login: "elsewhere", suspended: true };
    github.installations.push(away);
    old.name = "app-old";
    old.installation = 2;
    const state = marfa.states.get("github")?.["state"] as {
      repositories: Record<string, { installation: number }>;
    };
    Object.assign(state.repositories[old.node] ?? {}, { installation: 2 });
    const taker = github.addRepository("someone/app");
    const mine = github.addIssue(taker, { title: "Mine" });
    const other = github.addRepository("someone/other");
    await ok();
    checkDue();
    await ok();
    expect(archived()).toEqual([]);
    taker.installation = 3;
    expect(await ok()).toContain("GitHub does not place");
    expect(archived()).toEqual([]);
    away.suspended = false;
    await ok();
    expect(archived()).toEqual([mine.node, taker.node].sort());
    for (const { node } of [issue, comment, talk, said, other])
      expect(row(node).state).toBe("active");
  });

  it("archives every row of a renamed repository taken out, and settles, while another installation is uninstalled", async () => {
    const tracker = github.addRepository("someone/tracker");
    const away = github.addRepository("someone/away", { installation: 2 });
    github.installations.push({ id: 2, login: "elsewhere" });
    const issue = github.addIssue(tracker, { title: "Old", ...closed() });
    const kept = github.addComment(issue, "Kept");
    const gone = github.addComment(issue, "Gone");
    const beside = github.addIssue(away, { title: "Beside" });
    await ok();
    age(issue);
    tracker.name = "renamed";
    gone.deleted = true;
    github.installations = github.installations.filter((one) => one.id === 1);
    checkDue();
    await ok();
    expect(archived()).toEqual([gone.node]);
    Object.assign(row(kept.node).properties, { repository: "someone/tracker" });
    tracker.installation = 3;
    checkDue();
    await ok();
    expect(archived()).toEqual(
      [gone.node, kept.node, issue.node, tracker.node].sort(),
    );
    for (let runs = 0; runs < 2; runs += 1) {
      checkDue();
      await ok();
    }
    expect(Object.keys(repositories())).not.toContain(tracker.node);
    expect(row(beside.node).state).toBe("active");
  });

  it("lists the rows it holds once for all the repositories taken out in a run", async () => {
    const listings = async (taken: number): Promise<number> => {
      const repositories = Array.from({ length: taken }, (_, at) =>
        github.addRepository(`someone/r${String(taken)}-${String(at)}`),
      );
      for (const repository of repositories)
        github.addComment(github.addIssue(repository), "Said");
      await ok();
      for (const repository of repositories) repository.installation = 9;
      marfa.requests.length = 0;
      await ok();
      expect(archived()).toHaveLength(taken * 3 + previous);
      previous += taken * 3;
      return marfa.requests.filter(
        (one) =>
          one.method === "GET" &&
          one.path === "/items" &&
          !one.query.has("filter"),
      ).length;
    };
    let previous = 0;
    const one = await listings(1);
    expect(one).toBeGreaterThan(0);
    expect(await listings(4)).toBe(one);
  });

  it("asks GitHub where a closed issue is once its connection is kept again, and archives it only with its own repository", async () => {
    const source = github.addRepository("someone/source");
    const target = github.addRepository("someone/target");
    const moving = github.addIssue(source, { title: "Moves", ...closed() });
    github.addComment(moving, "With it");
    await ok();
    map("repository");
    const moved = github.transfer(moving, target);
    const unconnected = github.addIssue(source, { title: "New", ...closed() });
    await ok();
    expect(row(moved.node).properties["repository"]).toBe("someone/target");
    age(moved);
    age(unconnected);
    unmap("repository");
    await ok();
    source.installation = 2;
    await ok();
    expect(archived()).toEqual([source.node, unconnected.node].sort());
  });

  it("keeps a comment while its issue's row, which names no repository, stays after a transfer", async () => {
    map("issue", undefined, {
      title: { from: "title" },
      status: { from: "status" },
    });
    const source = github.addRepository("someone/source");
    const target = github.addRepository("someone/target");
    const moving = github.addIssue(source, { title: "Moving" });
    const comment = github.addComment(moving, "With it");
    const gone = github.addComment(github.addIssue(source), "Gone");
    await ok();
    github.transfer(moving, target);
    gone.deleted = true;
    checkDue();
    await ok();
    expect(row(moving.node).state).toBe("active");
    expect(row(comment.node).state).toBe("active");
    expect(archived()).toEqual([gone.node]);
  });

  it("finds an issue's repository by name where the kind is turned off", async () => {
    marfa.mapping.kinds["repository"] = { enabled: false };
    marfa.mapping.version += 1;
    const tracker = github.addRepository("someone/tracker");
    const other = github.addRepository("someone/other");
    const goes = github.addIssue(tracker, { title: "Goes" });
    const away = github.addIssue(other, { title: "Away" });
    github.addIssue(tracker, { title: "Stays" });
    await ok();
    goes.deleted = true;
    other.installation = 2;
    await ok();
    expect(archived()).toEqual([goes.node, away.node].sort());
    expect(problems()).toEqual([]);
  });

  it("says an issue has no place where the mapping keeps its repository and not its number", async () => {
    map(
      "issue",
      { id: "owner.job", fields: { title: text, repository: text } },
      { title: { from: "title" }, repository: { from: "repository" } },
    );
    const tracker = github.addRepository("someone/tracker");
    github.addIssue(tracker);
    await ok();
    expect(problems()).toEqual(["unplaced"]);
  });

  it("archives nothing for an issue whose row names no repository, and says so while the mapping stands", async () => {
    map("issue", undefined, {
      title: { from: "title" },
      status: { from: "status" },
    });
    const repository = github.addRepository("someone/tracker");
    const other = github.addRepository("someone/other");
    const goes = github.addIssue(repository, { title: "Goes" });
    const away = github.addIssue(other, { title: "Away" });
    await ok();
    goes.deleted = true;
    other.installation = 2;
    checkDue();
    expect(await ok()).toContain(
      "its rows archived, bar any of its issues that your mapping keeps no repository for",
    );
    expect(archived()).toEqual([other.node]);
    expect(row(away.node).state).toBe("active");
    expect(marfa.problems.get("github")?.["unplaced"]).toContain(
      "where issues are on GitHub",
    );
    map("issue");
    await ok();
    expect(problems()).toEqual([]);
  });

  it("makes an issue on GitHub in the repository its row names where the mapping drops the connection, and says why where it names none", async () => {
    map("repository");
    github.addRepository("someone/tracker");
    await ok();
    const make = (properties: Record<string, unknown>) =>
      marfa.insert(undefined, properties, "github.issue");
    make({ title: "Named", repository: "Someone/Tracker" });
    const unnamed = make({ title: "Unnamed" });
    await ok();
    expect(github.issues.map((one) => one.title)).toEqual(["Named"]);
    expect(
      marfa.problems.get("github")?.[`issue-unplaced:${unnamed.id}`],
    ).toContain("your mapping keeps no connection to one");
  });

  it("lets go of an edit to an issue whose repository was taken out, and names it, where the mapping drops the connection", async () => {
    map("issue");
    github.addIssue(github.addRepository("someone/other"));
    const tracker = github.addRepository("someone/tracker");
    const issue = github.addIssue(tracker, { title: "Before" });
    await ok();
    const { id } = row(issue.node);
    marfa.edit(id, { title: "Mine" });
    tracker.installation = 2;
    await ok();
    expect(problems()).toEqual([`target-gone:${id}`]);
  });

  it("archives an issue and a comment as soon as GitHub's delivery says they are deleted, and keeps the rest", async () => {
    for (const kind of Object.keys(targets)) map(kind);
    const repository = github.addRepository("someone/tracker");
    const stays = github.addIssue(repository);
    const goes = github.addIssue(repository);
    const comment = github.addComment(stays, "Deleted soon");
    const beside = github.addComment(stays, "Stays");
    const child = spawn(
      "node",
      [built, "--every", "1h", "--look-every", "1s"],
      { env: env(), stdio: "ignore" },
    );
    const exited = new Promise((done) => child.once("exit", done));
    const deliver = (event: string, payload: Record<string, unknown>) => {
      const body = JSON.stringify(payload);
      const digest = createHmac("sha256", secret).update(body).digest("hex");
      marfa.deliver(body, [
        ["Content-Type", "application/json"],
        ["X-GitHub-Event", event],
        ["X-GitHub-Delivery", crypto.randomUUID()],
        ["X-Hub-Signature-256", `sha256=${digest}`],
      ]);
    };
    try {
      await vi.waitFor(() => {
        expect(marfa.runs[0]?.outcome).toBe("succeeded");
      }, 20_000);
      goes.deleted = true;
      comment.deleted = true;
      deliver("issues", { action: "deleted", issue: { node_id: goes.node } });
      deliver("issue_comment", {
        action: "deleted",
        comment: { node_id: comment.node },
        issue: { node_id: stays.node },
      });
      await vi.waitFor(() => {
        expect(archived()).toEqual([comment.node, goes.node].sort());
      }, 20_000);
      expect(row(beside.node).state).toBe("active");
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
  }, 60_000);

  it.each([
    ["settles where its row's address names a repository with issues on", true],
    ["waits where its row names no repository and one has issues off", false],
  ])("an edit to an issue GitHub shows nowhere %s", async (_, addressed) => {
    map(
      "issue",
      undefined,
      addressed
        ? undefined
        : { title: { from: "title" }, status: { from: "status" } },
    );
    const off = github.addRepository("someone/quiet");
    const first = github.addIssue(off, { title: "First" });
    const gone = github.addIssue(github.addRepository("someone/tracker"), {
      title: "Gone",
    });
    await ok();
    off.issuesOff = true;
    gone.deleted = true;
    for (const { node } of [first, gone]) {
      const { id, properties } = row(node);
      marfa.edit(id, { ...properties, title: "Edited" });
    }
    await ok();
    const waits = (node: string) => marfa.agreements.get(row(node).id)?.waiting;
    expect([waits(first.node), waits(gone.node)]).toEqual([true, !addressed]);
  });
});
