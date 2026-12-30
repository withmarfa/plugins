import type {
  HeldRows,
  RunContext,
  SettingsDeclaration,
} from "@withmarfa/connector";
import {
  commentsOn,
  commentType,
  discussionType,
  everyRow,
  inRepository,
  issueType,
  linkOf,
  pullRequestType,
  repositoryType,
  type Row,
} from "./entries.js";

type Run = RunContext<SettingsDeclaration>;
export type Placing = Pick<
  Run,
  "drops" | "held" | "known" | "linked" | "linkedEach"
>;
type Options = NonNullable<Parameters<Run["linked"]>[3]>;

export interface Home {
  readonly node: string;
  readonly name: string;
}

const address =
  /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/(?:issues|pull|discussions)\/(\d+)/;

// The address stands in for a field the mapping leaves out.
export function whereOf(row: Pick<Row, "properties">): {
  repository?: string;
  number?: number;
} {
  const { repository, number, url } = row.properties;
  const [, name, at] = address.exec(typeof url === "string" ? url : "") ?? [];
  return {
    ...(typeof repository === "string"
      ? { repository }
      : name !== undefined && { repository: name }),
    ...(typeof number === "number"
      ? { number }
      : at !== undefined && { number: Number(at) }),
  };
}

const linksOf = (rows: readonly Row[]): string[] =>
  rows.flatMap((row) => linkOf(row) ?? []);

// Marfa's `comments-on` takes any type at both ends, so no mapping drops it.
export async function commentsUnder(
  context: Pick<Run, "linkedEach">,
  type: string,
  threads: readonly string[],
  options: Options = {},
): Promise<Row[]> {
  const on = async (
    target: string,
    ids: readonly string[],
    asked: Options = options,
  ) =>
    ids.length === 0
      ? []
      : [
          ...((
            await context.linkedEach(
              commentType,
              commentsOn,
              { type: target, ids },
              asked,
            )
          )?.values() ?? []),
        ].flatMap(everyRow);
  // A reply is on the comment it answers, and only a discussion has any.
  if (type !== discussionType) return on(type, threads);
  // An archived comment too: GitHub keeps a deleted one blank under its replies.
  const top = await on(type, threads, { ...options, state: "any" });
  return [
    ...top.filter((row) => options.state === "any" || row.state === "active"),
    ...(await on(commentType, linksOf(top))),
  ];
}

/** The repository GitHub shows each node in, `refused` where a token that could show it was not let to, and nothing where GitHub shows it to none. */
export type HomesOf = (
  ids: readonly string[],
) => Promise<ReadonlyMap<string, string>>;
export const refused = "refused";

const isNamed = (row: Row, { name }: Home): boolean =>
  whereOf(row).repository?.toLowerCase() === name.toLowerCase();

// The key of a file or directory starts with its repository's node ID.
const isKeyed = (row: Row, { node }: Home): boolean =>
  row.source_id?.startsWith(`${node}:`) === true;

const connectedIn = async (
  context: Placing,
  type: string,
  { node }: Home,
  options: Options,
): Promise<Row[] | undefined> => {
  const held = await context.linked(
    type,
    inRepository,
    { type: repositoryType, id: node },
    options,
  );
  return held && everyRow(held);
};

async function namedIn(
  context: Placing,
  type: string,
  repository: Home,
  options: Options,
): Promise<Row[]> {
  const keyOf = (row: Row): string | undefined =>
    isKeyed(row, repository) ? row.source_id : linkOf(row);
  const held = everyRow(
    await context.held(type, { state: options.state ?? "active" }),
  );
  const named = held.filter(
    (row) => isKeyed(row, repository) || isNamed(row, repository),
  );
  const told =
    options.rows === "all"
      ? undefined
      : await context.known(
          type,
          named.flatMap((row) => keyOf(row) ?? []),
        );
  const rows = new Map(
    named
      .filter(
        (row) => row.waits === true || told?.has(keyOf(row) ?? "") !== false,
      )
      .map((row) => [row.id, row]),
  );
  if (type === commentType)
    for (const thread of [issueType, discussionType]) {
      const threads = await rowsIn(context, thread, repository, {
        state: "any",
      });
      for (const row of await commentsUnder(
        context,
        thread,
        linksOf(threads),
        options,
      ))
        rows.set(row.id, row);
    }
  return [...rows.values()];
}

