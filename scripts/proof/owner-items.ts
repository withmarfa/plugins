import { createClient, type MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  create,
  edit,
  hostMintedKey,
  item,
  lastRun,
  purge,
  rowsOf,
  trash,
  type Item,
} from "./connector.js";
import { installerKeyAt, installTypes } from "./install.js";
import { TodoistStub } from "./todoist-stub.js";

const target = "common.ticket.task";

export async function proveOwnerItems(
  marfa: MarfaClient,
  url: string,
  manager: MarfaClient,
): Promise<void> {
  const todoist = await new TodoistStub("todoist-proof-token").start();
  const account = todoist.account;
  try {
    const key = await hostMintedKey(url, "todoist");
    const runner = new ConnectorUnderProof("todoist", url, key.key, {
      todoist_api_token: "todoist-proof-token",
      todoist_api_url: todoist.url,
    });
    const runOnce = async (): Promise<void> => {
      const { code, output } = await runner.once();
      if (code !== 0)
        throw new Error(`the run exited ${String(code)}: ${output}`);
    };
    const summary = async (): Promise<string> =>
      String((await lastRun(manager, key.id)).summary);
    const copies = async (): Promise<Map<string, Item>> =>
      rowsOf(marfa, target, "todoist");
    const owner = createClient({
      baseUrl: url,
      credential: installerKeyAt(url),
    });
    let version = 0;
    const onTarget = {
      enabled: true,
      target_type: target,
      tier: "library" as const,
      fields: Object.fromEntries(
        [
          "title",
          "description",
          "status",
          "priority",
          "due_at",
          "precision",
          "completed_at",
        ].map((field) => [field, { from: field }]),
      ),
    };
    const save = async (ownerItems: boolean): Promise<void> => {
      const { data, error } = await owner.PUT(
        "/plugins/{name}/connector/mapping",
        {
          params: { path: { name: "todoist" } },
          body: {
            version,
            kinds: { task: { ...onTarget, owner_items: ownerItems } },
          },
        },
      );
      if (data === undefined)
        throw new Error(`the mapping was refused: ${JSON.stringify(error)}`);
      version = data.version;
    };
    const made = (title: string): string[] =>
      [...todoist.tasks.values()]
        .filter((task) => task.content === title)
        .map((task) => task.id);
    const deletes = (id: string): number =>
      todoist.commands("item_delete").filter((one) => one.args["id"] === id)
        .length;

    await installTypes(url, "tickets");
    await save(false);
    todoist.put(todoist.task("z", { content: "Water the plants" }));
    let mine = await create(marfa, target, { title: "Book the dentist" });
    const source = mine.source;

    await check(
      `owner-items: with the choice off, the owner's own task on ${target} is left alone and nothing is made at Todoist`,
      async () => {
        await runOnce();
        const after = await item(marfa, mine.id);
        const theirs = await copies();
        if (
          todoist.commands("item_add").length !== 0 ||
          after.version !== mine.version ||
          after.properties["todoist_id"] !== undefined ||
          !theirs.has(`${account}:z`)
        )
          throw new Error(
            `${String(todoist.commands("item_add").length)} creates at Todoist; the owner's task at version ${String(after.version)} holds ${JSON.stringify(after.properties)}; the connector holds ${[...theirs.keys()].join()}`,
          );
        return `no create at Todoist; the owner's task stays at version ${String(after.version)}; the connector's own task z is on ${target}`;
      },
    );

    let task = "";
    await check(
      "owner-items: turned on, the next run makes the owner's task at Todoist once and links it, keeping its source, and the next run writes no copy of it",
      async () => {
        await save(true);
        await runOnce();
        await runOnce();
        mine = await item(marfa, mine.id);
        const at = made("Book the dentist");
        task = at[0] ?? "";
        const theirs = await copies();
        if (
          at.length !== 1 ||
          todoist.commands("item_add").length !== 1 ||
          mine.properties["todoist_id"] !== task ||
          mine.source !== source ||
          theirs.has(`${account}:${task}`)
        )
          throw new Error(
            `Todoist holds ${at.join() || "none"} for it after ${String(todoist.commands("item_add").length)} creates; the owner's task holds ${JSON.stringify(mine.properties)} from ${mine.source}; the connector holds ${[...theirs.keys()].join()}`,
          );
        return `one create at Todoist, task ${task}; the owner's task is linked to it and keeps source ${source}; no connector row holds it`;
      },
    );

    await check(
      "owner-items: an edit at Todoist reaches the owner's task, and an edit to the owner's task reaches Todoist",
      async () => {
        todoist.edit(task, { content: "Book the dentist for May" });
        await runOnce();
        const taken = (await item(marfa, mine.id)).properties["title"];
        mine = await edit(marfa, await item(marfa, mine.id), {
          title: "Book the dentist for June",
        });
        await runOnce();
        const carried = todoist.tasks.get(task)?.content;
        if (
          taken !== "Book the dentist for May" ||
          carried !== "Book the dentist for June"
        )
          throw new Error(
            `the owner's task took "${String(taken)}"; Todoist holds "${String(carried)}"`,
          );
        return `the owner's task took "${taken}"; Todoist took "${carried}"`;
      },
    );

    await check(
      "owner-items: turned off again, the kit leaves the owner's task alone and writes Todoist's copy of it as no row of its own",
      async () => {
        await save(false);
        todoist.edit(task, { content: "Book the dentist, edited at Todoist" });
        mine = await edit(marfa, await item(marfa, mine.id), {
          title: "Book the dentist, edited in Marfa",
        });
        await runOnce();
        const after = await item(marfa, mine.id);
        const carried = todoist.tasks.get(task)?.content;
        const theirs = await copies();
        const said = await summary();
        if (
          after.version !== mine.version ||
          carried !== "Book the dentist, edited at Todoist" ||
          theirs.has(`${account}:${task}`) ||
          !said.includes("1 entry is the vendor's copy of the owner's items")
        )
          throw new Error(
            `the owner's task moved to version ${String(after.version)} holding ${JSON.stringify(after.properties)}; Todoist holds "${String(carried)}"; the connector holds ${[...theirs.keys()].join()}; ${said}`,
          );
        return `the owner's task stays at version ${String(after.version)}; Todoist keeps its own edit; no connector row holds task ${task}; the run says 1 entry is the vendor's copy of the owner's items`;
      },
    );

    await check(
      "owner-items: turned on again, the owner's values stand and reach Todoist, and nothing is made twice",
      async () => {
        await save(true);
        await runOnce();
        const after = await item(marfa, mine.id);
        const carried = todoist.tasks.get(task)?.content;
        const theirs = await copies();
        if (
          after.properties["title"] !== "Book the dentist, edited in Marfa" ||
          carried !== "Book the dentist, edited in Marfa" ||
          todoist.commands("item_add").length !== 1 ||
          theirs.has(`${account}:${task}`)
        )
          throw new Error(
            `the owner's task holds "${String(after.properties["title"])}"; Todoist holds "${String(carried)}" after ${String(todoist.commands("item_add").length)} creates; the connector holds ${[...theirs.keys()].join()}`,
          );
        return `both hold "${carried}"; still one create; no connector row holds task ${task}`;
      },
    );

    await check(
      "owner-items: a run that fails after Todoist took the create of a new owner's task leaves it made once, and the next run keeps it linked and writes no copy",
      async () => {
        const next = await create(marfa, target, { title: "Renew the lease" });
        // Todoist ends the sign-in on the read that follows the carry.
        todoist.refuseNext(401, {
          body: { error: "Unauthorized" },
          when: (request) => request.syncToken !== undefined,
        });
        const failed = await runner.once();
        const madeThen = made("Renew the lease");
        const linkedThen = (await item(marfa, next.id)).properties[
          "todoist_id"
        ];
        await runOnce();
        const madeNow = made("Renew the lease");
        const linkedNow = (await item(marfa, next.id)).properties["todoist_id"];
        const theirs = await copies();
        if (
          failed.code === 0 ||
          madeThen.length !== 1 ||
          linkedThen !== madeThen[0] ||
          madeNow.join() !== madeThen.join() ||
          linkedNow !== madeThen[0] ||
          theirs.has(`${account}:${String(madeThen[0])}`)
        )
          throw new Error(
            `the failed run exited ${String(failed.code)} with Todoist holding ${madeThen.join() || "none"} and the owner's task linked to ${String(linkedThen)}; after the next run Todoist holds ${madeNow.join() || "none"} and the link is ${String(linkedNow)}; the connector holds ${[...theirs.keys()].join()}: ${failed.output}`,
          );
        return `the run exited ${String(failed.code)} after Todoist made task ${String(madeThen[0])} and the owner's task was linked to it; the next run made no other and wrote no copy`;
      },
    );

    await check(
      "owner-items: a purge of the owner's task in Marfa deletes it at Todoist once, and Todoist's deletion is written as no row",
      async () => {
        await trash(marfa, mine.id);
        await purge(marfa, mine.id);
        await runOnce();
        await runOnce();
        const gone = todoist.tasks.get(task)?.is_deleted;
        const theirs = await copies();
        if (
          gone !== true ||
          deletes(task) !== 1 ||
          theirs.has(`${account}:${task}`)
        )
          throw new Error(
            `Todoist's task ${task} deleted ${String(gone)} by ${String(deletes(task))} deletes; the connector holds ${[...theirs.keys()].join()}`,
          );
        return `task ${task} deleted at Todoist by one delete; no connector row holds it`;
      },
    );
  } finally {
    await todoist.close();
  }
}
