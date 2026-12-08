import { RequestError } from "@octokit/request-error";
import type {
  Entry,
  RunContext,
  SettingsDeclaration,
} from "@withmarfa/connector";
import {
  PermissionRequired,
  rateLimited,
  status,
  type Client,
} from "./github.js";

export const releaseType = "github.release";

// A hint for a release names its repository this way, since the run reads a repository's releases and not one release.
export const repositoryHint = "repository:";

export const releasesUnreadable = "releases-unreadable:";

export const releasesIncomplete = "releases-incomplete:";

const perPage = 100;

// Bound one run's requests for a repository; a listing cut short archives nothing.
export const maxPages = 20;
const maxConfirms = 25;

export const releaseFields = [
  "github_id",
  "title",
  "body",
  "tag",
  "repository",
  "url",
  "prerelease",
  "author",
  "published_at",
  "private",
];

export interface RestRelease {
  id: number;
  node_id: string;
  tag_name: string;
  name: string | null;
  body: string | null;
  html_url: string;
  draft: boolean;
  prerelease: boolean;
  created_at: string;
  published_at: string | null;
  updated_at?: string | null;
  author?: { login?: string } | null;
}

// Only the keys of the releases a page held are kept, so a repository's state stays small.
export interface ReleasePage {
  readonly etag: string;
  readonly size: number;
  readonly present: readonly string[];
}

// A release written from a repository: its GitHub ID, to ask for it alone, and its node ID, the key its row holds.
export interface HeldRelease {
  readonly id: number;
  readonly key: string;
  readonly at: string;
  // The run count of the last time it was asked for alone, so the ones asked longest ago go first.
  readonly asked?: number;
}

export interface KeptReleases {
  // The second GitHub answered the repository's first listing; a release published before it is never written.
  readonly cutoff: string;
  // The first page's releases published in the cutoff's second, which GitHub dates only to the second.
  readonly settled?: readonly string[];
  readonly marker: string;
  readonly private: boolean;
  readonly pages: readonly ReleasePage[];
  readonly held: readonly HeldRelease[];
}

export interface Where {
  readonly node: string;
  readonly name: string;
  readonly private: boolean;
}

type Context = Pick<
  RunContext<SettingsDeclaration>,
  "upsert" | "archive" | "derive" | "known" | "inspect" | "log" | "written"
>;

export function releaseOn(context: Pick<Context, "written">): boolean {
  return context.written(releaseType).length > 0;
}

export function releaseEntry(release: RestRelease, where: Where): Entry {
  const named = release.name?.trim();
  return {
    source_id: release.node_id,
    properties: {
      github_id: release.node_id,
      title: named === undefined || named === "" ? release.tag_name : named,
      body: release.body === null || release.body === "" ? null : release.body,
      tag: release.tag_name,
      repository: where.name,
      url: release.html_url,
      prerelease: release.prerelease,
      author: release.author?.login ?? "ghost",
      published_at: release.published_at,
      private: where.private,
    },
    ...(release.published_at !== null && {
      occurred_at: release.published_at,
    }),
    changed_at:
      release.updated_at ?? release.published_at ?? release.created_at,
  };
}

function heldOf(release: RestRelease): HeldRelease {
  return {
    id: release.id,
    key: release.node_id,
    at: release.published_at ?? release.created_at,
  };
}

function wanted(
  release: RestRelease,
  after: Cutoff | undefined,
  held: ReadonlyMap<string, HeldRelease>,
): boolean {
  if (release.draft || release.published_at === null) return false;
  if (held.has(release.node_id)) return true;
  return (
    after !== undefined &&
    Date.parse(release.published_at) >= Date.parse(after.at) &&
    !after.settled.has(release.node_id)
  );
}

interface Cutoff {
  readonly at: string;
  readonly settled: ReadonlySet<string>;
}

interface Listing {
  readonly cutoff: string;
  readonly settled: string[];
  readonly changed: RestRelease[];
  readonly pages: ReleasePage[];
  readonly present: Set<string>;
  readonly whole: boolean;
}

