import { keyHash, packed, unpacked } from "./holds.js";
import { stateCap } from "./store.js";

// Each a packed list of hashes, as `packed` answers.
export interface KeptProof {
  // The items that hold a link nothing was agreed under.
  unagreed?: string;
  // The items agreed since the log was last read, each with its link.
  agreedSince?: string;
}

// `,"agreedSince":""` around a packed list, the longer of the two.
const keyBytes = 17;
const hashBytes = 8;

const fitting = (hashes: Iterable<string>, room: number): string[] => {
  // Base64 takes 4 characters for every 3 bytes.
  const fits = Math.floor((Math.floor((room - keyBytes) / 4) * 3) / hashBytes);
  return fits > 0 ? [...hashes].slice(-fits) : [];
};

// What still shows, once an item is purged, that the connector agreed it, since
// Marfa drops the agreement with the item. Only what the connector kept itself
// counts: don't go by the item's source or writers instead.
export class PurgeProof {
  private readonly unagreed: Set<string>;
  private readonly agreedBefore: ReadonlySet<string>;
  private readonly agreedNow = new Set<string>();
  private readonly namedNow = new Set<string>();
  private readonly purgedNow = new Set<string>();

  constructor(stored: KeptProof) {
    this.unagreed = unpacked(stored.unagreed) ?? new Set();
    this.agreedBefore = unpacked(stored.agreedSince) ?? new Set();
  }

  noteUnagreed(id: string): void {
    const hash = keyHash("", id);
    this.unagreed.add(hash);
    this.namedNow.add(hash);
  }

  noteAgreed(id: string, link: string): void {
    this.agreedNow.add(keyHash(id, link));
    this.unagreed.delete(keyHash("", id));
  }

  // The item's name goes only once the log is passed: until then the next run
  // reads the purge again.
  notePurged(id: string): void {
    this.purgedNow.add(keyHash("", id));
  }

  isUnagreed(id: string): boolean {
    return this.unagreed.has(keyHash("", id));
  }

  agreedSince(id: string, link: string): boolean {
    const hash = keyHash(id, link);
    return this.agreedBefore.has(hash) || this.agreedNow.has(hash);
  }

  // What fits beside `rest` bytes of the rest of the state. `log` says how the
  // state's cursor came about: `listed` names every item there is.
  kept(
    rest: number,
    log: "unread" | "passed" | "listed",
  ): { proof: KeptProof; whole: boolean } {
    const unagreed =
      log === "unread"
        ? [...this.unagreed]
        : [...this.unagreed].filter(
            (hash) =>
              !this.purgedNow.has(hash) &&
              (log === "passed" || this.namedNow.has(hash)),
          );
    const room = stateCap - rest;
    const named = fitting(unagreed, room);
    const first = named.length > 0 ? packed(named) : undefined;
    const agreed = fitting(
      new Set([
        ...(log === "unread" ? this.agreedBefore : []),
        ...this.agreedNow,
      ]),
      room - (first === undefined ? 0 : first.length + keyBytes),
    );
    return {
      proof: {
        ...(first !== undefined && { unagreed: first }),
        ...(agreed.length > 0 && { agreedSince: packed(agreed) }),
      },
      whole: named.length === unagreed.length,
    };
  }
}
