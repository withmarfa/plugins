import type {
  SettingsDeclaration,
  Entry,
  RunContext,
  State,
} from "@withmarfa/connector";
import {
  linkOf,
  repositoryEntry,
  repositoryType,
  type RestRepository,
  everyRow,
  type Row,
} from "./entries.js";
import {
  PermissionRequired,
  rateLimited,
  status,
  type Client,
} from "./github.js";

type Context = Pick<
  RunContext<SettingsDeclaration>,
  "held" | "inspect" | "upsert" | "archive" | "derive" | "log" | "signal"
>;

// GitHub pages stars by offset, so a star removed while the listing is read shifts the rest and one still there is missed:
// a mark or row is lost only when two consecutive complete listings lack it, so a scheduled run that lists none clears this.
const missedKey = "stars-missed";

export const starsKept = "stars-kept";

const namedAtMost = 10;

interface Star {
  readonly repository: RestRepository;
  readonly at: string;
}

// The only media type that gives the time each star was made.
const starMedia = "application/vnd.github.star+json" as const;

async function listStars(octokit: Client): Promise<Map<string, Star>> {
  const listing = (await octokit.paginate({
    method: "GET",
    url: "/user/starred",
    per_page: 100,
    headers: { accept: starMedia },
  })) as unknown as {
    starred_at?: unknown;
    repo?: Partial<RestRepository> | null;
  }[];
  const stars = new Map<string, Star>();
  for (const one of listing) {
    const { starred_at: at, repo } = one;
    if (typeof at !== "string" || typeof repo?.node_id !== "string")
      throw new Error("GitHub listed stars without their times");
    stars.set(repo.node_id, { repository: repo as RestRepository, at });
  }
  return stars;
}

const limitSpent = "GitHub's rate limit is spent";

function whyNot(error: unknown, reading: string): string {
  if (error instanceof PermissionRequired) return error.message;
  if (rateLimited(error)) return limitSpent;
  const code = status(error);
  if (code === 401) return `GitHub rejected ${reading} (401)`;
  return code === undefined
    ? error instanceof Error
      ? error.message
      : String(error)
    : `GitHub answered ${String(code)}`;
}

// A row another process syncs, and one no run has said of, is only ever unmarked.
function starOnly(row: Row | undefined): boolean {
  return row?.properties["synced"] === false;
}

function marked(row: Row | undefined): boolean {
  return (
    row?.properties["starred"] === true ||
    typeof row?.properties["starred_at"] === "string"
  );
}

// The notifications token is a classic token without `repo`: it lists public stars only, so what it lacks proves nothing of a private repository.
export interface Reader {
  readonly octokit: Client;
  readonly name: string;
  readonly publicOnly: boolean;
}

function missedOf(value: unknown, by: string): Set<string> {
  if (typeof value !== "object" || value === null) return new Set();
  const { by: was, nodes } = value as { by?: unknown; nodes?: unknown };
  return new Set(
    was === by && Array.isArray(nodes)
      ? nodes.filter((one): one is string => typeof one === "string")
      : [],
  );
}

export class Stars {
  private constructor(
    private readonly read: ReadonlyMap<string, Star> | undefined,
    private readonly rows: ReadonlyMap<string, Row>,
    private readonly missed: ReadonlySet<string>,
    private readonly reader: Reader | undefined,
    private readonly state: State,
    private readonly holds: boolean,
  ) {}

  // Repositories a run saw private, which a token that lists public stars only cannot say are unstarred.
  private readonly shielded = new Set<string>();

  // Held rows are read only to carry marks no listing gave; a run without a token carries none.
  static async open(
    context: Context,
    state: State,
    reader: Reader | undefined,
    run: { scheduled: boolean; listing: boolean },
  ): Promise<Stars> {
    let read: Map<string, Star> | undefined;
    if (run.scheduled && run.listing && reader !== undefined) {
      try {
        read = await listStars(reader.octokit);
      } catch (error) {
        // The notifications token has a condition of its own for a refusal;
        // a rejected personal token ends the run.
        if (
          context.signal.aborted ||
          (status(error) === 401 && !reader.publicOnly)
        )
          throw error;
        context.log.condition(
          "stars-unreadable",
          `${whyNot(error, reader.name)}, so the starred repositories are not listed: their marks stay as the last scheduled run left them, and no repository is archived or unmarked for losing a star; the other kinds keep syncing`,
        );
      }
    }
    // A miss counts only towards the next listing, so one that does not happen
    // breaks the count, whether stars are off or the listing failed.
    if (run.scheduled && read === undefined) state.set(missedKey, null);
    const rows = reader === undefined ? new Map() : await rowsOf(context);
    return new Stars(
      read,
      rows,
      read === undefined || reader === undefined
        ? new Set()
        : missedOf(state.get(missedKey), reader.name),
      reader,
      state,
      run.listing,
    );
  }

  get listed(): boolean {
    return this.read !== undefined;
  }

  private lacking(): Set<string> {
    const lacking = new Set<string>();
    if (this.read === undefined) return lacking;
    for (const [node, row] of this.rows)
      if (marked(row) && !this.read.has(node)) lacking.add(node);
    return lacking;
  }

  mark(repository: RestRepository): RestRepository {
    if (!this.holds) return repository;
    const node = repository.node_id;
    const star = this.read?.get(node);
    if (star !== undefined)
      return { ...repository, starred: true, starred_at: star.at };
    const row = this.rows.get(node)?.properties;
    const shielded = this.reader?.publicOnly === true && repository.private;
    if (shielded && this.read !== undefined && marked(this.rows.get(node)))
      this.shielded.add(node);
    else if (
      this.read !== undefined &&
      (!marked(this.rows.get(node)) || this.missed.has(node))
    )
      return { ...repository, starred: false, starred_at: null };
    const starred = row?.["starred"];
    const at = row?.["starred_at"];
    return {
      ...repository,
      ...(typeof starred === "boolean" && { starred }),
      ...(typeof at === "string" && { starred_at: at }),
    };
  }

