const linkMost = 16_384;

export interface KeptLink {
  // The own type of the kind that the item was agreed as.
  readonly of: string;
  readonly link: string;
  // Only likeness found the vendor's item.
  readonly isAlike: boolean;
}

// After the type, whose ID can't hold it.
const alikeMark = "?";

// Two kinds of one service can use one ID, and the purge of an item names only
// the type that it was last on. One refused link would refuse its whole batch.
export function linkToKeep(
  of: string | undefined,
  link: string | undefined,
  isAlike = false,
): string | undefined {
  if (of === undefined || link === undefined) return undefined;
  const kept = `${of}${isAlike ? alikeMark : ""} ${link}`;
  return kept.length > linkMost || kept.includes("\0") ? undefined : kept;
}

export function keptLink(kept: string): KeptLink {
  const at = kept.indexOf(" ");
  const of = kept.slice(0, at);
  const isAlike = of.endsWith(alikeMark);
  return {
    of: isAlike ? of.slice(0, -alikeMark.length) : of,
    link: kept.slice(at + 1),
    isAlike,
  };
}
