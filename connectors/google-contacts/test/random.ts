/** The same numbers for the same seed, so a failure can be run again. */
export class Random {
  constructor(private seed: number) {}

  below(most: number): number {
    this.seed = (this.seed * 48_271 + 11) % 2_147_483_647;
    return this.seed % most;
  }

  chance(percent: number): boolean {
    return this.below(100) < percent;
  }

  pick<T>(from: readonly T[]): T {
    const found = from[this.below(from.length)];
    if (found === undefined) throw new Error("nothing to pick from");
    return found;
  }

  many<T>(most: number, make: () => T): T[] {
    return Array.from({ length: this.below(most + 1) }, make);
  }
}
