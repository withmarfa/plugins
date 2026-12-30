import { GraphqlResponseError } from "@octokit/graphql";
import {
  Declined,
  Refused,
  settleDelete,
  Unreachable,
  type Change,
  type Entry,
  type Item,
} from "@withmarfa/connector";
import {
  commentType,
  discussionCommentEntry,
  discussionEntry,
  discussionType,
  issueType,
  commentsOn,
  markedFor,
  unmarked,
  type Discussion,
  type DiscussionComment,
} from "./entries.js";
import {
  addDiscussionComment,
  closeDiscussion,
  commentsOf,
  createDiscussion,
  deleteDiscussionComment,
  discussionCategories,
  discussionCommentsByNode,
  DiscussionsRefused,
  discussionsByNode,
  discussionsRefusal,
  listDiscussions,
  noteReposted,
  reopenDiscussion,
  updateDiscussion,
  updateDiscussionComment,
} from "./discussions.js";
import { holdUncounted } from "./counted.js";
import { mayHaveLanded, type App, type Client } from "./github.js";
import { whereOf } from "./placed.js";
import {
  allKept,
  binnedUnanswered,
  botOf,
  commentAgain,
  goneOrWaits,
  holdUnagreed,
  keepComment,
  linkMade,
  linkRefused,
  looker,
  looking,
  margin,
  marked,
  placeIn,
  refusedApp,
  refusedOrWaits,
  repositoryAt,
  repositoryFor,
  text,
  unlisted,
  waiting,
  type Context,
  type Place,
} from "./write.js";
import { declineChanged, keeper, postedFor, type Keep } from "./unsettled.js";

const reasons = {
  resolved: "RESOLVED",
  outdated: "OUTDATED",
  duplicate: "DUPLICATE",
} as const;

function closing(item: Item): (typeof reasons)[keyof typeof reasons] {
  const asked = text(item, "state_reason")?.toLowerCase();
  return asked !== undefined && asked in reasons
    ? reasons[asked as keyof typeof reasons]
    : "RESOLVED";
}

function discussionAnswer(context: Context, discussion: Discussion): Entry {
  return discussionEntry(
    discussion,
    allKept(context)[discussion.repository.node]?.private,
  );
}

function commentAnswer(context: Context, comment: DiscussionComment): Entry {
  return discussionCommentEntry(
    comment,
    allKept(context)[comment.repository.node]?.private,
  );
}

// Where one installation refused the App Discussions, the node may be there, so the change waits.
async function seekIn<T>(
  context: Context,
  app: App,
  item: Item,
  ask: (octokit: Client) => Promise<T | undefined>,
): Promise<T | undefined> {
  const installations = new Set(
    Object.values(allKept(context)).map((one) => one.installation),
  );
  let refused: string | undefined;
  for (const installation of installations) {
    try {
      const found = await ask(
        looker(context, app, installation, "discussions"),
      );
      if (found !== undefined) return found;
    } catch (error) {
      const why = discussionsRefusal(error);
      if (why !== undefined) {
        refused = why;
        continue;
      }
      if (refusedApp(error)) {
        refused = "the App's installation refused it";
        continue;
      }
      throw error;
    }
  }
  if (refused !== undefined) {
    throw new Unreachable(
      `GitHub refused the App its Discussions (${refused}), so the change to ${item.id} waits`,
    );
  }
  return undefined;
}

async function discussionAt(
  context: Context,
  app: App,
  item: Item,
  node: string,
): Promise<{ place: Place; discussion: Discussion } | undefined> {
  const discussion = await seekIn(
    context,
    app,
    item,
    async (octokit) => (await discussionsByNode(octokit, [node]))[0],
  );
  return discussion === undefined
    ? undefined
    : {
        place: placeIn(
          context,
          app,
          discussion.repository,
          "discussions-write",
        ),
        discussion,
      };
}

// Blank ones too, which GitHub keeps in their discussion for their replies.
async function shownAt(
  context: Context,
  app: App,
  item: Item,
  node: string,
): Promise<{ place: Place; comment: DiscussionComment } | undefined> {
  const comment = await seekIn(
    context,
    app,
    item,
    async (octokit) => (await discussionCommentsByNode(octokit, [node]))[0],
  );
  return comment === undefined
    ? undefined
    : {
        place: placeIn(context, app, comment.repository, "discussions-write"),
        comment,
      };
}

