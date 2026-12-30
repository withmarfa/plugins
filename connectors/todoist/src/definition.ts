import {
  defineConnector,
  takeTurns,
  type Item,
  type Log,
  type TypeDefinition,
} from "@withmarfa/connector";
import {
  carry,
  createUnanswered,
  keepsUnread,
  preflight,
  readOnly,
  remake,
  outboundSettings,
} from "./outbound.js";
import { followProjects, placedIn } from "./projects.js";
import {
  accountOf,
  asksPerRun,
  completed,
  endpoint,
  entryOf,
  finerFields,
  occurrences,
  firstSync,
  getTask,
  inUse,
  langOf,
  namedZoneOf,
  projects,
  readShape,
  sourceId,
  sync,
  taskFields,
  timezoneOf,
  Unanswered,
  type TodoistItem,
} from "./todoist.js";
import todoistTask from "./todoist.task.json" with { type: "json" };

const taskType = todoistTask.id;
const source = "todoist";

function copyCondition(copy: Item): string {
  const title = copy.properties["title"];
  const named = typeof title === "string" && title !== "" ? title : "A task";
  return `"${named}" holds a change to a task that Todoist did not take. Copy what you need into the task in Todoist, then put the copy in the bin.`;
}

export function connector() {
  return defineConnector({
    name: "todoist",
    title: "Todoist",
    mark: "simple-icons:todoist",
    maker: "WithMarfa",
    description:
      "Tasks from a Todoist account, read through the Sync API, and every todoist.task in Marfa carried back to it.",
    source,
    sourceName: "Todoist",
    sourceMark: "simple-icons:todoist",
    types: [
      {
        name: "task",
        direction: "both",
        // Imported JSON widens every string; the check on start holds the file to the server's.
        type: todoistTask as TypeDefinition,
        fields: taskFields,
        // `labels` stays declared, as a published type never narrows, and is cleared on the next write unless the mapping keeps the tags in it.
        retired: ["labels"],
        // A second task in Todoist would be a duplicate nobody asked for.
        conflictedCopy: { create: false, condition: copyCondition },
        finer: finerFields,
        occurrences,
        tags: true,
        agreedBase: true,
        readOnly: ["url", "parent_id", "child_order", "recurrence"],
      },
    ],
    settings: outboundSettings,
    carries: (env) => (readOnly(env) ? [] : [taskType]),
    // One request answers what changed since the sync token.
    readsOnCarry: true,
    checkEnv(env) {
      endpoint(env.todoist_api_url);
    },
    async run({
      env,
      signal,
      state,
      log,
      upsert,
      archive,
      held,
      inspect,
      written,
      pendingOutbound,
      scheduled,
      unsent,
      unread,
    }) {
      const base = env.todoist_api_url;
      const editing = async () =>
        (await unsent()).get(taskType) ?? new Set<string>();
      const write = async (
        account: string,
        timeZone: string,
        tasks: readonly TodoistItem[],
      ): Promise<void> => {
        const once = tasks.filter(({ due }) => due?.is_recurring === false);
        const edited = once.length === 0 ? new Set<string>() : await editing();
        const links = once.map(({ id }) => id).filter((id) => edited.has(id));
        const { items } =
          links.length === 0
            ? { items: [] }
            : await inspect(taskType, { links });
        const words = new Map(
          items.map(({ properties }) => [
            properties["todoist_id"],
            properties["recurrence_text"],
          ]),
        );
        await upsert(
          taskType,
          tasks.map((task) => ({
            ...entryOf(account, timeZone, task),
            // Sent by a try whose answer was lost, so nobody ended the repeat in Todoist.
            ...(keepsUnread(words.get(task.id), task.due) && {
              keep: ["recurrence_text"],
            }),
          })),
        );
      };
      const readEdited = async (): Promise<void> => {
        unread(taskType);
        holdReading(log);
        const kept = state.get("account");
        if (typeof kept !== "string") return;
        const zone = state.get("timezone");
        const saved = placedIn(projectsOf(state.get("projects")));
        let listed: ReturnType<typeof projects> | undefined;
        const placed = async (task: TodoistItem): Promise<boolean> => {
          if (saved(task)) return true;
          // A task moved since the last read can be in a project the saved list lacks.
          listed ??= projects(base, env.todoist_api_token, signal);
          const project = String(task.project_id);
          if (inUse(await listed)?.has(project) === true) return true;
          // Handing it over could bring back a row archived with its project.
          log.condition(
            `task-project-unlisted:${task.id}`,
            `Todoist does not list project ${project} of task ${task.id} as in use, so a change to its row waits until the create is settled`,
          );
          return false;
        };
        const ids = takeTurns(await editing(), state.get("edited_asked")).slice(
          0,
          asksPerRun,
        );
        const { rest, unanswered: silent } = await askAbout(ids, {
          base,
          token: env.todoist_api_token,
          signal,
          log,
          placed,
          write: (tasks) =>
            write(kept, typeof zone === "string" ? zone : "UTC", tasks),
          archive,
        });
        const last = rest[0] ?? ids.at(-1);
        if (last !== undefined) state.set("edited_asked", last);
        for (const { id, answer } of silent) unanswered(log, id, answer);
      };
      const unlinked = pendingOutbound().filter(createUnanswered);
      const retrying = unlinked.filter((intent) => intent.suspended !== true);
      if (unlinked.length > retrying.length) {
        // The kit skips a task Marfa has no row for while it keeps a create unreplayed, and a read would still move the sync token past it.
        log.condition(
          "create-suspended",
          readOnly(env)
            ? "Todoist has not answered a create and Read only keeps it from being sent again, so no task is read: turn Read only off to settle it"
            : "Todoist has not answered a create and it is kept without being sent again, so only a task changed in Marfa is read until it is settled: the condition naming the row says why",
        );
        return readEdited();
      }
      if (retrying.length === 0) {
        state.set("create_deferred_since", undefined);
      } else {
        // Todoist names no uuid on a task, so the one a create made cannot be told from the owner's: the sync token stays until the create is linked.
        const now = Date.now();
        const first = deferredSince(state.get("create_deferred_since"));
        if (first === undefined || now - first < uuidMemoryMs) {
          if (first === undefined) {
            state.set("create_deferred_since", new Date(now).toISOString());
          }
          log.condition(
            "create-unanswered",
            "Todoist has not answered a create, so only a task changed in Marfa is read until the next run links the task it made",
          );
          return readEdited();
        }
        for (const { change } of retrying) {
          log.condition(
            `create-unanswered-expired:${change.item.id}`,
            `Todoist did not answer the create for ${change.item.id} within the ${String(uuidMemoryDays)} days it remembers a command's uuid, so tasks are read again, and a task that create made may be read as a second row`,
          );
        }
      }
      const shape = readShape(written(taskType));
      const saved = state.get("sync_token");
      const heldToken = typeof saved === "string" ? saved : firstSync;
      let answer = await sync(base, env.todoist_api_token, heldToken, signal);
      const knownZone = state.get("timezone");
      const kept = typeof knownZone === "string" ? knownZone : undefined;
      const newZone = timezoneOf(answer.user);
      let fullSync = heldToken === firstSync || answer.full_sync === true;
      // A moved zone reads every whole-day and floating due date differently,
      // and a new shape reads fields a delta would bring only for tasks that
      // change, so the run asks for all tasks. A full sync lists only active
      // tasks, so the delta's deletions and completions are kept beside it.
      if (
        heldToken !== firstSync &&
        ((newZone !== undefined && newZone !== kept) ||
          state.get("read_shape") !== shape)
      ) {
        fullSync = true;
        const full = await sync(base, env.todoist_api_token, firstSync, signal);
        const byId = new Map(answer.items.map((item) => [item.id, item]));
        for (const item of full.items) byId.set(item.id, item);
        answer = {
          ...full,
          items: [...byId.values()],
          // The delta's token is older than the full sync's: a change that landed between the two requests comes back in the next delta.
          sync_token: answer.sync_token,
        };
      }
      // An open task the full sync lists wins over a completion listed for it:
      // the sync token predates the list.
      if (fullSync) {
        const done = await completed(
          base,
          env.todoist_api_token,
          new Date(),
          signal,
        );
        if (done === "forbidden") {
          completedForbidden(log);
        } else {
          const byId = new Map(done.map((item) => [item.id, item]));
          for (const item of answer.items) byId.set(item.id, item);
          answer = { ...answer, items: [...byId.values()] };
        }
      }
      const known = state.get("account");
      const account =
        accountOf(answer.user) ??
        (typeof known === "string" ? known : undefined);
      if (account === undefined) {
        throw new Error(
          "Todoist named no account for the token, so no task can be keyed to one",
        );
      }
      const named = timezoneOf(answer.user) ?? kept;
      const timeZone = named ?? "UTC";
      const unknown = namedZoneOf(answer.user);
      if (unknown !== undefined && timezoneOf(answer.user) === undefined) {
        log.condition(
          `timezone-unknown:${unknown}`,
          `Todoist named the timezone ${unknown} for the account, which this platform does not know, so its due dates are read in ${timeZone}`,
        );
      } else if (named === undefined) {
        log.condition(
          "timezone-none",
          "Todoist named no timezone for the account, so its due dates are read in UTC",
        );
      }

      const view = await followProjects(
        answer,
        fullSync,
        projectsOf(state.get("projects")),
        () => projects(base, env.todoist_api_token, signal),
        log,
      );
      // A delta sends again the open tasks of a project brought back, but not
      // its completed ones.
      if (view.back.length > 0) {
        const byId = new Map(answer.items.map((item) => [item.id, item]));
        for (const id of view.back) {
          const done = await completed(
            base,
            env.todoist_api_token,
            new Date(),
            signal,
            id,
          );
          if (done === "forbidden") completedForbidden(log);
          else
            for (const item of done)
              if (!byId.has(item.id)) byId.set(item.id, item);
        }
        answer = { ...answer, items: [...byId.values()] };
      }
      const placed = placedIn(view.inUse);
      const upserting = answer.items.filter(
        (item) => item.is_deleted !== true && placed(item),
      );
      await write(account, timeZone, upserting);
      await archive(
        taskType,
        answer.items
          .filter((item) => item.is_deleted === true)
          .map((item) => item.id),
      );
      // The kit writes nothing to a row in the bin, and Todoist sends the change
      // once, so a task that stays there is asked about when its row is back.
      const keptBinned = idsOf(state.get("binned"));
      const changed = [
        ...new Set([...keptBinned, ...upserting.map(({ id }) => id)]),
      ];
      const { items: changedRows } =
        changed.length === 0
          ? { items: [] }
          : await inspect(taskType, { links: changed });
      const binned = new Set(
        changedRows
          .filter((row) => row.state === "trashed")
          .map((row) => row.properties["todoist_id"]),
      );
      const back = keptBinned.filter((id) => !binned.has(id));
      state.set(
        "binned",
        binned.size > 0
          ? changed.filter((id) => binned.has(id)).slice(-heldAtMost)
          : undefined,
      );
      state.set("account", account);
      if (named !== undefined) state.set("timezone", named);
      // Todoist sends the user with a delta only when it changed.
      if (answer.user !== undefined) state.set("lang", langOf(answer.user));
      const rows = async () => {
        const { rows: landed, waiting } = await held(taskType);
        return [...landed, ...waiting.map((row) => ({ ...row, source }))];
      };
      const inUseNow = view.inUse;
      if (inUseNow !== undefined && (view.gone.size > 0 || view.firstList)) {
        const upserted = new Set(upserting.map((item) => item.id));
        await archive(
          taskType,
          (await rows()).flatMap((row) => {
            const id = row.properties["todoist_id"];
            const project = row.properties["project_id"];
            if (
              typeof id !== "string" ||
              typeof project !== "string" ||
              upserted.has(id) ||
              (row.source === source && row.source_id !== sourceId(account, id))
            ) {
              return [];
            }
            return (
              view.firstList ? !inUseNow.has(project) : view.gone.has(project)
            )
              ? [id]
              : [];
          }),
        );
      }
      // A full sync leaves out a task deleted since the last token, and the
      // completed tasks only reach back twelve weeks: an open row it left out
      // is asked about by id, a share each scheduled run.
      // A task Todoist does not answer is asked about again each scheduled
      // run, first, and named until it answers or its row is no longer open.
      // Any run asks about one changed in Marfa, which it sends a change to.
      const listed = new Set(answer.items.map((item) => item.id));
      const keptUnasked = [
        ...new Set([...idsOf(state.get("unasked")), ...back]),
      ];
      const keptUnanswered = unansweredOf(state.get("unanswered"));
      const open =
        fullSync || keptUnasked.length > 0 || keptUnanswered.length > 0
          ? new Set(
              (await rows()).flatMap((row) => {
                const id = row.properties["todoist_id"];
                const project = row.properties["project_id"];
                // A row whose project is gone is not asked about: Todoist
                // answers a task of a deleted project as one it never had, and
                // the project already says why the row is left as it is.
                return typeof id !== "string" ||
                  row.properties["status"] === "completed" ||
                  (row.source === source &&
                    row.source_id !== sourceId(account, id)) ||
                  (typeof project === "string" &&
                    inUseNow !== undefined &&
                    !inUseNow.has(project))
                  ? []
                  : [id];
              }),
            )
          : new Set<string>();
      const asking = (id: string): boolean => open.has(id) && !listed.has(id);
      const unheard = keptUnanswered.filter(({ id }) => asking(id));
      const unasked = (fullSync ? [...open] : keptUnasked).filter(
        (id) => asking(id) && !unheard.some((one) => one.id === id),
      );
      const toAsk = [...unheard.map(({ id }) => id), ...unasked];
      const edited = toAsk.length === 0 ? new Set<string>() : await editing();
      const first = toAsk.filter((id) => edited.has(id));
      const others = toAsk.filter((id) => !edited.has(id));
      const asked = await askAbout(scheduled ? [...first, ...others] : first, {
        base,
        token: env.todoist_api_token,
        signal,
        log,
        placed,
        write: (tasks) => write(account, timeZone, tasks),
        archive,
      });
      unread(taskType, [
        ...asked.rest,
        ...asked.unanswered.map(({ id }) => id),
      ]);
      const notAsked = new Set([...asked.rest, ...(scheduled ? [] : others)]);
      const stillWaiting = [
        ...unheard.filter(({ id }) => notAsked.has(id)),
        ...asked.unanswered,
      ];
      for (const { id, answer: said } of stillWaiting) {
        unanswered(log, id, said);
      }
      const stillUnasked = unasked.filter((id) => notAsked.has(id));
      const overflow =
        Math.max(0, stillUnasked.length - heldAtMost) +
        Math.max(0, stillWaiting.length - heldAtMost);
      if (overflow > 0) {
        log.condition(
          "unasked-overflow",
          `${String(overflow)} rows the full sync left out are not held to ask about, and wait for the next full sync`,
        );
      }
      state.set(
        "unasked",
        stillUnasked.length > 0 ? stillUnasked.slice(0, heldAtMost) : undefined,
      );
      state.set(
        "unanswered",
        stillWaiting.length > 0 ? stillWaiting.slice(0, heldAtMost) : undefined,
      );
      if (view.inUse !== undefined) state.set("projects", [...view.inUse]);
      state.set("sync_token", answer.sync_token);
      state.set("read_shape", shape);
    },
    onChange(change, context) {
      return carry(change, context, context.env.todoist_api_url);
    },
    remake(change, context) {
      return remake(change, context, context.env.todoist_api_url);
    },
    preflight(inventory, context) {
      return preflight(inventory, context, context.env.todoist_api_url);
    },
  });
}

