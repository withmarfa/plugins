import { GraphqlResponseError } from "@octokit/graphql";
import { RequestError } from "@octokit/request-error";
import {
  Declined,
  isBackSince,
  LinkTaken,
  Refused,
  sendDelete,
  settleDelete,
  Unreachable,
  type Change,
  type SettingsDeclaration,
  type Entry,
  type Item,
  type Target,
  type WatchContext,
} from "@withmarfa/connector";
import { FetchTimedOut } from "@withmarfa/connector/fetch";
import {
  blockedBy,
  relatesTo,
  commentEntry,
  commentType,
  commentsOn,
  discussionType,
  inRepository,
  issueEntry,
  issueOfRest,
  markedFor,
  markOf,
  unmarked,
  issueType,
  subIssueOf,
  type Comment,
  type Issue,
  type Relations,
  type RestComment,
  type RestIssue,
} from "./entries.js";
import {
  asApp,
  asInstallation,
  rateLimited,
  ClockSkew,
  mayHaveLanded,
  reads,
  skewAtMost,
  status,
  type Access,
  type App,
  type Client,
} from "./github.js";
import {
  closersOf,
  commentsByNode,
  deleteComment,
  issuesByNode,
  refusedTypes,
  relate,
  repositoriesByNode,
  repositoryByNode,
  updateComment,
  type SeenRepository,
} from "./graph.js";
import {
  asSent,
  changeOf,
  isHeld,
  isUnaddressable,
  leftBy,
  listFields,
  missingFrom,
  namesIn,
  sendLists,
  type ListChange,
  type ListField,
  type Lists,
} from "./lists.js";
import { holdUncounted } from "./counted.js";
import { whereOf, type Home } from "./placed.js";
import { readAgain, type Kept } from "./read.js";
import {
  declineChanged,
  keeper,
  postedFor,
  threads,
  unsettle,
  type Keep,
} from "./unsettled.js";

export type Context = WatchContext<SettingsDeclaration>;

// A try's time asked early by as far as the connector lets GitHub's clock be from ours, and a little more.
export const margin = (skewAtMost + 5 * 60) * 1000;

function wanted(value: unknown): {
  state: "open" | "closed";
  state_reason: "completed" | "not_planned" | "duplicate" | "reopened";
} {
  if (value === "completed") {
    return { state: "closed", state_reason: "completed" };
  }
  if (value === "canceled") {
    return { state: "closed", state_reason: "not_planned" };
  }
  if (value === "duplicate") {
    return { state: "closed", state_reason: "duplicate" };
  }
  return { state: "open", state_reason: "reopened" };
}

export function text(item: Item, field: string): string | undefined {
  const value = item.properties[field];
  return typeof value === "string" ? value : undefined;
}

export function assigneesReadable(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return (
    Array.isArray(value) &&
    value.every(
      (one) => typeof one === "object" && one !== null && !Array.isArray(one),
    )
  );
}

// An update sends none of the list when any entry is unreadable: whoever it names would read as taken out of it, and be unassigned.
function logins(
  context: Context,
  item: Item,
  creating = false,
): string[] | undefined {
  const value = item.properties["assignees"];
  const named = namesIn("assignees", value);
  const nameless =
    value === undefined || value === null
      ? 0
      : Array.isArray(value)
        ? value.length - named.length
        : 1;
  if (nameless > 0) {
    const left = creating
      ? `${nameless === 1 ? "it is" : "they are"} not sent`
      : "no assignee is sent and GitHub keeps the ones it holds";
    context.log.condition(
      `assignee-unnamed:${item.id}`,
      `${String(nameless)} of the assignees of ${item.id} ${nameless === 1 ? "has" : "have"} no name that can be read, which GitHub needs, so ${left}`,
    );
    if (!creating) return undefined;
  }
  return named;
}

export function refusal(error: unknown): string | undefined {
  if (error instanceof RequestError) {
    return [403, 404, 410, 422].includes(error.status)
      ? `${String(error.status)} ${error.message}`
      : undefined;
  }
  if (
    error instanceof GraphqlResponseError &&
    error.errors?.every((one) => refusedTypes.has(one.type)) === true
  ) {
    return error.errors.map((one) => one.message).join("; ");
  }
  return undefined;
}

export function refusedApp(error: unknown): boolean {
  return (
    error instanceof RequestError &&
    (error.request.url.endsWith("/access_tokens") || error.status === 401)
  );
}

export function unreachable(error: unknown): string | undefined {
  if (rateLimited(error)) return "GitHub's rate limit ran out";
  if (error instanceof FetchTimedOut) return "GitHub did not answer in time";
  if (
    error instanceof GraphqlResponseError &&
    error.errors?.some((one) => !refusedTypes.has(one.type)) === true
  ) {
    return `GitHub's GraphQL API answered ${error.errors.map((one) => one.type).join(", ")}`;
  }
  if (!(error instanceof RequestError)) return undefined;
  if (refusedApp(error)) {
    return `the App's installation refused it (${String(error.status)})`;
  }
  // A create is never sent again on one: it may have landed, and is looked
  // for first.
  if (error.status >= 500) {
    return `GitHub answered ${String(error.status)}`;
  }
  return undefined;
}

export async function refusedOrWaits(
  error: unknown,
  octokit: Client,
  where: { owner: string; repo: string },
  what: string,
): Promise<never> {
  const { owner, repo } = where;
  const limit = unreachable(error);
  if (limit !== undefined)
    throw new Unreachable(`${owner}/${repo} waits: ${limit}`);
  const why = refusal(error);
  if (why === undefined) throw error;
  if (!(await reads(octokit, owner, repo))) {
    throw new Unreachable(
      `${owner}/${repo} is out of the App's reach, so the change waits`,
    );
  }
  throw new Refused(`GitHub refused ${what}: ${why}`);
}

