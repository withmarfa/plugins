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

export function lacking(given: {
  readonly target: string;
  readonly textField?: string | undefined;
  readonly live: string | null | undefined;
  readonly lastWritten: string | null | undefined;
  readonly shared: readonly string[];
}): string {
  const { target, textField, live, lastWritten } = given;
  const shared = given.shared.filter((word) => word !== lastWritten);
  const ways = [
    ...(lastWritten === undefined || lastWritten === live
      ? []
      : [
          `${lastWritten === null ? "clear it" : `set it to ${lastWritten}`}, and it takes the vendor's status`,
        ]),
    ...(shared.length === 0
      ? []
      : [
          `set it to ${new Intl.ListFormat("en", { type: "disjunction" }).format(shared)}`,
        ]),
  ];
  return `${textField === undefined ? `${target} lacks the status of {rows}` : `the field ${textField} of {rows} holds no status of ${target}`}. To let {one} move, ${ways.length === 0 ? `give it a status of ${target}` : ways.join(", or ")}`;
}
