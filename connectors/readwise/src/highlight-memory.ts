import type { OutboundContext } from "./outbound-vendor.js";

type Remembering = Pick<OutboundContext, "state">;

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
