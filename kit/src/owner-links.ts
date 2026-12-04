import { keyHash, packed, unpacked } from "./holds.js";

// Marfa's cap on a connector's state, serialized (`connectors.md`).
const stateCap = 512 * 1024;
// `,"ownerLinks":""` around the packed links.
const keyBytes = 16;
const hashBytes = 8;

// The links the kit has seen on the owner's items, of every type, oldest
// first, so a vendor's copy of one Marfa no longer answers is never written as
// the connector's own row.
export class OwnerLinks {
  private readonly held: Set<string>;

  constructor(stored: string | undefined) {
    this.held = unpacked(stored) ?? new Set<string>();
  }

  has(type: string, link: string): boolean {
    return this.held.has(keyHash(type, link));
  }

  add(type: string, link: string): void {
    const hash = keyHash(type, link);
    this.held.delete(hash);
    this.held.add(hash);
  }

  delete(type: string, link: string): void {
    this.held.delete(keyHash(type, link));
  }

  // The newest links that fit beside `rest` bytes of the rest of the state.
  kept(rest: number): { ownerLinks?: string; givenUp: number } {
    const room = stateCap - rest - keyBytes;
    // Base64 takes 4 characters for every 3 bytes.
    const fits =
      room < 0 ? 0 : Math.floor((Math.floor(room / 4) * 3) / hashBytes);
    const all = [...this.held];
    const newest = all.slice(Math.max(0, all.length - fits));
    return {
      ...(newest.length > 0 && { ownerLinks: packed(newest) }),
      givenUp: all.length - newest.length,
    };
  }
}
