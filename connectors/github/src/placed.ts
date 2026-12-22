import type {
  Item,
  RunContext,
  SettingsDeclaration,
} from "@withmarfa/connector";
import {
  commentsOn,
  commentType,
  discussionType,
  inRepository,
  issueType,
  linkOf,
  pullRequestType,
  repositoryType,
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
export function whereOf(row: Item): { repository?: string; number?: number } {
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

const linksOf = (rows: readonly Item[]): string[] =>
  rows.flatMap((row) => linkOf(row) ?? []);

// Marfa's `comments-on` takes any type at both ends, so no mapping drops it.
export async function commentsUnder(
  context: Pick<Run, "linkedEach">,
  type: string,
  threads: readonly string[],
  options: Options = {},
): Promise<Item[]> {
  const on = async (target: string, ids: readonly string[]) =>
    ids.length === 0
      ? []
      : [
          ...((
            await context.linkedEach(
              commentType,
              commentsOn,
              { type: target, ids },
              options,
            )
          )?.values() ?? []),
        ].flat();
  const top = await on(type, threads);
  // A reply is on the comment it answers, and only a discussion has any.
  return type === discussionType
    ? [...top, ...(await on(commentType, linksOf(top)))]
    : top;
}

// Where the mapping dropped the connection, a row is in the repository that its
// key, its fields or its thread name. One that names none is in none, so it is
// never taken as gone.
export async function rowsIn(
  context: Placing,
  type: string,
  repository: Home,
  options: Options = {},
): Promise<Item[]> {
  const connected = await context.linked(
    type,
    inRepository,
    { type: repositoryType, id: repository.node },
    options,
  );
  if (connected !== undefined) return connected;
  // The key of a file or directory starts with its repository's node ID.
  const byKey = (row: Item): boolean =>
    row.source_id?.startsWith(`${repository.node}:`) === true;
  const keyOf = (row: Item): string | undefined =>
    byKey(row) ? row.source_id : linkOf(row);
  const name = repository.name.toLowerCase();
  const held = await context.held(type, { state: options.state ?? "active" });
  const named = held.filter(
    (row) => byKey(row) || whereOf(row).repository?.toLowerCase() === name,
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
      .filter((row) => told?.has(keyOf(row) ?? "") !== false)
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

export function listingOnce<T extends Pick<Run, "held">>(context: T): T {
  const listed = new Map<string, Promise<Item[]>>();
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
  const placed = (type: string): boolean =>
    !context.drops(type, inRepository) ||
    ["repository", "url"].some((field) =>
      context.written(type).includes(field),
    ) ||
    (type === commentType && placed(issueType) && placed(discussionType));
  return Object.keys(plural)
    .filter((type) => context.written(type).length > 0 && !placed(type))
    .flatMap((type) => plural[type] ?? []);
}