// Where the look is stopped, the create waits and its repository is not read this run, so what it made is never read as a row of its own.
export async function looking<T>(
  context: Context,
  item: Item,
  fence: string,
  look: () => Promise<T>,
): Promise<T> {
  try {
    return await look();
  } catch (error) {
    if (
      context.signal.aborted ||
      error instanceof Refused ||
      error instanceof Declined
    ) {
      throw error;
    }
    unsettle(context.state, fence);
    const why =
      error instanceof Error
        ? (unreachable(error) ?? error.message)
        : String(error);
    throw new Unreachable(
      `${item.id} may already be on GitHub and could not be looked for (${why}), so its create waits and its repository is not read until it is found`,
    );
  }
}

export function unlisted(
  context: Context,
  item: Item,
  fence: string,
): Unreachable {
  unsettle(context.state, fence);
  return new Unreachable(
    `GitHub answered a server error to the create of ${item.id} and lists nothing it made yet, so the create waits and its repository is not read until it is found`,
  );
}

export function linkRefused(error: unknown): never {
  if (error instanceof LinkTaken) throw new Refused(error.message);
  throw error;
}

// One that left the installation but is kept for its clean-up is not among them: the App can no longer reach it.
export function allKept(context: Pick<Context, "state">): Record<string, Kept> {
  const value = context.state.get("repositories");
  return typeof value === "object" && value !== null
    ? Object.fromEntries(
        Object.entries(value as Record<string, Kept>).filter(
          ([, one]) => one.leaving !== true,
        ),
      )
    : {};
}

// An answer names every field the change carried, or the next read takes the missing one for a vendor change.
function answerOf(context: Context, comment: Comment): Entry {
  return commentEntry(
    comment,
    allKept(context)[comment.repository.node]?.private,
  );
}

// A new comment has nothing agreed of its own, so it goes by what is agreed of the item that it is on.
export async function withPlacement(
  change: Change,
  context: Context,
): Promise<Change> {
  const thread =
    change.kind === "created" && change.item.type === commentType
      ? change.connections?.[commentsOn]?.added[0]
      : undefined;
  const home = thread && (await context.placementOf(thread))?.[inRepository];
  return home === undefined
    ? change
    : { ...change, placement: { ...change.placement, [inRepository]: home } };
}

// The repository that the row sits in as agreed, or that a new one is to go in, never as its text says, where the connector no longer reads it.
export function takenOutOf(
  context: Pick<Context, "state" | "outbound">,
  { item, kind, connections, placement }: Change,
): Home | undefined {
  // A comment goes where its thread is.
  const isPlaced = kind === "created" && item.type !== commentType;
  const row = isPlaced
    ? connections?.[inRepository]?.added[0]
    : placement?.[inRepository]?.[0];
  const node = row && text(row, "github_id");
  const home =
    node === undefined
      ? postedFor(context, item)?.repository
      : { node, name: (row && text(row, "name")) ?? "a repository" };
  return home === undefined || allKept(context)[home.node] !== undefined
    ? undefined
    : home;
}

export function holdTakenOut(context: Context, change: Change): void {
  const { item, kind } = change;
  const sends =
    item.type === discussionType
      ? kind !== "trashed" && kind !== "purged"
      : item.type === issueType || item.type === commentType;
  const home = sends ? takenOutOf(context, change) : undefined;
  if (home === undefined) return;
  // Looked for before the repository is read again, or what an earlier send made there comes in as a row of its own.
  if (change.attempted !== undefined) unsettle(context.state, home.node);
  throw new Unreachable(
    `${home.name} isn't among the repositories that the connector reads, so the changes to what is in it wait. If it was taken out of the App, add it again on GitHub`,
    { scope: home.node },
  );
}

function paused(node: string, kept: Kept): Unreachable {
  return new Unreachable(
    `${kept.name} is left out by github_repositories until it is named again`,
    { scope: node },
  );
}

// Reads only. Where no id is recorded yet, or GitHub refuses to name one, it reaches the whole installation: it only finds where a node sits, and `placeIn` refuses anything the connector does not sync.
export function looker(
  context: Context,
  app: App,
  installation: number,
  access: Access = "read",
): Client {
  const held = Object.values(allKept(context)).filter(
    (one) => one.installation === installation,
  );
  const repositoryIds = held.flatMap((one) => one.id ?? []);
  return asInstallation(
    app,
    installation,
    {
      access,
      ...(repositoryIds.length === held.length && { repositoryIds }),
      orWhole: true,
      forWrite: true,
    },
    context.secret,
    context.signal,
  );
}

// Names by id only the repositories it touches that are synced and not paused, so a stale or refused repository holds up only the writes that touch it.
function writer(
  context: Context,
  app: App,
  nodes: readonly string[],
  access: Access = "write",
): Client {
  const kept = allKept(context);
  const installation = kept[nodes[0] ?? ""]?.installation;
  const touched = nodes.flatMap((node) => {
    const one = kept[node];
    return one === undefined ||
      one.paused === true ||
      one.installation !== installation
      ? []
      : [one];
  });
  const repositoryIds = touched.flatMap((one) => one.id ?? []);
  if (installation === undefined || repositoryIds.length < touched.length) {
    throw new Unreachable(
      "GitHub's id for the repository is not yet recorded, so the change waits for the next scheduled run",
    );
  }
  return asInstallation(
    app,
    installation,
    { access, repositoryIds },
    context.secret,
    context.signal,
  );
}

export interface Place {
  readonly octokit: Client;
  readonly owner: string;
  readonly repo: string;
  readonly repository: { readonly node: string; readonly name: string };
}

export function placeIn(
  context: Context,
  app: App,
  repository: { node: string; name: string },
  access: Access = "write",
): Place {
  const kept = allKept(context)[repository.node];
  if (kept?.paused === true) throw paused(repository.node, kept);
  if (kept === undefined) {
    throw new Unreachable(
      `${repository.name} is not a repository the connector syncs, so the changes to what is in it wait`,
      { scope: repository.node },
    );
  }
  const [owner = "", repo = ""] = repository.name.split("/");
  return {
    octokit: writer(context, app, [repository.node], access),
    owner,
    repo,
    repository,
  };
}

