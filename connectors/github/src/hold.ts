import {
  holdLimit,
  isBackSince,
  overHold,
  Unreachable,
  type Change,
  type Deleting,
  type DeletingFrom,
  type Item,
  type PreflightContext,
  type SettingsDeclaration,
} from "@withmarfa/connector";
import { keepCount } from "./counted.js";
import { discussionCommentsByNode, discussionsRefusal } from "./discussions.js";
import { commentType, discussionType, issueType } from "./entries.js";
import {
  ClockSkew,
  countOf,
  isUnanswered,
  mayHaveLanded,
  rateLimited,
  type App,
} from "./github.js";
import { commentsByNode, issuesByNode, repositoriesByNode } from "./graph.js";
import type { Home } from "./placed.js";
import type { Scope } from "./scope.js";
import { postedFor, type Posted } from "./unsettled.js";
import {
  allKept,
  botOf,
  looker,
  openingOf,
  refusedApp,
  takenOutOf,
  text,
  unreachable,
} from "./write.js";

type Context = PreflightContext<SettingsDeclaration>;

interface Inventory {
  readonly purges: readonly Change[];
  readonly trashes: readonly Change[];
}

interface Sending {
  // The types whose changes go to GitHub. A purge is offered whatever its type.
  readonly carried: ReadonlySet<string>;
  readonly scope: Scope | undefined;
  readonly app: () => App;
}

type Kind = "issue" | "comment" | "discussion comment";

interface Doomed extends Deleting {
  readonly kind: Kind;
  readonly item: string;
  readonly home: Home;
}

interface Shown {
  readonly kind: Kind;
  readonly repository: Home;
  readonly goes: (item: Item) => boolean;
}

// A comment posted without an answer counts as there, though it may have never landed.
const postedAs = (posted: Posted | undefined): Shown | undefined =>
  posted && {
    kind: posted.on === "issue" ? "comment" : "discussion comment",
    repository: posted.repository,
    goes: () => true,
  };

// Has the rows wait for what GitHub did not answer. Throws any other error.
type Fail = (
  error: unknown,
  rows: readonly string[],
  scope: string,
  what: string,
) => void;

export async function preflight(
  { purges, trashes }: Inventory,
  context: Context,
  { carried, scope, app }: Sending,
): Promise<void> {
  const going = [...purges, ...trashes].filter(
    ({ item }) =>
      carried.has(item.type) &&
      item.type !== discussionType &&
      item.trashed_by_cascade !== true &&
      text(item, "github_id") !== undefined,
  );
  if (going.length === 0) return;
  const failed = new Map<string, Unreachable>();
  const fail: Fail = (error, items, scope, what) => {
    context.signal.throwIfAborted();
    if (
      !isUnanswered(error) &&
      !rateLimited(error) &&
      !(error instanceof ClockSkew)
    )
      throw error;
    const why = unreachable(error) ?? (error as Error).message;
    const waits = new Unreachable(`GitHub could not ${what} (${why})`, {
      scope,
    });
    for (const item of items) failed.set(item, waits);
  };
  const doomed = await doomedOn(going, context, scope, app(), fail);
  const from = await wholesOf(doomed, context, app(), fail);
  const rows = new Set(
    doomed.flatMap(({ item }) => (failed.has(item) ? [] : [item])),
  );
  keepCount(context, { rows, failed });
  try {
    context.holdDeletes({ vendor: "GitHub", things: "items", from });
  } catch (error) {
    for (const { message, scope } of new Set(failed.values()))
      context.log.condition(
        `deletes-${scope ?? "uncounted"}`,
        `${message}, so the held batch leaves some out; a value set for all of it still works once GitHub answers`,
      );
    throw error;
  }
}

// Whether the next run may get an answer. A refused token is unreachable too, and stays refused.
const passes = (error: unknown): boolean =>
  error instanceof ClockSkew ||
  rateLimited(error) ||
  mayHaveLanded(error) ||
  (unreachable(error) !== undefined && !refusedApp(error));

