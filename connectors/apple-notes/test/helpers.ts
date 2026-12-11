import { expect } from "vitest";
import { rowOf, type World } from "./world.js";

export async function ok(
  w: World,
  settings?: Record<string, unknown>,
): Promise<void> {
  const code = await w.once(settings);
  expect(
    code,
    `${JSON.stringify(w.harness.lastRun())}\n${w.harness.lines.join("\n")}`,
  ).toBe(0);
}

export const noteRow = (w: World, id: string) => rowOf(w, `note:${id}`);
export const folderRow = (w: World, id: string) => rowOf(w, `folder:${id}`);
export const fileRow = (w: World, id: string) => rowOf(w, `file:${id}`);

export const problems = (w: World): Record<string, string> =>
  w.harness.problems();

export const targets = (w: World, from: string, type: string): string[] =>
  w.marfa.edges
    .filter((one) => one.from_id === from && one.edge_type === type)
    .map((one) => one.to_id);

export const tagsOf = (w: World, id: string): string[] =>
  [...(w.marfa.tags.get(id) ?? [])].sort();

/** The value a held batch names, from the condition that holds it. */
export function confirmation(w: World, key: string, setting: string): string {
  const held = problems(w)[key] ?? "";
  const value = new RegExp(`${setting}=(\\S+) for one run`).exec(held)?.[1];
  if (value === undefined) throw new Error(`no hold: ${held}`);
  return value;
}
