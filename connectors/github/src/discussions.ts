import { GraphqlResponseError } from "@octokit/graphql";
import { RequestError } from "@octokit/request-error";
import type {
  RunContext,
  SettingsDeclaration,
  State,
} from "@withmarfa/connector";
import {
  commentType,
  discussionCommentEntry,
  discussionEntry,
  discussionType,
  inRepository,
  linkOf,
  type Discussion,
  type DiscussionComment,
  type Row,
} from "./entries.js";
import { batches, query, reads, type Client } from "./github.js";
import { loginOf } from "./graph.js";
import {
  commentsUnder,
  listingOnce,
  provenIn,
  rowsIn,
  type HomesOf,
  type Placing,
} from "./placed.js";
import { isPostedIn } from "./unsettled.js";

// Asked a little early, so a discussion GitHub shows late under an earlier time is still read.
const overlap = 5 * 60 * 1000;

const discussionFields = `
  id number title body url closed stateReason isAnswered locked
  createdAt updatedAt
  author { login __typename }
  category { name }
  repository { id nameWithOwner }
`;

const commentFields = `
  id body url createdAt updatedAt deletedAt
  author { login __typename }
  replyTo { id }
`;

const whereFields = "discussion { id repository { id nameWithOwner } }";

// Asked with the discussion so a read is one request where they fit; fewer than GitHub allows keeps the query's cost down.
const commentsFirst = 20;
const repliesFirst = 10;
const inlineComments = `comments(first: ${String(commentsFirst)}) {
  nodes { ${commentFields} replies(first: ${String(repliesFirst)}) { nodes { ${commentFields} } pageInfo { hasNextPage endCursor } } }
  pageInfo { hasNextPage endCursor }
}`;

