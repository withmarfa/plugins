import {
  createHash,
  createPublicKey,
  createVerify,
  generateKeyPairSync,
} from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { NotificationsStub } from "./github-notifications-stub.js";
import { createResettingServer } from "./resetting-server.js";

export function appKey(): string {
  return generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey;
}

export interface Installation {
  id: number;
  login: string;
  suspended?: boolean;
  lost?: boolean;
  discussionsLost?: boolean;
}

export interface Repository {
  id: number;
  node: string;
  owner: string;
  name: string;
  installation: number;
  description: string | null;
  private: boolean;
  archived: boolean;
  updated_at: string;
  hidden?: boolean;
  issuesOff?: boolean;
  discussionsOff?: boolean;
  categories?: string[];
  branch?: string;
  files?: Map<string, string | Buffer>;
  treeTruncated?: boolean;
  contentsRefused?: number;
}

export function blobSha(content: string | Buffer): string {
  const bytes = typeof content === "string" ? Buffer.from(content) : content;
  return createHash("sha1")
    .update(`blob ${String(bytes.length)}\0`)
    .update(bytes)
    .digest("hex");
}

export interface Issue {
  id: number;
  node: string;
  number: number;
  repository: string;
  title: string;
  body: string | null;
  bodyHTML?: string;
  state: "open" | "closed";
  state_reason: string | null;
  labels: string[];
  assignees: string[];
  user: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  parent: string | null;
  blocked_by: string[];
  relates_to?: string[];
  duplicate_of?: string | null;
  closed_by?: string | null;
  // Each close and reopening, and who did it, where GitHub still says.
  history?: { event: "closed" | "reopened"; actor: string | null }[];
  pull?: boolean;
  deleted?: boolean;
  // On the issue a transfer left behind: the node of the issue it became, which the old node does not resolve to.
  movedTo?: string;
  // On the issue a transfer made: the repository it came from; while `late`, its timeline lacks the TransferredEvent.
  transferred?: { from: string; at: string; late?: boolean };
  app?: boolean;
  unlisted?: number;
  events?: IssueEvent[];
}

export interface IssueEvent {
  event: "labeled" | "unlabeled" | "assigned" | "unassigned";
  name: string;
  actor: string;
  created_at: string;
}

export interface Check {
  id: string;
  kind: "check_run" | "status";
  name: string;
  status: string;
  conclusion?: string;
  url?: string;
  started_at?: string;
  completed_at?: string;
}

export interface PullRequest extends Issue {
  pr_state: "open" | "closed" | "merged";
  draft: boolean;
  merged_at: string | null;
  base_branch: string;
  head_branch: string;
  head_sha: string;
  closing_issues: string[];
  checks: {
    state: string;
    check_runs: Record<string, number>;
    statuses: Record<string, number>;
  } | null;
  check_list?: Check[];
  no_commit?: boolean;
}

export interface Comment {
  id: number;
  node: string;
  issue: string;
  body: string;
  bodyHTML?: string;
  user: string;
  created_at: string;
  updated_at: string;
  deleted?: boolean;
  app?: boolean;
  unlisted?: number;
}

export interface Discussion {
  id: number;
  node: string;
  number: number;
  repository: string;
  title: string;
  body: string;
  category: string;
  user: string;
  state: "open" | "closed";
  state_reason: string | null;
  answered: boolean;
  locked: boolean;
  created_at: string;
  updated_at: string;
  deleted?: boolean;
  app?: boolean;
  unlisted?: number;
}

export interface DiscussionComment {
  id: number;
  node: string;
  discussion: string;
  parent: string | null;
  body: string;
  user: string;
  created_at: string;
  updated_at: string;
  deleted?: boolean;
  blanked?: boolean;
  app?: boolean;
  unlisted?: number;
}

type Access = "read" | "write";

interface Grant {
  installation: number;
  repositories: Set<string> | undefined;
  permissions: Record<string, Access>;
}

const defaultCategories = ["General", "Ideas", "Q&A"];

export interface Release {
  id: number;
  node: string;
  repository: string;
  tag: string;
  name: string | null;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  author: string | null;
  created_at: string;
  published_at: string | null;
  updated_at: string | null;
  deleted?: boolean;
  // Left out of the listing while GitHub still answers it by its ID, as a release a deletion during paging shifts onto a page already read.
  hiddenFromListing?: boolean;
}

export type Resource = "core" | "graphql";

export interface Budget {
  limit: number;
  remaining: number;
  reset: number;
}

export interface Asked {
  method: string;
  path: string;
  query: string;
  body?: unknown;
  status: number;
  version: string | undefined;
  remaining?: number;
  limited?: boolean;
  by?: "personal" | "classic";
}

const noApp = "Integration not found";

// A second at every write, so `updated_at` orders them.
export class GitHubStub {
  url = "";
  get settings(): Record<string, string | number> {
    return { github_api_url: this.url, github_request_spacing_ms: 0 };
  }
  personalToken: string | undefined;
  personalRepositories: ReadonlySet<string> | undefined;
  personalDenied = new Map<string, string>();
  stars = new Map<string, string>();
  starsFailAt: { page: number; status: number } | undefined;
  personalRefused = new Map<string, number>();
  relationsRefused = false;
  historyRefused = false;
  relatedPageSize = 100;
  installations: Installation[] = [{ id: 1, login: "someone" }];
  repositories: Repository[] = [];
  issues: Issue[] = [];
  pulls: PullRequest[] = [];
  pullPageSize = 100;
  closingPageSize = 100;
  checkPageSize = 100;
  missingPullRepository = false;
  comments: Comment[] = [];
  releases: Release[] = [];
  // GitHub lists drafts only to a token with push access, which an App holding Contents: read lacks.
  draftsListed = false;
  // Answers a release asked for by its ID with this status instead.
  releaseAnswers = new Map<number, number>();
  // Runs once a page of a release listing has been answered, to publish a release between two pages of one read.
  afterReleasesPage: ((page: number) => void) | undefined;
  // What the `Date` header of every answer holds: the stub's time, none, or a value no one can parse.
  dateHeader: "time" | "missing" | "unparsable" = "time";
  // Answers a repository's releases, listed or asked by ID, with this status: by full name.
  releasesRefused = new Map<string, number>();
  discussions: Discussion[] = [];
  discussionComments: DiscussionComment[] = [];
  discussionPageSize = 50;
  personalNoDiscussions = false;
  // Refuses the personal token each pull request's check rollup with this GraphQL error type (GitHub answers FORBIDDEN to a token with no Checks permission); the rest of the answer stands, with each rollup null and one error at its path.
  personalChecksError: string | undefined;
  checksRefused = new Set<number>();
  pullsForbidden = new Set<string>();
  pullRepositoriesForbidden = new Set<string>();
  personalNoContents = false;
  discussionsForbidden = false;
  discussionsOffStillShown = false;
  asked: Asked[] = [];
  manifestCode: string | undefined = "manifest-code";
  appPem = "";
  appWebhookSecret: string | null = "stub-webhook-secret-from-github";
  echoCredentials = false;
  readFailure: string | undefined;
  // Runs as each request arrives, before it is counted or answered, so a test can change the world at a chosen request.
  onAsked: ((asked: Asked) => void) | undefined;
  appId = 12345;
  appClientId = "Iv1.test";
  appSlug = "marfa";
  loseNextCreate = false;
  // The next delete of a discussion comment lands, and is answered as failed.
  loseNextDelete = false;
  // Each close lands, and is answered as failed.
  losesCloses = false;
  failsCloses = false;
  // Each edit of a title, text or state lands, and is answered as limited.
  losesEdits = false;
  // With `loseNextCreate`, what the create made is missing from the next listing, as one GitHub has not indexed yet.
  listLate = false;
  writesLimited:
    { left: number; status: 403 | 429; title?: string } | undefined;
  mutationsLimited = 0;
  mutationsFailing = 0;
  // Each relation change lands, and is answered as failed.
  losesRelations = 0;
  queriesFailing = 0;
  listingsFailing = 0;
  // By path, the status every read of it is answered with.
  readsFailing = new Map<string, number>();
  pullListsRefused = new Set<string>();
  deletesRefused = false;
  hook: Record<string, unknown> | undefined;
  readonly notifications = new NotificationsStub();
  appPermissions: Record<string, Access> = {
    issues: "write",
    pull_requests: "read",
    checks: "read",
    statuses: "read",
    metadata: "read",
    discussions: "write",
    contents: "read",
  };
  clockAhead = 0;
  revokeAfter: number | undefined;
  // Assignees GitHub ignores, since they may not be assigned.
  unassignable = new Set(["nobody-here"]);
  private names = new Map<string, string>();
  private grants = new Map<string, Grant>();
  private budgets = new Map<string, Budget>();
  private server: Server | undefined;
  private clock = Math.floor(Date.now() / 1000) * 1000;
  private behind = 0;
  private ids = 1000;
  private tokens = 0;
  private unsettled: { from: Issue; to: Issue; comments: Comment[] }[] = [];

  async start(): Promise<this> {
    const server = createResettingServer((req, res) => {
      void this.handle(req, res);
    });
    this.server = server;
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    return this;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((done) => {
      server.close(() => {
        done();
      });
    });
  }

  now(): string {
    this.clock = Math.max(this.clock + 1000, this.wall());
    return new Date(this.clock).toISOString().replace(/\.\d{3}Z$/, "Z");
  }

  runBehind(milliseconds: number): void {
    this.behind = milliseconds;
    this.clock = this.wall();
  }

  private current(): number {
    this.clock = Math.max(this.clock, this.wall());
    return this.clock;
  }

  private wall(): number {
    return Math.floor((Date.now() - this.behind) / 1000) * 1000;
  }

  ago(days: number): string {
    return new Date(this.current() - days * 86_400_000)
      .toISOString()
      .replace(/\.\d{3}Z$/, "Z");
  }

  budget(resource: Resource, installation = 1): Budget {
    const key = `${String(installation)} ${resource}`;
    let held = this.budgets.get(key);
    if (held === undefined) {
      held = { limit: 5000, remaining: 5000, reset: this.windowEnd() };
      this.budgets.set(key, held);
    }
    return held;
  }

  exhaust(resource: Resource, installation = 1): void {
    this.budget(resource, installation).remaining = 0;
  }

  refill(resource: Resource, installation = 1): void {
    const held = this.budget(resource, installation);
    held.remaining = held.limit;
    held.reset = this.windowEnd();
  }

  private windowEnd(): number {
    return Math.floor(Date.now() / 1000) + 3600;
  }

  addRepository(name: string, fields: Partial<Repository> = {}): Repository {
    const id = this.ids++;
    const [owner = "someone", repo = name] = name.includes("/")
      ? name.split("/")
      : ["someone", name];
    const made: Repository = {
      id,
      node: `R_${String(id)}`,
      owner,
      name: repo,
      installation: 1,
      description: null,
      private: true,
      archived: false,
      updated_at: this.now(),
      ...fields,
    };
    this.repositories.push(made);
    return made;
  }

  star(repository: Repository, at = this.now()): void {
    this.stars.set(repository.node, at);
  }

  unstar(repository: Repository): void {
    this.stars.delete(repository.node);
  }

  addIssue(repository: Repository, fields: Partial<Issue> = {}): Issue {
    const id = this.ids++;
    const at = this.now();
    const number =
      Math.max(
        0,
        ...this.issues
          .filter((one) => one.repository === repository.node)
          .map((one) => one.number),
      ) + 1;
    const made: Issue = {
      id,
      node: `I_${String(id)}`,
      number,
      repository: repository.node,
      title: `Issue ${String(number)}`,
      body: null,
      state: "open",
      state_reason: null,
      user: "someone",
      created_at: at,
      updated_at: at,
      closed_at: null,
      parent: null,
      blocked_by: [],
      ...fields,
      labels: [],
      assignees: [],
    };
    this.hold(made, fields, made.user);
    this.issues.push(made);
    return made;
  }