// A node an installation cannot see answers nothing; one that refuses the App is passed over.
export async function seek<T>(
  context: Context,
  app: App,
  ask: (octokit: Client) => Promise<T | undefined>,
  access: Access = "read",
): Promise<T | undefined> {
  const installations = new Set(
    Object.values(allKept(context)).map((one) => one.installation),
  );
  for (const installation of installations) {
    let found: T | undefined;
    try {
      found = await ask(looker(context, app, installation, access));
    } catch (error) {
      if (refusedApp(error)) continue;
      throw error;
    }
    if (found !== undefined) return found;
  }
  return undefined;
}

interface IssueNow {
  readonly issue: Issue;
  readonly relations: Relations;
}

// Resolved by the agreed node id wherever GitHub says it sits, so a renamed or transferred repository, or a reused name, cannot misroute a write.
async function issueAt(
  context: Context,
  app: App,
  node: string,
): Promise<(IssueNow & { place: Place }) | undefined> {
  const found = await issueFound(context, app, node);
  return found === undefined
    ? undefined
    : { ...found, place: placeIn(context, app, found.issue.repository) };
}

async function issueFound(
  context: Context,
  app: App,
  node: string,
): Promise<IssueNow | undefined> {
  return seek(
    context,
    app,
    async (octokit) => (await issuesByNode(octokit, [node]))[0],
  );
}

// A token for the issue's own repository isn't shown what the issue is linked to in another private one.
async function issueWithLinks(
  context: Context,
  app: App,
  { repository }: Place,
  node: string,
): Promise<IssueNow | undefined> {
  const kept = allKept(context)[repository.node];
  return (
    kept &&
    (await issuesByNode(looker(context, app, kept.installation), [node]))[0]
  );
}

async function commentAt(
  context: Context,
  app: App,
  node: string,
): Promise<{ place: Place; comment: Comment } | undefined> {
  const unplaced = new Set<string>();
  const comment = await seek(context, app, async (octokit) => {
    const answer = await commentsByNode(octokit, [node]);
    for (const id of [...answer.refused, ...answer.elsewhere]) unplaced.add(id);
    return answer.found[0];
  });
  if (comment === undefined && unplaced.has(node)) {
    throw new Unreachable(
      `GitHub did not show ${node} as an issue comment to the App, so the change to it waits`,
    );
  }
  return comment === undefined
    ? undefined
    : { place: placeIn(context, app, comment.repository), comment };
}

export async function repositoryAt(
  context: Context,
  app: App,
  node: string,
  access: Access = "write",
): Promise<Place> {
  const kept = allKept(context)[node];
  if (kept === undefined) {
    throw new Unreachable(
      "a repository the connector does not sync is named, so the changes placed in it wait",
      { scope: node },
    );
  }
  if (kept.paused === true) throw paused(node, kept);
  const found = await repositoryByNode(
    looker(context, app, kept.installation),
    node,
  );
  if (found === undefined) {
    throw new Unreachable(
      `${kept.name} is out of the App's reach, so the changes to it wait`,
      { scope: node },
    );
  }
  return placeIn(context, app, found, access);
}

function nodeNamed(context: Context, name: string): string | undefined {
  return Object.entries(allKept(context)).find(
    ([, one]) => one.name.toLowerCase() === name.toLowerCase(),
  )?.[0];
}

// The repository a new row goes in: the one it is connected to, or, where the mapping dropped that connection, the one its `repository` names.
export function repositoryFor(
  { connections, item }: Change,
  context: Context,
): { node: string } | { why: string } {
  const connected = connections?.[inRepository]?.added[0];
  const dropped = context.drops(item.type, inRepository);
  const name = dropped ? text(item, "repository") : undefined;
  const node =
    connected !== undefined
      ? text(connected, "github_id")
      : name === undefined
        ? undefined
        : nodeNamed(context, name);
  return node === undefined
    ? {
        why: `${item.id} names no repository the App reads, so it is not sent to GitHub; ${dropped ? "your mapping keeps no connection to one, so make it on GitHub, or name one in `repository` where your mapping keeps that field" : `connect it to one with ${inRepository}`}`,
      }
    : { node };
}

// A node under no installation counts as gone only once every synced repository, asked by its own node, still reads; no row's text takes part.
export async function goneOrWaits(
  context: Context,
  app: App,
  change: Change,
  kind: "issues" | "discussions" = "issues",
  thread?: string,
): Promise<void> {
  const { item } = change;
  const kept = allKept(context);
  const byInstallation = new Map<number, string[]>();
  for (const [node, one] of Object.entries(kept)) {
    byInstallation.set(one.installation, [
      ...(byInstallation.get(one.installation) ?? []),
      node,
    ]);
  }
  const all = new Map<string, SeenRepository>();
  for (const [installation, nodes] of byInstallation) {
    let found: Map<string, SeenRepository>;
    try {
      found = await repositoriesByNode(
        looker(context, app, installation),
        nodes,
      );
    } catch (error) {
      if (!refusedApp(error)) throw error;
      found = new Map();
    }
    const missing = nodes.find((node) => !found.has(node));
    if (missing !== undefined) {
      throw new Unreachable(
        `${kept[missing]?.name ?? missing} is out of the App's reach, so the changes whose targets GitHub shows nowhere wait`,
        { scope: `out-of-reach:${missing}` },
      );
    }
    for (const [node, one] of found) all.set(node, one);
  }
  // Where the row sits as agreed, never as its text says, unless the mapping
  // dropped the connection. GitHub does not say whether it shows what is in a
  // repository that turned its switch off, so one that may be the row's holds
  // the change.
  const home = change.placement?.[inRepository]?.[0];
  const name =
    thread ??
    (context.drops(item.type, inRepository)
      ? whereOf(item).repository
      : undefined);
  const dropped = [
    item.type,
    kind === "issues" ? issueType : discussionType,
  ].some((type) => context.drops(type, inRepository));
  const node =
    home !== undefined
      ? text(home, "github_id")
      : ((name === undefined ? undefined : nodeNamed(context, name)) ??
        (dropped ? [...all].find(([, one]) => !one[kind])?.[0] : undefined));
  const off = node === undefined ? undefined : all.get(node);
  if (node !== undefined && off?.[kind] === false) {
    const switched = kind === "issues" ? "issues" : "Discussions";
    throw new Unreachable(
      `${off.name} has its ${switched} turned off, and GitHub does not say whether it still shows them, so the changes to what is in it wait`,
      { scope: `${kind}-off:${node}` },
    );
  }
  // Settled, unlike a refusal: the App can no longer find the target, which is no fault of the change.
  context.log.condition(
    `target-gone:${item.id}`,
    `GitHub no longer shows what ${item.id} is linked to in any repository the connector syncs, so the change to it is not sent`,
  );
}

