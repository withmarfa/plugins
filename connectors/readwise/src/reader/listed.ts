import { createHash } from "node:crypto";

const mostBytes = 64 * 1024;
const hashes = 8;

/**
 * Many keys in a few bits each, such as those a walk of many runs has listed.
 * It never forgets one that was added. It can take one for added that was not:
 * one in 170,000 with 16,000 keys or fewer in the room `of` gives them, one in
 * 1,700 with 32,000 and one in 60 with 60,000. Another `salt` takes others.
 */
export class Listed {
  private constructor(
    private readonly salt: string,
    private readonly bits: Buffer,
  ) {}
  static of(count: number, salt: string): Listed {
    const bytes = Math.min(mostBytes, Math.max(256, count * 4));
    return new Listed(salt, Buffer.alloc(bytes));
  }
  static read(stored: string, salt: string): Listed {
    const bits = Buffer.from(stored, "base64");
    if (bits.length === 0 || bits.length > mostBytes)
      throw new Error("Reader saved walk is invalid");
    return new Listed(salt, bits);
  }
  private places(key: string): number[] {
    const digest = createHash("sha256").update(`${this.salt}\n${key}`).digest();
    return Array.from(
      { length: hashes },
      (_, at) => digest.readUInt32BE(at * 4) % (this.bits.length * 8),
    );
  }
  add(key: string): void {
    for (const place of this.places(key)) {
      const at = place >> 3;
      this.bits[at] = (this.bits[at] ?? 0) | (1 << (place & 7));
    }
  }
  has(key: string): boolean {
    return this.places(key).every(
      (place) => ((this.bits[place >> 3] ?? 0) & (1 << (place & 7))) !== 0,
    );
  }
  toString(): string {
    return this.bits.toString("base64");
  }
}
