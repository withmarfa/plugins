import { keyHash, packed, unpacked } from "./holds.js";

// Past this many links of a type, the oldest are given up.
export const ownerLinksCap = 10_000;

// The links the kit has seen on the owner's items, by type, so a vendor's copy
// of one Marfa no longer answers is never written as the connector's own row.
export class OwnerLinks {
  private readonly held = new Map<string, Set<string>>();
  private dropped = 0;

  constructor(stored: Readonly<Record<string, string>> | undefined) {
    for (const [type, list] of Object.entries(stored ?? {})) {
      const hashes = unpacked(list);
      if (hashes !== undefined) this.held.set(type, hashes);
    }
  }

  has(type: string, link: string): boolean {
    return this.held.get(type)?.has(keyHash(type, link)) === true;
  }

  add(type: string, link: string): void {
    const hashes = this.held.get(type) ?? new Set<string>();
    const hash = keyHash(type, link);
    if (hashes.has(hash)) return;
    hashes.add(hash);
    this.held.set(type, hashes);
    // A Set keeps the order of insertion, so the first is the oldest.
    for (const oldest of hashes) {
      if (hashes.size <= ownerLinksCap) break;
      hashes.delete(oldest);
      this.dropped += 1;
    }
  }

  delete(type: string, link: string): void {
    this.held.get(type)?.delete(keyHash(type, link));
  }

  get givenUp(): number {
    return this.dropped;
  }

  kept(): Record<string, string> | undefined {
    const byType = [...this.held]
      .filter(([, hashes]) => hashes.size > 0)
      .map(([type, hashes]) => [type, packed(hashes)] as const);
    return byType.length > 0 ? Object.fromEntries(byType) : undefined;
  }
}
