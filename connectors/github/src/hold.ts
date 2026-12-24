import {
  holdLimit,
  isBackSince,
  overHold,
  type Change,
  type Deleting,
  type DeletingFrom,
  type Item,
  type PreflightContext,
  type SettingsDeclaration,
} from "@withmarfa/connector";
import { count } from "./counted.js";
import { discussionCommentsByNode, discussionsRefusal } from "./discussions.js";
import { commentType, discussionType, issueType } from "./entries.js";
import {
  ClockSkew,
  countOf,
  isUnanswered,
  rateLimited,
  type App,
} from "./github.js";
import { commentsByNode, issuesByNode, repositoriesByNode } from "./graph.js";
import type { Scope } from "./scope.js";
import {
  allKept,
  botOf,
  looker,
  openingOf,
  refusedApp,
  text,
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

interface Home {
  readonly node: string;
  readonly name: string;
}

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
  // No repository can be over the limit, so GitHub is not asked.
  if (going.length <= holdLimit) return;
  let from: DeletingFrom[];
  try {
    const doomed = await doomedOn(going, context, scope, app());
    count(context, new Set(doomed.map(({ item }) => item)));
    from = await wholesOf(doomed, context, app());
  } catch (error) {
    context.signal.throwIfAborted();
    if (
      !isUnanswered(error) &&
      !rateLimited(error) &&
      !(error instanceof ClockSkew)
    )
      throw error;
    count(context, new Set());
    return;
  }
  context.holdDeletes({ vendor: "GitHub", things: "items", from });
}

// What GitHub would close or delete now, in the repository that it shows it in: a mapping may leave out the row's.
async function doomedOn(
  going: readonly Change[],
  context: Context,
  scope: Scope | undefined,
  app: App,
): Promise<Doomed[]> {
  const kept = allKept(context);
  const bot = await botOf(app, context.signal);
  const found = new Map<
    string,
    { kind: Kind; repository: Home; goes: (item: Item) => boolean }
  >();
  const left = (type: string): string[] =>
    going.flatMap(({ item }) => {
      const node = text(item, "github_id") ?? "";
      return item.type === type && !found.has(node) ? [node] : [];
    });
  for (const installation of new Set(
    Object.values(kept).map((one) => one.installation),
  )) {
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
      for (const { node, author, repository } of await discussionCommentsByNode(
        looker(context, app, installation, "discussions"),
        left(commentType),
      ))
        found.set(node, {
          kind: "discussion comment",
          repository,
          goes: () => author === bot,
        });
    } catch (error) {
      if (!refusedApp(error) && discussionsRefusal(error) === undefined)
        throw error;
    }
  }
  return going.flatMap(({ kind: change, item }): Doomed[] => {
    const id = text(item, "github_id") ?? "";
    const one = found.get(id);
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
    const onIssues = deletes.filter(({ kind }) => kind === "comment").length;
    let [open, comments] = [closes.length, deletes.length];
    if (all.length > holdLimit) {
      const octokit = looker(
        context,
        app,
        allKept(context)[node]?.installation ?? 0,
      );
      const seen = (await repositoriesByNode(octokit, [node])).get(node);
      open = Math.max(open, seen?.openIssues ?? 0);
      const [owner = "", repo = ""] = name.split("/");
      if (onIssues > 0)
        comments = Math.max(
          comments,
          deletes.length -
            onIssues +
            (await countOf(
              octokit,
              "GET /repos/{owner}/{repo}/issues/comments",
              { owner, repo },
            )),
        );
    }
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