const slugs = new Map<string, string>();

export async function botOf(app: App, signal: AbortSignal): Promise<string> {
  let slug = slugs.get(app.appId);
  if (slug === undefined) {
    const answer = await asApp(app, signal).request("GET /app");
    slug = (answer.data as { slug?: string } | null)?.slug ?? "";
    slugs.set(app.appId, slug);
  }
  return `${slug}[bot]`;
}

interface Related {
  readonly added: Map<string, Set<string>>;
  readonly removed: Map<string, Set<string>>;
}

function none(): Related {
  return { added: new Map(), removed: new Map() };
}

function took(
  related: Related,
  side: keyof Related,
  type: string,
  id: string,
): void {
  related[side].set(
    type,
    (related[side].get(type) ?? new Set<string>()).add(id),
  );
}

const relationTypes = [subIssueOf, blockedBy, relatesTo] as const;

function holds({ relations }: IssueNow, type: string, other: string): boolean {
  return type === subIssueOf
    ? relations.parent?.id === other
    : (type === relatesTo ? relations.relatesTo : relations.blockedBy).some(
        (one) => one.id === other,
      );
}

function entryNow(context: Context, { issue, relations }: IssueNow): Entry {
  const kept = allKept(context);
  return issueEntry(
    issue,
    relations,
    new Set(Object.keys(kept)),
    kept[issue.repository.node]?.private,
  );
}

// Includes the relations this carry made, whatever a lagging read says.
function entryWith(context: Context, now: IssueNow, related: Related): Entry {
  const entry = entryNow(context, now);
  const connections: Record<string, readonly Target[]> = {
    ...entry.connections,
  };
  for (const type of relationTypes) {
    const added = related.added.get(type) ?? new Set<string>();
    const removed = related.removed.get(type) ?? new Set<string>();
    if (added.size === 0 && removed.size === 0) continue;
    const said = new Set((connections[type] ?? []).map((one) => one.id));
    for (const id of removed) said.delete(id);
    // An issue has one parent: the one made replaces any a read still shows.
    if (type === subIssueOf && added.size > 0) said.clear();
    for (const id of added) said.add(id);
    connections[type] = [...said].map((id) => ({ type: issueType, id }));
  }
  return { ...entry, connections };
}

async function answerIssue(
  context: Context,
  app: App,
  where: Place,
  node: string,
  related: Related,
): Promise<Entry | undefined> {
  const found = await issueWithLinks(context, app, where, node);
  return found && entryWith(context, found, related);
}

// A failure that names the relations GitHub holds, so that one it took and a
// person changes back meanwhile is sent.
async function namingRelations(
  error: unknown,
  context: Context,
  app: App,
  where: Place,
  change: Change,
  before: IssueNow,
  related: Related,
): Promise<unknown> {
  const failed = waitsFor(error, change);
  if (!(failed instanceof Unreachable || failed instanceof Refused))
    return failed;
  const { node } = before.issue;
  const carried = relationTypes.flatMap((type) =>
    (["added", "removed"] as const).flatMap((side) =>
      (change.connections?.[type]?.[side] ?? []).flatMap((row) => {
        const id = text(row, "github_id");
        return id === undefined ? [] : [{ type, side, id }];
      }),
    ),
  );
  if (carried.length === 0) return failed;
  // One GitHub did not answer may have landed. Where it answers nothing now
  // either, only what it is known to hold is named, and the rest is sent again.
  const now = await issueWithLinks(context, app, where, node).then(
    (found) => found ?? before,
    () => before,
  );
  for (const { type, id } of carried) {
    if (
      related.added.get(type)?.has(id) === true ||
      related.removed.get(type)?.has(id) === true ||
      (type === subIssueOf && related.added.has(type))
    )
      continue;
    took(related, holds(now, type, id) ? "added" : "removed", type, id);
  }
  const { connections } = entryWith(context, now, related);
  if (failed instanceof Unreachable)
    return new Unreachable(failed.message, {
      ...(failed.scope !== undefined && { scope: failed.scope }),
      connections,
    });
  // A `Refused` can name no connections, so it follows once these are agreed.
  return carried.some(({ type, side, id }) => related[side].get(type)?.has(id))
    ? new Unreachable(
        `${failed.message}. GitHub took relations changed beside it, so the next run sends only the rest`,
        { connections },
      )
    : failed;
}