async function commentAt(
  ...asked: Parameters<typeof shownAt>
): ReturnType<typeof shownAt> {
  const shown = await shownAt(...asked);
  return shown?.comment.deleted === true ? undefined : shown;
}

async function refused(
  error: unknown,
  place: Place,
  what: string,
): Promise<never> {
  if (error instanceof DiscussionsRefused) throw new Refused(error.message);
  return refusedOrWaits(error, place.octokit, place, what);
}

async function discussionsMadeSince(
  place: Place,
  app: App,
  signal: AbortSignal,
  attempted: string,
): Promise<{ node_id: string; body: string; discussion: Discussion }[]> {
  const since = new Date(Date.parse(attempted) - margin).toISOString();
  const bot = await botOf(app, signal);
  const listed = await listDiscussions(
    place.octokit,
    place.owner,
    place.repo,
    since,
  );
  return listed.found
    .filter((one) => one.author === bot && one.createdAt >= since)
    .map((one) => ({ node_id: one.node, body: one.body, discussion: one }));
}

async function commentsMadeSince(
  place: Place,
  app: App,
  signal: AbortSignal,
  discussion: string,
  attempted: string,
): Promise<{ node_id: string; body: string; comment: DiscussionComment }[]> {
  const since = new Date(Date.parse(attempted) - margin).toISOString();
  const bot = await botOf(app, signal);
  const read = await commentsOf(place.octokit, {
    node: discussion,
    repository: place.repository,
  });
  return (read ?? [])
    .filter((one) => one.author === bot && one.createdAt >= since)
    .map((one) => ({ node_id: one.node, body: one.body, comment: one }));
}

type Handled = { entry: Entry | undefined } | undefined;

async function threadIsDiscussion(
  change: Change,
  context: Context,
  app: App,
): Promise<boolean> {
  const { item } = change;
  const posted =
    change.kind === "created" ? undefined : postedFor(context, item);
  if (posted !== undefined) return posted.on === "discussion";
  const thread =
    change.kind === "created"
      ? change.connections?.[commentsOn]?.added[0]
      : change.placement?.[commentsOn]?.[0];
  if (thread !== undefined) return inDiscussion(thread, context, app);
  if (change.kind === "created") return false;
  const node = text(item, "github_id");
  if (node === undefined) return false;
  return (await shownAt(context, app, item, node)) !== undefined;
}

async function inDiscussion(
  thread: Item,
  context: Context,
  app: App,
): Promise<boolean> {
  if (thread.type === discussionType) return true;
  if (thread.type !== commentType) return false;
  // GitHub can't say while the repository is out of the App.
  const on = (await context.placementOf(thread))?.[commentsOn]?.[0];
  if (on !== undefined) return on.type !== issueType;
  const node = text(thread, "github_id");
  if (node === undefined) return false;
  return (await shownAt(context, app, thread, node)) !== undefined;
}

export async function carryDiscussions(
  change: Change,
  context: Context,
  app: App,
): Promise<Handled> {
  const { item } = change;
  if (item.type === discussionType) {
    return {
      entry: await waiting(change, context, () =>
        carryDiscussion(change, context, app),
      ),
    };
  }
  if (item.type !== commentType) return undefined;
  return waiting(change, context, async (): Promise<Handled> => {
    if (!(await threadIsDiscussion(change, context, app))) return undefined;
    return { entry: await carryComment(change, context, app) };
  });
}

