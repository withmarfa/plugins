const linkMost = 16_384;

export interface KeptLink {
  // The own type of the kind that the item was agreed as.
  readonly of: string;
  readonly link: string;
}

// Two kinds of one service can use one ID, and the purge of an item names only
// the type that it was last on. One refused link would refuse its whole batch.
export function linkToKeep(
  of: string | undefined,
  link: string | undefined,
): string | undefined {
  if (of === undefined || link === undefined) return undefined;
  const kept = `${of} ${link}`;
  return kept.length > linkMost || kept.includes("\0") ? undefined : kept;
}

export function keptLink(kept: string): KeptLink {
  const at = kept.indexOf(" ");
  return { of: kept.slice(0, at), link: kept.slice(at + 1) };
}