function completedForbidden(log: Log): void {
  log.condition(
    "completed-forbidden",
    "Todoist refused to list the account's completed tasks, so a task completed while the connector was not following is read as open until Todoist next sends it",
  );
}

const uuidMemoryDays = 14;
const uuidMemoryMs = uuidMemoryDays * 24 * 60 * 60 * 1000;

function deferredSince(value: unknown): number | undefined {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? undefined : at;
}

function holdReading(log: Log): void {
  log.unreached({
    keys: ["completed-forbidden", "projects-unlisted", "timezone-none"],
    prefixes: ["task-unanswered:", "timezone-unknown:", "unasked"],
  });
}

function projectsOf(value: unknown): Set<string> | undefined {
  return Array.isArray(value) ? new Set(idsOf(value)) : undefined;
}

function unanswered(
  log: Log,
  id: string,
  answer: "forbidden" | "unknown",
): void {
  log.condition(
    `task-unanswered:${id}`,
    answer === "forbidden"
      ? `Todoist refuses the token access to task ${id}, so its row is left as it is`
      : `Todoist does not answer task ${id} for this token, so its row is left as it is`,
  );
}

const writtenEvery = 50;
// Well inside what the instance keeps as a connector's state.
const heldAtMost = 2000;

interface Unheard {
  id: string;
  answer: "forbidden" | "unknown";
}

