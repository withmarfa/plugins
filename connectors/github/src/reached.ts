import {
  Unreachable,
  type Change,
  type SettingsDeclaration,
  type State,
  type WatchContext,
} from "@withmarfa/connector";

export type Part = "issues" | "discussions" | "discussionComments";

/** What a scheduled run read of each repository, by its node ID. */
export class Reached {
  readonly read: Readonly<Record<Part, Set<string>>> = {
    issues: new Set(),
    discussions: new Set(),
    discussionComments: new Set(),
  };
  /** The repositories with Issues or Discussions turned off, of which a write says so itself. */
  readonly off: Readonly<Record<Part, Set<string>>> = {
    issues: new Set(),
    discussions: new Set(),
    discussionComments: new Set(),
  };
  /** The installations whose hourly limit stopped a read. */
  readonly limited = new Set<number>();
  /** Set where a limit or the clock stopped the whole read. */
  stopped = false;
}

interface Doubted {
  readonly links: ReadonlySet<string>;
  readonly read: Reached["read"];
}

// Keyed by the state, which the read and the writes of one run share and no other run does.
const doubted = new WeakMap<State, Doubted>();

/** Has the write of each of these check where GitHub places it, since Marfa doesn't say. */
export function doubt(
  { state }: { readonly state: State },
  links: ReadonlySet<string>,
  { read }: Reached,
): void {
  doubted.set(state, { links, read });
}

export const notAllRead = (name: string): string =>
  `this run did not read all of ${name} from GitHub, so a change made in Marfa there is not sent over a later one`;

/** Holds an edit where GitHub places its item in a repository that this run didn't read. */
export function holdUnread(
  change: Change,
  { state }: Pick<WatchContext<SettingsDeclaration>, "state">,
  part: Part,
  link: string,
  repository: { readonly node: string; readonly name: string },
): void {
  if (change.changed.size === 0 && change.connections === undefined) return;
  const run = doubted.get(state);
  if (run?.links.has(link) !== true || run.read[part].has(repository.node))
    return;
  throw new Unreachable(notAllRead(repository.name), {
    scope: `unread:${repository.node}`,
  });
}
