export interface KeptUnanswered {
  // When each create was sent, by the item's id.
  sent: Record<string, string>;
  // How many more there was no room to name, and when the last was sent.
  more?: { count: number; sent: string };
}

const named = 500;

const saidAlone = 5;

// Marfa doesn't show the connector's key a purge of an item that left the
// connector's types, so nothing else would end the condition of one.
const keptDays = 30;

export const isForgotten = (sentAt: string, now: Date): boolean =>
  !(now.getTime() - Date.parse(sentAt) < keptDays * 24 * 3_600_000);

// Of what the vendor made for an item that the key can't read.
export const copiedLater = `Do so within ${String(keptDays)} days: after that, a copy that the vendor holds comes in as another item`;

const typeBack = `Give an item that has left the connector's types its type back, and the connector finishes it. For one that doesn't come back, this`;

const ended = `${typeBack} ends ${String(keptDays)} days after`;

const copied = "and a copy that the vendor holds then comes in as another item";

export function outOfSight(
  waiting: "create" | "remake" | "change",
  // The condition that says how the item gets back to the kind's type.
  waitsFor?: string,
): string {
  const [where, then] =
    waitsFor === undefined
      ? ["the item is gone from Marfa or has left the connector's types", ended]
      : [
          `the item waits for a rewrite to move it, as the condition \`${waitsFor}\` says`,
          `The connector finishes it once the item has moved. For one that doesn't move, this ends ${String(keptDays)} days after`,
        ];
  switch (waiting) {
    case "create":
      return `${where}, and the vendor may have made it, so nothing new of its type comes in. ${then} the create was sent, ${copied}`;
    case "remake":
      return `${where}, and the vendor may have made it again, so nothing new of its type comes in. ${then} the change was sent, ${copied}`;
    case "change":
      return `${where}. ${then} the change was sent`;
  }
}

const alone = "unanswered-create:";
const together = "unanswered-creates";

export const saysUnanswered = (key: string): boolean =>
  key === together || key.startsWith(alone);

// The creates sent to the vendor whose answer no run has yet. An item's
// agreement says so too, but Marfa keeps that from the key once the item leaves
// the connector's types.
export class Unanswered {
  private readonly sent: Map<string, string>;
  private more: KeptUnanswered["more"];
  private readonly unnamed = new Set<string>();
  private readonly sentNow = new Set<string>();

  constructor(kept: KeptUnanswered | undefined) {
    this.sent = new Map(Object.entries(kept?.sent ?? {}));
    this.more = kept?.more;
  }

  get ids(): string[] {
    return [...this.sent.keys()];
  }

  // Answers whether the state must be saved before the create is sent. One an
  // earlier run sent and did not name is among `more`.
  note(id: string, at: string, sentBefore: boolean): boolean {
    if (this.sent.has(id) || this.unnamed.has(id)) return false;
    this.sentNow.add(id);
    if (sentBefore) this.fewer();
    if (this.sent.size < named) this.sent.set(id, at);
    else {
      this.unnamed.add(id);
      this.more = { count: (this.more?.count ?? 0) + 1, sent: at };
    }
    return true;
  }

  settle(id: string): void {
    if (this.unnamed.delete(id)) this.fewer();
    this.sent.delete(id);
  }

  // The vendor took nothing of this run's try, which says nothing of one that an
  // earlier run made.
  notTaken(id: string): void {
    if (this.sentNow.has(id)) this.settle(id);
  }

  private fewer(): void {
    if (this.more === undefined) return;
    const count = this.more.count - 1;
    this.more = count > 0 ? { ...this.more, count } : undefined;
  }

  // Lets go of each that is out of sight and was sent too long ago.
  expire(now: Date, inSight: (id: string) => boolean): void {
    for (const [id, at] of this.sent)
      if (isForgotten(at, now) && !inSight(id)) this.sent.delete(id);
    if (this.more !== undefined && isForgotten(this.more.sent, now))
      this.more = undefined;
  }

  kept(): KeptUnanswered | undefined {
    if (this.sent.size === 0 && this.more === undefined) return undefined;
    return {
      sent: Object.fromEntries(this.sent),
      ...(this.more !== undefined && { more: this.more }),
    };
  }

  // `said` answers whether another condition already names the item's create.
  conditions(said: (id: string) => boolean): [string, string][] {
    const left = this.ids.filter((id) => !said(id));
    const then = `${typeBack} goes ${String(keptDays)} days after the create was sent`;
    if (left.length <= saidAlone && this.more === undefined)
      return left.map((id) => [
        `${alone}${id}`,
        `the vendor never answered whether it made ${id}, so it may hold a copy, which can come in as another item. ${then}`,
      ]);
    const more =
      this.more === undefined
        ? []
        : [
            `at most ${String(this.more.count)} that the state had no room to name`,
          ];
    const many =
      left.length === 0
        ? []
        : [
            `${String(left.length)} items, such as ${left.slice(0, 3).join(", ")}`,
          ];
    return [
      [
        together,
        `the vendor never answered whether it made ${[...many, ...more].join(", and ")}, so it may hold copies, which can come in as other items. ${then}`,
      ],
    ];
  }
}

export function readUnanswered(value: unknown): KeptUnanswered | undefined {
  const record = (one: unknown): Record<string, unknown> =>
    typeof one === "object" && one !== null
      ? (one as Record<string, unknown>)
      : {};
  const { sent, more } = record(value);
  const { count, sent: last } = record(more);
  const named = Object.entries(record(sent)).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  const others =
    Number.isSafeInteger(count) && Number(count) > 0 && typeof last === "string"
      ? { count: Number(count), sent: last }
      : undefined;
  if (named.length === 0 && others === undefined) return undefined;
  return {
    sent: Object.fromEntries(named),
    ...(others !== undefined && { more: others }),
  };
}