async function relations(
  context: Context,
  app: App,
  item: Item,
  node: string,
  change: Change,
  where: Place,
  related: Related,
): Promise<void> {
  let reached: boolean | undefined;
  // A change is sent again with the relations not known to have landed, so one
  // already in place is taken as made.
  const now = await issueWithLinks(context, app, where, node);
  const refused = (what: string, why: string): void => {
    context.log.condition(
      `relation-refused:${item.id}:${what}`,
      `GitHub refused ${what} for ${item.id}: ${why}`,
    );
  };
  const takenBack = (what: string, why: string): void => {
    context.log.condition(
      `relation-refused:${item.id}:${what}`,
      `${what} for ${item.id} is not sent to GitHub and is taken back in Marfa, since ${why}`,
    );
  };
  const steps: [
    type: string,
    side: "added" | "removed",
    mutation: Parameters<typeof relate>[1],
    ours: boolean,
    what: string,
  ][] = [
    [subIssueOf, "removed", "removeSubIssue", false, "removing its parent"],
    [subIssueOf, "added", "addSubIssue", false, "its parent"],
    [blockedBy, "removed", "removeBlockedBy", true, "removing a blocker"],
    [blockedBy, "added", "addBlockedBy", true, "a blocker"],
    [relatesTo, "removed", "removeRelatesTo", true, "removing a related issue"],
    [relatesTo, "added", "addRelatesTo", true, "a related issue"],
  ];
  for (const [type, side, mutation, ours, what] of steps) {
    const { added = [] } = change.connections?.[type] ?? {};
    // `addSubIssue` replaces the parent, so no failure leaves it with none.
    if (type === subIssueOf && side === "removed" && added.length > 0) continue;
    for (const row of change.connections?.[type]?.[side] ?? []) {
      const other = text(row, "github_id");
      if (other === undefined) continue;
      const far = (await issueFound(context, app, other))?.issue;
      const kept =
        far === undefined ? undefined : allKept(context)[far.repository.node];
      if (far === undefined) {
        takenBack(what, `GitHub shows the App nothing ${row.id} is linked to`);
        continue;
      }
      if (kept === undefined) {
        takenBack(
          what,
          `${far.repository.name} is not a repository the connector syncs`,
        );
        continue;
      }
      if (kept.paused === true) {
        takenBack(what, `${kept.name} is left out by github_repositories`);
        continue;
      }
      const held = now !== undefined && holds(now, type, other);
      if (held === (side === "added")) {
        took(related, side, type, other);
        continue;
      }
      const parent = type === subIssueOf ? now?.relations.parent : undefined;
      const all = writer(context, app, [
        where.repository.node,
        far.repository.node,
        ...(parent ? [parent.repository.id] : []),
      ]);
      const why = ours
        ? await relate(all, mutation, node, other)
        : await relate(all, mutation, other, node);
      if (why === undefined) {
        took(related, side, type, other);
        continue;
      }
      reached ??= await reads(where.octokit, where.owner, where.repo);
      if (!reached) {
        throw new Unreachable(
          `${where.owner}/${where.repo} is out of the App's reach, so the change waits`,
        );
      }
      refused(what, why);
    }
  }
}

// GitHub ignores an assignee who cannot be assigned without a word.
function ignored(context: Context, item: Item, names: readonly string[]): void {
  if (names.length === 0) return;
  context.log.condition(
    `assignees-dropped:${item.id}`,
    `GitHub did not assign ${names.join(", ")} to ${item.id}, who may not be assigned there, so the next run takes them out in Marfa`,
  );
}

function rowLists(
  context: Context,
  item: Item,
  fields: ReadonlySet<string>,
  creating = false,
): Partial<Lists> {
  const assignees = fields.has("assignees")
    ? logins(context, item, creating)
    : undefined;
  return {
    ...(fields.has("labels") && {
      labels: namesIn("labels", item.properties["labels"]),
    }),
    ...(assignees !== undefined && { assignees }),
  };
}

async function listChanges(
  { agreed, attempted, made }: Change,
  { signal }: Context,
  app: App,
  where: Place,
  issue: { readonly number: number } & Lists,
  rows: Partial<Lists>,
): Promise<ListChange[]> {
  let left: Lists | undefined;
  const before = async (field: ListField): Promise<readonly string[]> => {
    const base = agreed?.[field];
    if (base !== undefined) return namesIn(field, base);
    // Nothing is agreed of a create that got no answer, but GitHub tells what it made.
    if (attempted === undefined && made === undefined) return [];
    left ??= await leftBy(where, issue.number, await botOf(app, signal));
    return left[field];
  };
  const changes: ListChange[] = [];
  for (const field of listFields) {
    const row = rows[field];
    if (row === undefined || isHeld(row, issue[field])) continue;
    changes.push(changeOf(field, await before(field), row, issue[field]));
  }
  return changes;
}

async function carryLists(
  context: Context,
  item: Item,
  where: Place,
  number: number,
  changes: readonly ListChange[],
): Promise<void> {
  for (const { field, remove } of changes)
    if (field === "labels" && remove.some(isUnaddressable))
      context.log.condition(
        `label-kept:${item.id}`,
        `GitHub's API can't take a label named "." or ".." off an issue, so ${item.id} keeps it; take it off on GitHub`,
      );
  ignored(context, item, await sendLists(where, number, changes));
}

export async function carry(
  change: Change,
  context: Context,
  app: App,
): Promise<Entry | undefined> {
  return waiting(change, context, async () => {
    if (change.item.type === issueType) {
      return carryIssue(change, context, app);
    }
    if (change.item.type === commentType) {
      return carryComment(change, context, app);
    }
    return undefined;
  });
}

function waitsFor(error: unknown, { item }: Change): unknown {
  if (error instanceof ClockSkew) {
    return new Unreachable(error.message, { scope: "clock" });
  }
  const why = unreachable(error);
  return why === undefined
    ? error
    : new Unreachable(`the change to ${item.id} waits: ${why}`);
}

// The issue or discussion where GitHub may have a comment that the row isn't linked to.
function mayBeOn(change: Change): string | undefined {
  const { item, attempted, connections, placement } = change;
  if (attempted === undefined || item.type !== commentType) return undefined;
  const thread =
    connections?.[commentsOn]?.added[0] ?? placement?.[commentsOn]?.[0];
  return thread && text(thread, "github_id");
}

export async function waiting<T>(
  change: Change,
  context: Context,
  act: () => Promise<T>,
): Promise<T> {
  try {
    return await act();
  } catch (error) {
    const waits = waitsFor(error, change);
    const thread = mayBeOn(change);
    if (thread !== undefined && waits instanceof Unreachable)
      unsettle(context.state, thread, threads);
    throw waits;
  }
}

export function marked(item: Item): string {
  const body = text(item, "body") ?? "";
  return body === "" ? markOf(item.id) : `${body}\n\n${markOf(item.id)}`;
}

export async function linkMade<
  T extends { node_id: string; body?: string | null },
>(
  context: Context,
  item: Item,
  candidates: readonly T[],
): Promise<T | undefined> {
  for (const one of candidates) {
    if (!markedFor(one.body ?? "", item.id)) continue;
    try {
      await context.setLink(item, one.node_id, "id");
      return one;
    } catch (error) {
      if (!(error instanceof LinkTaken)) throw error;
    }
  }
  return undefined;
}

