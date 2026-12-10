import type { Delivery, Hint } from "@withmarfa/connector";
import {
  commentType,
  discussionType,
  issueType,
  pullRequestType,
} from "./entries.js";
import { releaseType, repositoryHint } from "./releases.js";

type Payload = Record<string, unknown>;

export const eventHeader = "x-github-event";

/** Events whose delivery makes a run read everything, whatever the payload says. */
export const everythingEvents: ReadonlySet<string> = new Set([
  "installation",
  "installation_repositories",
  "repository",
]);

function nodeOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const node = (value as Payload)["node_id"];
  return typeof node === "string" && node !== "" ? node : undefined;
}

function named(type: string, ...values: unknown[]): Hint[] {
  return values.flatMap((value) => {
    const id = nodeOf(value);
    return id === undefined ? [] : [{ type, id }];
  });
}

function pullRequestsFromCheck(
  value: unknown,
  repository: unknown,
): readonly Hint[] {
  if (typeof value !== "object" || value === null) return [];
  const prs = (value as Payload)["pull_requests"];
  if (!Array.isArray(prs)) return [];
  const repo = nodeOf(repository);
  return prs.flatMap((pr: unknown) => {
    const node = nodeOf(pr);
    if (node !== undefined) return [{ type: pullRequestType, id: node }];
    const number =
      typeof pr === "object" && pr !== null
        ? (pr as Payload)["number"]
        : undefined;
    return repo !== undefined &&
      typeof number === "number" &&
      Number.isSafeInteger(number) &&
      number > 0
      ? [{ type: pullRequestType, id: `number:${repo}:${String(number)}` }]
      : [];
  });
}

function issueEvent(payload: Payload): readonly Hint[] {
  const changes = payload["changes"] as Payload | undefined;
  return named(issueType, payload["issue"], changes?.["new_issue"]);
}

function issueCommentEvent(payload: Payload): readonly Hint[] {
  const issue = payload["issue"] as Payload | undefined;
  if (issue?.["pull_request"] !== undefined) return [];
  return [
    ...named(commentType, payload["comment"]),
    ...named(issueType, issue),
  ];
}

// The run reads the repository's releases, so a burst of deliveries for one release names one repository; the release is named too, since a run archives only what it was told of.
function releaseEvent(payload: Payload): readonly Hint[] {
  const repository = nodeOf(payload["repository"]);
  return [
    ...(repository === undefined
      ? []
      : [{ type: releaseType, id: `${repositoryHint}${repository}` }]),
    ...named(releaseType, payload["release"]),
  ];
}

function statusEvent(payload: Payload): readonly Hint[] {
  const repo = nodeOf(payload["repository"]);
  const sha = payload["sha"];
  return repo !== undefined &&
    typeof sha === "string" &&
    /^[a-f0-9]{6,64}$/i.test(sha)
    ? [{ type: pullRequestType, id: `commit:${repo}:${sha}` }]
    : [];
}

/** What each event other than an `everythingEvents` one names, the other half of the connector's inbound declaration. */
export const readers: ReadonlyMap<
  string,
  (payload: Payload) => readonly Hint[]
> = new Map([
  ["issues", issueEvent],
  ["issue_comment", issueCommentEvent],
  ["discussion", (payload) => named(discussionType, payload["discussion"])],
  // The run reads the named discussion with every comment and reply. The
  // comment is named too, since a run archives only what it was told of.
  [
    "discussion_comment",
    (payload) => [
      ...named(commentType, payload["comment"]),
      ...named(discussionType, payload["discussion"]),
    ],
  ],
  [
    "sub_issues",
    (payload) =>
      named(issueType, payload["sub_issue"], payload["parent_issue"]),
  ],
  [
    "issue_relates_to",
    (payload) => named(issueType, payload["issue"], payload["related_issue"]),
  ],
  [
    "issue_dependencies",
    (payload) =>
      named(issueType, payload["blocked_issue"], payload["blocking_issue"]),
  ],
  ["release", releaseEvent],
  [
    "pull_request",
    (payload) => named(pullRequestType, payload["pull_request"]),
  ],
  [
    "check_run",
    (payload) =>
      pullRequestsFromCheck(payload["check_run"], payload["repository"]),
  ],
  [
    "check_suite",
    (payload) =>
      pullRequestsFromCheck(payload["check_suite"], payload["repository"]),
  ],
  ["status", statusEvent],
]);

// The server stores a delivery that repeats the event header, so a differing
// repeat is read as everything: the first value alone could mark it processed.
function repeatsDiffer(delivery: Delivery): boolean {
  return (
    new Set(
      delivery.headers
        .filter(([name]) => name.toLowerCase() === eventHeader)
        .map(([, value]) => value),
    ).size > 1
  );
}

export function hints(delivery: Delivery): readonly Hint[] | "everything" {
  if (repeatsDiffer(delivery)) return "everything";
  const event = delivery.header(eventHeader);
  if (event !== undefined && everythingEvents.has(event)) return "everything";
  const payload = JSON.parse(
    new TextDecoder().decode(delivery.body),
  ) as Payload;
  return (
    (event === undefined ? undefined : readers.get(event))?.(payload) ?? []
  );
}
