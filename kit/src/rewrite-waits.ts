// What keeps a rewrite open, with the rows that one reason keeps said together.
export class RewriteWaits {
  private readonly reasons = new Map<string, string[]>();
  private readonly others: string[] = [];

  add(reason: string): void {
    this.others.push(reason);
  }

  // `{rows}` in the reason stands for the rows, and then `{one}` for one of them.
  addRow(reason: string, row: string): void {
    this.reasons.set(reason, [...(this.reasons.get(reason) ?? []), row]);
  }

  get isEmpty(): boolean {
    return this.reasons.size + this.others.length === 0;
  }

  toString(): string {
    const named = Math.max(1, 4 - this.reasons.size);
    const some = (all: readonly string[], most: number, by: string): string =>
      `${all.slice(0, most).join(by)}${all.length > most ? `${by === ", " ? "" : ";"} and ${String(all.length - most)} more` : ""}`;
    const together = [...this.reasons].map(([reason, rows]) =>
      reason
        .replace("{rows}", () => some(rows, named, ", "))
        .replace("{one}", () => (rows.length === 1 ? "it" : "one")),
    );
    return [
      ...together,
      ...(this.others.length > 0 ? [some(this.others, 3, "; ")] : []),
    ].join("; ");
  }
}

// How a row whose status `target` lacks can move. `base` is the word that the
// connector last wrote there, and `both` the words that each type has.
export function lacking(given: {
  readonly target: string;
  // Of a status kept in a field that isn't one.
  readonly field?: string | undefined;
  readonly live: string | null | undefined;
  readonly base: string | null | undefined;
  readonly both: readonly string[];
}): string {
  const { target, field, live, base } = given;
  const both = given.both.filter((word) => word !== base);
  const ways = [
    ...(base === undefined || base === live
      ? []
      : [
          `${base === null ? "clear it" : `set it to ${base}`}, and it takes the vendor's status`,
        ]),
    ...(both.length === 0
      ? []
      : [
          `set it to ${new Intl.ListFormat("en", { type: "disjunction" }).format(both)}`,
        ]),
  ];
  return `${field === undefined ? `${target} lacks the status of {rows}` : `the field ${field} of {rows} holds no status of ${target}`}. To let {one} move, ${ways.length === 0 ? `give it a status of ${target}` : ways.join(", or ")}`;
}
