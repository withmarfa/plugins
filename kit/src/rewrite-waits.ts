export class RewriteWaits {
  private readonly reasons = new Map<string, string[]>();
  private readonly others: string[] = [];

  add(reason: string): void {
    this.others.push(reason);
  }

  // `{rows}` in the reason stands for the rows, and then `{one}` for one of them.
  addRow(reason: string, row: string): void {
    const rows = this.reasons.get(reason);
    if (rows === undefined) this.reasons.set(reason, [row]);
    else rows.push(row);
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

export function lacking(given: {
  readonly target: string;
  readonly hasStatus: boolean;
  readonly textField: string | undefined;
  // The word that the connector last wrote.
  readonly agreed: string | null | undefined;
  // Whether it also moves once its status is cleared, which sends nothing.
  readonly clears: boolean;
  // The others that let the row move.
  readonly words: readonly string[];
  // A word of the kind's that the mapping has no place for.
  readonly unplaced: string | undefined;
}): string {
  const { target, hasStatus, textField, agreed, clears, words, unplaced } =
    given;
  const clear = `clear its status${hasStatus ? ", and set it again once it has moved" : ""}`;
  const ways = [
    ...(agreed === undefined
      ? []
      : [
          `${agreed === null ? "clear it" : `set it to ${agreed}`}${hasStatus ? ", and it takes the vendor's status" : ""}`,
        ]),
    ...(clears && words.length > 0 ? [clear] : []),
    ...(words.length === 0
      ? []
      : [
          `set it to ${new Intl.ListFormat("en", { type: "disjunction" }).format(words)}`,
        ]),
    ...(unplaced === undefined
      ? []
      : [
          `give ${unplaced} a word of ${target} in the mapping's status_overrides`,
        ]),
  ];
  if (ways.length === 0) ways.push(clear);
  return `${textField === undefined ? `${target} lacks the status of {rows}` : `the field ${textField} of {rows} holds no status of ${target}`}. To let {one} move, ${ways.join(", or ")}`;
}
