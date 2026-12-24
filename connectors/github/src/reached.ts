import {
  Unreachable,
  type Change,
  type SettingsDeclaration,
  type State,
  type WatchContext,
} from "@withmarfa/connector";

export type Part = "issues" | "discussions" | "discussionComments";

// What a scheduled run read, by the node IDs of the repositories.
export class Reached {
  readonly read: Readonly<Record<Part, Set<string>>> = {
    issues: new Set(),
    discussions: new Set(),
    discussionComments: new Set(),
  };
  // Turned off on GitHub. A write to what is in one says so itself.
  readonly off: Readonly<Record<Part, Set<string>>> = {
    issues: new Set(),
    discussions: new Set(),
    discussionComments: new Set(),
  };
  readonly limitedInstallations = new Set<number>();
  // Set where a limit or the clock ended the whole read, so nothing more is asked.
  stopped = false;
}

interface Doubted {
  readonly links: ReadonlySet<string>;
  readonly read: Reached["read"];
}

// The read and the writes of one run share its state, and no other run does.
const doubted = new WeakMap<State, Doubted>();

// Marfa doesn't prove where these are, so the write of each checks where GitHub places it.
export function doubt(
  { state }: { readonly state: State },
  links: ReadonlySet<string>,
  { read }: Reached,
): void {
  doubted.set(state, { links, read });
}

export const notAllRead = (name: string): string =>
  `this run did not read all of ${name} from GitHub, so a change made in Marfa there is not sent over a later one`;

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