async function issuesMadeSince(
  octokit: Client,
  app: App,
  signal: AbortSignal,
  where: { owner: string; repo: string },
  attempted: string,
): Promise<RestIssue[]> {
  // GitHub takes no idempotency key: find what the first try made.
  const since = new Date(Date.parse(attempted) - margin).toISOString();
  const bot = await botOf(app, signal);
  const listed = (await octokit.paginate("GET /repos/{owner}/{repo}/issues", {
    ...where,
    state: "all",
    since,
    sort: "created",
    direction: "asc",
    per_page: 100,
  })) as RestIssue[];
  return listed.filter(
    (issue) =>
      issue.pull_request === undefined &&
      issue.user?.login === bot &&
      issue.created_at >= since,
  );
}

async function commentsMadeSince(
  octokit: Client,
  app: App,
  signal: AbortSignal,
  where: { owner: string; repo: string; issue_number: number },
  attempted: string,
): Promise<RestComment[]> {
  const since = new Date(Date.parse(attempted) - margin).toISOString();
  const bot = await botOf(app, signal);
  const listed = (await octokit.paginate(
    "GET /repos/{owner}/{repo}/issues/{issue_number}/comments",
    { ...where, since, per_page: 100 },
  )) as RestComment[];
  return listed.filter(
    (comment) => comment.user?.login === bot && comment.created_at >= since,
  );
}

// A row in the bin cannot take a link, and the kit kept none the connector
// wrote for it (a link the row holds may be a person's, and is not used), so
// what GitHub may have made comes in as its own row.
export function binnedUnanswered(context: Context, item: Item): void {
  context.log.condition(
    `unanswered-create-trashed:${item.id}`,
    `${item.id} was trashed before GitHub answered its create, and no link the connector wrote is kept for it; anything GitHub made of it comes in as its own row, which a trash closes or deletes`,
  );
}

function beforeTrashOf(
  change: Change,
): Readonly<Record<string, unknown>> | undefined {
  const kept = change.beforeTrash;
  return typeof kept === "object" && kept !== null && !Array.isArray(kept)
    ? (kept as Readonly<Record<string, unknown>>)
    : undefined;
}

// Whether the restore reopens the issue: only where the bin closed it, and nobody else has closed it on GitHub.
async function reopens(
  change: Change,
  issue: Issue,
  context: Context,
  app: App,
  octokit: Client,
): Promise<boolean> {
  // The bin closes as not planned, and nothing else.
  if (issue.open || issue.reason !== "not_planned") return false;
  const { item } = change;
  const kept = beforeTrashOf(change);
  const status = text(item, "status");
  const leaves = (why: string): false => {
    context.log.condition(
      `restored-closed:${item.id}`,
      `${why}, so the restore leaves it closed there. To open it, reopen it on GitHub${status === undefined ? "" : " or give it an open status in Marfa"}`,
    );
    return false;
  };
  if (kept === undefined)
    return leaves(
      `whether ${item.id} was open on GitHub before it went to the bin isn't known`,
    );
  // The bin doesn't write its own close reason to the row, so the person who set it closed the issue too.
  if (kept["open"] !== true || status === "canceled") return false;
  const closers = await closersOf(octokit, issue.node).catch(
    (error: unknown): (string | null)[] => {
      if (unreachable(error) !== undefined || refusal(error) === undefined)
        throw error;
      return [];
    },
  );
  if (closers.length === 0 || closers.includes(null))
    return leaves(`GitHub doesn't say who closed ${item.id}`);
  return (
    (closers.length === 1 &&
      closers[0] === (await botOf(app, context.signal))) ||
    leaves(`somebody else closed ${item.id} on GitHub`)
  );
}

// Before the App's comment is deleted: its text where the mapping leaves it out of the row, and, by being kept at all, that the App wrote it.
export async function keepComment(
  context: Context,
  item: Item,
  body: string,
  now: Entry,
): Promise<void> {
  const lost = text(item, "body") === undefined && unmarked(body) !== "";
  const kept = await context.keepBeforeTrash(
    item,
    lost ? { body: unmarked(body) } : {},
    now,
  );
  if (lost && !kept) {
    throw new Declined(
      `the mapping leaves out the text of ${item.id}, which is too long to keep for a restore, so it stays on GitHub though it is in the bin in Marfa`,
    );
  }
}

// The comment to make again for a restored row, `undefined` where it isn't the App's to post.
export async function commentAgain(
  change: Change,
  app: App,
  signal: AbortSignal,
): Promise<Change | undefined> {
  const { item } = change;
  const kept = beforeTrashOf(change);
  if (kept === undefined && text(item, "from") !== (await botOf(app, signal))) {
    return undefined;
  }
  const body = kept?.["body"];
  const left =
    typeof body === "string" &&
    text(item, "body") === undefined &&
    !change.changed.has("body");
  return {
    ...change,
    kind: "created",
    ...(left && {
      item: { ...item, properties: { ...item.properties, body } },
    }),
  };
}

