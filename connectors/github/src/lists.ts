import type { Entry, Item } from "@withmarfa/connector";
import { batches, reads, status, type Client } from "./github.js";
import type { RestIssue } from "./entries.js";

// The fields of an issue that both sides add to.
export const listFields = ["labels", "assignees"] as const;
export type ListField = (typeof listFields)[number];
export type Lists = Readonly<Record<ListField, readonly string[]>>;

export interface ListChange {
  readonly field: ListField;
  readonly add: readonly string[];
  readonly remove: readonly string[];
}

interface At {
  readonly octokit: Client;
  readonly owner: string;
  readonly repo: string;
}

export function namesIn(field: ListField, value: unknown): string[] {
  return (Array.isArray(value) ? (value as unknown[]) : []).flatMap((one) => {
    const name =
      field === "labels" ? one : (one as { name?: unknown } | null)?.name;
    return typeof name === "string" && name !== "" ? [name] : [];
  });
}

// GitHub takes a label or a login in any case, and answers it in its own.
const keyOf = (name: string): string => name.toLowerCase();

const byKey = (names: readonly string[]): ReadonlyMap<string, string> =>
  new Map(names.map((name) => [keyOf(name), name]));

export function isHeld(row: readonly string[], held: readonly string[]) {
  const [ours, theirs] = [byKey(row), byKey(held)];
  return (
    ours.size === theirs.size &&
    [...ours.keys()].every((key) => theirs.has(key))
  );
}

// What the row changed since the two sides agreed and GitHub does not hold yet. With nothing agreed, nothing of GitHub's goes.
export function changeOf(
  field: ListField,
  agreed: readonly string[],
  row: readonly string[],
  held: readonly string[],
): ListChange {
  const [was, wanted, theirs] = [byKey(agreed), byKey(row), byKey(held)];
  return {
    field,
    add: [...wanted].flatMap(([key, name]) =>
      was.has(key) || theirs.has(key) ? [] : [name],
    ),
    remove: [...theirs].flatMap(([key, name]) =>
      was.has(key) && !wanted.has(key) ? [name] : [],
    ),
  };
}

interface IssueEvent {
  event: string;
  actor: { login: string } | null;
  label?: { name: string };
  assignee?: { login: string } | null;
  assigner?: { login: string } | null;
}

// The lists as `author` alone left them, by GitHub's events of the issue, which has one for each label and assignee a create names.
export async function leftBy(
  { octokit, owner, repo }: At,
  issue_number: number,
  author: string,
): Promise<Lists> {
  const left = {
    labels: new Map<string, string>(),
    assignees: new Map<string, string>(),
  };
  for (const {
    event,
    actor,
    label,
    assignee,
    assigner,
  } of (await octokit.paginate(
    "GET /repos/{owner}/{repo}/issues/{issue_number}/events",
    { owner, repo, issue_number, per_page: 100 },
  )) as IssueEvent[]) {
    // GitHub's `actor` of an assignment is the assignee.
    if ((assigner ?? actor)?.login !== author) continue;
    if (event === "labeled" && label)
      left.labels.set(keyOf(label.name), label.name);
    if (event === "unlabeled" && label) left.labels.delete(keyOf(label.name));
    if (event === "assigned" && assignee)
      left.assignees.set(keyOf(assignee.login), assignee.login);
    if (event === "unassigned" && assignee)
      left.assignees.delete(keyOf(assignee.login));
  }
  return {
    labels: [...left.labels.values()],
    assignees: [...left.assignees.values()],
  };
}

// A URL drops a segment of dots, which would turn the call that removes one label into the one that removes them all.
export const isUnaddressable = (label: string): boolean =>
  label === "." || label === "..";

// Sent name by name and never as a whole list, so what someone adds on GitHub between the read and the write stays. Answers the assignees GitHub ignored, which it does without a word.
export async function sendLists(
  { octokit, owner, repo }: At,
  issue_number: number,
  changes: readonly ListChange[],
): Promise<string[]> {
  const at = { owner, repo, issue_number };
  const ignored: string[] = [];
  for (const { field, add, remove } of changes) {
    if (field === "labels") {
      for (const name of remove) {
        if (isUnaddressable(name)) continue;
        try {
          await octokit.request(
            "DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}",
            { ...at, name },
          );
        } catch (error) {
          // Taken off on GitHub meanwhile, where the repository still reads.
          if (status(error) !== 404 || !(await reads(octokit, owner, repo)))
            throw error;
        }
      }
      if (add.length > 0)
        await octokit.request(
          "POST /repos/{owner}/{repo}/issues/{issue_number}/labels",
          { ...at, labels: [...add] },
        );
      continue;
    }
    if (remove.length > 0)
      await octokit.request(
        "DELETE /repos/{owner}/{repo}/issues/{issue_number}/assignees",
        { ...at, assignees: [...remove] },
      );
    // GitHub takes 10 at most in one call.
    for (const assignees of batches(add, 10)) {
      const { data } = await octokit.request(
        "POST /repos/{owner}/{repo}/issues/{issue_number}/assignees",
        { ...at, assignees },
      );
      ignored.push(...missingFrom(assignees, data));
    }
  }
  return ignored;
}

export function missingFrom(
  logins: readonly string[],
  { assignees }: Pick<RestIssue, "assignees">,
): string[] {
  const held = byKey((assignees ?? []).map((one) => one.login));
  return logins.filter((login) => !held.has(keyOf(login)));
}

// Where GitHub holds anything but what the row does, the answer says what Marfa sent, so the next read takes GitHub's list as a change and writes it to the row. Otherwise it's the entry itself.
export function asSent(
  entry: Entry,
  { properties }: Item,
  rows: Partial<Lists>,
): Entry {
  const sorted = (names: readonly string[]): string =>
    [...names].sort().join("\n");
  const sent = listFields.flatMap((field) => {
    const row = rows[field];
    return row === undefined ||
      sorted(row) === sorted(namesIn(field, entry.properties[field]))
      ? []
      : [[field, properties[field] ?? null] as const];
  });
  return sent.length === 0
    ? entry
    : {
        ...entry,
        properties: { ...entry.properties, ...Object.fromEntries(sent) },
      };
}