async function carryDiscussion(
  change: Change,
  context: Context,
  app: App,
): Promise<Entry | undefined> {
  const { item } = change;
  if (change.kind === "created") return createRow(change, context, app);
  const node = text(item, "github_id");
  if (node === undefined) {
    binnedUnanswered(context, item);
    return undefined;
  }
  // Binning a discussion changes nothing on GitHub, which has no bin.
  if (change.kind === "trashed" || change.kind === "purged") return undefined;
  const patch: { title?: string; body?: string } = {};
  for (const field of ["title", "body"] as const) {
    if (change.changed.has(field)) patch[field] = text(item, field) ?? "";
  }
  const stated = change.changed.has("status");
  if (Object.keys(patch).length === 0 && !stated && change.kind !== "restored")
    return undefined;
  if (patch.title === "") {
    throw new Refused(`${item.id} has no title, which GitHub requires`);
  }
  const found = await discussionAt(context, app, item, node);
  if (found === undefined) {
    await goneOrWaits(context, app, change, "discussions");
    return undefined;
  }
  const { place } = found;
  let current = found.discussion;
  context.holdIfMoved(
    change,
    discussionAnswer(context, current),
    [...change.changed].filter((field) => stated || field !== "state_reason"),
  );
  try {
    if (Object.keys(patch).length > 0) {
      current = await updateDiscussion(place.octokit, node, patch);
    }
    if (stated) {
      if (text(item, "status") === "closed") {
        const reason = closing(item);
        if (current.open || current.reason?.toUpperCase() !== reason) {
          current = await closeDiscussion(place.octokit, node, reason);
        }
      } else if (!current.open) {
        current = await reopenDiscussion(place.octokit, node);
      }
    }
  } catch (error) {
    return refused(
      error,
      place,
      `the change to ${place.owner}/${place.repo}#${String(current.number)}`,
    );
  }
  return discussionAnswer(context, current);
}

async function createRow(
  change: Change,
  context: Context,
  app: App,
): Promise<Entry | undefined> {
  const { item } = change;
  const repository = repositoryFor(change, context);
  if ("why" in repository) {
    context.log.condition(`discussion-unplaced:${item.id}`, repository.why);
    return undefined;
  }
  const { node } = repository;
  const title = text(item, "title") ?? "";
  if (title === "") {
    throw new Refused(`${item.id} has no title, which GitHub requires`);
  }
  const { attempted } = change;
  let where: Place;
  if (attempted === undefined) {
    where = await repositoryAt(context, app, node, "discussions-write");
  } else {
    let made: { discussion: Discussion } | undefined;
    [where, made] = await looking(context, item, node, async () => {
      const at = await repositoryAt(context, app, node, "discussions-write");
      return [
        at,
        await linkMade(
          context,
          item,
          await discussionsMadeSince(at, app, context.signal, attempted),
        ),
      ] as const;
    });
    if (made !== undefined) {
      return place(change, context, where, made.discussion, true);
    }
  }
  const { octokit, owner, repo } = where;
  const wanted = text(item, "category")?.trim() ?? "";
  let categories: { id: string; name: string }[];
  try {
    categories = await discussionCategories(octokit, owner, repo);
  } catch (error) {
    return refused(error, where, `the categories of ${owner}/${repo}`);
  }
  const chosen =
    categories.find((one) => one.name === wanted) ??
    categories.find(
      (one) => wanted !== "" && one.name.toLowerCase() === wanted.toLowerCase(),
    );
  if (chosen === undefined) {
    const names = categories.map((one) => one.name).join(", ");
    throw new Refused(
      categories.length === 0
        ? `${owner}/${repo} has no discussion categories, so ${item.id} cannot be sent; turn Discussions on there`
        : `${item.id} ${wanted === "" ? "has no category" : `names the category "${wanted}", which ${owner}/${repo} does not have`}; set its category to one of ${names}`,
    );
  }
  const sent = new Date().toISOString();
  let posted: Discussion;
  try {
    posted = await createDiscussion(octokit, {
      repositoryId: node,
      categoryId: chosen.id,
      title,
      body: marked(item),
    });
  } catch (error) {
    if (mayHaveLanded(error)) {
      const landed = await looking(context, item, node, async () =>
        linkMade(
          context,
          item,
          await discussionsMadeSince(where, app, context.signal, sent),
        ),
      );
      if (landed !== undefined) {
        return place(change, context, where, landed.discussion, true);
      }
      throw unlisted(context, item, node);
    }
    return refused(error, where, `the new discussion in ${owner}/${repo}`);
  }
  await context.setLink(item, posted.node, "id").catch(linkRefused);
  return place(change, context, where, posted, false);
}

