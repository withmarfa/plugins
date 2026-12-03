import { Pacer } from "@withmarfa/connector/pacer";

/** Readwise's documented limits for one access token, a minute at a time:
 *  the default for the export and highlight detail, and Reader's own for
 *  listing, saving, updating and deleting documents. */
const perMinute = {
  export: 240,
  list: 20,
  save: 50,
  update: 50,
  delete: 20,
} as const;

export type Budget = keyof typeof perMinute;

const pacers = new Map<string, Pacer>();

/** The pacer for one limit of one token, shared by every client of it, so
 *  that their requests count together and one `429` holds them all. */
export function pacerFor(token: string, budget: Budget): Pacer {
  const key = `${budget}\0${token}`;
  let pacer = pacers.get(key);
  if (pacer === undefined) {
    pacer = new Pacer({ perMinute: perMinute[budget] });
    pacers.set(key, pacer);
  }
  return pacer;
}
