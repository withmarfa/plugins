import assert from "node:assert/strict";
import { createClient, type MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  edit,
  hostMintedKey,
  lastRun,
  item,
  moved,
  registration,
  purge,
  restore,
  revisionOf,
  rowsOf,
  trash,
  type Item,
} from "./connector.js";
import { installerKeyAt, installTypes } from "./install.js";
import type { ProofServer } from "./server.js";
import { TodoistStub } from "./todoist-stub.js";

const target = "common.ticket.task";

export async function proveTodoistMapping(
  marfa: MarfaClient,
  url: string,
  manager: MarfaClient,
  expire: ProofServer["expire"],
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
    const own = (): Promise<Map<string, Item>> =>
      rowsOf(marfa, "todoist.task", "todoist");
    const mapped = (): Promise<Map<string, Item>> =>
      rowsOf(marfa, target, "todoist");
    // The owner saves the mapping, with write on the target type, which a
    // mapping hands to the connector for its own items alone.
    const owner = createClient({
      baseUrl: url,
      credential: installerKeyAt(url),
    });
    let version = 0;
    // The fields the two types share, named: the server takes a save that
    // leaves them out as the defaults of the kind's own type.
    const onTarget = {
      enabled: true,
      target_type: target,
      tier: "library",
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
    const save = async (kind: Record<string, unknown>): Promise<void> => {
      const { data, error } = await owner.PUT(
        "/plugins/{name}/connector/mapping",
        {
          params: { path: { name: "todoist" } },
          body: { version, kinds: { task: kind } },
        },
      );
      if (data === undefined)
        throw new Error(`the mapping was refused: ${JSON.stringify(error)}`);
      version = data.version;
    };
    const askRewrite = async (): Promise<number> => {
      const { data, error } = await owner.POST(
        "/plugins/{name}/connector/mapping/rewrite",
        { params: { path: { name: "todoist" } }, body: { kinds: ["task"] } },
      );
      if (data?.number === undefined)
        throw new Error(`the rewrite was refused: ${JSON.stringify(error)}`);
      return data.number;
    };
    const rewrites = async (): Promise<number[]> => {
      const { data, error } = await manager.GET(
        "/plugins/{name}/connector/mapping",
        { params: { path: { name: "todoist" } } },
      );
      if (data === undefined)
        throw new Error(`the mapping was refused: ${JSON.stringify(error)}`);
      return data.rewrites.map((one) => one.number);
    };

    todoist.put(todoist.task("z", { content: "Water the plants" }));
    await check(
      "todoist-mapping: before the owner maps it, the task kind lands on todoist.task at the feed",
      async () => {
        await runOnce();
        const written = await own();
        const tiers = [...new Set([...written.values()].map((r) => r.tier))];
        if (written.size !== 1 || tiers.join() !== "feed")
          throw new Error(`${String(written.size)} rows at ${tiers.join()}`);
        return `${String(written.size)} todoist.task row at the feed`;
      },
    );

    const labelsAt = async (type: string): Promise<string[][]> => {
      const row = (await rowsOf(marfa, type, "todoist")).get(`${account}:z`);
      return [
        (row?.properties["labels"] ?? []) as string[],
        todoist.tasks.get("z")?.labels ?? [],
      ].map((labels) => [...labels].sort());
    };
    const inLabels = (type: string): Record<string, unknown> => ({
      enabled: true,
      target_type: type,
      tier: "feed",
      tags: { field: "labels" },
    });
    await check(
      "todoist-mapping: labels kept in the field labels, which the connector once wrote itself, stay in Todoist over two runs, and only one a person removes is removed there",
      async () => {
        todoist.edit("z", { labels: ["Garden", "Home"] });
        await save(inLabels("todoist.task"));
        await runOnce();
        await runOnce();
        assert.deepEqual(await labelsAt("todoist.task"), [
          ["Garden", "Home"],
          ["Garden", "Home"],
        ]);
        todoist.edit("z", { labels: ["Garden", "Home", "Weekly"] });
        await runOnce();
        await runOnce();
        assert.deepEqual(await labelsAt("todoist.task"), [
          ["Garden", "Home", "Weekly"],
          ["Garden", "Home", "Weekly"],
        ]);
        const z = (await own()).get(`${account}:z`);
        assert.ok(z);
        await edit(marfa, z, { labels: ["Garden", "Weekly"] });
        await runOnce();
        const left = await labelsAt("todoist.task");
        assert.deepEqual(left, [
          ["Garden", "Weekly"],
          ["Garden", "Weekly"],
        ]);
        return `Marfa and Todoist held Garden, Home and Weekly; once a person removed Home, both hold ${left[0]?.join(", ") ?? ""}`;
      },
    );

    await check(
      "todoist-mapping: labels kept in a field go with the task when a rewrite moves it to a type of the owner's and back, and none is removed in Todoist",
      async () => {
        const { error: refused } = await marfa.POST("/types", {
          body: {
            id: "proof.labelled",
            label: "Labelled",
            description: "A type of the owner's that keeps labels in a field.",
            fields: {
              title: { type: "string" },
              labels: { type: "array", items_type: "string" },
            },
          },
        });
        if (refused !== undefined)
          throw new Error(`the type was refused: ${JSON.stringify(refused)}`);
        for (const type of ["proof.labelled", "todoist.task"]) {
          await save(inLabels(type));
          await askRewrite();
          await runOnce();
          await runOnce();
          assert.deepEqual(await rewrites(), []);
          assert.deepEqual(
            await labelsAt(type),
            [
              ["Garden", "Weekly"],
              ["Garden", "Weekly"],
            ],
            `on ${type}`,
          );
        }
        return "z held Garden and Weekly on proof.labelled and again on todoist.task, and Todoist kept both";
      },
    );

    let offBefore = new Map<string, Item>();
    await check(
      "todoist-mapping: a kind the owner turns off writes nothing and leaves its items alone",
      async () => {
        await save({ enabled: false });
        offBefore = await own();
        todoist.edit("z", { content: "Water the plants twice" });
        todoist.put(todoist.task("a", { content: "Buy milk" }));
        await runOnce();
        const after = await own();
        const changed = moved(offBefore, after);
        if (changed.length !== 0 || after.size !== offBefore.size)
          throw new Error(
            `moved ${changed.join(", ")}; ${String(after.size)} on todoist.task`,
          );
        return `nothing moved; ${String(after.size)} item stays as it was`;
      },
    );

    await check(
      "todoist-mapping: turned on again, it takes up what changed upstream while it was off",
      async () => {
        await save({ enabled: true });
        await runOnce();
        const after = await own();
        if (
          after.get(`${account}:z`)?.properties["title"] !==
            "Water the plants twice" ||
          !after.has(`${account}:a`)
        )
          throw new Error(
            `z reads ${String(after.get(`${account}:z`)?.properties["title"])}; a held ${String(after.has(`${account}:a`))}`,
          );
        return `z reads "Water the plants twice"; a is written; moved ${moved(offBefore, after).join(", ")}`;
      },
    );

    const problems = async (): Promise<Record<string, string>> =>
      (await registration(manager, key.id)).problems;
    await check(
      "todoist-mapping: a description left out of the mapping and put back takes what Todoist holds, and sends Todoist nothing",
      async () => {
        const carrying = (...fields: string[]): Promise<void> =>
          save({
            enabled: true,
            target_type: "todoist.task",
            fields: Object.fromEntries(
              ["todoist_id", ...fields].map((field) => [
                field,
                { from: field },
              ]),
            ),
          });
        const description = async (): Promise<unknown[]> => [
          (await own()).get(`${account}:z`)?.properties["description"],
          todoist.tasks.get("z")?.description,
        ];
        todoist.edit("z", { description: "A little water" });
        await carrying("title", "description");
        await runOnce();
        assert.deepEqual(await description(), [
          "A little water",
          "A little water",
        ]);
        await carrying("title");
        await runOnce();
        todoist.edit("z", { description: "A lot of water" });
        await runOnce();
        await carrying("title", "description");
        await runOnce();
        assert.deepEqual(await description(), [
          "A lot of water",
          "A lot of water",
        ]);
        assert.deepEqual(await problems(), {});
        const z = (await own()).get(`${account}:z`);
        assert.ok(z);
        await edit(marfa, z, { description: "No water" });
        await runOnce();
        assert.deepEqual(await description(), ["No water", "No water"]);
        return "Todoist kept its description and the row took it; an edit made after that was sent";
      },
    );

    await installTypes(url, "tickets");
    await check(
      `todoist-mapping: mapped onto ${target}, a rewrite moves the rows it wrote before onto ${target}, keeping each item, and they keep syncing there`,
      async () => {
        const before = await own();
        await save(onTarget);
        const number = await askRewrite();
        todoist.edit("z", { content: "Water the plants at noon" });
        await runOnce();
        const waiting = await rewrites();
        const summary = String((await lastRun(manager, key.id)).summary);
        const left = await own();
        const onIt = await mapped();
        const z = onIt.get(`${account}:z`);
        if (
          waiting.includes(number) ||
          left.size !== 0 ||
          onIt.size !== before.size ||
          z?.id !== before.get(`${account}:z`)?.id ||
          z?.properties["title"] !== "Water the plants at noon"
        )
          throw new Error(
            `rewrites waiting ${waiting.join() || "none"}; ${String(left.size)} left on todoist.task, ${String(onIt.size)} on ${target}; z holds ${JSON.stringify(z?.properties)}; ${summary}`,
          );
        return `rewrite ${String(number)} finished; ${String(onIt.size)} items moved onto ${target}; z, the same item, reads "${z.properties["title"]}"; ${summary}`;
      },
    );

    await check(
      `todoist-mapping: on ${target}, a completed task set to backlog stays there and nothing is sent, and set to not_started it is reopened in Todoist`,
      async () => {
        const set = async (status: string): Promise<[unknown, unknown]> => {
          const z = (await mapped()).get(`${account}:z`);
          assert.ok(z);
          await edit(marfa, z, { status });
          await runOnce();
          await runOnce();
          return [
            (await mapped()).get(`${account}:z`)?.properties["status"],
            todoist.tasks.get("z")?.checked,
          ];
        };
        assert.deepEqual(await set("completed"), ["completed", true]);
        assert.deepEqual(await set("backlog"), ["backlog", true]);
        assert.deepEqual(await set("not_started"), ["not_started", false]);
        return "z was completed in Todoist, left as it was for backlog, and reopened for not_started";
      },
    );

    await check(
      "todoist-mapping: a rewrite from one type to another keeps what the owner filled in where the new type takes it, and names what it left out",
      async () => {
        const { error: refused } = await marfa.POST("/types", {
          body: {
            id: "proof.brief",
            label: "Brief",
            description: "A type of the owner's that takes only short notes.",
            fields: {
              title: { type: "string" },
              place: { type: "string" },
              notes: { type: "string", max_length: 3 },
              status: {
                type: "status",
                status_values: [
                  { value: "not_started", group: "not_started" },
                  { value: "completed", group: "completed" },
                ],
              },
            },
          },
        });
        if (refused !== undefined)
          throw new Error(`the type was refused: ${JSON.stringify(refused)}`);
        const z = (await mapped()).get(`${account}:z`);
        assert.ok(z);
        await edit(marfa, z, {
          place: "Shed",
          notes: "Ask first",
          assignees: [{ name: "Sam" }],
        });
        const movedOnto = async (
          type: string,
          fields: Record<string, unknown>,
        ): Promise<Record<string, unknown>> => {
          await save({ ...onTarget, target_type: type, fields });
          await askRewrite();
          await runOnce();
          assert.deepEqual(await rewrites(), []);
          const row = (await rowsOf(marfa, type, "todoist")).get(
            `${account}:z`,
          );
          assert.equal(row?.id, z.id, `z is not on ${type}`);
          return row.properties;
        };
        const { title, status } = onTarget.fields;
        assert.deepEqual(await movedOnto("proof.brief", { title, status }), {
          title: z.properties["title"],
          status: z.properties["status"],
          place: "Shed",
          todoist_id: "z",
        });
        const left = await problems();
        assert.deepEqual(Object.keys(left).sort(), [
          "rewrite-left:todoist.task:assignees",
          "rewrite-left:todoist.task:notes",
        ]);
        for (const said of Object.values(left)) assert.ok(said.includes(z.id));
        await movedOnto(target, onTarget.fields);
        return `on proof.brief z kept its place, and ${Object.values(left).join("; ")}`;
      },
    );

    await check(
      "todoist-mapping: what the owner wrote in a field before the mapping fills it is kept as a conflicted copy, and Todoist keeps its own text",
      async () => {
        const before = (await mapped()).get(`${account}:z`);
        assert.ok(before);
        await edit(marfa, before, { notes: "Ask the neighbour" });
        await runOnce();
        const { description, ...others } = onTarget.fields;
        await save({ ...onTarget, fields: { ...others, notes: description } });
        todoist.edit("z", { description: "Two liters" });
        await runOnce();
        const noted = [...(await rowsOf(marfa, target)).values()].filter(
          ({ properties }) => properties["notes"] !== undefined,
        );
        const z = noted.find(({ id }) => id === before.id);
        const copies = noted.filter((row) => row !== z);
        assert.equal(z?.properties["notes"], "Two liters");
        assert.deepEqual(
          copies.map(({ properties }) => properties["notes"]),
          ["Ask the neighbour"],
        );
        assert.equal(todoist.tasks.get("z")?.description, "Two liters");
        for (const { id } of copies) await trash(marfa, id);
        await save(onTarget);
        await runOnce();
        return "z took Todoist's text, the copy holds the owner's, and Todoist was sent neither";
      },
    );

    await check(
      `todoist-mapping: with a templated title and a status override, a new task lands on ${target} with the rendered title and the overridden word, the run keeps its agreement, and no title is put back`,
      async () => {
        await save({
          ...onTarget,
          status_overrides: { not_started: "backlog" },
          fields: {
            ...onTarget.fields,
            title: { template: "{{ title }} (from Todoist)" },
          },
        });
        todoist.put(todoist.task("b", { content: "Call the plumber" }));
        todoist.edit("z", { priority: 4 });
        const { code, output } = await runner.once();
        assert.deepEqual(await problems(), {});
        const landed = (await mapped()).get(`${account}:b`);
        if (
          landed?.properties["title"] !== "Call the plumber (from Todoist)" ||
          landed.properties["status"] !== "backlog" ||
          code !== 0
        )
          throw new Error(
            `the run exited ${String(code)}; b holds ${JSON.stringify(landed?.properties)}: ${output}`,
          );
        return `b on ${target} reads "${landed.properties["title"]}" at ${landed.properties["status"]}; the run exited 0`;
      },
    );

    await check(
      "todoist-mapping: mapped onto core.note, an edit of the title leaves the description, the priority and the due date in Todoist",
      async () => {
        await save({
          enabled: true,
          target_type: "core.note",
          tier: "library",
          fields: { title: { from: "title" } },
        });
        todoist.put(
          todoist.task("c", {
            content: "Book the train",
            description: "A window seat",
            priority: 4,
            due: { date: "2031-03-14" },
          }),
        );
        await runOnce();
        const note = (await rowsOf(marfa, "core.note", "todoist")).get(
          `${account}:c`,
        );
        if (note === undefined) throw new Error("c is not on core.note");
        await edit(marfa, note, { title: "Book the sleeper" });
        await runOnce();
        const held = todoist.tasks.get("c");
        const sent = todoist.commands("item_update").map(({ args }) => args);
        if (
          held?.content !== "Book the sleeper" ||
          held.description !== "A window seat" ||
          held.priority !== 4 ||
          held.due?.["date"] !== "2031-03-14"
        )
          throw new Error(
            `c holds ${JSON.stringify(held)}; sent ${JSON.stringify(sent)}`,
          );
        return `sent ${JSON.stringify(sent)}`;
      },
    );

    await check(
      "todoist-mapping: mapped onto core.note, a task put in the bin and restored has its description, priority, due date, deadline and labels in Todoist again, one completed there since the last run is completed again, and one whose subtask holds a deadline or is completed stays in Todoist, with a condition on each run until it is restored",
      async () => {
        const held = {
          description: "Two bags",
          priority: 3,
          due: { date: "2031-04-01", is_recurring: false },
          deadline: { date: "2031-04-20" },
          labels: ["Travel"],
        };
        const at = "2026-09-24T08:00:00Z";
        todoist.put(
          todoist.task("e", { content: "Pack the car", ...held }),
          todoist.task("f", { content: "Fill the tank" }),
          todoist.task("g", { content: "Book the ferry" }),
          todoist.task("h", { parent_id: "g", deadline: held.deadline }),
          todoist.task("i", { content: "Pay the toll" }),
          todoist.task("j", {
            parent_id: "i",
            checked: true,
            // Todoist lists completed tasks from the last 12 weeks only.
            completed_at: new Date(Date.now() - 86_400_000).toISOString(),
          }),
        );
        await runOnce();
        todoist.edit("f", { checked: true, completed_at: at });
        const notes = await rowsOf(marfa, "core.note", "todoist");
        const rows = ["e", "f", "g", "i"].map((id) => {
          const note = notes.get(`${account}:${id}`);
          if (note === undefined) throw new Error(`${id} is not on core.note`);
          return note;
        });
        for (const { id } of rows) await trash(marfa, id);
        const said = async () => (await lastRun(manager, key.id)).summary ?? "";
        const stay = [
          /task g stays in Todoist[^;]*deadline[^;]* of task h/,
          /task i stays in Todoist[^;]*completion[^;]* of task j/,
        ];
        for (let runs = 0; runs < 2; runs += 1) {
          await runOnce();
          for (const one of stay) assert.match(await said(), one);
        }
        assert.deepEqual(
          ["e", "f", "g", "h", "i", "j"].map(
            (id) => todoist.tasks.get(id)?.is_deleted,
          ),
          [true, true, false, false, false, false],
        );
        for (const { id } of rows) await restore(marfa, id);
        await runOnce();
        for (const one of stay) assert.doesNotMatch(await said(), one);
        const again = (content: string) =>
          [...todoist.tasks.values()].filter(
            (task) => task.content === content && !task.is_deleted,
          );
        const [car, ...cars] = again("Pack the car");
        const [tank, ...tanks] = again("Fill the tank");
        assert.deepEqual([cars, tanks], [[], []]);
        assert.partialDeepStrictEqual(car, { ...held, checked: false });
        assert.partialDeepStrictEqual(tank, {
          checked: true,
          completed_at: at,
        });
        return `made again as ${JSON.stringify(car)}, and the other completed at ${at}`;
      },
    );

    await check(
      "todoist-mapping: a body filled on both sides while Todoist took no changes, then cleared in Marfa, stays in Todoist and is back in Marfa once Todoist next sends the task",
      async () => {
        await save({
          enabled: true,
          target_type: "core.note",
          tier: "library",
          fields: {
            title: { from: "title" },
            body: { from: "description" },
          },
        });
        todoist.put(todoist.task("d", { content: "Pack" }));
        await runOnce();
        const note = async (): Promise<Item> => {
          const found = (await rowsOf(marfa, "core.note", "todoist")).get(
            `${account}:d`,
          );
          if (found === undefined) throw new Error("d is not on core.note");
          return found;
        };
        todoist.edit("d", { description: "From Todoist" });
        await edit(marfa, await note(), { body: "From Marfa" });
        // As many as one run tries.
        for (let tries = 0; tries < 4; tries += 1)
          todoist.refuseNext(503, {
            when: (request) => request.commands !== undefined,
          });
        await runOnce();
        const waited = (await note()).properties["body"];
        const between = todoist.tasks.get("d")?.description;
        const sent = todoist.commands("item_update").length;
        await edit(marfa, await note(), {}, ["body"]);
        await runOnce();
        const resent = todoist.commands("item_update").length - sent;
        todoist.edit("d", { content: "Pack a bag" });
        await runOnce();
        const task = todoist.tasks.get("d");
        const body = (await note()).properties["body"];
        if (
          waited !== "From Marfa" ||
          between !== "From Todoist" ||
          task?.description !== "From Todoist" ||
          resent !== 0 ||
          body !== "From Todoist"
        )
          throw new Error(
            `Marfa held ${JSON.stringify(waited)} and Todoist ${JSON.stringify(between)}; then d holds ${JSON.stringify(task)} and its row ${JSON.stringify(body)}`,
          );
        return "nothing was sent, and both hold what Todoist was given";
      },
    );

    await check(
      "todoist-mapping: a task whose row the feed window took stays in Todoist, purged in Marfa too, a restored one syncs both ways, and one a person bins is deleted",
      async () => {
        const type = "proof.expiring";
        const { error } = await marfa.POST("/types", {
          body: {
            id: type,
            label: "Expiring",
            description: "A type of the owner's with a feed window.",
            fields: { title: { type: "string" } },
            retention_policy: { feed_days: 2 },
          },
        });
        if (error !== undefined)
          throw new Error(`the type was refused: ${JSON.stringify(error)}`);
        await save({
          enabled: true,
          target_type: type,
          tier: "feed",
          fields: { title: { from: "title" } },
        });
        const names = ["kept", "purged", "again", "binned"];
        for (const name of names)
          todoist.put(todoist.task(name, { content: name }));
        await runOnce();
        const rows = await rowsOf(marfa, type, "todoist");
        const id = (name: string): string => {
          const row = rows.get(`${account}:${name}`);
          assert.ok(row, `${name} has no row`);
          return row.id;
        };
        const deleted = (): string[] =>
          names.filter((name) => todoist.tasks.get(name)?.is_deleted === true);

        const expiring = ["kept", "purged", "again"].map(id);
        await expire(expiring, 3);
        const marks = [...(await rowsOf(marfa, type, "todoist")).values()]
          .filter((row) => row.state === "trashed")
          .map((row) => row.trashed_by_server);
        assert.deepEqual(marks, [true, true, true]);
        await trash(marfa, id("binned"));
        await runOnce();
        assert.deepEqual(deleted(), ["binned"]);

        await purge(marfa, id("purged"));
        await restore(marfa, id("again"));
        await trash(marfa, id("again"));
        await restore(marfa, id("kept"));
        await runOnce();
        assert.deepEqual(deleted(), ["again", "binned"]);
        await edit(marfa, await item(marfa, id("kept")), { title: "Mine" });
        await runOnce();
        assert.equal(todoist.tasks.get("kept")?.content, "Mine");
        todoist.edit("kept", { content: "Todoist's" });
        await runOnce();
        assert.equal(
          (await item(marfa, id("kept"))).properties["title"],
          "Todoist's",
        );
        return "of 3 rows the window took, Todoist kept the purged and the restored one, whose edits crossed each way, and deleted the one a person restored and binned, as it did the row a person binned";
      },
    );

    const taskOf = (content: string) =>
      [...todoist.tasks.values()].filter(
        (task) => task.content === content && !task.is_deleted,
      );

    await check(
      "todoist-mapping: tasks first written on one type of the owner's wait there once the kind lands on another, with one condition and nothing sent, and a rewrite then moves them with the owner's values, takes what Todoist changed meanwhile, and deletes the task of one binned meanwhile, which moves and is made again once it's restored",
      async () => {
        const status = {
          type: "status" as const,
          status_values: [
            { value: "not_started", group: "not_started" as const },
            { value: "completed", group: "completed" as const },
          ],
        };
        const text = { type: "string" as const };
        for (const [id, body] of [
          ["proof.first", "notes"],
          ["proof.second", "summary"],
        ] as const) {
          const { error } = await marfa.POST("/types", {
            body: {
              id,
              label: id,
              description: "A type of the owner's for tasks.",
              fields: { title: text, [body]: text, place: text, status },
            },
          });
          if (error !== undefined)
            throw new Error(`the type was refused: ${JSON.stringify(error)}`);
        }
        const onto = (type: string, body: string): Promise<void> =>
          save({
            enabled: true,
            target_type: type,
            tier: "feed",
            fields: {
              title: { from: "title" },
              status: { from: "status" },
              [body]: { from: "description" },
            },
          });
        const onType = async (type: string): Promise<string[]> => {
          const rows = await rowsOf(marfa, type, "todoist");
          return ["m", "n", "o", "p"].filter(
            (id) => rows.get(`${account}:${id}`)?.state === "active",
          );
        };
        const former = async (): Promise<string> =>
          (await problems())["mapping-former:task"] ?? "";
        const sent = (): number => todoist.commands("item_update").length;

        await onto("proof.first", "notes");
        await askRewrite();
        for (const id of ["m", "n", "o"])
          todoist.put(
            todoist.task(id, {
              content: `Task ${id}`,
              description: `On ${id}`,
            }),
          );
        await runOnce();
        const first = await rowsOf(marfa, "proof.first", "todoist");
        const [m, n, o] = ["m", "n", "o"].map((id) => {
          const row = first.get(`${account}:${id}`);
          assert.ok(row, `${id} is not on proof.first`);
          return row;
        }) as [Item, Item, Item];
        const active = [...first.values()].filter(
          (row) => row.state !== "trashed",
        ).length;

        await onto("proof.second", "summary");
        await edit(marfa, m, { notes: "Mine", place: "Shed" });
        await trash(marfa, o.id);
        todoist.edit("n", { content: "Task n, renamed" });
        todoist.put(todoist.task("p", { content: "Task p" }));
        const before = sent();
        for (let runs = 0; runs < 2; runs += 1) {
          await runOnce();
          assert.deepEqual(await onType("proof.first"), ["m", "n"]);
          assert.deepEqual(await onType("proof.second"), ["p"]);
          const said = await problems();
          assert.deepEqual(
            Object.keys(said).filter((key) => key.startsWith("refused:")),
            [],
          );
          const says = said["mapping-former:task"] ?? "";
          assert.ok(
            says.includes(`${String(active)} rows on proof.first`),
            says,
          );
          assert.ok(
            says.includes("marfa plugins mapping rewrite todoist --kind task"),
            says,
          );
        }
        assert.equal(sent(), before);
        assert.equal(todoist.tasks.get("m")?.description, "On m");
        assert.equal(todoist.tasks.get("o")?.is_deleted, false);
        const waited = await former();

        await askRewrite();
        await runOnce();
        await runOnce();
        assert.deepEqual(await rewrites(), []);
        assert.deepEqual(await onType("proof.first"), []);
        const moved = await rowsOf(marfa, "proof.second", "todoist");
        const held = (id: string): Item | undefined =>
          moved.get(`${account}:${id}`);
        assert.deepEqual([held("m")?.id, held("n")?.id], [m.id, n.id]);
        assert.partialDeepStrictEqual(held("m")?.properties, {
          title: "Task m",
          summary: "Mine",
          place: "Shed",
          status: "not_started",
        });
        assert.partialDeepStrictEqual(held("n")?.properties, {
          title: "Task n, renamed",
          summary: "On n",
        });
        assert.equal(todoist.tasks.get("m")?.description, "Mine");
        assert.equal(sent(), before + 1);
        assert.equal(todoist.tasks.get("o")?.is_deleted, true);

        await restore(marfa, o.id);
        await askRewrite();
        await runOnce();
        assert.deepEqual(await rewrites(), []);
        assert.deepEqual(await onType("proof.second"), ["m", "n", "o", "p"]);
        await runOnce();
        assert.equal(sent(), before + 1);
        const [again, ...others] = taskOf("Task o");
        assert.deepEqual(others, []);
        assert.equal(held("o"), undefined);
        assert.partialDeepStrictEqual(await item(marfa, o.id), {
          type: "proof.second",
          properties: { todoist_id: again?.id },
        });
        return `first "${waited}"; o's task was deleted, and made again as ${String(again?.id)} once o was restored`;
      },
    );

    const ownersTypes = ["proof.second"];
    const ownersType = async (
      id: string,
      field: Record<string, unknown>,
    ): Promise<void> => {
      const { error } = await marfa.POST("/types", {
        body: {
          id,
          label: id,
          description: "A type of the owner's for tasks.",
          fields: { title: { type: "string" }, progress: field } as never,
        },
      });
      if (error !== undefined)
        throw new Error(`the type was refused: ${JSON.stringify(error)}`);
      ownersTypes.push(id);
    };
    const moveOnto = async (type: string, status: string): Promise<number> => {
      await save({
        enabled: true,
        target_type: type,
        tier: "feed",
        fields: { title: { from: "title" }, [status]: { from: "status" } },
      });
      const number = await askRewrite();
      await runOnce();
      return number;
    };
    // Each item titled so on the owner's types, in the bin or not.
    const titled = async (title: string): Promise<Item[]> => {
      const found: Item[] = [];
      for (const type of ownersTypes)
        for (const row of (await rowsOf(marfa, type)).values())
          if (row.properties["title"] === title) found.push(row);
      return found;
    };
    const only = async (title: string): Promise<Item> => {
      const [row, ...others] = await titled(title);
      assert.ok(row, `${title} has no item`);
      assert.deepEqual(others, []);
      return row;
    };
    await check(
      "todoist-mapping: an item with a status word that only the owner's type has waits for a rewrite, moves once it's set as the condition says, with the status that Todoist has, stays one though Todoist gave it a new ID, and has its task deleted once it's in the bin, made again once it's restored and deleted once it's purged, while one finished on both sides moves at once",
      async () => {
        await ownersType("proof.work", {
          type: "status",
          status_values: [
            { value: "todo", group: "not_started" },
            { value: "doing", group: "in_progress" },
            { value: "done", group: "completed" },
          ],
        });
        const names = ["Mow", "Rake", "Prune"] as const;
        for (const name of names)
          todoist.put(todoist.task(name, { content: name }));
        await moveOnto("proof.work", "progress");
        await trash(marfa, (await only("Mow")).id);
        await runOnce();
        assert.deepEqual(taskOf("Mow"), []);
        await restore(marfa, (await only("Mow")).id);
        await runOnce();
        const [made] = taskOf("Mow");
        assert.notEqual(made?.id, "Mow");

        await edit(marfa, await only("Mow"), { progress: "doing" });
        await edit(marfa, await only("Rake"), { progress: "done" });
        await edit(marfa, await only("Prune"), { progress: "doing" });
        todoist.complete("Rake");
        await runOnce();
        const asked = await moveOnto("proof.second", "status");
        await runOnce();
        assert.deepEqual(await rewrites(), [asked]);
        const [mow, rake, prune] = [
          await only("Mow"),
          await only("Rake"),
          await only("Prune"),
        ];
        assert.deepEqual(
          [mow.type, rake.type, prune.type],
          ["proof.work", "proof.second", "proof.work"],
        );
        const said = (await problems())[`rewrite:${String(asked)}`] ?? "";
        for (const { id } of [mow, prune])
          assert.match(said, new RegExp(`${id} .*set it to todo`));
        assert.ok(!said.includes(rake.id), said);
        assert.equal(rake.properties["status"], "completed");

        await trash(marfa, prune.id);
        await runOnce();
        assert.deepEqual(taskOf("Prune"), []);
        await restore(marfa, prune.id);
        await runOnce();
        const [again, ...others] = taskOf("Prune");
        assert.deepEqual(others, []);
        assert.notEqual(again?.id, "Prune");
        assert.equal((await only("Prune")).type, "proof.work");
        await trash(marfa, prune.id);
        await purge(marfa, prune.id);
        await edit(marfa, mow, { progress: "todo" });
        await runOnce();
        await runOnce();
        assert.partialDeepStrictEqual(await only("Rake"), {
          type: "proof.second",
          properties: { status: "completed" },
        });
        assert.deepEqual(taskOf("Prune"), []);
        assert.deepEqual(await titled("Prune"), []);
        assert.deepEqual(await rewrites(), []);
        assert.equal((await only("Mow")).type, "proof.second");
        assert.deepEqual(
          taskOf("Mow").map(({ id }) => id),
          [made?.id],
        );
        return `"${said}"; then Mow moved with its new ID ${String(made?.id)}, and Prune's task, made again as ${String(again?.id)}, was deleted`;
      },
    );

    await check(
      "todoist-mapping: on a type that keeps the status as text, a word that Todoist has is sent, any other is named without being quoted, and the item goes back once it holds such a word",
      async () => {
        await ownersType("proof.text", { type: "string" });
        await moveOnto("proof.text", "progress");
        const typed = async (progress: string): Promise<boolean> => {
          await edit(marfa, await only("Mow"), { progress });
          await runOnce();
          return taskOf("Mow")[0]?.checked === true;
        };
        assert.equal(await typed("completed"), true);
        assert.equal(await typed("not_started"), false);
        assert.equal(await typed("waiting for Sam"), false);
        const said = (await problems())["mapping-status-back:task"] ?? "";
        assert.ok(said.includes((await only("Mow")).id), said);
        assert.doesNotMatch(said, /Sam/);
        const asked = await moveOnto("proof.second", "status");
        assert.deepEqual(await rewrites(), [asked]);
        assert.equal((await only("Mow")).type, "proof.text");
        assert.equal(await typed("completed"), true);
        assert.deepEqual(await rewrites(), []);
        assert.partialDeepStrictEqual(await only("Mow"), {
          type: "proof.second",
          properties: { status: "completed" },
        });
        return `"${said}"`;
      },
    );

    await check(
      "todoist-mapping: the task kind's own type force-deleted, the kind goes on both ways on the type it is mapped onto, and mapped back onto the owner's type of that ID it stops the connector with the way out Marfa gives",
      async () => {
        const { error: refused } = await marfa.DELETE("/types/{id}", {
          params: {
            path: { id: "todoist.task" },
            query: {
              force: true,
              revision: await revisionOf(marfa, "todoist.task"),
            },
          },
        });
        assert.equal(refused, undefined, JSON.stringify(refused));
        const task = async (id: string): Promise<Item> => {
          const rows = await rowsOf(marfa, "proof.second", "todoist");
          const row = rows.get(`${account}:${id}`);
          assert.ok(row, `${id} is not on proof.second`);
          return row;
        };
        todoist.complete("n");
        await edit(marfa, await task("p"), { title: "Task p, from Marfa" });
        await runOnce();
        assert.equal((await task("n")).properties["status"], "completed");
        assert.equal(todoist.tasks.get("p")?.content, "Task p, from Marfa");

        // Marfa takes no mapping onto a type it doesn't hold.
        const { error } = await marfa.POST("/types", {
          body: {
            id: "todoist.task",
            label: "Task",
            description: "The owner's own, under the ID the plugin's type had.",
            fields: { title: { type: "string" } },
          },
        });
        assert.equal(error, undefined, JSON.stringify(error));
        await save({
          enabled: true,
          target_type: "todoist.task",
          tier: "feed",
        });
        const { code, output } = await runner.once();
        assert.equal(code, 3, output);
        assert.equal((await task("n")).state, "active");
        const why = String((await lastRun(manager, key.id)).error);
        assert.match(why, /remove the plugin todoist, delete the type, then/);
        assert.doesNotMatch(why, /revoke|mint/);
        return `"${why}"`;
      },
    );
  } finally {
    await todoist.close();
  }
}
