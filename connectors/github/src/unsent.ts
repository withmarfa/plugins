import { GraphqlResponseError } from "@octokit/graphql";
import { RequestError } from "@octokit/request-error";
import {
  takeTurns,
  type Entry,
  type RunContext,
  type SettingsDeclaration,
} from "@withmarfa/connector";
import { FetchTimedOut } from "@withmarfa/connector/fetch";
import { discussionCommentsByNode, discussionsByNode } from "./discussions.js";
import {
  commentEntry,
  commentType,
  discussionCommentEntry,
  discussionEntry,
  discussionType,
  issueEntry,
  issueType,
  linkOf,
  type Row,
} from "./entries.js";
import { fileNotes } from "./files.js";
import { rateLimited, type App, type Client } from "./github.js";
import { commentsByNode, issuesByNode } from "./graph.js";
import { whereOf } from "./placed.js";
import { doubt, notAllRead, type Part, type Reached } from "./reached.js";
import type { Kept } from "./read.js";
import { allKept, looker, refusal, refusedApp } from "./write.js";

type Context = RunContext<SettingsDeclaration>;

export const editsUnread = "edits-unread:";

const askedKey = "edits_asked";
// What one request for nodes takes.
const asksPerRun = 100;

const partsOf: Readonly<Record<string, readonly Part[]>> = {
  [issueType]: ["issues"],
  [discussionType]: ["discussions"],
  [commentType]: ["issues", "discussionComments"],
};

interface Edit {
  readonly type: string;
  readonly link: string;
  /** The repository its row names, `undefined` where the connector keeps none, or more than one, of that name. */
  readonly home: string | undefined;
  readonly parts: readonly Part[];
}

type Missing = Readonly<Partial<Record<Part, ReadonlySet<string>>>>;

/**
 * Holds each edit of an item this run did not read, so that none is sent over a later change on GitHub.
 * Reads some of those items by node ID, so that an edit does not wait for as long as the reason lasts.
 */
export async function readUnsent(
  context: Context,
  app: App,
  reached: Reached,
): Promise<void> {
  const kept = allKept(context);
  const missing = missingFrom(kept, reached);
  const edits = await editsIn(context, kept, missing);
  if (edits.length === 0) return;
  const lacks = (part: Part, home: string | undefined): boolean =>
    home === undefined
      ? missing[part] !== undefined
      : missing[part]?.has(home) === true;
  const read = reached.stopped
    ? new Set<string>()
    : await readByNode(
        context,
        app,
        reached.limited,
        kept,
        edits.filter(({ home, parts }) =>
          parts.some((part) => lacks(part, home)),
        ),
      );
  const held: Edit[] = [];
  const unsure = new Set<string>();
  for (const edit of edits) {
    const { home, link, parts } = edit;
    if (read.has(link)) continue;
    const unread = parts.every(
      (part) =>
        lacks(part, home) &&
        (home !== undefined || reached.read[part].size === 0),
    );
    if (unread) held.push(edit);
    else unsure.add(link);
  }
  doubt(context, unsure, reached);
  const waiting = new Map<string, number>();
  for (const { type, link, home } of held) {
    context.unread(type, [link]);
    waiting.set(home ?? "", (waiting.get(home ?? "") ?? 0) + 1);
  }
  for (const [home, count] of waiting)
    context.log.condition(
      `${editsUnread}${home}`,
      `${String(count)} ${count === 1 ? "change waits" : "changes wait"}: ${notAllRead(kept[home]?.name ?? "what they change")}`,
    );
}

function missingFrom(
  kept: Readonly<Record<string, Kept>>,
  { read, off }: Reached,
): Missing {
  const missing: Partial<Record<Part, ReadonlySet<string>>> = {};
  for (const part of ["issues", "discussions", "discussionComments"] as const) {
    const nodes = Object.entries(kept).flatMap(([node, one]) =>
      one.paused === true || read[part].has(node) || off[part].has(node)
        ? []
        : [node],
    );
    if (nodes.length > 0) missing[part] = new Set(nodes);
  }
  return missing;
}

/** The rows with a change to send, of the types of which the run left something unread. */
async function editsIn(
  context: Context,
  kept: Readonly<Record<string, Kept>>,
  missing: Missing,
): Promise<Edit[]> {
  const types = Object.entries(partsOf).filter(([, parts]) =>
    parts.some((part) => missing[part] !== undefined),
  );
  if (types.length === 0) return [];
  const homes = new Map<string, string | undefined>();
  for (const [node, one] of Object.entries(kept)) {
    const name = one.name.toLowerCase();
    homes.set(name, homes.has(name) ? undefined : node);
  }
  const unsent = await context.unsent();
  const edits: Edit[] = [];
  for (const [type, parts] of types) {
    const links = [...(unsent.get(type) ?? [])];
    if (links.length === 0) continue;
    const rows = new Map(
      (await context.inspect(type, { links })).items.map((row) => [
        linkOf(row),
        row,
      ]),
    );
    for (const link of links) {
      const row = rows.get(link);
      const name = row && whereOf(row).repository?.toLowerCase();
      edits.push({
        type,
        link,
        home: name === undefined ? undefined : homes.get(name),
        parts: (row && threadOf(type, row)) ?? parts,
      });
    }
  }
  return edits;
}