// GitHub states no order for this listing (https://docs.github.com/en/rest/releases/releases#list-releases), so every page is read.
// A page is asked conditionally only where every release it held has its row, so a row the instance refused is written again.
// `adopt` takes back, whatever its age, a release whose row exists, so rows written before the saved releases were lost still follow the repository.
async function list(
  context: Pick<Context, "known">,
  octokit: Client,
  where: Where,
  after: Cutoff | undefined,
  held: ReadonlyMap<string, HeldRelease>,
  kept: readonly ReleasePage[] | undefined,
  adopt: boolean,
  started: Date,
): Promise<Listing> {
  const [owner = "", repo = ""] = where.name.split("/");
  const keys = (kept ?? []).flatMap((page) => page.present);
  const known =
    keys.length === 0
      ? new Set<string>()
      : await context.known(releaseType, keys);
  const changed: RestRelease[] = [];
  const pages: ReleasePage[] = [];
  const present = new Set<string>();
  // A first read learns its cutoff from the first page's answer, and from then on writes only what was published after that second.
  let reading = after;
  let cutoff = after?.at ?? "";
  let settled: string[] = [];
  let whole = false;
  for (let page = 1; page <= maxPages; page += 1) {
    const before = kept?.[page - 1];
    const etag =
      before !== undefined &&
      before.etag !== "" &&
      before.present.every((key) => known.has(key))
        ? before.etag
        : undefined;
    let one: ReleasePage;
    try {
      const answer = await octokit.request(
        "GET /repos/{owner}/{repo}/releases",
        {
          owner,
          repo,
          per_page: perPage,
          page,
          ...(etag !== undefined && { headers: { "if-none-match": etag } }),
        },
      );
      const items = answer.data as unknown as RestRelease[];
      if (reading === undefined) {
        const time = timeOf(answer.headers.date) ?? started.getTime();
        cutoff = new Date(Math.floor(time / 1000) * 1000).toISOString();
        settled = items
          .filter(
            (release) =>
              !release.draft &&
              release.published_at !== null &&
              Date.parse(release.published_at) === Date.parse(cutoff),
          )
          .map((release) => release.node_id);
        reading = {
          at: new Date(Date.parse(cutoff) + 1000).toISOString(),
          settled: new Set(),
        };
      }
      const taken = items.filter((release) => wanted(release, reading, held));
      const older = adopt
        ? items.filter(
            (release) =>
              !release.draft &&
              release.published_at !== null &&
              !taken.includes(release),
          )
        : [];
      if (older.length > 0) {
        const rows = await context.known(
          releaseType,
          older.map((release) => release.node_id),
        );
        taken.push(...older.filter((release) => rows.has(release.node_id)));
      }
      changed.push(...taken);
      const tag = answer.headers.etag;
      // A first-read page that showed a release at or after the cutoff and wrote nothing of it is read again, never answered 304.
      const unread =
        after === undefined &&
        items.some(
          (release) =>
            !release.draft &&
            release.published_at !== null &&
            Date.parse(release.published_at) >= Date.parse(cutoff) &&
            !taken.includes(release) &&
            !settled.includes(release.node_id),
        );
      one = {
        etag: typeof tag === "string" && !unread ? tag : "",
        size: items.length,
        present: taken.map((release) => release.node_id),
      };
    } catch (error) {
      if (status(error) !== 304 || before === undefined) throw error;
      one = before;
    }
    pages.push(one);
    for (const key of one.present) present.add(key);
    if (one.size < perPage) {
      whole = true;
      break;
    }
  }
  return { cutoff, settled, changed, pages, present, whole };
}

function timeOf(date: string | number | undefined): number | undefined {
  const time = typeof date === "string" ? Date.parse(date) : Number.NaN;
  return Number.isNaN(time) ? undefined : time;
}

interface Confirmed {
  readonly gone: HeldRelease[];
  readonly found: RestRelease[];
  readonly asked: ReadonlyMap<string, number>;
}

// A release missing from a listing is asked for alone before it is archived: a deletion while the pages are read shifts a release onto a page already read.
async function confirm(
  octokit: Client,
  where: Where,
  missing: readonly HeldRelease[],
): Promise<Confirmed> {
  const [owner = "", repo = ""] = where.name.split("/");
  const gone: HeldRelease[] = [];
  const found: RestRelease[] = [];
  const asked = new Map<string, number>();
  const round = Math.max(0, ...missing.map((one) => one.asked ?? 0)) + 1;
  // Array.sort is stable, so releases never asked keep their held order.
  const next = [...missing]
    .sort((a, b) => (a.asked ?? 0) - (b.asked ?? 0))
    .slice(0, maxConfirms);
  for (const one of next) {
    asked.set(one.key, round);
    try {
      const answer = await octokit.request(
        "GET /repos/{owner}/{repo}/releases/{release_id}",
        { owner, repo, release_id: one.id },
      );
      const release = answer.data as unknown as RestRelease;
      if (release.draft || release.published_at === null) gone.push(one);
      else found.push(release);
    } catch (error) {
      const code = status(error);
      if (code === 404) gone.push(one);
      else if (code === undefined || rateLimited(error)) throw error;
    }
  }
  return { gone, found, asked };
}