  starred(node: string): boolean {
    return this.read?.has(node) === true || marked(this.rows.get(node));
  }

  // A star-only row nothing keeps is archived only when every listing of the run answered, after GitHub's own read shows an owner is not hiding it from the token, and only if its row, read again just before, is still star-only.
  async settle(
    context: Context,
    where: {
      listed: ReadonlySet<string>;
      kept: ReadonlySet<string>;
      complete: boolean;
    },
  ): Promise<void> {
    const read = this.read;
    if (read === undefined) return;
    const entries: Entry[] = [];
    for (const [node, star] of read) {
      if (where.listed.has(node)) continue;
      const row = this.rows.get(node);
      if (row === undefined || starOnly(row))
        entries.push(
          repositoryEntry(
            { ...star.repository, starred: true, starred_at: star.at },
            false,
          ),
        );
      else
        await context.derive(repositoryType, [node], {
          starred: true,
          starred_at: star.at,
        });
    }
    if (entries.length > 0) await context.upsert(repositoryType, entries);
    const lacking = this.lacking();
    const gone: string[] = [];
    const unmarked: string[] = [];
    const doubtful: { node: string; name: string; kept: boolean }[] = [];
    const unresolved = new Set<string>();
    const reasons: string[] = [];
    const publicOnly = this.reader?.publicOnly === true;
    const nameOf = (node: string): string => {
      const name = this.rows.get(node)?.properties["name"];
      return typeof name === "string" ? name : node;
    };
    for (const node of lacking) {
      // One Marfa refused has no row to keep, so one listing is enough.
      if (this.rows.get(node)?.waits === true) {
        if (!where.listed.has(node) && !where.kept.has(node)) gone.push(node);
        continue;
      }
      const kept = where.kept.has(node) || !starOnly(this.rows.get(node));
      if (
        this.shielded.has(node) ||
        (publicOnly && this.rows.get(node)?.properties["private"] === true)
      ) {
        reasons.push(`${nameOf(node)} (private, and it is not listed)`);
      } else if (!this.missed.has(node)) {
        unresolved.add(node);
      } else if (where.listed.has(node)) {
        // Unmarked by its own read.
      } else if (kept && !publicOnly) {
        unmarked.push(node);
      } else if (kept || where.complete) {
        doubtful.push({ node, name: nameOf(node), kept });
      } else {
        unresolved.add(node);
      }
    }
    let spent = false;
    for (const { node, name, kept } of doubtful) {
      const why: string | undefined = spent
        ? limitSpent
        : await this.refused(context, name);
      if (why === undefined) {
        (kept ? unmarked : gone).push(node);
      } else {
        unresolved.add(node);
        reasons.push(`${name} (${why})`);
        spent = spent || why === limitSpent;
      }
    }
    if (gone.length > 0) {
      // Another process may have taken the repository up since the rows were
      // read; its row then says so, and it only loses its mark.
      const still = new Set(
        gone.filter((node) => this.rows.get(node)?.waits === true),
      );
      for (const row of (await context.inspect(repositoryType, { links: gone }))
        .items)
        if (row.state === "active" && starOnly(row)) {
          const node = linkOf(row);
          if (node !== undefined) still.add(node);
        }
      for (const node of gone) if (!still.has(node)) unmarked.push(node);
      if (still.size > 0) await context.archive(repositoryType, [...still]);
    }
    if (unmarked.length > 0)
      await context.derive(repositoryType, unmarked, {
        starred: false,
        starred_at: null,
      });
    if (reasons.length > 0) {
      const named = reasons.slice(0, namedAtMost).join(", ");
      const more = reasons.length - namedAtMost;
      context.log.condition(
        starsKept,
        `the token cannot show that these repositories are no longer starred, so their rows are kept: ${named}${more > 0 ? ` and ${String(more)} more` : ""}. ${
          publicOnly
            ? `${this.reader.name} is a classic token that lists public stars only, and GitHub answers it 404 for a private repository, so neither a missing star nor a 404 shows a private repository is no longer starred`
            : "GitHub leaves a star out of the listing when the owner refuses the token, such as an organization that limits fine-grained tokens by lifetime"
        }`,
      );
    }
    if (this.reader !== undefined)
      this.state.set(missedKey, {
        by: this.reader.name,
        nodes: [...unresolved],
      });
  }

  private async refused(
    context: Context,
    name: string,
  ): Promise<string | undefined> {
    const [owner, repo, ...rest] = name.split("/");
    const reader = this.reader;
    if (reader === undefined || !owner || !repo || rest.length > 0)
      return "its row names no repository to read";
    try {
      await reader.octokit.request("GET /repos/{owner}/{repo}", {
        owner,
        repo,
      });
      return undefined;
    } catch (error) {
      if (context.signal.aborted) throw error;
      if (rateLimited(error)) return limitSpent;
      if (status(error) === 404)
        return reader.publicOnly
          ? "GitHub answered 404, which it also says of a private repository"
          : undefined;
      return `${whyNot(error, reader.name)}${status(error) !== undefined && error instanceof Error ? `: ${error.message}` : ""}`;
    }
  }
}

async function rowsOf(context: Context): Promise<Map<string, Row>> {
  const rows = new Map<string, Row>();
  for (const row of everyRow(
    await context.held(repositoryType, { state: "active" }),
  )) {
    const node = linkOf(row);
    if (node !== undefined) rows.set(node, row);
  }
  return rows;
}