function idsOf(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string")
    : [];
}

function unansweredOf(value: unknown): Unheard[] {
  return Array.isArray(value)
    ? value.filter(
        (one): one is Unheard =>
          typeof one === "object" &&
          one !== null &&
          typeof (one as Unheard).id === "string" &&
          ((one as Unheard).answer === "forbidden" ||
            (one as Unheard).answer === "unknown"),
      )
    : [];
}

async function askAbout(
  ids: readonly string[],
  context: {
    base: string;
    token: string;
    signal: AbortSignal;
    log: Log;
    placed: (item: TodoistItem) => boolean | Promise<boolean>;
    write: (tasks: readonly TodoistItem[]) => Promise<void>;
    archive: (type: string, keys: readonly string[]) => Promise<void>;
  },
): Promise<{ rest: string[]; unanswered: Unheard[] }> {
  const { log } = context;
  const unknown: Unheard[] = [];
  const found: TodoistItem[] = [];
  const gone: string[] = [];
  const write = async (): Promise<void> => {
    await context.write(found.splice(0));
    await context.archive(taskType, gone.splice(0));
  };
  let at = 0;
  try {
    for (; at < Math.min(ids.length, asksPerRun); at += 1) {
      const id = ids[at] ?? "";
      const task = await getTask(
        context.base,
        context.token,
        id,
        context.signal,
      );
      if (task === "deleted") gone.push(id);
      else if (task === "forbidden" || task === "unknown") {
        unknown.push({ id, answer: task });
      } else if (await context.placed(task)) {
        found.push(task);
      }
      if (found.length + gone.length >= writtenEvery) await write();
    }
  } catch (error) {
    if (!(error instanceof Unanswered)) throw error;
    log.condition(
      "unasked",
      `${String(ids.length - at)} rows wait to be asked about by ID, from task ${ids[at] ?? ""}: ${error.message}`,
    );
  }
  await write();
  return { rest: ids.slice(at), unanswered: unknown };
}
