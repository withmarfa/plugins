import { takeTurns, type RunContext } from "@withmarfa/connector";
import { ReadFailed, ReadwiseThrottleError } from "./http.js";
import type { settings } from "./settings.js";
import { highlightType, sourceType } from "./types.js";

export interface NamedRow {
  readonly type: string;
  readonly key: string;
}

/** Rows to read by ID, in the order to ask, in a run that read only part of an API. */
export interface Asking {
  readonly rows: readonly NamedRow[];
  /** Called before each is asked for. */
  readonly asked: (key: string) => void;
}

export function namedRows(
  named: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): NamedRow[] {
  return [sourceType.id, highlightType.id].flatMap((type) =>
    [...(named.get(type) ?? [])].map((key) => ({ type, key })),
  );
}

type Context = Pick<
  RunContext<typeof settings>,
  "unsent" | "unread" | "state" | "signal" | "log" | "hints"
>;

export interface Part<C extends Context> {
  readonly name: "export" | "reader";
  /** The most rows it asks for in a run. */
  readonly limit: number;
  /** The rows it left unread, by the kind their link names. */
  readonly leaves: (kind: string) => boolean;
  readonly read: (context: C, asking: Asking) => Promise<unknown>;
}

/** Holds back each change to a row the run left unread, and reads some of those rows by ID, so that a change nothing at Readwise came after is still sent. */
export async function readUnsent<C extends Context>(
  context: C,
  account: string,
  parts: readonly Part<C>[],
): Promise<void> {
  if (parts.length === 0) return;
  const unsent = namedRows(await context.unsent());
  for (const { name, limit, leaves, read } of parts) {
    const rows = new Map(
      unsent
        .filter(({ key }) => {
          const [, kind] = key.startsWith(`${account}:`)
            ? key.slice(account.length).split(":")
            : [];
          return kind !== undefined && leaves(kind);
        })
        .map((row) => [row.key, row]),
    );
    if (rows.size === 0) continue;
    for (const type of [sourceType.id, highlightType.id])
      context.unread(
        type,
        [...rows.values()].flatMap((row) =>
          row.type === type ? [row.key] : [],
        ),
      );
    const cursor = `unsent_${name}`;
    const turns = takeTurns(rows.keys(), context.state.get(cursor));
    const asking: Asking = {
      rows: turns.slice(0, limit).flatMap((key) => rows.get(key) ?? []),
      asked: (key) => {
        context.state.set(cursor, key);
      },
    };
    try {
      // Hints make the read save no progress and queue no content, as for a change in Marfa.
      await read({ ...context, hints: new Map() }, asking);
    } catch (error) {
      context.signal.throwIfAborted();
      if (!(
        error instanceof ReadFailed || error instanceof ReadwiseThrottleError
      ))
        throw error;
      context.log.condition(
        `readwise:unsent-${name}`,
        `${name === "reader" ? "Reader" : "Readwise"} did not answer for every row changed in Marfa, so the change to the rest waits for the next scheduled run: ${error.message}`,
      );
    }
  }
}
