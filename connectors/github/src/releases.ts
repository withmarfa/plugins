import { RequestError } from "@octokit/request-error";
import type {
  Entry,
  Item,
  RunContext,
  SettingsDeclaration,
} from "@withmarfa/connector";
import { linkOf } from "./entries.js";
import { PermissionRequired, status, type Client } from "./github.js";

export const releaseType = "github.release";

// A hint for a release names its repository this way, since the run reads a repository's releases and not one release.
export const repositoryHint = "repository:";

export const releasesUnreadable = "releases-unreadable:";

const perPage = 100;

// GitHub lists a repository's releases newest first; this many pages bound a read of one repository.
const lastPage = 10;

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

// Only the IDs a page held are kept, so a repository's state stays small.
export interface ReleasePage {
  readonly etag: string;
  readonly size: number;
  readonly fresh: boolean;
  readonly present: readonly string[];
}

export interface KeptReleases {
  readonly marker: string;
  readonly pages: readonly ReleasePage[];
}

export interface Where {
  readonly node: string;
  readonly name: string;
  readonly private: boolean;
}

type Context = Pick<
  RunContext<SettingsDeclaration>,
  "upsert" | "archive" | "log" | "written"
>;

export function releaseOn(context: Pick<Context, "written">): boolean {
  return context.written(releaseType).length > 0;
}

// The first read of a repository holds back releases older than this many days, as its issues are.
export function cutoffOf(now: Date, days: number): Date {
  const day = new Date(now.getTime() - days * 86_400_000)
    .toISOString()
    .slice(0, 10);
  return new Date(`${day}T00:00:00Z`);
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

function published(release: RestRelease, cutoff: Date): boolean {
  return (
    !release.draft &&
    release.published_at !== null &&
    Date.parse(release.published_at) >= cutoff.getTime()
  );
}

interface Listing {
  readonly changed: RestRelease[];
  readonly pages: ReleasePage[];
  readonly present: Set<string>;
  // False where the pages ran out before the window did, so what is absent proves nothing.
  readonly complete: boolean;
}

// A page is asked conditionally only where every release it held has its row, so a row the instance refused is written again.
async function list(
  octokit: Client,
  where: Where,
  cutoff: Date,
  kept: readonly ReleasePage[] | undefined,
  known: ReadonlySet<string>,
): Promise<Listing> {
  const [owner = "", repo = ""] = where.name.split("/");
  const changed: RestRelease[] = [];
  const pages: ReleasePage[] = [];
  const present = new Set<string>();
  let complete = false;
  for (let page = 1; page <= lastPage; page += 1) {
    const before = kept?.[page - 1];
    const etag =
      before?.present.every((id) => known.has(id)) === true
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
          ...(etag !== undefined &&
            etag !== "" && {
              headers: { "if-none-match": etag },
            }),
        },
      );
      const items = answer.data as unknown as RestRelease[];
      const wanted = items.filter((release) => published(release, cutoff));
      changed.push(...wanted);
      const tag = answer.headers.etag;
      one = {
        etag: typeof tag === "string" ? tag : "",
        size: items.length,
        fresh: items.some(
          (release) =>
            Date.parse(release.created_at) >= cutoff.getTime() ||
            published(release, cutoff),
        ),
        present: wanted.map((release) => release.node_id),
      };
    } catch (error) {
      if (status(error) !== 304 || before === undefined) throw error;
      one = before;
    }
    pages.push(one);
    for (const id of one.present) present.add(id);
    if (one.size < perPage || !one.fresh) {
      complete = true;
      break;
    }
  }
  return { changed, pages, present, complete };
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

function publishedWithin(row: Item, cutoff: Date): boolean {
  const at = row.properties["published_at"];
  return typeof at === "string" && Date.parse(at) >= cutoff.getTime();
}

// A row is gone only where the listing was whole and the row's own publish time lies inside it.
function goneFrom(
  rows: readonly Item[],
  where: Where,
  cutoff: Date,
  listing: Listing,
  named?: ReadonlySet<string>,
): string[] {
  if (!listing.complete) return [];
  return rows.flatMap((row) => {
    const link = linkOf(row);
    return link !== undefined &&
      row.state === "active" &&
      row.properties["repository"] === where.name &&
      (named === undefined || named.has(link)) &&
      publishedWithin(row, cutoff) &&
      !listing.present.has(link)
      ? [link]
      : [];
  });
}

export function markerOf(context: Pick<Context, "written">, where: Where) {
  return `${[...context.written(releaseType)].sort().join(",")}|${where.private ? "private" : "public"}`;
}

// A scheduled read of one repository's releases: pages not changed since the last run cost one conditional request each.
export async function syncReleases(
  context: Context,
  octokit: Client,
  where: Where,
  kept: KeptReleases | undefined,
  rows: readonly Item[],
  cutoff: Date,
): Promise<KeptReleases> {
  const marker = markerOf(context, where);
  const known = new Set(rows.flatMap((row) => linkOf(row) ?? []));
  const listing = await list(
    octokit,
    where,
    cutoff,
    kept?.marker === marker ? kept.pages : undefined,
    known,
  );
  await context.upsert(
    releaseType,
    listing.changed.map((release) => releaseEntry(release, where)),
  );
  await context.archive(releaseType, goneFrom(rows, where, cutoff, listing));
  return { marker, pages: listing.pages };
}

// A run for deliveries reads each named repository's releases whole and leaves every saved page as it was.
export async function readNamedReleases(
  context: Context,
  repositories: ReadonlyMap<string, Where & { octokit: Client }>,
  hinted: ReadonlySet<string>,
  rows: readonly Item[],
  cutoff: Date,
): Promise<void> {
  const nodes = [...hinted]
    .filter((id) => id.startsWith(repositoryHint))
    .map((id) => id.slice(repositoryHint.length));
  const named = new Set(
    [...hinted].filter((id) => !id.startsWith(repositoryHint)),
  );
  for (const node of nodes) {
    const at = repositories.get(node);
    if (at === undefined) continue;
    const listing = await list(at.octokit, at, cutoff, undefined, new Set());
    await context.upsert(
      releaseType,
      listing.changed.map((release) => releaseEntry(release, at)),
    );
    await context.archive(
      releaseType,
      goneFrom(rows, at, cutoff, listing, named),
    );
  }
}