export function releasesRefusal(error: unknown): string | undefined {
  if (error instanceof PermissionRequired) return error.message;
  if (
    error instanceof RequestError &&
    error.status === 422 &&
    error.request.url.endsWith("/access_tokens")
  )
    return "the App's installation has not accepted the Contents permission";
  const code = status(error);
  return code === 403 || code === 404
    ? `GitHub answered ${String(code)}`
    : undefined;
}

export function markerOf(context: Pick<Context, "written">, where: Where) {
  return `${[...context.written(releaseType)].sort().join(",")}|${where.private ? "private" : "public"}`;
}

const unconfirmed: Confirmed = { gone: [], found: [], asked: new Map() };

// A scheduled read of one repository's releases: pages not changed since the last run cost one conditional request each.
export async function syncReleases(
  context: Context,
  octokit: Client,
  where: Where,
  kept: KeptReleases | undefined,
  started: Date,
): Promise<{ releases: KeptReleases; whole: boolean }> {
  const marker = markerOf(context, where);
  const held = new Map((kept?.held ?? []).map((one) => [one.key, one]));
  const listing = await list(
    context,
    octokit,
    where,
    kept === undefined
      ? undefined
      : { at: kept.cutoff, settled: new Set(kept.settled) },
    held,
    kept?.marker === marker ? kept.pages : undefined,
    kept === undefined,
    started,
  );
  const cutoff = kept?.cutoff ?? listing.cutoff;
  const settled = kept === undefined ? listing.settled : kept.settled;
  for (const release of listing.changed)
    held.set(release.node_id, heldOf(release));
  const { gone, found, asked } = listing.whole
    ? await confirm(
        octokit,
        where,
        [...held.values()].filter((one) => !listing.present.has(one.key)),
      )
    : unconfirmed;
  await context.upsert(
    releaseType,
    [...listing.changed, ...found].map((release) =>
      releaseEntry(release, where),
    ),
  );
  await context.archive(
    releaseType,
    gone.map((one) => one.key),
  );
  for (const [key, round] of asked) {
    const one = held.get(key);
    if (one !== undefined) held.set(key, { ...one, asked: round });
  }
  for (const one of gone) held.delete(one.key);
  return {
    releases: {
      cutoff,
      ...(settled !== undefined && settled.length > 0 && { settled }),
      marker,
      private: where.private,
      pages: listing.pages,
      held: [...held.values()],
    },
    whole: listing.whole,
  };
}

// A run for deliveries keeps the scheduled read's pages and archives only a release a delivery named; what it writes or archives changes what it holds.
export async function readNamedReleases(
  context: Context,
  octokit: Client,
  where: Where,
  kept: KeptReleases,
  named: ReadonlySet<string>,
): Promise<KeptReleases> {
  const held = new Map(kept.held.map((one) => [one.key, one]));
  const listing = await list(
    context,
    octokit,
    where,
    { at: kept.cutoff, settled: new Set(kept.settled) },
    held,
    kept.marker === markerOf(context, where) ? kept.pages : undefined,
    false,
    new Date(),
  );
  for (const release of listing.changed)
    held.set(release.node_id, heldOf(release));
  const { gone, found, asked } = listing.whole
    ? await confirm(
        octokit,
        where,
        [...held.values()].filter(
          (one) => named.has(one.key) && !listing.present.has(one.key),
        ),
      )
    : unconfirmed;
  await context.upsert(
    releaseType,
    [...listing.changed, ...found].map((release) =>
      releaseEntry(release, where),
    ),
  );
  await context.archive(
    releaseType,
    gone.map((one) => one.key),
  );
  for (const [key, round] of asked) {
    const one = held.get(key);
    if (one !== undefined) held.set(key, { ...one, asked: round });
  }
  for (const one of gone) held.delete(one.key);
  return { ...kept, held: [...held.values()] };
}

export async function markReleasesPrivate(
  context: Pick<Context, "derive" | "written">,
  kept: KeptReleases | undefined,
  hidden: boolean,
): Promise<KeptReleases | undefined> {
  if (kept === undefined || kept.private === hidden || !releaseOn(context))
    return kept;
  const keys = kept.held.map((one) => one.key);
  if (keys.length > 0)
    await context.derive(releaseType, keys, { private: hidden });
  return { ...kept, private: hidden };
}

export async function takeOutReleases(
  context: Pick<Context, "archive" | "inspect" | "written">,
  kept: KeptReleases | undefined,
): Promise<number> {
  const keys = kept?.held.map((one) => one.key) ?? [];
  if (keys.length === 0 || !releaseOn(context)) return 0;
  await context.archive(releaseType, keys);
  const { items } = await context.inspect(releaseType, { links: keys });
  return items.filter((item) => item.state === "active").length;
}