async function carryIssue(
  change: Change,
  context: Context,
  app: App,
): Promise<Entry | undefined> {
  const { item } = change;
  if (change.kind === "created") return createIssue(change, context, app);
  const node = text(item, "github_id");
  if (node === undefined) {
    binnedUnanswered(context, item);
    return undefined;
  }
  const binned = change.kind === "trashed" || change.kind === "purged";
  const found = await issueAt(context, app, node);
  if (found === undefined) {
    await goneOrWaits(context, app, change);
    return binned ? settleDelete(change, context) : undefined;
  }
  const { place, issue } = found;
  const { octokit, owner, repo } = place;
  const { number } = issue;
  const closing = binned && issue.open;
  const version = openingOf(issue);
  if (closing && isBackSince(context.outbound.get(item.id), version)) {
    if (change.kind === "purged") {
      throw new Declined(
        `${item.id} was deleted for good in Marfa, and its issue ${owner}/${repo}#${String(number)} was reopened or changed on GitHub after Marfa tried to close it, so it stays open there`,
      );
    }
    const now = await answerIssue(context, app, place, node, none());
    // Only the link, so that the issue as it is now reads as a change.
    return settleDelete(
      change,
      context,
      now && { ...now, properties: { github_id: node } },
    );
  }
  if (closing) holdUncounted(context, item);
  const patch: Record<string, unknown> = {};
  for (const field of ["title", "body"] as const) {
    if (change.changed.has(field)) patch[field] = text(item, field) ?? "";
  }
  // A restore is its own transition: it may reopen from the row's status even when that did not change in this run.
  const fromBin = change.kind === "restored" && change.was === "trashed";
  // A close reason is copied only when status itself is still to send.
  if (change.changed.has("status")) {
    const state = wanted(item.properties["status"]);
    const closed = !issue.open;
    const reason = issue.reason;
    const moving =
      (state.state === "closed") !== closed ||
      (state.state === "closed" && reason !== state.state_reason);
    if (moving) Object.assign(patch, state);
  } else if (fromBin && (await reopens(change, issue, context, app, octokit))) {
    Object.assign(patch, wanted("open"));
  }
  // One closed already may have been closed by a try whose answer was lost, which kept that it was open.
  if (
    change.kind === "trashed" &&
    (closing || beforeTrashOf(change) === undefined)
  ) {
    await context.keepBeforeTrash(item, { open: closing });
  }
  // A trash only closes an open issue, as not planned: GitHub keeps it.
  if (closing) {
    Object.assign(patch, { state: "closed", state_reason: "not_planned" });
  }
  if (patch["title"] === "") {
    throw new Refused(`${item.id} has no title, which GitHub requires`);
  }
  context.holdIfMoved(change, entryNow(context, found));
  const rows = binned ? {} : rowLists(context, item, change.changed);
  const lists = await listChanges(change, context, app, place, issue, rows);
  let unsent: unknown;
  try {
    if (Object.keys(patch).length > 0) {
      const send = () =>
        octokit.request("PATCH /repos/{owner}/{repo}/issues/{issue_number}", {
          // Never closed again blind: someone may have reopened it.
          ...(closing && { request: { retries: 0 } }),
          owner,
          repo,
          issue_number: number,
          ...patch,
        });
      if (closing)
        await sendDelete(change, context, { version }, { send, isRefused });
      else await send();
    }
    await carryLists(context, item, place, number, lists);
  } catch (error) {
    unsent = error;
  }
  const related = none();
  let answer: Entry | undefined;
  try {
    if (!binned) {
      await relations(context, app, item, node, change, place, related);
    }
    if (unsent !== undefined) {
      await refusedOrWaits(
        unsent,
        octokit,
        place,
        `the change to ${owner}/${repo}#${String(number)}`,
      );
    }
    answer = await answerIssue(context, app, place, node, related);
  } catch (error) {
    throw await namingRelations(
      error,
      context,
      app,
      place,
      change,
      found,
      related,
    );
  }
  return binned
    ? settleDelete(change, context, answer)
    : answerLists(context, answer, item, rows, place.repository.node);
}

function answerLists(
  context: Context,
  entry: Entry | undefined,
  item: Item,
  rows: Partial<Lists>,
  repository: string,
): Entry | undefined {
  if (entry === undefined) return undefined;
  const answer = asSent(entry, item, rows);
  if (answer !== entry)
    readAgain(context.state, repository, String(entry.properties["github_id"]));
  return answer;
}

// GitHub says only that an issue was reopened once, so of one reopened before its trash, its last change tells whether it was again.
export const openingOf = ({ reason, updatedAt }: Issue): string =>
  reason === "reopened" ? updatedAt : "first";

const isRefused = (error: unknown): boolean => {
  const code = status(error);
  return code !== undefined && code >= 400 && code < 500;
};

async function createIssue(
  change: Change,
  context: Context,
  app: App,
): Promise<Entry | undefined> {
  const { item } = change;
  const repository = repositoryFor(change, context);
  if ("why" in repository) {
    context.log.condition(`issue-unplaced:${item.id}`, repository.why);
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
    where = await repositoryAt(context, app, node);
  } else {
    let made: RestIssue | undefined;
    [where, made] = await looking(context, item, node, async () => {
      const at = await repositoryAt(context, app, node);
      return [
        at,
        await linkMade(
          context,
          item,
          await issuesMadeSince(at.octokit, app, context.signal, at, attempted),
        ),
      ] as const;
    });
    if (made !== undefined) {
      return placeIssue(change, context, app, where, made, true);
    }
  }
  const { octokit, owner, repo } = where;
  let posted: RestIssue;
  const sent = new Date().toISOString();
  try {
    posted = (
      await octokit.request("POST /repos/{owner}/{repo}/issues", {
        // Never retried blind: a create that landed would be made twice.
        request: { retries: 0 },
        owner,
        repo,
        title,
        body: marked(item),
        labels: namesIn("labels", item.properties["labels"]),
        assignees: logins(context, item, true) ?? [],
      })
    ).data as RestIssue;
  } catch (error) {
    if (mayHaveLanded(error)) {
      const landed = await looking(context, item, node, async () =>
        linkMade(
          context,
          item,
          await issuesMadeSince(octokit, app, context.signal, where, sent),
        ),
      );
      if (landed !== undefined) {
        return placeIssue(change, context, app, where, landed, true);
      }
      throw unlisted(context, item, node);
    }
    return refusedOrWaits(
      error,
      octokit,
      where,
      `the new issue in ${owner}/${repo}`,
    );
  }
  await context.setLink(item, posted.node_id, "id").catch(linkRefused);
  return placeIssue(change, context, app, where, posted, false);
}

