import type { Spec } from "./rows.js";

/**
 * Every type that is not carried back (`carries`, and `onChange` at all),
 * worked out from the running configuration, since `carries` may read it. A
 * type carried back is not listed, even where some of its fields or rows are
 * held read only.
 */
export function readOnlyTypesOf(specs: Iterable<Spec>): string[] {
  return [
    ...new Set([...specs].filter((spec) => !spec.twoWay).map((s) => s.type)),
  ];
}
