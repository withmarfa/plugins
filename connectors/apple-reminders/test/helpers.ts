import { expect } from "vitest";
import type { Row } from "../../../kit/test/scripted-server.js";
import type { StubRequest } from "../../../scripts/proof/apple-bridge-stub.js";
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

export const reminderRow = (w: World, id: string): Row =>
  rowOf(w, `reminder:${id}`);
export const listRow = (w: World, id: string): Row => rowOf(w, `list:${id}`);

export const copies = (w: World): Row[] =>
  w.marfa.rows.filter((one) =>
    (w.marfa.tags.get(one.id) ?? []).includes("conflicted-copy"),
  );

export function person(
  w: World,
  type: string,
  properties: Record<string, unknown>,
): Row {
  return w.marfa.insert(undefined, properties, type, "person");
}

export const writes = (w: World, path?: RegExp): StubRequest[] =>
  w.bridge
    .writes()
    .filter((one) => path === undefined || path.test(one.target));

export const problems = (w: World): Record<string, string> =>
  w.harness.problems();

export function problem(w: World, prefix: string): string {
  return Object.entries(problems(w))
    .filter(([key]) => key.startsWith(prefix))
    .map(([, message]) => message)
    .join("\n");
}

export const targets = (w: World, from: string, type: string): string[] =>
  w.marfa.edges
    .filter((one) => one.from_id === from && one.edge_type === type)
    .map((one) => one.to_id);

export function edgeOf(w: World, from: string, type: string): string {
  const found = w.marfa.edges.find(
    (one) => one.from_id === from && one.edge_type === type,
  );
  if (found === undefined) throw new Error(`no ${type} edge from ${from}`);
  return found.id;
}

export function tagsOf(w: World, id: string): string[] {
  return [...(w.marfa.tags.get(id) ?? [])].sort();
}

/** The value a held batch names, from the condition that holds it. */
export function confirmation(w: World, key: string, setting: string): string {
  const held = problems(w)[key] ?? "";
  const value = new RegExp(`${setting}=(\\S+) for one run`).exec(held)?.[1];
  if (value === undefined) throw new Error(`no hold: ${held}`);
  return value;
}