async function place(
  change: Change,
  context: Context,
  where: Place,
  made: Discussion,
  found: boolean,
): Promise<Entry> {
  const { item } = change;
  const { octokit, owner, repo } = where;
  const patch: { title?: string; body?: string } = {};
  if (found) {
    const title = text(item, "title") ?? "";
    const body = text(item, "body") ?? "";
    if (title !== made.title) patch.title = title;
    if (body !== unmarked(made.body)) patch.body = body;
  }
  let current = made;
  try {
    if (Object.keys(patch).length > 0) {
      current = await updateDiscussion(octokit, made.node, patch);
    }
    if (
      change.changed.has("status") &&
      text(item, "status") === "closed" &&
      (current.open || current.reason?.toUpperCase() !== closing(item))
    ) {
      current = await closeDiscussion(octokit, made.node, closing(item));
    }
  } catch (error) {
    return refused(
      error,
      where,
      `the change to ${owner}/${repo}#${String(made.number)}`,
    );
  }
  return discussionAnswer(context, current);
}

async function carryComment(
  change: Change,
  context: Context,
  app: App,
): Promise<Entry | undefined> {
  const { item } = change;
  if (change.kind === "created") return createComment(change, context, app);
  const node = text(item, "github_id");
  if (node === undefined) {
    binnedUnanswered(context, item);
    return undefined;
  }
  const binned = change.kind === "trashed" || change.kind === "purged";
  const sends = binned || change.changed.has("body");
  if (!sends && change.kind !== "restored") return undefined;
  const found =
    (await commentAt(context, app, item, node)) ??
    (binned ? await postedAt(context, app, item) : undefined);
  if (found === undefined) {
    await goneOrWaits(context, app, change, "discussions");
    return settleDelete(change, context);
  }
  // GitHub never moves a reply, and may name a blank comment as the one it answers.
  const answer = (comment: DiscussionComment): Entry =>
    commentAnswer(context, { ...comment, replyTo: undefined });
  if (!sends) return answer(found.comment);
  const { octokit, owner, repo } = found.place;
  if (found.comment.author !== (await botOf(app, context.signal))) {
    throw new Declined(
      binned
        ? `${item.id} was written on GitHub by someone other than the App, so it stays there though it is in the bin in Marfa`
        : `${item.id} was written on GitHub by someone other than the App, so its edit in Marfa is not sent`,
    );
  }
  declineChanged(context, change, found.comment.body);
  if (binned) holdUncounted(context, item);
  if (change.kind === "trashed") {
    await keepComment(
      context,
      item,
      found.comment.body,
      answer({ ...found.comment, node }),
    );
  }
  context.holdIfMoved(change, answer(found.comment));
  try {
    if (binned) {
      await deleteDiscussionComment(octokit, found.comment.node, {
        owner,
        repo,
      });
      return await settleDelete(change, context);
    }
    return answer(
      await updateDiscussionComment(octokit, node, text(item, "body") ?? ""),
    );
  } catch (error) {
    if (
      binned &&
      error instanceof GraphqlResponseError &&
      error.errors?.every((one) => one.type === "NOT_FOUND") === true
    ) {
      throw new Unreachable(
        `GitHub would not delete ${item.id}, though it still shows it, so its trash waits`,
      );
    }
    return refused(error, found.place, `the change to ${item.id}`);
  }
}

// What an earlier try posted without an answer, for a row that went to the bin before a run linked it.
async function postedAt(
  context: Context,
  app: App,
  item: Item,
): ReturnType<typeof commentAt> {
  const posted = postedFor(context, item);
  if (posted === undefined) return undefined;
  const at = await discussionAt(context, app, item, posted.thread);
  if (at === undefined) return undefined;
  const made = await commentsMadeSince(
    at.place,
    app,
    context.signal,
    posted.thread,
    posted.sent,
  );
  const ours = made.find((one) => markedFor(one.body, item.id));
  return ours && { place: at.place, comment: ours.comment };
}