  // Takes the labels and assignees named, whatever their case, and records an event for each that comes or goes, as GitHub does for a create too.
  private hold(
    issue: Issue,
    fields: Partial<Pick<Issue, "labels" | "assignees">>,
    actor: string,
  ): boolean {
    const before = issue.events?.length ?? 0;
    const events = (issue.events ??= []);
    for (const [field, scope, comes, goes] of [
      ["labels", issue.repository, "labeled", "unlabeled"],
      ["assignees", "", "assigned", "unassigned"],
    ] as const) {
      const wanted = fields[field];
      if (wanted === undefined) continue;
      const named = new Set(
        wanted.map((name) => {
          const key = `${scope} ${name.toLowerCase()}`;
          const first = this.names.get(key) ?? name;
          this.names.set(key, first);
          return first;
        }),
      );
      const at = { actor, created_at: new Date(this.current()).toISOString() };
      for (const name of issue[field])
        if (!named.has(name)) events.push({ event: goes, name, ...at });
      for (const name of named)
        if (!issue[field].includes(name))
          events.push({ event: comes, name, ...at });
      issue[field] = [...named];
    }
    return events.length > before;
  }

  addPullRequest(
    repository: Repository,
    fields: Partial<PullRequest> = {},
  ): PullRequest {
    const issue = this.addIssue(repository, { pull: true });
    const pr = Object.assign(
      issue,
      {
        node: `PR_${String(issue.id)}`,
        pr_state: "open" as const,
        draft: false,
        merged_at: null,
        base_branch: "main",
        head_branch: "change",
        head_sha: "abc123",
        closing_issues: [],
        checks: null,
      },
      fields,
    ) as PullRequest;
    pr.state = pr.pr_state === "open" ? "open" : "closed";
    this.pulls.push(pr);
    return pr;
  }

  addRelease(repository: Repository, fields: Partial<Release> = {}): Release {
    const id = this.ids++;
    const at = this.now();
    const draft = fields.draft ?? false;
    const made: Release = {
      id,
      node: `RE_${String(id)}`,
      repository: repository.node,
      tag: `v${String(id)}`,
      name: `Release ${String(id)}`,
      body: "Notes",
      draft,
      prerelease: false,
      author: "someone",
      created_at: at,
      published_at: draft ? null : at,
      updated_at: at,
      ...fields,
    };
    this.releases.push(made);
    return made;
  }

  editRelease(release: Release, fields: Partial<Release>): void {
    Object.assign(release, fields, { updated_at: this.now() });
  }

  addComment(issue: Issue, body: string, user = "someone"): Comment {
    const id = this.ids++;
    const at = this.now();
    const made: Comment = {
      id,
      node: `IC_${String(id)}`,
      issue: issue.node,
      body,
      user,
      created_at: at,
      updated_at: at,
    };
    this.comments.push(made);
    issue.updated_at = at;
    return made;
  }

  edit(
    issue: Issue,
    { labels, assignees, ...fields }: Partial<Issue>,
    actor = "someone",
  ): void {
    const { state = issue.state, state_reason = issue.state_reason } = fields;
    const isAgain = state === "closed" && issue.state === "closed";
    if (
      state !== issue.state ||
      (isAgain && state_reason !== issue.state_reason)
    )
      issue.history = [
        ...(issue.history ?? []),
        { event: state === "closed" ? "closed" : "reopened", actor },
      ];
    Object.assign(issue, fields, {
      updated_at: this.now(),
      // GitHub takes another reason for another close, and keeps the time of the first (microsoft/vscode#324573).
      ...(isAgain && { closed_at: issue.closed_at }),
    });
    this.hold(
      issue,
      { ...(labels && { labels }), ...(assignees && { assignees }) },
      actor,
    );
  }

  editComment(comment: Comment, body: string): void {
    comment.body = body;
    comment.updated_at = this.now();
  }

  addDiscussion(
    repository: Repository,
    fields: Partial<Discussion> = {},
  ): Discussion {
    const id = this.ids++;
    const at = this.now();
    const number =
      Math.max(
        0,
        ...this.discussions
          .filter((one) => one.repository === repository.node)
          .map((one) => one.number),
      ) + 1;
    const made: Discussion = {
      id,
      node: `D_${String(id)}`,
      number,
      repository: repository.node,
      title: `Discussion ${String(number)}`,
      body: "",
      category: (repository.categories ?? defaultCategories)[0] ?? "General",
      user: "someone",
      state: "open",
      state_reason: null,
      answered: false,
      locked: false,
      created_at: at,
      updated_at: at,
      ...fields,
    };
    this.discussions.push(made);
    return made;
  }

  // A new comment does not move its discussion time here: the connector must not depend on it.
  addDiscussionComment(
    discussion: Discussion,
    body: string,
    user = "someone",
    parent: DiscussionComment | null = null,
  ): DiscussionComment {
    const id = this.ids++;
    const at = this.now();
    const made: DiscussionComment = {
      id,
      node: `DC_${String(id)}`,
      discussion: discussion.node,
      parent: parent?.node ?? null,
      body,
      user,
      created_at: at,
      updated_at: at,
    };
    this.discussionComments.push(made);
    return made;
  }

  editDiscussionComment(comment: DiscussionComment, body: string): void {
    comment.body = body;
    comment.updated_at = this.now();
  }

  editDiscussion(discussion: Discussion, fields: Partial<Discussion>): void {
    Object.assign(discussion, fields, { updated_at: this.now() });
  }

  removeDiscussionComment(comment: DiscussionComment): void {
    const answered = this.discussionComments.some(
      (one) => one.parent === comment.node && one.deleted !== true,
    );
    if (answered) {
      comment.blanked = true;
      comment.body = "";
    } else {
      comment.deleted = true;
    }
  }

  discussion(node: string): Discussion | undefined {
    return this.discussions.find((one) => one.node === node);
  }

  repositoryOf(issue: Issue): Repository {
    const found = this.repositories.find(
      (one) => one.node === issue.repository,
    );
    if (found === undefined)
      throw new Error(`no repository ${issue.repository}`);
    return found;
  }

  issue(node: string): Issue | undefined {
    return this.issues.find(
      (one) => one.node === node && one.movedTo === undefined,
    );
  }

  // A transfer makes a new issue (new id, node and number; old created_at, author, text and comment copies) and the old node stops resolving: its comments answer 404 and its address 301.
  // Seen on 2026-12-04 in three live transfers: the new issue answers at once, its comment copies a moment later (new ids and nodes, old created_at and updated_at), and 3 to 15 seconds on the `TransferredEvent`, as the old issue turns from 200 to 301 and its comments from 200 to 404.
  // Not seen, so modeled as guards: a lag past the connector's window, the event before the 301, and the copies' author (one account made every item).
  // `lagging` hides the TransferredEvent until `settleTransfers`; `late` also keeps the old issue as it was and copies the comments only at `settleTransfers`; `late` with `showing` shows the event while the old issue still answers 200.
  transfer(
    issue: Issue,
    target: Repository,
    options: { late?: boolean; lagging?: boolean; showing?: boolean } = {},
  ): Issue {
    const id = this.ids++;
    const at = this.now();
    const hidden =
      (options.late === true || options.lagging === true) &&
      options.showing !== true;
    const number =
      Math.max(
        0,
        ...this.issues
          .filter((one) => one.repository === target.node)
          .map((one) => one.number),
      ) + 1;
    const made: Issue = {
      ...issue,
      id,
      node: `I_${String(id)}`,
      number,
      repository: target.node,
      updated_at: at,
      events: [...(issue.events ?? [])],
      transferred: {
        from: issue.repository,
        at,
        ...(hidden && { late: true }),
      },
    };
    delete made.movedTo;
    this.issues.push(made);
    const copied = this.comments.filter(
      (one) => one.issue === issue.node && one.deleted !== true,
    );
    if (options.late !== true) this.copy(copied, made);
    for (const other of this.issues) {
      if (other.parent === issue.node) other.parent = made.node;
      other.blocked_by = other.blocked_by.map((one) =>
        one === issue.node ? made.node : one,
      );
      if (other.relates_to !== undefined) {
        other.relates_to = other.relates_to.map((one) =>
          one === issue.node ? made.node : one,
        );
      }
      if (other.duplicate_of === issue.node) other.duplicate_of = made.node;
    }
    if (options.late === true) {
      this.unsettled.push({ from: issue, to: made, comments: copied });
    } else {
      this.leave(issue, made, copied);
    }
    return made;
  }

  private copy(comments: Comment[], to: Issue): void {
    for (const comment of comments) {
      const id = this.ids++;
      this.comments.push({
        ...comment,
        id,
        node: `IC_${String(id)}`,
        issue: to.node,
      });
    }
  }

  private leave(from: Issue, to: Issue, comments: Comment[]): void {
    from.movedTo = to.node;
    for (const comment of comments) comment.deleted = true;
  }

  settleTransfers(): void {
    for (const one of this.unsettled.splice(0)) {
      this.copy(one.comments, one.to);
      this.leave(one.from, one.to, one.comments);
    }
    for (const one of this.issues) {
      if (one.transferred !== undefined) delete one.transferred.late;
    }
  }

  // Deliveries for a transfer: `issues.opened` in the target, then `issues.transferred` in the source. The installation gets only the first where the source lies outside it, and only the second where the target does.
  transferDeliveries(
    from: Issue,
    to: Issue,
  ): {
    opened: Record<string, unknown>;
    transferred: Record<string, unknown>;
  } {
    const source = this.repositoryOf(from);
    const target = this.repositoryOf(to);
    const ref = (one: Issue): Record<string, unknown> => ({
      node_id: one.node,
      number: one.number,
    });
    const repo = (one: Repository): Record<string, unknown> => ({
      node_id: one.node,
      full_name: `${one.owner}/${one.name}`,
    });
    return {
      opened: { action: "opened", issue: ref(to), repository: repo(target) },
      transferred: {
        action: "transferred",
        issue: ref(from),
        changes: {
          new_issue: ref(to),
          new_repository: repo(target),
        },
        repository: repo(source),
      },
    };
  }

  private listed(one: { unlisted?: number }): boolean {
    if ((one.unlisted ?? 0) <= 0) return true;
    one.unlisted = (one.unlisted ?? 0) - 1;
    return false;
  }

  writes(): Asked[] {
    return this.asked.filter(
      (one) =>
        one.method !== "GET" &&
        !one.path.endsWith("/access_tokens") &&
        !(one.path === "/graphql" && !isMutation(one.body)),
    );
  }

  private address(repository: Repository): string {
    return `https://github.com/${repository.owner}/${repository.name}`;
  }

  private restIssue(issue: Issue): Record<string, unknown> {
    const repository = this.repositoryOf(issue);
    const blocking = this.issues.filter(
      (one) => !one.deleted && one.blocked_by.includes(issue.node),
    ).length;
    return {
      id: issue.id,
      node_id: issue.node,
      number: issue.number,
      title: issue.title,
      body: issue.body,
      state: issue.state,
      state_reason: issue.state_reason,
      html_url: `${this.address(repository)}/issues/${String(issue.number)}`,
      closed_at: issue.closed_at,
      created_at: issue.created_at,
      updated_at: issue.updated_at,
      user: { login: issue.user },
      labels: issue.labels.map((name) => ({ name })),
      assignees: issue.assignees.map((login) => ({ login })),
      comments: this.comments.filter(
        (one) => one.issue === issue.node && !one.deleted,
      ).length,
      ...(issue.pull === true && { pull_request: {} }),
      performed_via_github_app: issue.app === true ? { id: this.appId } : null,
      issue_dependencies_summary: {
        blocked_by: issue.blocked_by.length,
        total_blocked_by: issue.blocked_by.length,
        blocking,
        total_blocking: blocking,
      },
      sub_issues_summary: {
        total: this.issues.filter((one) => one.parent === issue.node).length,
      },
    };
  }