// What GitHub would close or delete now, in the repository that it shows it in: a mapping may leave out the row's.
async function doomedOn(
  all: readonly Change[],
  context: Context,
  scope: Scope | undefined,
  app: App,
  fail: Fail,
): Promise<Doomed[]> {
  const kept = allKept(context);
  const going = all.filter((one) => takenOutOf(context, one) === undefined);
  const found = new Map<string, Shown>();
  const unseen = () =>
    going.filter(
      ({ item }) =>
        postedFor(context, item) === undefined &&
        !found.has(text(item, "github_id") ?? ""),
    );
  const left = (type: string): string[] =>
    unseen().flatMap(({ item }) =>
      item.type === type ? [text(item, "github_id") ?? ""] : [],
    );
  const errors: unknown[] = [];
  for (const installation of new Set(
    Object.values(kept).map((one) => one.installation),
  )) {
    const before = new Set(found.keys());
    try {
      const octokit = looker(context, app, installation);
      for (const { issue } of await issuesByNode(octokit, left(issueType)))
        found.set(issue.node, {
          kind: "issue",
          repository: issue.repository,
          goes: ({ id }) =>
            issue.open &&
            !isBackSince(context.outbound.get(id), openingOf(issue)),
        });
      if (left(commentType).length === 0) continue;
      const bot = await botOf(app, context.signal);
      const { found: comments } = await commentsByNode(
        octokit,
        left(commentType),
      );
      for (const { node, author, repository } of comments)
        found.set(node, {
          kind: "comment",
          repository,
          goes: () => author === bot,
        });
      if (left(commentType).length === 0) continue;
      for (const {
        node,
        author,
        deleted,
        repository,
      } of await discussionCommentsByNode(
        looker(context, app, installation, "discussions"),
        left(commentType),
      ))
        found.set(node, {
          kind: "discussion comment",
          repository,
          goes: () => author === bot && !deleted,
        });
    } catch (error) {
      if (
        passes(error) ||
        (!refusedApp(error) && discussionsRefusal(error) === undefined)
      ) {
        errors.push(error);
        // Counted alone, what it did answer could be under the limit that the whole batch is over.
        for (const node of found.keys())
          if (!before.has(node)) found.delete(node);
      }
    }
  }
  for (const error of errors)
    fail(
      error,
      unseen().map(({ item }) => item.id),
      "uncounted",
      "say what each trash and purge would close or delete",
    );
  return going.flatMap(({ kind: change, item }): Doomed[] => {
    const id = text(item, "github_id") ?? "";
    const one = found.get(id) ?? postedAs(postedFor(context, item));
    return one?.goes(item) !== true ||
      kept[one.repository.node] === undefined ||
      // By the setting as it is now: the read has yet to pause what it leaves out.
      scope?.admits(one.repository.name) === false
      ? []
      : [
          {
            id,
            item: item.id,
            kind: one.kind,
            home: one.repository,
            trashed: change === "trashed",
            operation:
              one.kind === "issue" ? "closing an issue" : "deleting a comment",
          },
        ];
  });
}

async function wholesOf(
  doomed: readonly Doomed[],
  context: Context,
  app: App,
  fail: Fail,
): Promise<DeletingFrom[]> {
  const byRepository = new Map<string, Doomed[]>();
  for (const one of doomed)
    byRepository.set(one.home.node, [
      ...(byRepository.get(one.home.node) ?? []),
      one,
    ]);
  const wholes: DeletingFrom[] = [];
  for (const [node, all] of byRepository) {
    const name = all[0]?.home.name ?? node;
    const closes = all.filter(({ kind }) => kind === "issue");
    const deletes = all.filter(({ kind }) => kind !== "issue");
    let open = closes.length;
    let comments = deletes.length;
    // So few are never over the limit.
    if (all.length > holdLimit)
      try {
        [open, comments] = await sizesOf(node, name, deletes, context, app);
      } catch (error) {
        fail(
          error,
          all.map(({ item }) => item),
          `uncounted:${node}`,
          `count the open issues and comments in ${name}`,
        );
        continue;
      }
    [open, comments] = [
      Math.max(open, closes.length),
      Math.max(comments, deletes.length),
    ];
    // Apart first: a repository can hold many times more comments than open issues.
    const apart =
      overHold(closes.length, open) || overHold(deletes.length, comments);
    if (!apart && overHold(all.length, open + comments))
      wholes.push({
        where: `among the open issues and comments in ${name}`,
        size: open + comments,
        deletes: all,
      });
    else
      wholes.push(
        {
          where: `among the open issues in ${name}`,
          size: open,
          deletes: closes,
        },
        {
          where: `among the comments in ${name}`,
          size: comments,
          deletes,
        },
      );
  }
  return wholes;
}

async function sizesOf(
  node: string,
  name: string,
  deletes: readonly Doomed[],
  context: Context,
  app: App,
): Promise<[open: number, comments: number]> {
  const octokit = looker(
    context,
    app,
    allKept(context)[node]?.installation ?? 0,
  );
  const seen = (await repositoriesByNode(octokit, [node])).get(node);
  const [owner = "", repo = ""] = name.split("/");
  const inDiscussions = deletes.filter(
    ({ kind }) => kind === "discussion comment",
  ).length;
  return [
    seen?.openIssues ?? 0,
    inDiscussions === deletes.length
      ? inDiscussions
      : inDiscussions +
        (await countOf(octokit, "GET /repos/{owner}/{repo}/issues/comments", {
          owner,
          repo,
        })),
  ];
}