async function createComment(
  change: Change,
  context: Context,
  app: App,
  { keep, onLinked }: { keep?: Keep; onLinked?: (node: string) => void } = {},
): Promise<Entry | undefined> {
  const { item } = change;
  const thread =
    change.connections?.[commentsOn]?.added[0] ??
    change.placement?.[commentsOn]?.[0];
  const hostNode = thread === undefined ? undefined : text(thread, "github_id");
  // A reply comments on its parent comment, so the discussion is the one GitHub holds that comment in.
  const discussionNode =
    thread?.type === commentType && hostNode !== undefined
      ? (await shownAt(context, app, thread, hostNode))?.comment.discussion
      : hostNode;
  if (discussionNode === undefined) {
    if (hostNode !== undefined) {
      await goneOrWaits(context, app, change, "discussions");
      return undefined;
    }
    context.log.condition(
      `comment-unplaced:${item.id}`,
      `${item.id} is in no discussion's thread the App reads, so it is not sent to GitHub; put it in one with ${commentsOn}`,
    );
    return undefined;
  }
  const replyNode = thread?.type === commentType ? hostNode : undefined;
  const attempted = change.attempted ?? postedFor(context, item)?.sent;
  const found = await discussionAt(context, app, item, discussionNode);
  if (found === undefined) {
    await goneOrWaits(
      context,
      app,
      change,
      "discussions",
      thread === undefined ? undefined : whereOf(thread).repository,
    );
    return undefined;
  }
  const { octokit, repository } = found.place;
  const body = text(item, "body") ?? "";
  let made =
    attempted === undefined
      ? undefined
      : await looking(context, item, repository.node, async () =>
          linkMade(
            context,
            item,
            await commentsMadeSince(
              found.place,
              app,
              context.signal,
              discussionNode,
              attempted,
            ),
          ),
        );
  let comment = made?.comment;
  if (comment === undefined) {
    await keep?.(
      { on: "discussion", thread: discussionNode, repository },
      marked(item),
    );
    const sent = new Date().toISOString();
    let linked = false;
    try {
      comment = await addDiscussionComment(octokit, {
        discussionId: discussionNode,
        ...(replyNode !== undefined && { replyToId: replyNode }),
        body: marked(item),
      });
    } catch (error) {
      if (!mayHaveLanded(error)) {
        return refused(
          error,
          found.place,
          `${item.id} on ${found.discussion.url}`,
        );
      }
      made = await looking(context, item, repository.node, async () =>
        linkMade(
          context,
          item,
          await commentsMadeSince(
            found.place,
            app,
            context.signal,
            discussionNode,
            sent,
          ),
        ),
      );
      if (made === undefined) throw unlisted(context, item, repository.node);
      comment = made.comment;
      linked = true;
    }
    if (!linked) {
      await context.setLink(item, comment.node, "id").catch(linkRefused);
    }
  }
  onLinked?.(comment.node);
  if (unmarked(comment.body) !== body) {
    try {
      comment = await updateDiscussionComment(octokit, comment.node, body);
    } catch (error) {
      return refused(error, found.place, `the change to ${item.id}`);
    }
  }
  return commentAnswer(context, comment);
}

export async function remakeDiscussions(
  change: Change,
  context: Context,
  app: App,
): Promise<boolean | undefined> {
  const { item } = change;
  if (item.type !== commentType) return undefined;
  const thread = change.placement?.[commentsOn]?.[0];
  const isHere =
    thread !== undefined &&
    (await waiting(change, context, () => inDiscussion(thread, context, app)));
  if (!isHere) return undefined;
  const node = text(item, "github_id");
  if (node === undefined) return false;
  const shown = await waiting(change, context, () =>
    shownAt(context, app, item, node),
  );
  // Once it is being posted again, GitHub has said that the old one is gone.
  if (
    shown?.comment.deleted === false &&
    postedFor(context, item) === undefined
  )
    return false;
  holdUnagreed(change);
  return waiting(change, context, async () => {
    const again = await commentAgain(change, app, context.signal);
    if (again === undefined) {
      throw new Declined(
        `${item.id} is gone from GitHub and was written there by someone other than the App, so it is not posted again under the App's name`,
      );
    }
    const made = await createComment(again, context, app, {
      keep: keeper(change, context),
      onLinked: (to) => {
        noteReposted(context.state, node, to, shown?.comment.deleted === true);
      },
    });
    if (made === undefined) {
      throw new Unreachable(
        `${item.id} could not be made again on GitHub, so its restore waits`,
      );
    }
    const held = context.outbound.get(item.id);
    if (held !== undefined)
      await context.outbound.acknowledge(item.id, held.token, made);
    return true;
  });
}