  private restComment(comment: Comment): Record<string, unknown> {
    const issue = this.issue(comment.issue);
    const repository =
      issue === undefined ? undefined : this.repositoryOf(issue);
    const base =
      repository === undefined
        ? ""
        : `/repos/${repository.owner}/${repository.name}`;
    return {
      id: comment.id,
      node_id: comment.node,
      body: comment.body,
      html_url: `${repository === undefined ? "" : this.address(repository)}/issues/${String(issue?.number ?? 0)}#issuecomment-${String(comment.id)}`,
      issue_url: `${this.url}${base}/issues/${String(issue?.number ?? 0)}`,
      created_at: comment.created_at,
      updated_at: comment.updated_at,
      user: { login: comment.user },
      performed_via_github_app:
        comment.app === true ? { id: this.appId } : null,
    };
  }

  private restRepository(repository: Repository): Record<string, unknown> {
    return {
      id: repository.id,
      node_id: repository.node,
      full_name: `${repository.owner}/${repository.name}`,
      html_url: this.address(repository),
      description: repository.description,
      private: repository.private,
      archived: repository.archived,
      has_issues: repository.issuesOff !== true,
      updated_at: repository.updated_at,
      default_branch: repository.branch ?? "main",
    };
  }

  private installationOf(req: IncomingMessage): Installation | undefined {
    const grant = this.grantOf(req);
    return this.installations.find(
      (one) => one.id === grant?.installation && one.lost !== true,
    );
  }

  private grantOf(req: IncomingMessage): Grant | undefined {
    const token = /^(?:token|bearer) (\S+)$/i.exec(
      req.headers.authorization ?? "",
    )?.[1];
    return token === undefined ? undefined : this.grants.get(token);
  }

  private reaches(req: IncomingMessage, repository: Repository): boolean {
    if (this.isPersonal(req))
      return (
        this.personalRepositories === undefined ||
        this.personalRepositories.has(repository.node)
      );
    const grant = this.grantOf(req);
    return (
      repository.installation === this.installationOf(req)?.id &&
      (grant?.repositories === undefined ||
        grant.repositories.has(repository.node))
    );
  }

  private allows(
    req: IncomingMessage,
    wanted: Access,
    scope: "issues" | "discussions" | "contents" = "issues",
  ): boolean {
    if (this.isPersonal(req))
      return (
        wanted === "read" &&
        (scope === "issues" ||
          (scope === "discussions" && !this.personalNoDiscussions) ||
          (scope === "contents" && !this.personalNoContents))
      );
    if (scope === "discussions" && this.discussionsForbidden) return false;
    const held = this.grantOf(req)?.permissions[scope];
    return held === "write" || held === wanted;
  }

  private isClassic(req: IncomingMessage): boolean {
    return (
      this.notifications.token !== undefined &&
      req.headers.authorization === `Bearer ${this.notifications.token}`
    );
  }

  private classicSees(repository: Repository): boolean {
    return !repository.private || this.notifications.scopes.includes("repo");
  }

  private isPersonal(req: IncomingMessage): boolean {
    return (
      this.personalToken !== undefined &&
      req.headers.authorization === `Bearer ${this.personalToken}`
    );
  }

  private jwtRefusal(req: IncomingMessage): string | undefined {
    const undecodable = "A JSON web token could not be decoded";
    const jwt = /^bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const [head, body, signature, ...rest] = (jwt ?? "").split(".");
    if (
      head === undefined ||
      body === undefined ||
      signature === undefined ||
      rest.length > 0
    ) {
      return undecodable;
    }
    let header: { alg?: unknown };
    let claims: { iss?: string | number; iat?: unknown; exp?: unknown };
    try {
      header = JSON.parse(
        Buffer.from(head, "base64url").toString("utf8"),
      ) as typeof header;
      claims = JSON.parse(
        Buffer.from(body, "base64url").toString("utf8"),
      ) as typeof claims;
      const signed = createVerify("RSA-SHA256")
        .update(`${head}.${body}`)
        .verify(createPublicKey(this.appPem), signature, "base64url");
      if (header.alg !== "RS256" || !signed) return undecodable;
    } catch {
      return undecodable;
    }
    if (claims.iss === undefined) return "Bad credentials";
    if (![String(this.appId), this.appClientId].includes(String(claims.iss))) {
      return noApp;
    }
    const now = Math.floor(Date.now() / 1000) + this.clockAhead;
    const exp = typeof claims.exp === "number" ? claims.exp : 0;
    const iat = typeof claims.iat === "number" ? claims.iat : 0;
    if (exp <= now) {
      return "'Expiration time' claim ('exp') must be a numeric value representing the future time at which the assertion expires";
    }
    if (iat > now + 60) {
      return "'Issued at' claim ('iat') must be an Integer representing the time that the assertion was issued";
    }
    if (exp > now + 600) {
      return "'Expiration time' claim ('exp') is too far in the future";
    }
    return undefined;
  }

  private mint(
    installation: Installation,
    body: unknown,
  ): { token: string } | { refused: string } {
    const asked = (body ?? {}) as {
      repositories?: string[];
      repository_ids?: number[];
      permissions?: Record<string, Access>;
    };
    const own = this.repositories.filter(
      (one) => one.installation === installation.id,
    );
    let repositories: Set<string> | undefined;
    if (
      asked.repositories !== undefined ||
      asked.repository_ids !== undefined
    ) {
      const named = [
        ...(asked.repositories ?? []).map((name) =>
          own.find((one) => one.name === name),
        ),
        ...(asked.repository_ids ?? []).map((id) =>
          own.find((one) => one.id === id),
        ),
      ];
      if (named.length > 500 || named.some((one) => one === undefined)) {
        return {
          refused:
            "There is at least one repository that does not exist or is not accessible to the parent installation.",
        };
      }
      repositories = new Set(named.map((one) => one?.node ?? ""));
    }
    const permissions = asked.permissions ?? this.appPermissions;
    for (const [name, level] of Object.entries(permissions)) {
      const held = this.appPermissions[name];
      if (held === undefined || (level === "write" && held !== "write")) {
        return {
          refused:
            "The permissions requested are not granted to this installation.",
        };
      }
    }
    this.tokens += 1;
    const token = `ghs_stub_${String(installation.id)}_${String(this.tokens)}_tokenvalue`;
    this.grants.set(token, {
      installation: installation.id,
      repositories,
      permissions: { ...permissions, metadata: "read" },
    });
    return { token };
  }

  private readable(
    req: IncomingMessage,
    owner: string,
    name: string,
  ): Repository | undefined {
    return this.repositories.find(
      (one) =>
        one.owner === owner &&
        one.name === name &&
        this.reaches(req, one) &&
        one.hidden !== true,
    );
  }

  private visible(req: IncomingMessage, node: string): boolean {
    const repository = this.repositories.find((one) => one.node === node);
    return (
      repository !== undefined &&
      this.reaches(req, repository) &&
      repository.hidden !== true
    );
  }

