import { keyHash, packed, unpacked } from "./holds.js";
import { stateCap } from "./store.js";

// Each a packed list of hashes, as `packed` answers.
export interface KeptProof {
  // The items that hold a link nothing was agreed under.
  unagreed?: string;
  // The items agreed since the log was last read, each with its kind and link.
  agreedSince?: string;
}

// `,"agreedSince":""` around a packed list, the longer of the two.
const keyBytes = 17;
const hashBytes = 8;

// About 53 KB, which a run that reads the whole vendor saves each time.
export const mostAgreed = 5_000;

// How many hashes fit beside `rest` bytes of the rest of the state. Base64
// takes 4 characters for every 3 bytes.
const roomFor = (rest: number): number =>
  Math.max(
    0,
    Math.floor((Math.floor((stateCap - rest - keyBytes) / 4) * 3) / hashBytes),
  );

const hashOf = (own: string, id: string, link: string): string =>
  keyHash(`${own} ${id}`, link);

// How the cursor that a state keeps came about: `listed` read every item.
type LogPlace = "unread" | "passed" | "listed";

// What still shows, once an item is purged, that the connector agreed it, since
// Marfa drops the agreement with the item. Only what the connector kept itself
// counts: don't go by the item's source or its last writer instead.
export class PurgeProof {
  private readonly names: Set<string>;
  private readonly agreedBefore: ReadonlySet<string>;
  // The link each item was agreed under, those whose agreement changed apart.
  private readonly changed = new Map<string, string>();
  private readonly unchanged = new Map<string, string>();
  private readonly namedNow = new Set<string>();
  private readonly purgedNow = new Set<string>();

  constructor(
    stored: KeptProof,
    // Whether the connector carries anything to the vendor.
    private readonly carries: boolean,
    // The own type of the kind that an item is agreed as.
    private readonly kindOf: (id: string) => string | undefined,
  ) {
    this.names = unpacked(stored.unagreed) ?? new Set();
    this.agreedBefore = unpacked(stored.agreedSince) ?? new Set();
  }

  noteUnagreed(id: string): void {
    if (!this.carries) return;
    const hash = keyHash("", id);
    this.names.add(hash);
    this.namedNow.add(hash);
    this.changed.delete(id);
    this.unchanged.delete(id);
  }

  noteAgreed(id: string, link: string, changed: boolean): void {
    if (!this.carries) return;
    this.names.delete(keyHash("", id));
    const into =
      changed || this.changed.has(id) ? this.changed : this.unchanged;
    this.unchanged.delete(id);
    into.delete(id);
    into.set(id, link);
  }

  // The item's name goes only once the log is passed: until then the next run
  // reads the purge again.
  notePurged(id: string): void {
    this.purgedNow.add(keyHash("", id));
  }

  isUnagreed(id: string): boolean {
    return this.names.has(keyHash("", id));
  }

  // As an item of the kind with this own type.
  agreedSince(own: string, id: string, link: string): boolean {
    const now = this.changed.get(id) ?? this.unchanged.get(id);
    if (now !== undefined) return now === link;
    return (
      !this.namedNow.has(keyHash("", id)) &&
      this.agreedBefore.has(hashOf(own, id, link))
    );
  }

  // `undefined` where not every name fits.
  unagreed(
    rest: number,
    log: LogPlace,
  ): Pick<KeptProof, "unagreed"> | undefined {
    const names =
      log === "unread"
        ? [...this.names]
        : [...this.names].filter(
            (hash) =>
              !this.purgedNow.has(hash) &&
              (log === "passed" || this.namedNow.has(hash)),
          );
    if (names.length === 0) return {};
    return names.length > roomFor(rest)
      ? undefined
      : { unagreed: packed(names) };
  }

  // The newest that fit, an item whose agreement changed before any other.
  // Those of this run go in its last save alone, since it can make hundreds.
  agreed(
    rest: number,
    log: LogPlace,
    closing: boolean,
  ): Pick<KeptProof, "agreedSince"> {
    const most = Math.min(mostAgreed, roomFor(rest));
    const newest: string[] = [];
    for (const list of closing ? [this.changed, this.unchanged] : [])
      for (const [id, link] of [...list].reverse()) {
        if (newest.length >= most) break;
        newest.push(hashOf(this.kindOf(id) ?? "", id, link));
      }
    if (log === "unread")
      newest.push(
        ...[...this.agreedBefore].slice(0, Math.max(0, most - newest.length)),
      );
    return newest.length > 0 ? { agreedSince: packed(newest) } : {};
  }
}
