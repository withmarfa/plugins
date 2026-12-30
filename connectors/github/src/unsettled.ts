import { createHash } from "node:crypto";
import {
  Declined,
  Unreachable,
  type Change,
  type OutboundJournal,
  type RunContext,
  type SettingsDeclaration,
  type State,
  type WatchContext,
} from "@withmarfa/connector";
import { markedFor, unmarked } from "./entries.js";
import type { Home } from "./placed.js";

type WriteContext = WatchContext<SettingsDeclaration>;

const repositories = "unsettled";

// Where only the issue or discussion that a comment is on is known, and the read asks GitHub for its repository.
export const threads = "unsettled-threads";

// A repository where a create GitHub may have made waits to be found by its mark is not read this run, so what it made is never read in as a row of its own.
export function unsettle(state: State, node: string, key = repositories): void {
  const held = state.get(key);
  const nodes = Array.isArray(held)
    ? held.filter((one): one is string => typeof one === "string")
    : [];
  state.set(key, [...new Set([...nodes, node])]);
}

export function takeUnsettled(state: State, key = repositories): Set<string> {
  const held = state.get(key);
  state.set(key, undefined);
  return new Set(
    Array.isArray(held)
      ? held.filter((one): one is string => typeof one === "string")
      : [],
  );
}

/** What the outbound journal keeps of a restored comment that is being posted again. */
export interface Posted {
  readonly on: "issue" | "discussion";
  readonly thread: string;
  readonly repository: Home;
  readonly sent: string;
  readonly text: string;
}

const waitingBytes = 96 * 1024;

const digestOf = (text: string): string =>
  createHash("sha256").update(text).digest("hex");

export const postedFor = (
  { outbound }: { readonly outbound: Pick<OutboundJournal, "get"> },
  { id }: { readonly id: string },
): Posted | undefined => {
  const request = outbound.get(id)?.request;
  return typeof request === "object" && request !== null && "thread" in request
    ? (request as unknown as Posted)
    : undefined;
};

export type Keep = (
  posted: Omit<Posted, "sent" | "text">,
  body: string,
) => Promise<void>;

// The first try's stands, since what it made may still be found.
export const keeper =
  (change: Change, { outbound }: Pick<WriteContext, "outbound">): Keep =>
  async ({ on, thread, repository: { node, name } }, body) => {
    if (outbound.get(change.item.id) !== undefined) return;
    // Without room for one more, the kit fails the whole run.
    const waiting = Buffer.byteLength(JSON.stringify(outbound.pending()));
    if (waiting > waitingBytes)
      throw new Unreachable(
        `GitHub hasn't answered for many earlier changes, so ${change.item.id} waits until it has`,
      );
    await outbound.save(change, {
      request: {
        on,
        thread,
        repository: { node, name },
        sent: new Date().toISOString(),
        text: digestOf(unmarked(body)),
      },
      baseline: null,
    });
  };

// Nothing would keep what somebody wrote there since.
export function declineChanged(
  context: Pick<WriteContext, "outbound">,
  { item, kind }: Change,
  body: string,
): void {
  const posted = postedFor(context, item);
  if (
    kind !== "purged" ||
    posted === undefined ||
    posted.text === digestOf(unmarked(body))
  )
    return;
  throw new Declined(
    `${item.id} was deleted for good in Marfa, but somebody changed its comment on GitHub after the App posted it, so the comment stays there and comes in as an item of its own. To delete it, put that item in the bin`,
  );
}

/** Whether a comment is one that a row still has to be linked to, or to have deleted, so it is no item of its own. */
export function isPostedIn({
  pendingOutbound,
}: Pick<RunContext<SettingsDeclaration>, "pendingOutbound">): (
  body: string,
) => boolean {
  const rows = pendingOutbound().map(({ change }) => change.item.id);
  return (body) => rows.some((id) => markedFor(body, id));
}