async function placeIssue(
  change: Change,
  context: Context,
  app: App,
  where: Place,
  made: RestIssue,
  found: boolean,
): Promise<Entry | undefined> {
  const { item } = change;
  const { octokit, owner, repo } = where;
  const patch: Record<string, unknown> = {};
  const held = issueOfRest(made, { node: "", name: "" }, null);
  if (found) {
    const title = text(item, "title") ?? "";
    const body = text(item, "body") ?? "";
    if (title !== held.title) patch["title"] = title;
    if (body !== unmarked(held.body ?? "")) patch["body"] = body;
  }
  if (change.changed.has("status")) {
    const state = wanted(item.properties["status"]);
    if (state.state === "closed" || (found && made.state !== "open")) {
      Object.assign(patch, state);
    }
  }
  const rows = rowLists(context, item, new Set(listFields), !found);
  const lists = found
    ? await listChanges(change, context, app, where, held, rows)
    : [];
  try {
    if (Object.keys(patch).length > 0)
      await octokit.request(
        "PATCH /repos/{owner}/{repo}/issues/{issue_number}",
        { owner, repo, issue_number: made.number, ...patch },
      );
    await carryLists(context, item, where, made.number, lists);
  } catch (error) {
    await refusedOrWaits(
      error,
      octokit,
      where,
      `the change to ${owner}/${repo}#${String(made.number)}`,
    );
  }
  if (!found)
    ignored(
      context,
      item,
      missingFrom(namesIn("assignees", item.properties["assignees"]), made),
    );
  const related = none();
  await relations(context, app, item, made.node_id, change, where, related);
  const answer = await answerIssue(context, app, where, made.node_id, related);
  return answerLists(context, answer, item, rows, where.repository.node);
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
    (await commentAt(context, app, node)) ??
    (binned ? await postedAt(context, app, item) : undefined);
  if (found === undefined) {
    await goneOrWaits(context, app, change);
    return settleDelete(change, context);
  }
  if (!sends) return answerOf(context, found.comment);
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
      answerOf(context, { ...found.comment, node }),
    );
  }
  context.holdIfMoved(change, answerOf(context, found.comment));
  try {
    if (binned) {
      await deleteComment(octokit, found.comment.node, { owner, repo });
      return await settleDelete(change, context);
    }
    return answerOf(
      context,
      await updateComment(octokit, node, text(item, "body") ?? ""),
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
    return refusedOrWaits(
      error,
      octokit,
      found.place,
      `the change to ${item.id}`,
    );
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
  const at = await issueAt(context, app, posted.thread);
  if (at === undefined) return undefined;
  const { octokit, owner, repo } = at.place;
  const made = await commentsMadeSince(
    octokit,
    app,
    context.signal,
    { owner, repo, issue_number: at.issue.number },
    posted.sent,
  );
  const ours = made.find((one) => markedFor(one.body ?? "", item.id));
  return ours && commentAt(context, app, ours.node_id);
}

async function createComment(
  change: Change,
  context: Context,
  app: App,
  keep?: Keep,
): Promise<Entry | undefined> {
  const { item } = change;
  const issue = change.connections?.[commentsOn]?.added[0];
  const issueNode =
    issue?.type === issueType ? text(issue, "github_id") : undefined;
  if (issueNode === undefined) {
    context.log.condition(
      `comment-unplaced:${item.id}`,
      `${item.id} is in no issue's thread the App reads, so it is not sent to GitHub; put it in one with ${commentsOn}`,
    );
    return undefined;
  }
  const attempted = change.attempted ?? postedFor(context, item)?.sent;
  const thread = await issueAt(context, app, issueNode);
  if (thread === undefined) {
    await goneOrWaits(
      context,
      app,
      change,
      "issues",
      issue === undefined ? undefined : whereOf(issue).repository,
    );
    return undefined;
  }
  const { octokit, owner, repo, repository } = thread.place;
  const { number } = thread.issue;
  const body = text(item, "body") ?? "";
  let made =
    attempted === undefined
      ? undefined
      : await looking(context, item, repository.node, async () =>
          linkMade(
            context,
            item,
            await commentsMadeSince(
              octokit,
              app,
              context.signal,
              { owner, repo, issue_number: number },
              attempted,
            ),
          ),
        );
  if (made === undefined) {
    await keep?.({ on: "issue", thread: issueNode, repository }, marked(item));
    const sent = new Date().toISOString();
    let linked = false;
    try {
      made = (
        await octokit.request(
          "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
          {
            request: { retries: 0 },
            owner,
            repo,
            issue_number: number,
            body: marked(item),
          },
        )
      ).data as RestComment;
    } catch (error) {
      if (!mayHaveLanded(error)) {
        return refusedOrWaits(
          error,
          octokit,
          thread.place,
          `${item.id} on ${owner}/${repo}#${String(number)}`,
        );
      }
      made = await looking(context, item, repository.node, async () =>
        linkMade(
          context,
          item,
          await commentsMadeSince(
            octokit,
            app,
            context.signal,
            { owner, repo, issue_number: number },
            sent,
          ),
        ),
      );
      if (made === undefined) throw unlisted(context, item, repository.node);
      linked = true;
    }
    if (!linked) {
      await context.setLink(item, made.node_id, "id").catch(linkRefused);
    }
  }
  if (unmarked(made.body ?? "") !== body) {
    return answerOf(context, await updateComment(octokit, made.node_id, body));
  }
  // GitHub's own answer, which a read straight after may not show yet.
  return answerOf(context, {
    node: made.node_id,
    body: made.body ?? "",
    url: made.html_url,
    createdAt: made.created_at,
    updatedAt: made.updated_at,
    author: made.user?.login ?? null,
    issue: issueNode,
    repository,
  });
}

// Thrown outside `waiting`, which would leave the repository unread for as long as the author can't be put back.
export function holdUnagreed({ item, unagreed }: Change): void {
  if (unagreed?.has("from") !== true) return;
  throw new Unreachable(
    `${item.id}'s author in Marfa is not the one GitHub gave, and putting it back failed, so its restore waits`,
  );
}

export async function remake(
  change: Change,
  context: Context,
  app: App,
): Promise<boolean> {
  const { item } = change;
  if (item.type !== commentType) return false;
  const node = text(item, "github_id");
  if (node === undefined) return false;
  // Once it is being posted again, GitHub has said that the old one is gone.
  const found =
    postedFor(context, item) === undefined
      ? await waiting(change, context, () => commentAt(context, app, node))
      : undefined;
  if (found !== undefined) return false;
  holdUnagreed(change);
  return waiting(change, context, async () => {
    const again = await commentAgain(change, app, context.signal);
    if (again === undefined) {
      throw new Declined(
        `${item.id} is gone from GitHub and was written there by someone other than the App, so it is not posted again under the App's name`,
      );
    }
    const made = await createComment(
      again,
      context,
      app,
      keeper(change, context),
    );
    // Not made, the restore waits: `false` would say GitHub still has it.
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
