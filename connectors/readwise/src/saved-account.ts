const moved = {
  export:
    "Readwise account or endpoint changed against saved progress; restore the original configuration",
  listing: "Reader account or endpoint changed against saved progress",
};
export type SavedProgress = keyof typeof moved;

/** Refuses progress saved under another account or address. */
export function refuseMoved(
  progress: SavedProgress,
  saved: { account?: unknown; endpoint?: unknown },
  account: string,
  endpoint: string,
): void {
  if (saved.account !== account || saved.endpoint !== endpoint)
    throw new Error(moved[progress]);
}
