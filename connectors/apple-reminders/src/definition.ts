import {
  checkAccountsSetting,
  checkBridgeEnv,
  connectBridge,
} from "@withmarfa/apple-bridge";
import {
  defineConnector,
  type Connector,
  type Item,
  type RunContext,
} from "@withmarfa/connector";
import { readRevision } from "./library.js";
import { newMemory, stage, type Memory } from "./memory.js";
import {
  childOf,
  finerFields,
  inCollection,
  listEntry,
  listType,
  readLists,
  reminderEntry,
  reminderType,
  retiredListFields,
  retiredReminderFields,
} from "./rows.js";
import { sessionFor } from "./session.js";
import { name, settings, type Settings } from "./settings.js";
import { carry, preflight, remake, unclaimed, type Writing } from "./write.js";

const source = "apple-reminders";

function copyCondition(copy: Item): string {
  const title = copy.properties["title"];
  const named =
    typeof title === "string" && title !== "" ? title : "A reminder";
  return `"${named}" holds a change to a reminder that Reminders did not take. Copy what you need into the reminder in Reminders, then put the copy in the bin.`;
}

async function archiveGone(
  context: RunContext<Settings>,
  type: string,
  link: string,
  present: ReadonlySet<string>,
): Promise<void> {
  const gone: string[] = [];
  const { rows, waiting } = await context.held(type);
  for (const row of [...rows, ...waiting]) {
    const id = row.properties[link];
    if (typeof id === "string" && !present.has(id)) gone.push(id);
  }
  if (gone.length > 0) await context.archive(type, gone);
}

export function connectorWith(memory: Memory) {
  const writing: Writing = { source, memory };
  return (): Connector<Settings> => {
    checkAccountsSetting(settings, name);
    return defineConnector({
      name,
      title: "Apple Reminders",
      mark: "simple-icons:apple",
      maker: "WithMarfa",
      marfa: "0.0.145",
      description:
        "Reminders and lists from Apple Reminders on a Mac, kept in step both ways through the Apple bridge.",
      source,
      sourceName: "Apple Reminders",
      sourceMark: "simple-icons:apple",
      readme: "connectors/apple-reminders/README.md",
      types: [
        {
          name: "reminder",
          direction: "both",
          type: reminderType,
          fields: [
            "reminder_id",
            "title",
            "description",
            "status",
            "completed_at",
            "due_at",
            "precision",
            "timezone",
            "priority",
            "url",
            "section",
            "section_id",
            "list_id",
            "account_id",
            "repeats",
            "recurrence",
          ],
          readOnly: [
            "completed_at",
            "section_id",
            "list_id",
            "account_id",
            "repeats",
            "recurrence",
          ],
          derived: ["section_id", "list_id", "account_id"],
          retired: retiredReminderFields,
          // A second reminder in Reminders would be a duplicate nobody asked for.
          conflictedCopy: { create: false, condition: copyCondition },
          finer: finerFields,
          tags: true,
          favorite: true,
          holdArchives: true,
        },
        {
          name: "list",
          direction: "both",
          type: listType,
          fields: [
            "list_id",
            "title",
            "color",
            "sections",
            "group",
            "group_id",
            "shared",
            "account_id",
            "account_name",
          ],
          readOnly: [
            "color",
            "sections",
            "group",
            "group_id",
            "shared",
            "account_id",
            "account_name",
          ],
          derived: [
            "group",
            "group_id",
            "shared",
            "account_id",
            "account_name",
          ],
          retired: retiredListFields,
          holdArchives: true,
        },
      ],
      connections: [
        {
          id: inCollection,
          label: "In collection",
          cardinality: "many-to-many",
          from_type_constraints: [reminderType.id],
          to_type_constraints: [listType.id],
        },
        {
          id: childOf,
          label: "Child of",
          cardinality: "many-to-one",
          cascade_on_delete: "cascade",
          from_type_constraints: [reminderType.id],
          to_type_constraints: [reminderType.id],
        },
      ],
      settings,
      carries: (env) =>
        env.apple_reminders_read_only ? [] : [reminderType.id, listType.id],
      checkEnv(env) {
        checkBridgeEnv(env);
      },
      async run(context) {
        const session = sessionFor(context, memory);
        // Read again, so what a create or a restore earlier in the run made
        // is in the library the archives are worked out from.
        const library = await session.reread();
        const lists = readLists(library);
        const listIds = new Set(lists.map((one) => one.id));
        const reminders = library.reminders.filter((one) =>
          listIds.has(one.list),
        );
        const { hints } = context;
        const left = await unclaimed(context, library);
        const wanted = (type: string, id: string): boolean =>
          !(type === listType.id ? left.lists : left.reminders).has(id) &&
          !left.made.has(id) &&
          (hints === undefined || hints.get(type)?.has(id) === true);
        const handedLists = lists.filter((one) => wanted(listType.id, one.id));
        const handed = reminders.filter((one) =>
          wanted(reminderType.id, one.id),
        );
        // Some of these are not handed over, such as those a run for named rows is not asked for.
        context.stillThere(listType.id, listIds);
        context.stillThere(
          reminderType.id,
          reminders.map((one) => one.id),
        );
        await context.upsert(
          listType.id,
          handedLists.map((one) => listEntry(one, library)),
        );
        await context.upsert(
          reminderType.id,
          handed.map((one) => reminderEntry(one, library)),
        );
        if (hints === undefined) {
          await archiveGone(
            context,
            listType.id,
            "list_id",
            new Set([...listIds, ...left.made]),
          );
          await archiveGone(
            context,
            reminderType.id,
            "reminder_id",
            new Set([...reminders.map((one) => one.id), ...left.made]),
          );
          memory.revision = library.revision;
        }
        stage(memory, context.state, handed, hints === undefined);
      },
      async changed({ env, signal }) {
        const bridge = connectBridge({
          plugin: name,
          key: env.apple_bridge_key,
          port: env.apple_bridge_port,
          signal,
        });
        return (await readRevision(bridge)) !== memory.revision;
      },
      onChange: (change, context) => carry(change, context, writing),
      remake: (change, context) => remake(change, context, writing),
      preflight: (inventory, context) => preflight(inventory, context, writing),
    });
  };
}

export const connector = connectorWith(newMemory());
