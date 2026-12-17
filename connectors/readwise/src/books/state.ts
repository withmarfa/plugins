import type { ReaderConfig } from "../reader/config.js";

export const stateKey = "books";

export interface Progress {
  account: string;
  endpoint: string;
  /** The last read of the library, kept only where it took more than one page. */
  readAt?: string;
  sessions?: {
    /** When the newest session read was changed. */
    after?: string;
    wholeAt: string;
  };
  /** Which books the kit has agreed the lists of: every one whose row has not changed since `changed` and, while a pass over them all is under way, those with an ID up to `through`. */
  connected?: { changed: number; through?: number | undefined };
  /** When each book and list Marfa holds was first missing, by its link. */
  missing: Record<string, string>;
}

type Where = Pick<ReaderConfig, "account" | "booksBase">;

/** What the last read kept, or nothing yet. */
export function progressOf(
  saved: unknown,
  { account, booksBase }: Where,
): Progress {
  return saved === undefined
    ? { account, endpoint: booksBase, missing: {} }
    : (saved as Progress);
}

export const movedMessage =
  "Readwise Books has saved progress under another account label or address, so nothing of it is read or sent; restore the original configuration";

/** Whether the progress was saved under another account or address. */
export const moved = (
  saved: unknown,
  { account, booksBase }: Where,
): boolean => {
  const { account: label, endpoint } = progressOf(saved, {
    account,
    booksBase,
  });
  return label !== account || endpoint !== booksBase;
};