export interface Page<T> {
  nodes: (T | null)[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

interface Author {
  login: string;
  __typename: string;
}

export interface GraphDiscussion {
  __typename?: string;
  id: string;
  number: number;
  title: string;
  body: string;
  url: string;
  closed: boolean;
  stateReason: string | null;
  isAnswered: boolean;
  locked: boolean;
  createdAt: string;
  updatedAt: string;
  author: Author | null;
  category: { name: string };
  repository: { id: string; nameWithOwner: string };
  comments?: Page<GraphComment>;
}

export interface GraphComment {
  __typename?: string;
  id: string;
  body: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  author: Author | null;
  replyTo: { id: string } | null;
  replies?: Page<GraphComment>;
  discussion?: {
    id: string;
    repository: { id: string; nameWithOwner: string };
  };
}

interface Repository {
  node: string;
  name: string;
}

function discussionOf(node: GraphDiscussion): Discussion {
  return {
    node: node.id,
    number: node.number,
    title: node.title,
    body: node.body,
    url: node.url,
    open: !node.closed,
    reason: node.stateReason === null ? null : node.stateReason.toLowerCase(),
    answered: node.isAnswered,
    locked: node.locked,
    category: node.category.name,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    author: loginOf(node.author),
    repository: {
      node: node.repository.id,
      name: node.repository.nameWithOwner,
    },
  };
}

function commentOf(
  node: GraphComment,
  discussion: string,
  repository: Repository,
): DiscussionComment {
  return {
    node: node.id,
    body: node.body,
    url: node.url,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    deleted: node.deletedAt !== null,
    author: loginOf(node.author),
    discussion,
    replyTo: node.replyTo?.id ?? null,
    repository,
  };
}

function advance(
  page: Page<unknown>,
  seen: Set<string>,
  what: string,
): string | undefined {
  if (!page.pageInfo.hasNextPage) return undefined;
  const cursor = page.pageInfo.endCursor;
  if (cursor === null || seen.has(cursor))
    throw new Error(`GitHub did not advance its ${what} cursor`);
  seen.add(cursor);
  return cursor;
}

export class DiscussionsRefused extends Error {
  override name = "DiscussionsRefused";
}

export function discussionsRefusal(error: unknown): string | undefined {
  if (error instanceof DiscussionsRefused) return error.message;
  if (
    error instanceof RequestError &&
    error.status === 422 &&
    error.request.url.endsWith("/access_tokens")
  )
    return "the App's installation has not accepted the Discussions permission";
  if (
    error instanceof GraphqlResponseError &&
    error.errors?.some((one) => one.type === "FORBIDDEN") === true
  )
    return error.errors.map((one) => one.message).join("; ");
  return undefined;
}

interface Read {
  found: Discussion[];
  first: Map<string, Page<GraphComment>>;
}

async function readNodes(
  octokit: Client,
  ids: readonly string[],
  withComments: boolean,
): Promise<Read> {
  const read: Read = { found: [], first: new Map() };
  for (const batch of batches([...new Set(ids)])) {
    const answer = (await query(
      octokit,
      `query DiscussionNodes($ids: [ID!]!) {
        nodes(ids: $ids) { __typename ... on Discussion { ${discussionFields} ${withComments ? inlineComments : ""} } }
      }`,
      { ids: batch },
    )) as { nodes: (GraphDiscussion | null)[] };
    for (const node of answer.nodes) {
      if (node?.__typename !== "Discussion") continue;
      read.found.push(discussionOf(node));
      if (node.comments !== undefined) read.first.set(node.id, node.comments);
    }
  }
  return read;
}

export async function discussionsByNode(
  octokit: Client,
  ids: readonly string[],
): Promise<Discussion[]> {
  return (await readNodes(octokit, ids, false)).found;
}

export async function discussionCommentsByNode(
  octokit: Client,
  ids: readonly string[],
): Promise<DiscussionComment[]> {
  const found: DiscussionComment[] = [];
  for (const batch of batches([...new Set(ids)])) {
    const answer = (await query(
      octokit,
      `query DiscussionCommentNodes($ids: [ID!]!) {
        nodes(ids: $ids) { __typename ... on DiscussionComment { ${commentFields} ${whereFields} } }
      }`,
      { ids: batch },
    )) as { nodes: (GraphComment | null)[] };
    for (const node of answer.nodes) {
      if (
        node?.__typename !== "DiscussionComment" ||
        node.discussion === undefined
      )
        continue;
      found.push(
        commentOf(node, node.discussion.id, {
          node: node.discussion.repository.id,
          name: node.discussion.repository.nameWithOwner,
        }),
      );
    }
  }
  return found;
}

export async function commentsOf(
  octokit: Client,
  discussion: { node: string; repository: Repository },
  first?: Page<GraphComment>,
): Promise<DiscussionComment[] | undefined> {
  const found: DiscussionComment[] = [];
  const add = (node: GraphComment): void => {
    found.push(commentOf(node, discussion.node, discussion.repository));
  };
  const take = async (page: Page<GraphComment>): Promise<void> => {
    for (const top of page.nodes) {
      if (top === null) continue;
      add(top);
      let replies = top.replies;
      const cursors = new Set<string>();
      while (replies !== undefined) {
        for (const reply of replies.nodes) if (reply !== null) add(reply);
        const next = advance(replies, cursors, "discussion reply");
        if (next === undefined) break;
        const more = (await query(
          octokit,
          `query DiscussionReplies($id: ID!, $after: String) {
            node(id: $id) { ... on DiscussionComment { replies(first: 50, after: $after) {
              nodes { ${commentFields} } pageInfo { hasNextPage endCursor }
            } } }
          }`,
          { id: top.id, after: next },
        )) as { node: { replies?: Page<GraphComment> } | null };
        replies = more.node?.replies;
      }
    }
  };
  let after: string | null = null;
  let page = first;
  const seen = new Set<string>();
  for (;;) {
    if (page === undefined) {
      const answer = (await query(
        octokit,
        `query DiscussionComments($id: ID!, $after: String) {
          node(id: $id) { ... on Discussion { comments(first: 50, after: $after) {
            nodes { ${commentFields} replies(first: 50) { nodes { ${commentFields} } pageInfo { hasNextPage endCursor } } }
            pageInfo { hasNextPage endCursor }
          } } }
        }`,
        { id: discussion.node, after },
      )) as { node: { comments?: Page<GraphComment> } | null };
      page = answer.node?.comments;
      if (page === undefined) return undefined;
    }
    await take(page);
    after = advance(page, seen, "discussion comment") ?? null;
    if (after === null) return found;
    page = undefined;
  }
}

export async function listDiscussions(
  octokit: Client,
  owner: string,
  name: string,
  since?: string,
): Promise<{ enabled: boolean } & Read> {
  const read: Read = { found: [], first: new Map() };
  const found = read.found;
  let after: string | null = null;
  const seen = new Set<string>();
  for (;;) {
    const answer = (await query(
      octokit,
      `query DiscussionList($owner: String!, $name: String!, $after: String) {
        repository(owner: $owner, name: $name) {
          hasDiscussionsEnabled
          discussions(first: 50, after: $after, orderBy: {field: UPDATED_AT, direction: DESC}) {
            nodes { ${discussionFields} ${inlineComments} } pageInfo { hasNextPage endCursor }
          }
        }
      }`,
      { owner, name, after },
    )) as {
      repository: {
        hasDiscussionsEnabled: boolean;
        discussions: Page<GraphDiscussion>;
      } | null;
    };
    if (answer.repository === null)
      throw new DiscussionsRefused(
        `GitHub does not show ${owner}/${name} to the token that reads Discussions`,
      );
    if (!answer.repository.hasDiscussionsEnabled)
      return { enabled: false, found: [], first: new Map() };
    const page = answer.repository.discussions;
    let older = false;
    for (const node of page.nodes) {
      if (node === null) continue;
      if (since !== undefined && node.updatedAt < since) {
        older = true;
        break;
      }
      found.push(discussionOf(node));
      if (node.comments !== undefined) read.first.set(node.id, node.comments);
    }
    if (older) return { enabled: true, ...read };
    after = advance(page, seen, "discussion") ?? null;
    if (after === null) return { enabled: true, ...read };
  }
}

// False where GitHub does not show the repository to the token.
async function discussionsOn(
  octokit: Client,
  fullName: string,
): Promise<boolean> {
  const [owner = "", name = ""] = fullName.split("/");
  const answer = (await query(
    octokit,
    `query DiscussionsSwitch($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) { hasDiscussionsEnabled }
    }`,
    { owner, name },
  )) as { repository: { hasDiscussionsEnabled: boolean } | null };
  return answer.repository?.hasDiscussionsEnabled === true;
}

export async function discussionCategories(
  octokit: Client,
  owner: string,
  name: string,
): Promise<{ id: string; name: string }[]> {
  const found: { id: string; name: string }[] = [];
  let after: string | null = null;
  const seen = new Set<string>();
  for (;;) {
    const answer = (await query(
      octokit,
      `query DiscussionCategories($owner: String!, $name: String!, $after: String) {
        repository(owner: $owner, name: $name) {
          discussionCategories(first: 50, after: $after) {
            nodes { id name } pageInfo { hasNextPage endCursor }
          }
        }
      }`,
      { owner, name, after },
    )) as {
      repository: {
        discussionCategories: Page<{ id: string; name: string }>;
      } | null;
    };
    if (answer.repository === null)
      throw new DiscussionsRefused(
        `GitHub does not show ${owner}/${name} to the token that reads Discussions`,
      );
    const page = answer.repository.discussionCategories;
    for (const node of page.nodes) if (node !== null) found.push(node);
    after = advance(page, seen, "discussion category") ?? null;
    if (after === null) return found;
  }
}

const mutations = {
  create: `mutation CreateDiscussion($repositoryId: ID!, $categoryId: ID!, $title: String!, $body: String!) {
    createDiscussion(input: {repositoryId: $repositoryId, categoryId: $categoryId, title: $title, body: $body}) {
      discussion { ${discussionFields} }
    }
  }`,
  update: `mutation UpdateDiscussion($id: ID!, $title: String, $body: String) {
    updateDiscussion(input: {discussionId: $id, title: $title, body: $body}) {
      discussion { ${discussionFields} }
    }
  }`,
  close: `mutation CloseDiscussion($id: ID!, $reason: DiscussionCloseReason) {
    closeDiscussion(input: {discussionId: $id, reason: $reason}) {
      discussion { ${discussionFields} }
    }
  }`,
  reopen: `mutation ReopenDiscussion($id: ID!) {
    reopenDiscussion(input: {discussionId: $id}) {
      discussion { ${discussionFields} }
    }
  }`,
  comment: `mutation AddDiscussionComment($discussionId: ID!, $replyToId: ID, $body: String!) {
    addDiscussionComment(input: {discussionId: $discussionId, replyToId: $replyToId, body: $body}) {
      comment { ${commentFields} ${whereFields} }
    }
  }`,
  edit: `mutation UpdateDiscussionComment($id: ID!, $body: String!) {
    updateDiscussionComment(input: {commentId: $id, body: $body}) {
      comment { ${commentFields} ${whereFields} }
    }
  }`,
  delete: `mutation DeleteDiscussionComment($id: ID!) {
    deleteDiscussionComment(input: {id: $id}) { comment { id } }
  }`,
};

type Closing = "RESOLVED" | "OUTDATED" | "DUPLICATE";

// A create is never retried blind: one that landed would be made twice.
const once = { request: { retries: 0 } };

export async function createDiscussion(
  octokit: Client,
  input: {
    repositoryId: string;
    categoryId: string;
    title: string;
    body: string;
  },
): Promise<Discussion> {
  const answer = await octokit.graphql<{
    createDiscussion: { discussion: GraphDiscussion };
  }>(mutations.create, { ...input, ...once });
  return discussionOf(answer.createDiscussion.discussion);
}

export async function updateDiscussion(
  octokit: Client,
  id: string,
  patch: { title?: string; body?: string },
): Promise<Discussion> {
  const answer = await octokit.graphql<{
    updateDiscussion: { discussion: GraphDiscussion };
  }>(mutations.update, { id, ...patch });
  return discussionOf(answer.updateDiscussion.discussion);
}

export async function closeDiscussion(
  octokit: Client,
  id: string,
  reason: Closing,
): Promise<Discussion> {
  const answer = await octokit.graphql<{
    closeDiscussion: { discussion: GraphDiscussion };
  }>(mutations.close, { id, reason });
  return discussionOf(answer.closeDiscussion.discussion);
}

export async function reopenDiscussion(
  octokit: Client,
  id: string,
): Promise<Discussion> {
  const answer = await octokit.graphql<{
    reopenDiscussion: { discussion: GraphDiscussion };
  }>(mutations.reopen, { id });
  return discussionOf(answer.reopenDiscussion.discussion);
}

function answered(node: GraphComment): DiscussionComment {
  if (node.discussion === undefined)
    throw new Error("GitHub's answer named no discussion for the comment");
  return commentOf(node, node.discussion.id, {
    node: node.discussion.repository.id,
    name: node.discussion.repository.nameWithOwner,
  });
}

export async function addDiscussionComment(
  octokit: Client,
  input: { discussionId: string; replyToId?: string; body: string },
): Promise<DiscussionComment> {
  const answer = await octokit.graphql<{
    addDiscussionComment: { comment: GraphComment };
  }>(mutations.comment, { ...input, ...once });
  return answered(answer.addDiscussionComment.comment);
}

export async function updateDiscussionComment(
  octokit: Client,
  id: string,
  body: string,
): Promise<DiscussionComment> {
  const answer = await octokit.graphql<{
    updateDiscussionComment: { comment: GraphComment };
  }>(mutations.edit, { id, body });
  return answered(answer.updateDiscussionComment.comment);
}

// GraphQL answers NOT_FOUND alike for a gone comment and one the App may not touch: gone only where the comment no longer reads in a repository that still does. One that GitHub keeps blank for its replies answers a second delete with FORBIDDEN.
export async function deleteDiscussionComment(
  octokit: Client,
  id: string,
  where: { owner: string; repo: string },
): Promise<void> {
  try {
    await octokit.graphql(mutations.delete, { id });
  } catch (error) {
    if (!(error instanceof GraphqlResponseError)) throw error;
    const [left] = await discussionCommentsByNode(octokit, [id]);
    if (
      left?.deleted === true ||
      (left === undefined &&
        error.errors?.every((one) => one.type === "NOT_FOUND") === true &&
        (await reads(octokit, where.owner, where.repo)))
    ) {
      return;
    }
    throw error;
  }
}

const repostedKey = "reposted";

// By each comment that GitHub keeps blank for its replies, the one posted in its place.
export type Reposted = Readonly<Record<string, string>>;

export function repostedIn(state: Pick<State, "get">): Reposted {
  return (state.get(repostedKey) ?? {}) as Reposted;
}

export function noteReposted(
  state: State,
  from: string,
  to: string,
  isBlank: boolean,
): void {
  const held = Object.entries(repostedIn(state)).map(([blank, now]) => [
    blank,
    now === from ? to : now,
  ]);
  // The new comment stands even where the rest of the run fails.
  state.setFromRead(
    repostedKey,
    Object.fromEntries([...held, ...(isBlank ? [[from, to]] : [])]),
  );
}

// GitHub names a blank comment as the one its replies answer for good, and lists it beside the one posted in its place.
async function withoutBlanks(
  context: Pick<Placing, "known">,
  comments: readonly DiscussionComment[],
  reposted: Reposted,
): Promise<DiscussionComment[]> {
  const blanks = new Set(
    comments.flatMap((one) => (one.deleted ? [one.node] : [])),
  );
  if (blanks.size === 0) return [...comments];
  const now = (blank: string): string => reposted[blank] ?? blank;
  const answersBlank = ({ replyTo }: DiscussionComment): boolean =>
    blanks.has(replyTo ?? "");
  const known = await context.known(commentType, [
    ...[...blanks].map(now),
    ...comments.filter(answersBlank).map((one) => one.node),
  ]);
  return comments
    .filter((one) => !one.deleted)
    .map((one) => {
      if (!answersBlank(one)) return one;
      const to = now(one.replyTo ?? "");
      return {
        ...one,
        replyTo: known.has(to) ? to : known.has(one.node) ? undefined : null,
      };
    });
}

type Reading = Placing &
  Pick<
    RunContext<SettingsDeclaration>,
    "upsert" | "archive" | "log" | "hints" | "pendingOutbound"
  >;

async function heldComments(
  context: Pick<Reading, "linkedEach">,
  discussion: string,
): Promise<string[]> {
  return (await commentsUnder(context, discussionType, [discussion])).flatMap(
    (row) => linkOf(row) ?? [],
  );
}

// Read before anything is written: rows written by this run have no connection yet.
async function heldOn(
  context: Placing,
  rows: readonly Row[],
): Promise<Map<string, string[]>> {
  const held = new Map<string, string[]>();
  for (const row of rows) {
    const link = linkOf(row);
    if (link === undefined) continue;
    held.set(link, await heldComments(context, link));
  }
  return held;
}

function ordered(comments: readonly DiscussionComment[]): DiscussionComment[] {
  // Parents first, so a reply never names a comment the batch lacks yet.
  return [
    ...comments.filter((one) => one.replyTo === null),
    ...comments.filter((one) => one.replyTo !== null),
  ];
}

async function write(
  context: Reading,
  discussions: readonly Discussion[],
  comments: ReadonlyMap<string, readonly DiscussionComment[]>,
  hidden: boolean,
  reposted: Reposted,
): Promise<void> {
  const isPosted = isPostedIn(context);
  await context.upsert(
    discussionType,
    discussions.map((one) => discussionEntry(one, hidden)),
  );
  await context.upsert(
    commentType,
    ordered(
      await withoutBlanks(
        context,
        [...comments.values()].flat().filter(({ body }) => !isPosted(body)),
        reposted,
      ),
    ).map((one) => discussionCommentEntry(one, hidden)),
  );
}

function absentFrom(
  held: ReadonlyMap<string, readonly string[]>,
  comments: ReadonlyMap<string, readonly DiscussionComment[]>,
): Map<string, string> {
  const absent = new Map<string, string>();
  for (const [link, read] of comments) {
    const shown = new Set(
      read.flatMap((one) => (one.deleted ? [] : [one.node])),
    );
    for (const comment of held.get(link) ?? [])
      if (!shown.has(comment)) absent.set(comment, link);
  }
  return absent;
}

// One that GitHub keeps blank for its replies is gone too.
async function confirmedGone(
  octokit: Client,
  absent: readonly string[],
): Promise<string[]> {
  const alive = new Set(
    (await discussionCommentsByNode(octokit, absent)).flatMap((one) =>
      one.deleted ? [] : [one.node],
    ),
  );
  return absent.filter((link) => !alive.has(link));
}

async function missingComments(
  octokit: Client,
  held: ReadonlyMap<string, readonly string[]>,
  comments: ReadonlyMap<string, readonly DiscussionComment[]>,
): Promise<string[]> {
  return confirmedGone(octokit, [...absentFrom(held, comments).keys()]);
}

// An edit to a comment does not move its discussion's time, so only the full read and a delivery find it.
export async function syncDiscussions(
  context: Reading,
  octokit: Client,
  where: {
    node: string;
    owner: string;
    name: string;
    hidden: boolean;
    reposted: Reposted;
  },
  last: { since: string } | undefined,
  full: boolean,
  homesOf: HomesOf,
): Promise<{ since: string } | undefined> {
  const everything = full || last === undefined;
  const started = new Date().toISOString();
  const listing = await listDiscussions(
    octokit,
    where.owner,
    where.name,
    everything
      ? undefined
      : new Date(Date.parse(last.since) - overlap).toISOString(),
  );
  if (!listing.enabled) return undefined;
  const repository = {
    node: where.node,
    name: `${where.owner}/${where.name}`,
  };
  const rows = everything
    ? await rowsIn(context, discussionType, repository)
    : [];
  const held = everything ? await heldOn(context, rows) : undefined;
  if (held !== undefined && context.drops(discussionType, inRepository))
    for (const { node } of listing.found)
      if (!held.has(node)) held.set(node, await heldComments(context, node));
  const comments = new Map<string, DiscussionComment[]>();
  for (const one of listing.found) {
    const read = await commentsOf(
      octokit,
      { node: one.node, repository },
      listing.first.get(one.node),
    );
    if (read !== undefined) comments.set(one.node, read);
  }
  await write(
    context,
    listing.found.filter((one) => comments.has(one.node)),
    comments,
    where.hidden,
    where.reposted,
  );
  if (held !== undefined) {
    await archiveGone(context, octokit, held, comments, listing.found, (gone) =>
      provenIn(
        context,
        homesOf,
        discussionType,
        repository,
        rows.filter((row) => gone.has(linkOf(row) ?? "")),
      ),
    );
  }
  return {
    since: listing.found.reduce(
      (latest, one) => (one.updatedAt > latest ? one.updatedAt : latest),
      last?.since ?? started,
    ),
  };
}

async function archiveGone(
  context: Reading,
  octokit: Client,
  held: ReadonlyMap<string, readonly string[]>,
  comments: ReadonlyMap<string, readonly DiscussionComment[]>,
  listed: readonly Discussion[],
  proven: (gone: ReadonlySet<string>) => Promise<Row[]>,
): Promise<void> {
  const returned = new Set(listed.map((one) => one.node));
  const absent = [...held.keys()].filter((link) => !returned.has(link));
  const still = new Set(
    (await discussionsByNode(octokit, absent)).map((one) => one.node),
  );
  const goneDiscussions = (
    await proven(new Set(absent.filter((link) => !still.has(link))))
  ).flatMap((row) => linkOf(row) ?? []);
  const goneComments = goneDiscussions.flatMap((link) => held.get(link) ?? []);
  await context.archive(commentType, [
    ...goneComments,
    ...(await missingComments(octokit, held, comments)),
  ]);
  await context.archive(discussionType, goneDiscussions);
  if (goneDiscussions.length > 0) {
    context.log.info(
      `${String(goneDiscussions.length)} discussion${goneDiscussions.length === 1 ? "" : "s"} GitHub no longer returns, and their comments, archived`,
    );
  }
}

export async function readNamedDiscussions(
  context: Reading,
  ids: ReadonlySet<string>,
  where: {
    listed: ReadonlyMap<
      string,
      { repository: { full_name: string }; installation: number }
    >;
    synced: ReadonlySet<string>;
    clients: ReadonlyMap<number, Client>;
    hidden: (node: string) => boolean;
    reposted: Reposted;
    deferred: boolean;
  },
): Promise<{ unseen: Set<string>; handled: Set<string> }> {
  const unseen = new Set(ids);
  const named = context.hints?.get(commentType) ?? new Set<string>();
  const handled = new Set<string>();
  const settle = (links: Iterable<string>): void => {
    for (const link of links) if (named.has(link)) handled.add(link);
  };
  const switches = new Map<string, boolean>();
  // A repository is judged by what its discussions leave out only while GitHub says it has Discussions on.
  const switchedOn = async (
    octokit: Client,
    fullName: string,
  ): Promise<boolean> => {
    let on = switches.get(fullName);
    if (on === undefined) {
      on = await discussionsOn(octokit, fullName);
      switches.set(fullName, on);
    }
    return on;
  };
  let refused = false;
  for (const [, octokit] of where.clients) {
    if (unseen.size === 0) break;
    let read: Read;
    try {
      read = await readNodes(octokit, [...unseen], true);
    } catch (error) {
      if (discussionsRefusal(error) === undefined) throw error;
      refused = true;
      continue;
    }
    const written: Discussion[] = [];
    const vanished: string[] = [];
    const comments = new Map<string, DiscussionComment[]>();
    for (const one of read.found) {
      unseen.delete(one.node);
      if (!where.synced.has(one.repository.node)) continue;
      const all = await commentsOf(octokit, one, read.first.get(one.node));
      if (all === undefined) {
        vanished.push(one.node);
        continue;
      }
      written.push(one);
      comments.set(one.node, all);
    }
    const held = new Map<string, string[]>();
    for (const one of written) {
      held.set(one.node, await heldComments(context, one.node));
    }
    for (const node of vanished) settle(await heldComments(context, node));
    for (const node of new Set(written.map((one) => one.repository.node))) {
      await write(
        context,
        written.filter((one) => one.repository.node === node),
        new Map(
          written
            .filter((one) => one.repository.node === node)
            .map((one) => [one.node, comments.get(one.node) ?? []]),
        ),
        where.hidden(node),
        where.reposted,
      );
    }
    for (const all of comments.values()) settle(all.map((one) => one.node));
    const repositoryOf = new Map(
      written.map((one) => [one.node, one.repository.name]),
    );
    try {
      const asked: string[] = [];
      for (const [link, discussion] of absentFrom(
        new Map(
          [...held].map(([link, all]) => [
            link,
            all.filter((one) => named.has(one)),
          ]),
        ),
        comments,
      )) {
        if (await switchedOn(octokit, repositoryOf.get(discussion) ?? "")) {
          asked.push(link);
        } else {
          settle([link]);
        }
      }
      await context.archive(commentType, await confirmedGone(octokit, asked));
      settle(asked);
    } catch (error) {
      if (discussionsRefusal(error) === undefined) throw error;
      refused = true;
    }
  }
  if (refused) {
    settle(named);
    return { unseen: new Set(), handled };
  }
  if (unseen.size === 0 || where.deferred) return { unseen, handled };
  const listing = listingOnce(context);
  for (const [node, { repository, installation }] of where.listed) {
    if (!where.synced.has(node)) continue;
    const octokit = where.clients.get(installation);
    if (octokit === undefined) continue;
    const held = await heldOn(
      listing,
      await rowsIn(listing, discussionType, {
        node,
        name: repository.full_name,
      }),
    );
    const gone = [...held.keys()].filter((link) => unseen.has(link));
    if (gone.length === 0) continue;
    settle(gone.flatMap((link) => held.get(link) ?? []));
    const [owner = "", name = ""] = repository.full_name.split("/");
    if (!(await reads(octokit, owner, name))) {
      context.log.condition(
        `repository-unreadable:${node}`,
        `${repository.full_name} is listed for the App but does not read, so its rows are left as they are`,
      );
      continue;
    }
    try {
      if (!(await switchedOn(octokit, repository.full_name))) continue;
    } catch (error) {
      if (discussionsRefusal(error) === undefined) throw error;
      continue;
    }
    // A delivery archives only what it named and names none of a discussion's comments: a discussion with any waits for the daily check.
    await context.archive(
      discussionType,
      gone.filter((link) => (held.get(link) ?? []).length === 0),
    );
    for (const link of gone) unseen.delete(link);
  }
  return { unseen: new Set(), handled };
}
