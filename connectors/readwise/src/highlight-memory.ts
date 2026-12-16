import type { OutboundContext } from "./outbound-vendor.js";

type Remembering = Pick<OutboundContext, "state">;

const passagesKey = "passages";
const passagesLimit = 64_000;

/** The passage Reader held of a highlight deleted there, by its row, for a restore to send again. */
export const passagesIn = ({ state }: Remembering) =>
  new Map((state.get(passagesKey) ?? []) as [row: string, passage: string][]);

export function savePassage(
  row: string,
  passage: string,
  context: Remembering,
): void {
  const kept = [...passagesIn(context).set(row, passage)];
  while (JSON.stringify(kept).length > passagesLimit) kept.shift();
  context.state.set(passagesKey, kept);
}

export function dropPassage(row: string, context: Remembering): void {
  const kept = passagesIn(context);
  if (kept.delete(row)) context.state.set(passagesKey, [...kept]);
}

const rememberedLimit = 1_000;

/** The last IDs Marfa deleted, or took for a highlight it made. */
export const remembered = (
  key: "deleted" | "taken",
  { state }: Remembering,
): string[] => (state.get(key) ?? []) as string[];

export function remember(
  key: "deleted" | "taken",
  id: string,
  context: Remembering,
): void {
  context.state.set(
    key,
    [...remembered(key, context), id].slice(-rememberedLimit),
  );
}