// Where the mapping keeps no connection, a row is said to be in the repository
// that its key, its fields or its thread name. One that names none is in none,
// so it is never taken as gone.
export async function rowsIn(
  context: Placing,
  type: string,
  repository: Home,
  options: Options = {},
): Promise<Row[]> {
  return (
    (await connectedIn(context, type, repository, options)) ??
    (await namedIn(context, type, repository, options))
  );
}

// Another repository can take a name, and a connection can be from before a
// mapping that dropped it, so GitHub is asked about each row on which the two do
// not agree. `also` holds the answers to take beside the repository itself:
// `undefined` for a row that GitHub shows to nobody, and `refused`.
export async function rowsProvenIn(
  context: Placing,
  homesOf: HomesOf,
  type: string,
  repository: Home,
  also: readonly (string | undefined)[],
  options: Options = {},
): Promise<Row[]> {
  const connected = await connectedIn(context, type, repository, options);
  const rows = new Map(
    [
      ...(connected ?? []),
      ...(await namedIn(context, type, repository, options)),
    ].map((row) => [row.id, row]),
  );
  return agreed(
    homesOf,
    repository,
    [...rows.values()],
    new Set(connected?.map((row) => row.id)),
    also,
  );
}

/** Those of the rows `rowsIn` answered that GitHub shows in no other repository. */
export const provenIn = (
  context: Placing,
  homesOf: HomesOf,
  type: string,
  repository: Home,
  rows: readonly Row[],
): Promise<Row[]> =>
  agreed(
    homesOf,
    repository,
    rows,
    new Set(context.drops(type, inRepository) ? [] : rows.map((row) => row.id)),
    [undefined],
  );

async function agreed(
  homesOf: HomesOf,
  repository: Home,
  rows: readonly Row[],
  connected: ReadonlySet<string>,
  also: readonly (string | undefined)[],
): Promise<Row[]> {
  const isSure = (row: Row): boolean =>
    isKeyed(row, repository) ||
    (connected.has(row.id) && isNamed(row, repository));
  const unsure = rows.filter((row) => !isSure(row));
  if (unsure.length === 0) return [...rows];
  const homes = await homesOf(linksOf(unsure));
  return rows.filter((row) => {
    if (isSure(row)) return true;
    const home = homes.get(linkOf(row) ?? "");
    return (
      home === repository.node ||
      also.includes(home) ||
      (home === refused && connected.has(row.id))
    );
  });
}

export type Listing = Map<string, Promise<HeldRows>>;

export function listingOnce<T extends Pick<Run, "held">>(
  context: T,
  listed: Listing = new Map(),
): T {
  return {
    ...context,
    held: (type, options) => {
      const key = JSON.stringify([type, options]);
      const rows = listed.get(key) ?? context.held(type, options);
      listed.set(key, rows);
      return rows;
    },
  };
}

const plural: Readonly<Record<string, string>> = {
  [issueType]: "issues",
  [commentType]: "comments",
  [discussionType]: "discussions",
  [pullRequestType]: "pull requests",
};

export function unplacedKinds(
  context: Pick<Run, "drops" | "written">,
): string[] {
  const placed = (type: string): boolean => {
    const keeps = (field: string) => context.written(type).includes(field);
    return (
      !context.drops(type, inRepository) ||
      keeps("url") ||
      // GitHub is asked about an issue by its number.
      (keeps("repository") && (type !== issueType || keeps("number"))) ||
      (type === commentType && placed(issueType) && placed(discussionType))
    );
  };
  return Object.keys(plural)
    .filter((type) => context.written(type).length > 0 && !placed(type))
    .flatMap((type) => plural[type] ?? []);
}