  private async handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const body: unknown = text === "" ? undefined : JSON.parse(text);
    const asked: Asked = {
      method: req.method ?? "GET",
      path: url.pathname,
      query: url.search,
      body,
      status: 200,
      version: req.headers["x-github-api-version"] as string | undefined,
      ...(this.isPersonal(req)
        ? { by: "personal" as const }
        : this.isClassic(req)
          ? { by: "classic" as const }
          : {}),
    };
    this.asked.push(asked);
    this.onAsked?.(asked);
    const method = req.method ?? "GET";
    const path = url.pathname;
    const resource: Resource = path === "/graphql" ? "graphql" : "core";
    const asApp = path === "/app" || path.startsWith("/app/");
    const budget = this.budget(
      resource,
      this.notifications.handles(path)
        ? -1
        : asApp
          ? 0
          : (this.installationOf(req)?.id ?? 0),
    );
    if (Date.now() / 1000 >= budget.reset) {
      budget.remaining = budget.limit;
      budget.reset = this.windowEnd();
    }
    let edits =
      method === "PATCH" ||
      ((body as { query?: string } | undefined)?.query ?? "").startsWith(
        "mutation Update",
      );
    const send = (
      status: number,
      data?: unknown,
      headers: Record<string, string> = {},
    ): void => {
      if (edits && this.losesEdits && status < 300) {
        edits = false;
        limit(true);
        return;
      }
      asked.status = status;
      asked.remaining = budget.remaining;
      if (this.dateHeader === "missing") res.sendDate = false;
      res.writeHead(status, {
        "content-type": "application/json",
        ...(this.dateHeader !== "missing" && {
          date:
            this.dateHeader === "unparsable"
              ? "not a date"
              : new Date(this.current() + this.clockAhead * 1000).toUTCString(),
        }),
        "x-ratelimit-limit": String(budget.limit),
        "x-ratelimit-remaining": String(budget.remaining),
        "x-ratelimit-used": String(budget.limit - budget.remaining),
        "x-ratelimit-reset": String(budget.reset),
        "x-ratelimit-resource": resource,
        ...headers,
      });
      res.end(data === undefined ? undefined : JSON.stringify(data));
    };
    // Primary limit: 403 on REST, a 200 with a `RATE_LIMITED` error on GraphQL. A secondary limit carries the seconds to wait.
    const limit = (secondary: boolean, status: 403 | 429 = 403): void => {
      asked.limited = true;
      const headers = secondary ? { "retry-after": "1" } : {};
      if (resource === "graphql") {
        send(
          200,
          {
            data: null,
            errors: [
              { type: "RATE_LIMITED", message: "API rate limit exceeded" },
            ],
          },
          headers,
        );
      } else {
        send(
          status,
          {
            message: secondary
              ? status === 403
                ? "You have exceeded a secondary rate limit. Please wait a few minutes before you try again."
                : "API rate limit exceeded"
              : "API rate limit exceeded for installation",
          },
          headers,
        );
      }
    };
    const page = (all: unknown[]): void => {
      const size = Number(url.searchParams.get("per_page") ?? "30");
      const at = Number(url.searchParams.get("page") ?? "1");
      const slice = all.slice((at - 1) * size, at * size);
      // The page and the media type change the ETag as GitHub documents. A probe with user tokens showed the scheme word changes it too and the token does not.
      const etag = `"${createHash("sha256")
        .update(
          JSON.stringify([
            req.headers.authorization?.split(" ")[0],
            req.headers.accept,
            slice,
          ]),
        )
        .digest("hex")}"`;
      const held = (req.headers["if-none-match"] ?? "")
        .split(",")
        .map((one) => one.trim().replace(/^W\//, ""));
      if (held.includes("*") || held.includes(etag)) {
        // An authorized request answered 304 costs nothing against the limit.
        if (req.headers.authorization !== undefined) budget.remaining += 1;
        send(304, undefined, { etag });
        return;
      }
      const next = at * size < all.length;
      const pageAt = (number: number, rel: string): string =>
        `<${this.url}${url.pathname}?${new URLSearchParams({ ...Object.fromEntries(url.searchParams), page: String(number) }).toString()}>; rel="${rel}"`;
      send(200, slice, {
        etag,
        ...(next && {
          link: `${pageAt(at + 1, "next")}, ${pageAt(Math.ceil(all.length / size), "last")}`,
        }),
      });
    };
    if (method === "GET" && this.notifications.handles(path)) {
      this.notifications.serve(req, url, this.url, {
        budget,
        send,
        limit: () => {
          limit(false);
        },
      });
      return;
    }
    let match: RegExpExecArray | null;
    if (!asApp && req.headers.authorization !== undefined) {
      const grant = this.grantOf(req);
      if (
        grant === undefined &&
        !this.isPersonal(req) &&
        !this.isClassic(req)
      ) {
        send(401, { message: "Bad credentials" });
        return;
      }
      if (this.revokeAfter !== undefined && (this.revokeAfter -= 1) < 0) {
        this.revokeAfter = undefined;
        this.grants.clear();
        send(401, { message: "Bad credentials" });
        return;
      }
      const wanted: Access =
        path === "/graphql"
          ? isMutation(body)
            ? "write"
            : "read"
          : method === "GET"
            ? "read"
            : "write";
      const scope = /^\/repos\/[^/]+\/[^/]+\/(?:git\/|releases(?:\/|$))/.test(
        path,
      )
        ? "contents"
        : /^\s*(?:query|mutation)\s+\w*Discussion/.test(
              String((body as { query?: unknown } | undefined)?.query),
            )
          ? "discussions"
          : "issues";
      // GitHub judges each node of this query by itself.
      const isHomes = /^\s*query\s+Homes\b/.test(
        String((body as { query?: unknown } | undefined)?.query),
      );
      if (
        !isHomes &&
        (path === "/graphql" || /^\/repos\/[^/]+\/[^/]+\/./.test(path)) &&
        !this.allows(req, wanted, scope)
      ) {
        if (path === "/graphql") {
          send(200, {
            data: null,
            errors: [
              {
                type: "FORBIDDEN",
                message: this.isPersonal(req)
                  ? "Resource not accessible by personal access token"
                  : "Resource not accessible by integration",
              },
            ],
          });
        } else if (this.isPersonal(req)) {
          send(
            403,
            { message: "Resource not accessible by personal access token" },
            scope === "contents"
              ? { "x-accepted-github-permissions": "contents=read" }
              : {},
          );
        } else {
          send(403, { message: "Resource not accessible by integration" });
        }
        return;
      }
    }
    if (asApp) {
      const refusal = this.jwtRefusal(req);
      if (refusal !== undefined) {
        send(refusal === noApp ? 404 : 401, { message: refusal });
        return;
      }
    }
    if (this.isPersonal(req)) {
      const at = /^\/repos\/([^/]+)\/([^/]+)\/.+/.exec(path);
      const repository =
        at === null
          ? undefined
          : this.repositories.find(
              (one) => one.owner === at[1] && one.name === at[2],
            );
      const required =
        repository === undefined
          ? undefined
          : this.personalDenied.get(repository.node);
      if (required !== undefined) {
        send(
          403,
          { message: "Resource not accessible by personal access token" },
          { "x-accepted-github-permissions": required },
        );
        return;
      }
    }
    if (!(budget.remaining > 0)) {
      limit(false);
      return;
    }
    budget.remaining -= 1;
    const failing = method === "GET" ? this.readsFailing.get(path) : undefined;
    if (failing !== undefined) {
      send(failing, { message: "Not now" });
      return;
    }
    if (
      this.listingsFailing > 0 &&
      method === "GET" &&
      /^\/repos\/[^/]+\/[^/]+\/issues(\/\d+\/comments)?$/.test(path)
    ) {
      this.listingsFailing -= 1;
      send(404, { message: "Not Found" });
      return;
    }
    if (method === "GET" && path === "/user/starred") {
      if (!this.isPersonal(req) && !this.isClassic(req)) {
        send(401, { message: "Bad credentials" });
        return;
      }
      const failing = this.starsFailAt;
      if (failing?.page === Number(url.searchParams.get("page") ?? "1")) {
        send(failing.status, { message: "Resource not accessible" });
        return;
      }
      const stamped = (req.headers.accept ?? "").includes(
        "application/vnd.github.star+json",
      );
      page(
        [...this.stars]
          .flatMap(([node, starredAt]) => {
            const repository = this.repositories.find(
              (one) => one.node === node,
            );
            return repository !== undefined &&
              repository.hidden !== true &&
              (this.isClassic(req)
                ? this.classicSees(repository)
                : !this.personalRefused.has(repository.node) &&
                  (!repository.private || this.reaches(req, repository)))
              ? [{ repository, starredAt }]
              : [];
          })
          .sort((a, b) => b.starredAt.localeCompare(a.starredAt))
          .map(({ repository, starredAt }) =>
            stamped
              ? {
                  starred_at: starredAt,
                  repo: this.restRepository(repository),
                }
              : this.restRepository(repository),
          ),
      );
      return;
    }
    if (method === "GET" && path === "/user/repos") {
      if (!this.isPersonal(req)) send(401, { message: "Bad credentials" });
      else
        page(
          this.repositories
            .filter((one) => this.reaches(req, one) && one.hidden !== true)
            .map((one) => this.restRepository(one)),
        );
      return;
    }
    if (method === "GET" && path === "/app") {
      send(200, { id: this.appId, slug: this.appSlug });
      return;
    }
    if (method === "GET" && path === "/app/installations") {
      send(
        200,
        this.installations.map((one) => ({
          id: one.id,
          account: { login: one.login },
          suspended_at: one.suspended === true ? this.now() : null,
        })),
      );
      return;
    }
    if (
      method === "POST" &&
      (match = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path))
    ) {
      const installation = this.installations.find(
        (one) => one.id === Number(match?.[1]),
      );
      if (
        installation === undefined ||
        installation.lost === true ||
        (installation.discussionsLost === true &&
          (body as { permissions?: Record<string, unknown> } | null)
            ?.permissions?.["discussions"] !== undefined)
      ) {
        send(404, { message: "Not Found" });
        return;
      }
      const minted = this.mint(installation, body);
      if ("refused" in minted) {
        send(422, { message: minted.refused });
        return;
      }
      send(201, {
        token: minted.token,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
      return;
    }
    if (
      method === "POST" &&
      (match = /^\/app-manifests\/([^/]+)\/conversions$/.exec(path))
    ) {
      if (match[1] !== this.manifestCode) {
        send(404, { message: "Not Found" });
        return;
      }
      this.manifestCode = undefined;
      send(201, {
        id: this.appId,
        slug: "marfa-sync-test",
        html_url: "https://github.com/apps/marfa-sync-test",
        pem: this.appPem,
        webhook_secret: this.appWebhookSecret,
        client_id: this.appClientId,
        client_secret: "client-secret-value",
      });
      return;
    }
    if (method === "PATCH" && path === "/app/hook/config") {
      this.hook = body as Record<string, unknown>;
      send(200, { url: this.hook["url"], content_type: "json" });
      return;
    }
    if (method === "GET" && path === "/installation/repositories") {
      const installation = this.installationOf(req);
      if (installation === undefined) {
        send(401, { message: "Bad credentials" });
        return;
      }
      const repositories = this.repositories
        .filter((one) => this.reaches(req, one))
        .map((one) => this.restRepository(one));
      send(200, { total_count: repositories.length, repositories });
      return;
    }
    if (method === "POST" && path === "/graphql") {
      this.graphql(
        req,
        body as { query: string; variables: Record<string, unknown> },
        send,
        limit,
      );
      return;
    }
    if (
      (match = /^\/repos\/([^/]+)\/([^/]+)$/.exec(path)) &&
      method === "GET"
    ) {
      const [owner, name] = [match[1] ?? "", match[2] ?? ""];
      const named = this.repositories.find(
        (one) => one.owner === owner && one.name === name,
      );
      const refusal =
        named !== undefined && this.isPersonal(req)
          ? this.personalRefused.get(named.node)
          : undefined;
      if (refusal !== undefined) {
        send(refusal, {
          message:
            "The organization forbids access via a fine-grained personal access token with a lifetime over 366 days",
        });
        return;
      }
      const repository =
        named !== undefined &&
        named.hidden !== true &&
        (this.readable(req, owner, name) !== undefined ||
          (this.isPersonal(req) && !named.private) ||
          (this.isClassic(req) && this.classicSees(named)))
          ? named
          : undefined;
      if (repository === undefined) send(404, { message: "Not Found" });
      else send(200, this.restRepository(repository));
      return;
    }
    if (
      (match = /^\/repos\/([^/]+)\/([^/]+)\/git\/(trees|blobs)\/(.+)$/.exec(
        path,
      )) &&
      method === "GET"
    ) {
      const repository = this.readable(req, match[1] ?? "", match[2] ?? "");
      if (repository === undefined) {
        send(404, { message: "Not Found" });
        return;
      }
      if (repository.contentsRefused !== undefined) {
        send(repository.contentsRefused, {
          message:
            repository.contentsRefused === 404
              ? "Not Found"
              : "Resource not accessible by integration",
        });
        return;
      }
      const files = [...(repository.files ?? new Map<string, string>())];
      const ref = decodeURIComponent(match[4] ?? "");
      if (match[3] === "blobs") {
        const found = files.find(([, content]) => blobSha(content) === ref);
        if (found === undefined) {
          send(404, { message: "Not Found" });
          return;
        }
        const bytes =
          typeof found[1] === "string" ? Buffer.from(found[1]) : found[1];
        send(200, {
          sha: ref,
          node_id: `B_${ref}`,
          size: bytes.length,
          url: `${this.url}${path}`,
          content: bytes.toString("base64").replace(/(.{60})/g, "$1\n"),
          encoding: "base64",
        });
        return;
      }
      if (ref !== (repository.branch ?? "main")) {
        send(404, { message: "Not Found" });
        return;
      }
      const directories = new Set<string>();
      for (const [name] of files) {
        const parts = name.split("/");
        for (let at = 1; at < parts.length; at += 1)
          directories.add(parts.slice(0, at).join("/"));
      }
      const tree = [
        ...[...directories].map((name) => ({
          path: name,
          mode: "040000",
          type: "tree",
          sha: createHash("sha1").update(`tree ${name}`).digest("hex"),
        })),
        ...files.map(([name, content]) => ({
          path: name,
          mode: "100644",
          type: "blob",
          sha: blobSha(content),
          size: (typeof content === "string" ? Buffer.from(content) : content)
            .length,
        })),
      ].sort((a, b) => a.path.localeCompare(b.path));
      const sha = createHash("sha1").update(JSON.stringify(tree)).digest("hex");
      const etag = `"${sha}"`;
      if ((req.headers["if-none-match"] ?? "").includes(etag)) {
        budget.remaining += 1;
        send(304, undefined, { etag });
        return;
      }
      send(
        200,
        {
          sha,
          url: `${this.url}${path}`,
          tree:
            repository.treeTruncated === true
              ? tree.slice(0, Math.ceil(tree.length / 2))
              : tree,
          truncated: repository.treeTruncated === true,
        },
        { etag },
      );
      return;
    }
    if (
      (match = /^\/repos\/([^/]+)\/([^/]+)\/releases(?:\/(\d+))?$/.exec(
        path,
      )) &&
      method === "GET"
    ) {
      const repository = this.readable(req, match[1] ?? "", match[2] ?? "");
      if (repository === undefined) {
        send(404, { message: "Not Found" });
        return;
      }
      const refused = this.releasesRefused.get(
        `${repository.owner}/${repository.name}`,
      );
      if (refused !== undefined) {
        send(refused, { message: "Resource not accessible by integration" });
        return;
      }
      const shown = (one: Release): object => ({
        id: one.id,
        node_id: one.node,
        tag_name: one.tag,
        name: one.name,
        body: one.body,
        draft: one.draft,
        prerelease: one.prerelease,
        created_at: one.created_at,
        published_at: one.published_at,
        updated_at: one.updated_at,
        html_url: `${this.address(repository)}/releases/tag/${one.tag}`,
        author: one.author === null ? null : { login: one.author },
      });
      const visible = (one: Release): boolean =>
        one.repository === repository.node &&
        one.deleted !== true &&
        (!one.draft || this.draftsListed);
      if (match[3] !== undefined) {
        const id = Number(match[3]);
        const answer = this.releaseAnswers.get(id);
        if (answer !== undefined) {
          send(answer, { message: "Server Error" });
          return;
        }
        const one = this.releases.find(
          (release) => release.id === id && visible(release),
        );
        if (one === undefined) send(404, { message: "Not Found" });
        else send(200, shown(one));
        return;
      }
      page(
        this.releases
          .filter((one) => visible(one) && one.hiddenFromListing !== true)
          .sort((a, b) => b.created_at.localeCompare(a.created_at))
          .map(shown),
      );
      this.afterReleasesPage?.(Number(url.searchParams.get("page") ?? "1"));
      return;
    }
    if (
      (match = /^\/repos\/([^/]+)\/([^/]+)\/issues\/comments$/.exec(path)) &&
      method === "GET"
    ) {
      const repository = this.readable(req, match[1] ?? "", match[2] ?? "");
      if (repository === undefined) {
        send(404, { message: "Not Found" });
        return;
      }
      const since = url.searchParams.get("since");
      const sort = url.searchParams.get("sort") ?? "created";
      // Honors `direction` without `sort`; observed, not documented.
      const direction = url.searchParams.get("direction") === "desc" ? -1 : 1;
      const all = this.comments
        .filter((one) => {
          const issue = this.issue(one.issue);
          return (
            !one.deleted &&
            issue?.repository === repository.node &&
            (since === null || one.updated_at >= since)
          );
        })
        .sort(
          (a, b) =>
            direction *
            (sort === "updated"
              ? a.updated_at.localeCompare(b.updated_at) || a.id - b.id
              : a.id - b.id),
        )
        .map((one) => this.restComment(one));
      page(all);
      return;
    }
    if (
      (match = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/.exec(
        path,
      )) &&
      method === "GET"
    ) {
      const repository = this.readable(req, match[1] ?? "", match[2] ?? "");
      const issue = this.issues.find(
        (one) =>
          one.repository === repository?.node &&
          one.number === Number(match?.[3]),
      );
      if (repository === undefined || issue === undefined) {
        send(404, { message: "Not Found" });
        return;
      }
      page(
        this.comments
          .filter(
            (one) =>
              one.issue === issue.node && !one.deleted && this.listed(one),
          )
          .map((one) => this.restComment(one)),
      );
      return;
    }
    if (
      (match = /^\/repos\/([^/]+)\/([^/]+)\/commits\/([^/]+)\/pulls$/.exec(
        path,
      )) &&
      method === "GET"
    ) {
      const repository = this.readable(req, match[1] ?? "", match[2] ?? "");
      if (repository === undefined) {
        send(404, { message: "Not Found" });
        return;
      }
      page(
        this.pulls
          .filter(
            (pr) =>
              pr.repository === repository.node && pr.head_sha === match?.[3],
          )
          .map((pr) => ({ node_id: pr.node, number: pr.number })),
      );
      return;
    }
    if (
      (match = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/events$/.exec(
        path,
      )) &&
      method === "GET"
    ) {
      const repository = this.readable(req, match[1] ?? "", match[2] ?? "");
      const issue = this.issues.find(
        (one) =>
          one.repository === repository?.node &&
          one.number === Number(match?.[3]),
      );
      if (repository === undefined || issue === undefined) {
        send(404, { message: "Not Found" });
        return;
      }
      page(
        (issue.events ?? []).map(({ event, name, actor, created_at }) => ({
          event,
          created_at,
          // Seen on api.github.com: the actor of an assignment is the assignee.
          ...(event === "labeled" || event === "unlabeled"
            ? { actor: { login: actor }, label: { name } }
            : {
                actor: { login: name },
                assignee: { login: name },
                assigner: { login: actor },
              }),
        })),
      );
      return;
    }
    if (
      (match = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(path)) &&
      method === "GET"
    ) {
      const repository = this.readable(req, match[1] ?? "", match[2] ?? "");
      const issue = this.issues.find(
        (one) =>
          one.repository === repository?.node &&
          one.number === Number(match?.[3]),
      );
      if (repository === undefined || issue === undefined) {
        send(404, { message: "Not Found" });
      } else if (repository.issuesOff === true) {
        send(410, { message: "Issues are disabled for this repo" });
      } else if (issue.deleted === true) {
        send(410, { message: "This issue was deleted" });
      } else if (issue.movedTo !== undefined) {
        const next = this.issues.find((one) => one.node === issue.movedTo);
        const home = next === undefined ? undefined : this.repositoryOf(next);
        const open = home !== undefined && this.visible(req, home.node);
        send(
          301,
          { message: "Moved Permanently" },
          {
            location: open
              ? `${this.url}/repos/${home.owner}/${home.name}/issues/${String(next?.number ?? 0)}`
              : "",
          },
        );
      } else {
        send(200, this.restIssue(issue));
      }
      return;
    }
    if (
      (match = /^\/repos\/([^/]+)\/([^/]+)\/issues$/.exec(path)) &&
      method === "GET"
    ) {
      const repository = this.readable(req, match[1] ?? "", match[2] ?? "");
      if (
        repository?.name === this.readFailure &&
        this.readFailure !== undefined
      ) {
        send(422, { message: "Repository listing failed" });
        return;
      }
      if (this.echoCredentials) {
        send(500, { message: `broken for ${req.headers.authorization ?? ""}` });
        return;
      }
      if (repository === undefined) {
        send(404, { message: "Not Found" });
        return;
      }
      const state = url.searchParams.get("state") ?? "open";
      const since = url.searchParams.get("since");
      page(
        this.issues
          .filter(
            (one) =>
              one.repository === repository.node &&
              !one.deleted &&
              one.movedTo === undefined &&
              (state === "all" || one.state === state) &&
              (since === null || one.updated_at >= since) &&
              this.listed(one),
          )
          .sort((a, b) => a.id - b.id)
          .map((one) => this.restIssue(one)),
      );
      return;
    }
    const limited = this.writesLimited;
    if (
      limited !== undefined &&
      limited.left > 0 &&
      method !== "GET" &&
      (limited.title === undefined ||
        (body as { title?: unknown } | undefined)?.title === limited.title) &&
      path.startsWith("/repos/")
    ) {
      limited.left -= 1;
      limit(true, limited.status);
      return;
    }
    if (this.write(req, method, path, body, send)) return;
    send(404, { message: `the stub knows no ${method} ${path}` });
  }

  private write(
    req: IncomingMessage,
    method: string,
    path: string,
    body: unknown,
    send: (status: number, data?: unknown) => void,
  ): boolean {
    const fields = (body ?? {}) as Record<string, unknown>;
    const bot = `${this.appSlug}[bot]`;
    const refused = (repository: Repository | undefined): boolean => {
      if (repository?.archived === true) {
        send(403, { message: "Repository was archived so is read-only." });
        return true;
      }
      const labels = fields["labels"];
      if (
        Array.isArray(labels) &&
        labels.some((name) => String(name).length > 50)
      ) {
        send(422, { message: "Validation Failed" });
        return true;
      }
      return false;
    };
    const assignable = (): string[] =>
      ((fields["assignees"] as string[] | undefined) ?? []).filter(
        (login) => !this.unassignable.has(login),
      );
    const created = (held: { unlisted?: number }, made: unknown): void => {
      if (this.loseNextCreate) {
        this.loseNextCreate = false;
        if (this.listLate) held.unlisted = 1;
        this.listLate = false;
        send(502, { message: "Server Error" });
        return;
      }
      send(201, made);
    };
    const issueAt = (match: RegExpExecArray): Issue | undefined => {
      const repository = this.readable(req, match[1] ?? "", match[2] ?? "");
      return this.issues.find(
        (one) =>
          one.repository === repository?.node &&
          one.number === Number(match[3]),
      );
    };
    let match = /^\/repos\/([^/]+)\/([^/]+)\/issues$/.exec(path);
    if (method === "POST" && match !== null) {
      const repository = this.readable(req, match[1] ?? "", match[2] ?? "");
      if (repository === undefined) {
        send(404, { message: "Not Found" });
        return true;
      }
      if (refused(repository)) return true;
      const body = fields["body"];
      const made = this.addIssue(repository, {
        title: String(fields["title"]),
        body: typeof body === "string" && body !== "" ? body : null,
        labels: (fields["labels"] as string[] | undefined) ?? [],
        assignees: assignable(),
        user: bot,
        app: true,
      });
      created(made, this.restIssue(made));
      return true;
    }
    match = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(path);
    if (method === "PATCH" && match !== null) {
      const issue = issueAt(match);
      if (issue === undefined) {
        send(404, { message: "Not Found" });
        return true;
      }
      if (issue.deleted === true) {
        send(410, { message: "This issue was deleted" });
        return true;
      }
      if (refused(this.repositoryOf(issue))) return true;
      const next: Partial<Issue> = {};
      if (typeof fields["title"] === "string") next.title = fields["title"];
      if (typeof fields["body"] === "string") {
        next.body = fields["body"] === "" ? null : fields["body"];
      }
      if (Array.isArray(fields["labels"])) {
        next.labels = fields["labels"] as string[];
      }
      if (Array.isArray(fields["assignees"])) {
        next.assignees = assignable();
      }
      if (fields["state"] === "closed" && issue.state !== "closed") {
        next.state = "closed";
        next.closed_at = this.now();
      }
      if (fields["state"] === "open" && issue.state !== "open") {
        next.state = "open";
        next.closed_at = null;
      }
      if (typeof fields["state_reason"] === "string") {
        next.state_reason = fields["state_reason"];
      }
      if (this.failsCloses && fields["state"] === "closed") {
        send(502, { message: "Server Error" });
        return true;
      }
      this.edit(issue, next, bot);
      if (this.losesCloses && fields["state"] === "closed")
        send(502, { message: "Server Error" });
      else send(200, this.restIssue(issue));
      return true;
    }
    match =
      /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/(labels|assignees)(?:\/([^/]*))?$/.exec(
        path,
      );
    if ((method === "POST" || method === "DELETE") && match !== null) {
      const issue = issueAt(match);
      if (issue === undefined || issue.deleted === true) {
        send(issue === undefined ? 404 : 410, { message: "Not Found" });
        return true;
      }
      if (refused(this.repositoryOf(issue))) return true;
      const field = match[4] as "labels" | "assignees";
      const one = match[5];
      const given =
        field === "assignees"
          ? method === "POST"
            ? assignable()
            : ((fields["assignees"] as string[] | undefined) ?? [])
          : one !== undefined && one !== ""
            ? [decodeURIComponent(one)]
            : ((fields["labels"] as string[] | undefined) ??
              // Without a name, a delete removes every label.
              issue.labels);
      const keys = new Set(given.map((name) => name.toLowerCase()));
      const gone = issue[field].filter((name) => keys.has(name.toLowerCase()));
      if (method === "DELETE" && field === "labels" && gone.length === 0) {
        send(404, { message: "Label does not exist" });
        return true;
      }
      if (
        this.hold(
          issue,
          {
            [field]:
              method === "POST"
                ? [...issue[field], ...given]
                : issue[field].filter((name) => !gone.includes(name)),
          },
          bot,
        )
      )
        issue.updated_at = this.now();
      if (field === "labels")
        send(
          200,
          issue.labels.map((name) => ({ name })),
        );
      else send(method === "POST" ? 201 : 200, this.restIssue(issue));
      return true;
    }
    match = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/.exec(path);
    if (method === "POST" && match !== null) {
      const issue = issueAt(match);
      if (issue === undefined) {
        send(404, { message: "Not Found" });
        return true;
      }
      if (refused(this.repositoryOf(issue))) return true;
      const made = this.addComment(issue, String(fields["body"]), bot);
      made.app = true;
      created(made, this.restComment(made));
      return true;
    }
    return false;
  }

  private mutate(
    req: IncomingMessage,
    operation: string | undefined,
    variables: Record<string, unknown>,
    send: (status: number, data?: unknown) => void,
    limit: (secondary: boolean) => void,
  ): boolean {
    const issue = (key: string): Issue | undefined => {
      const found = this.issue(String(variables[key]));
      return found !== undefined && this.visible(req, found.repository)
        ? found
        : undefined;
    };
    if (this.mutationsFailing > 0) {
      this.mutationsFailing -= 1;
      send(200, unavailable);
      return true;
    }
    if (this.mutationsLimited > 0) {
      this.mutationsLimited -= 1;
      limit(true);
      return true;
    }
    if (this.mutateDiscussion(req, operation, variables, send)) return true;
    const one = issue("issueId");
    const other = issue("other");
    const relations = [
      "AddSubIssue",
      "RemoveSubIssue",
      "AddBlockedBy",
      "RemoveBlockedBy",
      "AddRelatesTo",
      "RemoveRelatesTo",
    ];
    if (operation !== undefined && relations.includes(operation)) {
      if (this.relationsRefused) {
        send(200, refusal("Relationship refused"));
        return true;
      }
      if (one === undefined || other === undefined) {
        send(200, notFound);
        return true;
      }
      if (operation === "AddSubIssue") {
        if (this.repositoryOf(one).owner !== this.repositoryOf(other).owner) {
          send(
            200,
            refusal("A sub-issue must belong to the same owner as its parent"),
          );
          return true;
        }
        other.parent = one.node;
      } else if (operation === "RemoveSubIssue") {
        if (other.parent === one.node) other.parent = null;
      } else if (operation === "AddBlockedBy") {
        if (one.blocked_by.length >= 50) {
          send(200, refusal("An issue may be blocked by at most 50 issues"));
          return true;
        }
        if (!one.blocked_by.includes(other.node)) {
          one.blocked_by.push(other.node);
        }
      } else if (operation === "AddRelatesTo") {
        one.relates_to = [...new Set([...(one.relates_to ?? []), other.node])];
        other.relates_to = [
          ...new Set([...(other.relates_to ?? []), one.node]),
        ];
      } else if (operation === "RemoveRelatesTo") {
        one.relates_to = (one.relates_to ?? []).filter(
          (node) => node !== other.node,
        );
        other.relates_to = (other.relates_to ?? []).filter(
          (node) => node !== one.node,
        );
      } else {
        one.blocked_by = one.blocked_by.filter((node) => node !== other.node);
      }
      if (this.losesRelations > 0) {
        this.losesRelations -= 1;
        send(200, unavailable);
        return true;
      }
      send(200, { data: { [operation]: { issue: { id: one.node } } } });
      return true;
    }
    if (operation !== "UpdateComment" && operation !== "DeleteComment") {
      return false;
    }
    const comment = this.comments.find(
      (found) => found.node === variables["id"] && found.deleted !== true,
    );
    const commentIssue =
      comment === undefined ? undefined : this.issue(comment.issue);
    if (
      comment === undefined ||
      commentIssue === undefined ||
      !this.visible(req, commentIssue.repository)
    ) {
      send(200, notFound);
      return true;
    }
    if (operation === "DeleteComment") {
      if (this.deletesRefused) {
        send(200, notFound);
        return true;
      }
      comment.deleted = true;
      send(200, { data: { deleteIssueComment: { clientMutationId: null } } });
      return true;
    }
    this.editComment(comment, String(variables["body"]));
    const repository = this.repositoryOf(commentIssue);
    send(200, {
      data: {
        updateIssueComment: {
          issueComment: {
            __typename: "IssueComment",
            id: comment.node,
            body: comment.body,
            bodyHTML: comment.bodyHTML ?? "",
            url: `${this.address(repository)}/issues/${String(commentIssue.number)}#issuecomment-${String(comment.id)}`,
            createdAt: comment.created_at,
            updatedAt: comment.updated_at,
            author: this.author(comment.user),
            issue: {
              id: commentIssue.node,
              repository: {
                id: repository.node,
                nameWithOwner: `${repository.owner}/${repository.name}`,
              },
            },
          },
        },
      },
    });
    return true;
  }

  private repositoryByNode(node: string): Repository {
    const found = this.repositories.find((one) => one.node === node);
    if (found === undefined) throw new Error(`no repository ${node}`);
    return found;
  }

  private seesDiscussion(
    req: IncomingMessage,
    discussion: Discussion,
  ): boolean {
    const repository = this.repositoryByNode(discussion.repository);
    return (
      discussion.deleted !== true &&
      (repository.discussionsOff !== true || this.discussionsOffStillShown) &&
      (this.visible(req, repository.node) || !repository.private)
    );
  }

  private graphDiscussion(discussion: Discussion): Record<string, unknown> {
    const repository = this.repositoryByNode(discussion.repository);
    return {
      __typename: "Discussion",
      id: discussion.node,
      number: discussion.number,
      title: discussion.title,
      body: discussion.body,
      url: `${this.address(repository)}/discussions/${String(discussion.number)}`,
      closed: discussion.state === "closed",
      stateReason:
        discussion.state_reason === null
          ? null
          : discussion.state_reason.toUpperCase(),
      isAnswered: discussion.answered,
      locked: discussion.locked,
      createdAt: discussion.created_at,
      updatedAt: discussion.updated_at,
      author: this.author(discussion.user),
      category: { name: discussion.category },
      repository: {
        id: repository.node,
        nameWithOwner: `${repository.owner}/${repository.name}`,
      },
    };
  }

  private graphDiscussionComment(
    comment: DiscussionComment,
  ): Record<string, unknown> {
    const discussion = this.discussion(comment.discussion);
    if (discussion === undefined) throw new Error("no discussion");
    const repository = this.repositoryByNode(discussion.repository);
    return {
      __typename: "DiscussionComment",
      id: comment.node,
      body: comment.body,
      url: `${this.address(repository)}/discussions/${String(discussion.number)}#discussioncomment-${String(comment.id)}`,
      createdAt: comment.created_at,
      updatedAt: comment.updated_at,
      deletedAt: comment.blanked === true ? comment.updated_at : null,
      author: this.author(comment.user),
      replyTo: comment.parent === null ? null : { id: comment.parent },
      discussion: {
        id: discussion.node,
        repository: {
          id: repository.node,
          nameWithOwner: `${repository.owner}/${repository.name}`,
        },
      },
    };
  }

  private cut(all: unknown[], after: unknown): Record<string, unknown> {
    const at = Number(after ?? 0);
    const size = this.discussionPageSize;
    return {
      nodes: all.slice(at, at + size),
      pageInfo: {
        hasNextPage: all.length > at + size,
        endCursor: String(at + size),
      },
    };
  }

  private repliesOf(comment: DiscussionComment): DiscussionComment[] {
    return this.discussionComments.filter(
      (one) =>
        one.parent === comment.node && one.deleted !== true && this.listed(one),
    );
  }

  private discussionQuery(
    req: IncomingMessage,
    operation: string | undefined,
    variables: Record<string, unknown>,
    send: (status: number, data?: unknown) => void,
    nodes: (ids: unknown, find: (id: string) => unknown) => unknown[],
    withComments: boolean,
  ): boolean {
    if (!operation?.includes("Discussion")) return false;
    const shown = (one: Discussion): Record<string, unknown> => ({
      ...this.graphDiscussion(one),
      ...(withComments && { comments: this.commentsPage(one, 0) }),
    });
    if (operation === "DiscussionsSwitch") {
      const repository = this.repositories.find(
        (one) =>
          one.owner === variables["owner"] &&
          one.name === variables["name"] &&
          this.visible(req, one.node),
      );
      send(200, {
        data: {
          repository:
            repository === undefined
              ? null
              : { hasDiscussionsEnabled: repository.discussionsOff !== true },
        },
      });
      return true;
    }
    if (
      operation === "DiscussionList" ||
      operation === "DiscussionCategories"
    ) {
      const repository = this.repositories.find(
        (one) =>
          one.owner === variables["owner"] &&
          one.name === variables["name"] &&
          this.visible(req, one.node),
      );
      if (repository === undefined) {
        send(200, { data: { repository: null } });
        return true;
      }
      if (operation === "DiscussionCategories") {
        send(200, {
          data: {
            repository: {
              discussionCategories: this.cut(
                (repository.categories ?? defaultCategories).map((name) => ({
                  id: `CAT_${repository.node}_${name}`,
                  name,
                })),
                variables["after"],
              ),
            },
          },
        });
        return true;
      }
      const all = this.discussions
        .filter(
          (one) =>
            one.repository === repository.node &&
            one.deleted !== true &&
            this.listed(one),
        )
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      const page = this.cut(
        repository.discussionsOff === true ? [] : all,
        variables["after"],
      );
      send(200, {
        data: {
          repository: {
            hasDiscussionsEnabled: repository.discussionsOff !== true,
            discussions: {
              ...page,
              nodes: (page["nodes"] as Discussion[]).map(shown),
            },
          },
        },
      });
      return true;
    }
    if (operation === "DiscussionNodes") {
      send(200, {
        data: {
          nodes: nodes(variables["ids"], (id) => {
            const found = this.discussion(id);
            return found === undefined || !this.seesDiscussion(req, found)
              ? undefined
              : shown(found);
          }),
        },
      });
      return true;
    }
    if (operation === "DiscussionCommentNodes") {
      send(200, {
        data: {
          nodes: nodes(variables["ids"], (id) => {
            const found = this.discussionComments.find(
              (one) => one.node === id,
            );
            const discussion =
              found === undefined
                ? undefined
                : this.discussion(found.discussion);
            return found === undefined ||
              found.deleted === true ||
              discussion === undefined ||
              !this.seesDiscussion(req, discussion)
              ? undefined
              : this.graphDiscussionComment(found);
          }),
        },
      });
      return true;
    }
    if (operation === "DiscussionComments") {
      const discussion = this.discussion(String(variables["id"]));
      if (discussion === undefined || !this.seesDiscussion(req, discussion)) {
        send(200, { data: { node: null } });
        return true;
      }
      send(200, {
        data: {
          node: { comments: this.commentsPage(discussion, variables["after"]) },
        },
      });
      return true;
    }
    if (operation === "DiscussionReplies") {
      const parent = this.discussionComments.find(
        (one) => one.node === variables["id"],
      );
      const discussion =
        parent === undefined ? undefined : this.discussion(parent.discussion);
      if (
        parent === undefined ||
        discussion === undefined ||
        !this.seesDiscussion(req, discussion)
      ) {
        send(200, { data: { node: null } });
        return true;
      }
      send(200, {
        data: {
          node: { replies: this.repliesPage(parent, variables["after"]) },
        },
      });
      return true;
    }
    return false;
  }

  private commentsPage(
    discussion: Discussion,
    after: unknown,
  ): Record<string, unknown> {
    const top = this.discussionComments.filter(
      (one) =>
        one.discussion === discussion.node &&
        one.parent === null &&
        one.deleted !== true &&
        this.listed(one),
    );
    const page = this.cut(top, after);
    return {
      ...page,
      nodes: (page["nodes"] as DiscussionComment[]).map((one) => ({
        ...this.graphDiscussionComment(one),
        replies: this.repliesPage(one, 0),
      })),
    };
  }

  private repliesPage(
    comment: DiscussionComment,
    after: unknown,
  ): Record<string, unknown> {
    const page = this.cut(this.repliesOf(comment), after);
    return {
      ...page,
      nodes: (page["nodes"] as DiscussionComment[]).map((one) =>
        this.graphDiscussionComment(one),
      ),
    };
  }

  private mutateDiscussion(
    req: IncomingMessage,
    operation: string | undefined,
    variables: Record<string, unknown>,
    send: (status: number, data?: unknown) => void,
  ): boolean {
    if (!operation?.includes("Discussion")) return false;
    const bot = `${this.appSlug}[bot]`;
    const discussionOf = (key: string): Discussion | undefined => {
      const found = this.discussion(String(variables[key]));
      return found !== undefined && this.seesDiscussion(req, found)
        ? found
        : undefined;
    };
    const commentOf = (key: string): DiscussionComment | undefined => {
      const found = this.discussionComments.find(
        (one) => one.node === variables[key] && one.deleted !== true,
      );
      const discussion =
        found === undefined ? undefined : this.discussion(found.discussion);
      return discussion !== undefined && this.seesDiscussion(req, discussion)
        ? found
        : undefined;
    };
    const lose = (made: { unlisted?: number }): boolean => {
      if (!this.loseNextCreate) return false;
      this.loseNextCreate = false;
      if (this.listLate) made.unlisted = 1;
      this.listLate = false;
      send(502, { message: "Server Error" });
      return true;
    };
    if (operation === "CreateDiscussion") {
      const repository = this.repositories.find(
        (one) => one.node === variables["repositoryId"],
      );
      const name = String(variables["categoryId"]).replace(
        `CAT_${String(variables["repositoryId"])}_`,
        "",
      );
      if (
        repository === undefined ||
        !this.visible(req, repository.node) ||
        repository.discussionsOff === true ||
        !(repository.categories ?? defaultCategories).includes(name)
      ) {
        send(200, notFound);
        return true;
      }
      const made = this.addDiscussion(repository, {
        title: String(variables["title"]),
        body: String(variables["body"]),
        category: name,
        user: bot,
        app: true,
      });
      if (lose(made)) return true;
      send(200, {
        data: { createDiscussion: { discussion: this.graphDiscussion(made) } },
      });
      return true;
    }
    if (
      operation === "UpdateDiscussion" ||
      operation === "CloseDiscussion" ||
      operation === "ReopenDiscussion"
    ) {
      const discussion = discussionOf("id");
      if (discussion === undefined) {
        send(200, notFound);
        return true;
      }
      if (operation === "UpdateDiscussion") {
        const next: Partial<Discussion> = {};
        if (typeof variables["title"] === "string") {
          next.title = variables["title"];
        }
        if (typeof variables["body"] === "string")
          next.body = variables["body"];
        this.editDiscussion(discussion, next);
      } else if (operation === "CloseDiscussion") {
        this.editDiscussion(discussion, {
          state: "closed",
          state_reason: String(variables["reason"]).toLowerCase(),
        });
      } else {
        this.editDiscussion(discussion, {
          state: "open",
          state_reason: "reopened",
        });
      }
      const field = operation.charAt(0).toLowerCase() + operation.slice(1);
      send(200, {
        data: { [field]: { discussion: this.graphDiscussion(discussion) } },
      });
      return true;
    }
    if (operation === "AddDiscussionComment") {
      const discussion = discussionOf("discussionId");
      const parent =
        variables["replyToId"] === undefined || variables["replyToId"] === null
          ? null
          : commentOf("replyToId");
      if (discussion === undefined || parent === undefined) {
        send(200, notFound);
        return true;
      }
      const made = this.addDiscussionComment(
        discussion,
        String(variables["body"]),
        bot,
        parent,
      );
      made.app = true;
      if (lose(made)) return true;
      send(200, {
        data: {
          addDiscussionComment: { comment: this.graphDiscussionComment(made) },
        },
      });
      return true;
    }
    const comment = commentOf("id");
    if (comment === undefined) {
      send(200, notFound);
      return true;
    }
    if (comment.blanked === true) {
      send(200, forbidden);
      return true;
    }
    if (operation === "UpdateDiscussionComment") {
      comment.body = String(variables["body"]);
      comment.updated_at = this.now();
      send(200, {
        data: {
          updateDiscussionComment: {
            comment: this.graphDiscussionComment(comment),
          },
        },
      });
      return true;
    }
    if (operation === "DeleteDiscussionComment") {
      this.removeDiscussionComment(comment);
      if (this.loseNextDelete) {
        this.loseNextDelete = false;
        send(502, { message: "Server Error" });
        return true;
      }
      send(200, {
        data: { deleteDiscussionComment: { comment: { id: comment.node } } },
      });
      return true;
    }
    return false;
  }

  private author(login: string): { login: string; __typename: string } {
    return login.endsWith("[bot]")
      ? { login: login.slice(0, -"[bot]".length), __typename: "Bot" }
      : { login, __typename: "User" };
  }

  private graphIssue(
    issue: Issue,
    sees: (repository: Repository) => boolean,
  ): Record<string, unknown> {
    const repository = this.repositoryOf(issue);
    const related = (node: string): Record<string, unknown> | null => {
      const other = this.issue(node);
      if (other === undefined || other.deleted === true) return null;
      const where = this.repositoryOf(other);
      if (!sees(where)) return null;
      return {
        id: other.node,
        url: `${this.address(where)}/issues/${String(other.number)}`,
        repository: { id: where.node },
      };
    };
    return {
      __typename: "Issue",
      id: issue.node,
      number: issue.number,
      title: issue.title,
      body: issue.body ?? "",
      bodyHTML: issue.bodyHTML ?? "",
      state: issue.state === "open" ? "OPEN" : "CLOSED",
      stateReason: issue.state_reason?.toUpperCase() ?? null,
      url: `${this.address(repository)}/issues/${String(issue.number)}`,
      closedAt: issue.closed_at,
      createdAt: issue.created_at,
      updatedAt: issue.updated_at,
      author: this.author(issue.user),
      labels: { nodes: issue.labels.map((name) => ({ name })) },
      assignees: { nodes: issue.assignees.map((login) => ({ login })) },
      repository: {
        id: repository.node,
        nameWithOwner: `${repository.owner}/${repository.name}`,
      },
      parent: issue.parent === null ? null : related(issue.parent),
      blockedBy: {
        nodes: issue.blocked_by.map(related).filter((one) => one !== null),
      },
      relatesTo: {
        nodes: (issue.relates_to ?? [])
          .map(related)
          .filter((one) => one !== null)
          .slice(0, this.relatedPageSize),
        pageInfo: {
          hasNextPage:
            (issue.relates_to ?? []).map(related).filter((one) => one !== null)
              .length > this.relatedPageSize,
          endCursor: String(this.relatedPageSize),
        },
      },
      duplicateOf:
        issue.duplicate_of == null ? null : related(issue.duplicate_of),
      subIssues: {
        nodes: this.issues
          .filter((one) => !one.deleted && one.parent === issue.node)
          .map((one) => related(one.node))
          .filter((one) => one !== null),
      },
      blocking: {
        nodes: this.issues
          .filter((one) => !one.deleted && one.blocked_by.includes(issue.node))
          .map((one) => ({ id: one.node })),
      },
      timelineItems: { nodes: this.transferEvents(issue, sees) },
    };
  }

  private transferEvents(
    issue: Issue,
    sees: (repository: Repository) => boolean,
  ): Record<string, unknown>[] {
    if (issue.transferred === undefined || issue.transferred.late === true) {
      return [];
    }
    const from = this.repositories.find(
      (one) => one.node === issue.transferred?.from,
    );
    return [
      {
        __typename: "TransferredEvent",
        createdAt: issue.transferred.at,
        fromRepository:
          from === undefined || !sees(from)
            ? null
            : {
                id: from.node,
                nameWithOwner: `${from.owner}/${from.name}`,
              },
      },
    ];
  }

  private graphPull(
    pr: PullRequest,
    sees: (repository: Repository) => boolean,
    after = 0,
    withCommits = true,
  ): Record<string, unknown> {
    const repository = this.repositoryOf(pr);
    const closing = pr.closing_issues.flatMap((id) => {
      const issue = this.issue(id);
      if (issue === undefined || issue.deleted === true) return [];
      const where = this.repositoryOf(issue);
      return sees(where)
        ? [
            {
              id: issue.node,
              url: `${this.address(where)}/issues/${String(issue.number)}`,
              repository: { id: where.node },
            },
          ]
        : [];
    });
    const rollup =
      pr.checks === null
        ? null
        : {
            id: `SCR_${pr.node}`,
            state: pr.checks.state,
            contexts: {
              ...this.checkPage(pr, 0),
              checkRunCountsByState: Object.entries(pr.checks.check_runs).map(
                ([state, count]) => ({ state, count }),
              ),
              statusContextCountsByState: Object.entries(
                pr.checks.statuses,
              ).map(([state, count]) => ({ state, count })),
            },
          };
    return {
      __typename: "PullRequest",
      id: pr.node,
      number: pr.number,
      title: pr.title,
      body: pr.body ?? "",
      url: `${this.address(repository)}/pull/${String(pr.number)}`,
      state: pr.pr_state.toUpperCase(),
      isDraft: pr.draft,
      mergedAt: pr.merged_at,
      closedAt: pr.closed_at,
      baseRefName: pr.base_branch,
      headRefName: pr.head_branch,
      updatedAt: pr.updated_at,
      createdAt: pr.created_at,
      author: this.author(pr.user),
      repository: {
        id: repository.node,
        nameWithOwner: `${repository.owner}/${repository.name}`,
      },
      closingIssuesReferences: {
        nodes: closing.slice(after, after + this.closingPageSize),
        pageInfo: {
          hasNextPage: closing.length > after + this.closingPageSize,
          endCursor: String(after + this.closingPageSize),
        },
      },
      ...(withCommits && {
        commits: {
          nodes:
            pr.no_commit === true
              ? []
              : [{ commit: { statusCheckRollup: rollup } }],
        },
      }),
    };
  }

  private checkPage(pr: PullRequest, after: number): Record<string, unknown> {
    const list = pr.check_list ?? [];
    const size = this.checkPageSize;
    return {
      nodes: list.slice(after, after + size).map((check) =>
        check.kind === "check_run"
          ? {
              __typename: "CheckRun",
              id: check.id,
              name: check.name,
              status: check.status,
              conclusion: check.conclusion ?? null,
              detailsUrl: check.url ?? null,
              startedAt: check.started_at ?? null,
              completedAt: check.completed_at ?? null,
            }
          : {
              __typename: "StatusContext",
              id: check.id,
              context: check.name,
              state: check.status,
              targetUrl: check.url ?? null,
              createdAt: check.started_at ?? null,
            },
      ),
      pageInfo: {
        hasNextPage: list.length > after + size,
        endCursor: String(after + size),
      },
    };
  }

  private graphql(
    req: IncomingMessage,
    body: { query: string; variables: Record<string, unknown> },
    send: (status: number, data?: unknown) => void,
    limit: (secondary: boolean) => void,
  ): void {
    const operation = /^\s*(query|mutation)\s+(\w+)/.exec(body.query)?.[2];
    if (this.installationOf(req) === undefined && !this.isPersonal(req)) {
      send(401, { message: "Bad credentials" });
      return;
    }
    if (this.queriesFailing > 0 && !isMutation(body)) {
      this.queriesFailing -= 1;
      send(200, unavailable);
      return;
    }
    const withCommits = body.query.includes("statusCheckRollup");
    const errors: { type: string; message: string; path: unknown[] }[] = [];
    const checksRefusal = !withCommits
      ? undefined
      : this.isPersonal(req)
        ? this.personalChecksError
        : this.checksRefused.has(this.installationOf(req)?.id ?? -1)
          ? "FORBIDDEN"
          : undefined;
    const refuseChecks = (pulls: unknown[], at: unknown[]): void => {
      if (checksRefusal === undefined) return;
      pulls.forEach((one, index) => {
        const commits = (
          one as {
            commits?: { nodes: { commit: Record<string, unknown> }[] };
          } | null
        )?.commits;
        const commit = commits?.nodes[0]?.commit;
        if (commit === undefined) return;
        commit["statusCheckRollup"] = null;
        errors.push({
          type: checksRefusal,
          message: this.isPersonal(req)
            ? "Resource not accessible by personal access token"
            : "Resource not accessible by integration",
          path: [
            ...at,
            index,
            "commits",
            "nodes",
            0,
            "commit",
            "statusCheckRollup",
          ],
        });
      });
    };
    const answer = (data: unknown): void => {
      send(200, errors.length === 0 ? { data } : { data, errors });
    };
    // A token without the Discussions permission is refused a private repository's Discussions node with FORBIDDEN for that node alone, and the rest of the batch is answered. Any other token is shown the node under its own type.
    const discussionKind = (
      id: string,
    ): { type: string; private: boolean } | undefined => {
      const discussion = this.discussion(id);
      if (discussion !== undefined)
        return {
          type: "Discussion",
          private: this.repositoryByNode(discussion.repository).private,
        };
      const comment = this.discussionComments.find((one) => one.node === id);
      const parent =
        comment === undefined ? undefined : this.discussion(comment.discussion);
      return comment === undefined ||
        comment.deleted === true ||
        parent === undefined
        ? undefined
        : {
            type: "DiscussionComment",
            private: this.repositoryByNode(parent.repository).private,
          };
    };
    const nodes = (ids: unknown, find: (id: string) => unknown): unknown[] =>
      (ids as string[]).map((id, at) => {
        const kind = operation?.includes("Discussion")
          ? undefined
          : discussionKind(id);
        if (kind !== undefined) {
          if (kind.private && !this.allows(req, "read", "discussions")) {
            errors.push({
              type: "FORBIDDEN",
              message: this.isPersonal(req)
                ? "Resource not accessible by personal access token"
                : "Resource not accessible by integration",
              path: ["nodes", at],
            });
            return null;
          }
          return { __typename: kind.type };
        }
        const found = find(id);
        if (found === undefined) {
          errors.push({
            type: "NOT_FOUND",
            message: `Could not resolve to a node with the global id of '${id}'`,
            path: ["nodes", at],
          });
          return null;
        }
        return found;
      });
    const issueNode = (id: string): unknown => {
      const issue = this.issue(id);
      return issue === undefined ||
        issue.deleted === true ||
        // Undocumented whether an issue shows when its repository turned issues off; the stub takes the stricter answer.
        this.repositoryOf(issue).issuesOff === true ||
        (!this.visible(req, issue.repository) &&
          this.repositoryOf(issue).private)
        ? undefined
        : this.graphIssue(
            issue,
            (where) => !where.private || this.visible(req, where.node),
          );
    };
    const seesPull = (where: Repository): boolean =>
      !where.private || this.visible(req, where.node);
    if (operation === "PullRequests") {
      const found = nodes(body.variables["ids"], (id) => {
        const pr = this.pulls.find(
          (one) => one.node === id && one.deleted !== true,
        );
        return pr === undefined || !seesPull(this.repositoryOf(pr))
          ? undefined
          : this.graphPull(pr, seesPull, 0, withCommits);
      });
      (body.variables["ids"] as string[]).forEach((id, at) => {
        if (!this.pullsForbidden.has(id) || found[at] === null) return;
        found[at] = null;
        errors.push({
          type: "FORBIDDEN",
          message: "Resource not accessible by integration",
          path: ["nodes", at],
        });
      });
      refuseChecks(found, ["nodes"]);
      answer({ nodes: found });
      return;
    }
    if (operation === "CheckContexts") {
      const pr = this.pulls.find(
        (one) => `SCR_${one.node}` === body.variables["id"],
      );
      send(200, {
        data: {
          node:
            pr === undefined || !seesPull(this.repositoryOf(pr))
              ? null
              : {
                  contexts: this.checkPage(pr, Number(body.variables["after"])),
                },
        },
      });
      return;
    }
    if (operation === "ClosingIssues") {
      const pr = this.pulls.find(
        (one) => one.node === body.variables["id"] && one.deleted !== true,
      );
      send(200, {
        data: {
          node:
            pr === undefined || !seesPull(this.repositoryOf(pr))
              ? null
              : this.graphPull(pr, seesPull, Number(body.variables["after"])),
        },
      });
      return;
    }
    if (operation === "PullRequestList" || operation === "PullRequestNumber") {
      const repository = this.repositories.find(
        (one) =>
          one.owner === body.variables["owner"] &&
          one.name === body.variables["name"] &&
          this.visible(req, one.node),
      );
      if (repository === undefined || this.missingPullRepository) {
        send(200, { data: { repository: null } });
        return;
      }
      if (
        operation === "PullRequestList" &&
        this.pullRepositoriesForbidden.has(repository.node)
      ) {
        send(200, {
          data: { repository: null },
          errors: [
            {
              type: "FORBIDDEN",
              message: "Resource not accessible by integration",
              path: ["repository"],
            },
          ],
        });
        return;
      }
      if (
        operation === "PullRequestList" &&
        this.pullListsRefused.has(repository.node)
      ) {
        send(403, { message: "Resource not accessible by integration" });
        return;
      }
      if (operation === "PullRequestNumber") {
        const pr = this.pulls.find(
          (one) =>
            one.repository === repository.node &&
            one.number === body.variables["number"] &&
            one.deleted !== true,
        );
        send(200, {
          data: {
            repository: {
              pullRequest: pr === undefined ? null : { id: pr.node },
            },
          },
        });
        return;
      }
      const states = body.variables["states"] as string[];
      const all = this.pulls
        .filter(
          (one) =>
            one.repository === repository.node &&
            one.deleted !== true &&
            states.includes(one.pr_state.toUpperCase()),
        )
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      const after = Number(body.variables["after"] ?? 0);
      const page = all
        .slice(after, after + this.pullPageSize)
        .map((pr) => this.graphPull(pr, seesPull, 0, withCommits));
      refuseChecks(page, ["repository", "pullRequests", "nodes"]);
      answer({
        repository: {
          pullRequests: {
            nodes: page,
            pageInfo: {
              hasNextPage: all.length > after + this.pullPageSize,
              endCursor: String(after + this.pullPageSize),
            },
          },
        },
      });
      return;
    }
    if (operation === "ClosedBy") {
      send(200, {
        data: {
          nodes: nodes(body.variables["ids"], (id) => {
            const issue = this.issue(id);
            if (issue === undefined || !seesPull(this.repositoryOf(issue)))
              return undefined;
            const pr = this.pulls.find((one) => one.node === issue.closed_by);
            return {
              __typename: "Issue",
              id: issue.node,
              state: issue.state.toUpperCase(),
              timelineItems: {
                nodes: [
                  {
                    closer:
                      pr !== undefined && seesPull(this.repositoryOf(pr))
                        ? {
                            __typename: "PullRequest",
                            id: pr.node,
                            url: `${this.address(this.repositoryOf(pr))}/pull/${String(pr.number)}`,
                            repository: { id: pr.repository },
                          }
                        : null,
                  },
                ],
              },
            };
          }),
        },
      });
      return;
    }
    if (operation === "Closes") {
      const issue = this.issue(String(body.variables["id"]));
      if (this.historyRefused || issue === undefined) {
        send(
          200,
          this.historyRefused
            ? refusal("Resource not accessible by integration")
            : notFound,
        );
        return;
      }
      send(200, {
        data: {
          node: {
            timelineItems: {
              nodes: (issue.history ?? []).slice(-2).map((one) => ({
                __typename:
                  one.event === "closed" ? "ClosedEvent" : "ReopenedEvent",
                actor: one.actor === null ? null : this.author(one.actor),
              })),
            },
          },
        },
      });
      return;
    }
    if (
      operation === "Issues" ||
      operation === "Relations" ||
      operation === "FileIssues"
    ) {
      const data = { nodes: nodes(body.variables["ids"], issueNode) };
      send(200, { data, ...(errors.length > 0 && { errors }) });
      return;
    }
    if (operation === "RelatedIssues") {
      const issue = this.issue(String(body.variables["id"]));
      if (issue === undefined) {
        send(200, notFound);
        return;
      }
      const full = this.graphIssue(
        issue,
        (where) => !where.private || this.visible(req, where.node),
      );
      const saved = this.relatedPageSize;
      this.relatedPageSize = Number.MAX_SAFE_INTEGER;
      const all = this.graphIssue(
        issue,
        (where) => !where.private || this.visible(req, where.node),
      )["relatesTo"] as { nodes: unknown[] };
      this.relatedPageSize = saved;
      const after = Number(body.variables["after"]);
      send(200, {
        data: {
          node: {
            ...full,
            relatesTo: {
              nodes: all.nodes.slice(after, after + saved),
              pageInfo: {
                hasNextPage: all.nodes.length > after + saved,
                endCursor: String(after + saved),
              },
            },
          },
        },
      });
      return;
    }
    if (operation === "Comments" || operation === "FileComments") {
      const data = {
        nodes: nodes(body.variables["ids"], (id) => {
          const comment = this.comments.find((one) => one.node === id);
          const issue =
            comment === undefined ? undefined : this.issue(comment.issue);
          if (
            comment === undefined ||
            comment.deleted === true ||
            issue === undefined ||
            !this.visible(req, issue.repository)
          ) {
            return undefined;
          }
          const repository = this.repositoryOf(issue);
          return {
            __typename: "IssueComment",
            id: comment.node,
            body: comment.body,
            url: `${this.address(repository)}/issues/${String(issue.number)}#issuecomment-${String(comment.id)}`,
            createdAt: comment.created_at,
            updatedAt: comment.updated_at,
            author: this.author(comment.user),
            issue: {
              id: issue.node,
              repository: {
                id: repository.node,
                nameWithOwner: `${repository.owner}/${repository.name}`,
              },
            },
          };
        }),
      };
      send(200, { data, ...(errors.length > 0 && { errors }) });
      return;
    }
    if (operation === "Homes") {
      const discussed = this.allows(req, "read", "discussions");
      const homes = (body.variables["ids"] as string[]).map((id, at) => {
        const discussion =
          this.discussion(id) ??
          this.discussion(
            this.discussionComments.find(
              (one) => one.node === id && one.deleted !== true,
            )?.discussion ?? "",
          );
        const found =
          discussion ??
          this.issue(id) ??
          this.pulls.find((one) => one.node === id) ??
          this.issue(
            this.comments.find((one) => one.node === id && !one.deleted)
              ?.issue ?? "",
          );
        const home =
          found?.deleted === true || found === undefined
            ? undefined
            : this.repositoryByNode(found.repository);
        const isRefused =
          discussion !== undefined && home?.private === true && !discussed;
        if (
          home !== undefined &&
          !isRefused &&
          (!home.private || this.visible(req, home.node))
        ) {
          const repository = { id: home.node };
          return this.discussionComments.some((one) => one.node === id)
            ? { discussion: { repository } }
            : { repository };
        }
        errors.push({
          type: isRefused ? "FORBIDDEN" : "NOT_FOUND",
          message: isRefused
            ? "Resource not accessible by integration"
            : `Could not resolve to a node with the global id of '${id}'`,
          path: ["nodes", at],
        });
        return null;
      });
      answer({ nodes: homes });
      return;
    }
    if (operation === "Repositories") {
      const data = {
        nodes: nodes(body.variables["ids"], (id) => {
          const repository = this.repositories.find((one) => one.node === id);
          return repository === undefined ||
            (!this.visible(req, id) && repository.private)
            ? undefined
            : {
                __typename: "Repository",
                id,
                nameWithOwner: `${repository.owner}/${repository.name}`,
                hasIssuesEnabled: repository.issuesOff !== true,
                hasDiscussionsEnabled: repository.discussionsOff !== true,
                issues: {
                  totalCount: this.issues.filter(
                    (one) =>
                      one.repository === id &&
                      one.pull !== true &&
                      one.deleted !== true &&
                      one.movedTo === undefined &&
                      one.state === "open",
                  ).length,
                },
              };
        }),
      };
      send(200, { data, ...(errors.length > 0 && { errors }) });
      return;
    }
    if (operation === "Numbers") {
      const repository = this.repositories.find(
        (one) =>
          one.owner === body.variables["owner"] &&
          one.name === body.variables["name"] &&
          this.visible(req, one.node),
      );
      const found: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(body.variables)) {
        if (!key.startsWith("n")) continue;
        const issue = this.issues.find(
          (one) =>
            one.repository === repository?.node &&
            one.number === value &&
            one.movedTo === undefined,
        );
        found[`i${key.slice(1)}`] =
          issue === undefined ? null : { id: issue.node };
      }
      send(200, {
        data: { repository: repository === undefined ? null : found },
      });
      return;
    }
    if (
      this.discussionQuery(
        req,
        operation,
        body.variables,
        send,
        nodes,
        body.query.includes("comments("),
      )
    ) {
      return;
    }
    if (this.mutate(req, operation, body.variables, send, limit)) return;
    send(200, {
      errors: [{ type: "UNKNOWN", message: `no ${String(operation)}` }],
    });
  }
}

function refusal(message: string): {
  errors: { type: string; message: string }[];
} {
  return { errors: [{ type: "UNPROCESSABLE", message }] };
}

const notFound = {
  data: null,
  errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node" }],
};

const forbidden = {
  data: null,
  errors: [
    { type: "FORBIDDEN", message: "Resource not accessible by integration" },
  ],
};

const unavailable = {
  data: null,
  errors: [{ type: "SERVICE_UNAVAILABLE", message: "Try again later" }],
};

function isMutation(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    /^\s*mutation\b/.test(String((body as { query?: unknown }).query))
  );
}