// The address of a comment says which kind of thread it is on.
function threadOf(type: string, row: Row): readonly Part[] | undefined {
  const { url } = row.properties;
  if (type !== commentType || typeof url !== "string") return undefined;
  if (/\/discussions\/\d+/.test(url)) return ["discussionComments"];
  return /\/(?:issues|pull)\/\d+/.test(url) ? ["issues"] : undefined;
}

interface Shown {
  readonly entry: Entry;
  readonly home: string;
}

interface Asking {
  readonly type: string;
  readonly part: Part;
  readonly access: "read" | "discussions";
  readonly ask: (
    octokit: Client,
    ids: readonly string[],
    kept: Readonly<Record<string, Kept>>,
  ) => Promise<Shown[]>;
}

const asks: readonly Asking[] = [
  {
    type: issueType,
    part: "issues",
    access: "read",
    ask: async (octokit, ids, kept) =>
      (await issuesByNode(octokit, ids)).map(({ issue, relations }) => ({
        entry: issueEntry(
          issue,
          relations,
          new Set(Object.keys(kept)),
          kept[issue.repository.node]?.private,
        ),
        home: issue.repository.node,
      })),
  },
  {
    type: commentType,
    part: "issues",
    access: "read",
    ask: async (octokit, ids, kept) =>
      (await commentsByNode(octokit, ids)).found.map((comment) => ({
        entry: commentEntry(comment, kept[comment.repository.node]?.private),
        home: comment.repository.node,
      })),
  },
  {
    type: discussionType,
    part: "discussions",
    access: "discussions",
    ask: async (octokit, ids, kept) =>
      (await discussionsByNode(octokit, ids)).map((one) => ({
        entry: discussionEntry(one, kept[one.repository.node]?.private),
        home: one.repository.node,
      })),
  },
  {
    type: commentType,
    part: "discussionComments",
    access: "discussions",
    ask: async (octokit, ids, kept) =>
      (await discussionCommentsByNode(octokit, ids)).map((one) => ({
        entry: discussionCommentEntry(one, kept[one.repository.node]?.private),
        home: one.repository.node,
      })),
  },
];

/** Reads some of these and hands over what GitHub shows. An installation whose limit ran low is asked for nothing. */
async function readByNode(
  context: Context,
  app: App,
  limited: ReadonlySet<number>,
  kept: Readonly<Record<string, Kept>>,
  edits: readonly Edit[],
): Promise<ReadonlySet<string>> {
  const read = new Set<string>();
  if (edits.length === 0) return read;
  const installations = new Set(
    Object.values(kept)
      .filter((one) => one.paused !== true && !limited.has(one.installation))
      .map((one) => one.installation),
  );
  if (installations.size === 0) return read;
  const turns = takeTurns(
    edits.map(({ link }) => link),
    context.state.get(askedKey),
  ).slice(0, asksPerRun);
  context.state.set(askedKey, turns.at(-1));
  const asked = new Set(turns);
  for (const installation of installations) {
    for (const { type, part, access, ask } of asks) {
      const ids = edits.flatMap(({ link, type: held, parts }) =>
        held === type &&
        parts.includes(part) &&
        asked.has(link) &&
        !read.has(link)
          ? [link]
          : [],
      );
      if (ids.length === 0) continue;
      let shown: Shown[];
      try {
        shown = await ask(
          looker(context, app, installation, access),
          ids,
          kept,
        );
      } catch (error) {
        context.signal.throwIfAborted();
        if (rateLimited(error)) break;
        if (refusedApp(error) || refusal(error) !== undefined) continue;
        if (!isUnanswered(error)) throw error;
        context.log.warn(
          `GitHub did not answer for each item changed in Marfa (${error.message}), so the change to the rest waits for a later run`,
        );
        return read;
      }
      const entries = shown.flatMap(({ entry, home }) =>
        kept[home] === undefined || kept[home].paused === true ? [] : [entry],
      );
      await context.upsert(
        type,
        access === "read" ? await fileNotes(context, type, entries) : entries,
      );
      for (const { source_id: link } of entries) read.add(link);
    }
  }
  return read;
}

const isUnanswered = (error: unknown): error is Error =>
  error instanceof RequestError ||
  error instanceof GraphqlResponseError ||
  error instanceof FetchTimedOut;
