import {
  defineConnector,
  type Connector,
  type Item,
  type TypeDefinition,
} from "@withmarfa/connector";
import {
  readForChanged,
  toChangeError,
  type GoogleOptions,
} from "@withmarfa/google";
import { listsOf, listsPath } from "./api.js";
import {
  childOf,
  inCollection,
  listFields,
  listType,
  name,
  settings,
  signIn,
  source,
  taskFields,
  taskReadOnly,
  taskType,
  type Settings,
} from "./config.js";
import listDefinition from "./google.tasks.list.json" with { type: "json" };
import taskDefinition from "./google.tasks.task.json" with { type: "json" };
import {
  newMemory,
  readTasks,
  sameUpdates,
  updatesOf,
  type Memory,
} from "./read.js";
import { named, sessionFor, type Writing } from "./session.js";
import { finerFields } from "./tasks.js";
import { carry, preflight, remake } from "./write.js";

const lookMs = 60_000;

function copyCondition(copy: Item): string {
  return `${named(copy)} holds a change to a task that Google Tasks did not take. Copy what you need into the task, then put the copy in the bin.`;
}

export function connectorWith(
  options?: GoogleOptions,
  memory: Memory = newMemory(),
): Connector<Settings> {
  const base = `${options?.endpoints?.api ?? "https://tasks.googleapis.com"}/tasks/v1`;
  const writing: Writing = { base, options };
  const now = options?.now ?? Date.now;
  return defineConnector({
    name,
    title: "Google Tasks",
    mark: "simple-icons:googletasks",
    maker: "WithMarfa",
    marfa: "0.0.145",
    description:
      "Tasks and lists from a Google account, kept in step both ways through the Google Tasks API.",
    source,
    sourceName: "Google Tasks",
    sourceMark: "simple-icons:googletasks",
    readme: "connectors/google-tasks/README.md",
    types: [
      {
        name: "task",
        direction: "both",
        type: taskDefinition as TypeDefinition,
        fields: taskFields,
        readOnly: taskReadOnly,
        derived: ["list_id"],
        finer: finerFields,
        // A second task in Google Tasks would be a duplicate nobody asked for.
        conflictedCopy: { create: false, condition: copyCondition },
        holdArchives: true,
      },
      {
        name: "list",
        direction: "both",
        type: listDefinition as TypeDefinition,
        fields: listFields,
        readOnly: ["is_default"],
        holdArchives: true,
      },
    ],
    connections: [
      {
        id: inCollection,
        label: "In collection",
        cardinality: "many-to-many",
        from_type_constraints: [taskType],
        to_type_constraints: [listType],
      },
      {
        id: childOf,
        label: "Child of",
        cardinality: "many-to-one",
        cascade_on_delete: "cascade",
        from_type_constraints: [taskType],
        to_type_constraints: [taskType],
      },
    ],
    settings,
    signIn,
    carries: (env) => (env.google_tasks_read_only ? [] : [taskType, listType]),
    async run(context) {
      try {
        await readTasks(
          context,
          await sessionFor(context, writing),
          now,
          memory,
        );
      } catch (error) {
        throw toChangeError(error) ?? error;
      }
    },
    async changed(look) {
      if (memory.lists === undefined || now() - memory.askedAt < lookMs)
        return false;
      memory.askedAt = now();
      const lists = listsOf(
        await readForChanged(look, name, `${base}${listsPath}`, options),
      );
      return !sameUpdates(updatesOf(lists), memory.lists);
    },
    onChange: (change, context) => carry(change, context, writing),
    remake: (change, context) => remake(change, context, writing),
    async preflight({ purges, trashes }, context) {
      if (!context.env.google_tasks_read_only)
        await preflight([...purges, ...trashes], context, writing);
    },
  });
}

export const connector = (options?: GoogleOptions): Connector<Settings> =>
  connectorWith(options);
