import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createClient, type MarfaClient } from "@withmarfa/client";
import { bundleProof } from "./bundle-proof.js";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  create,
  edit,
  hostMintedKey,
  lastRun,
  purge,
  registration,
  restore,
  rowsOf,
  setTags,
  trash,
  until,
  type Item,
} from "./connector.js";
import {
  clientId,
  clientSecret,
  GoogleProvider,
  signInToGoogle,
} from "./google-provider.js";
import {
  GoogleTasksStub,
  type StubList,
  type StubTask,
} from "./google-tasks-stub.js";
import { managerKeyAt, setSettings } from "./host.js";
import { installerKeyAt } from "./install.js";
import type { ProofServer } from "./server.js";

const plugin = "google-tasks";
const taskType = "google.tasks.task";
const listType = "google.tasks.list";
// The task type's parent, so its rows are listed with the tasks mapped onto it.
const mappedType = "core.task";
const source = resolve(
  import.meta.dirname,
  "../../proof/google-tasks-connector.ts",
);

const pause = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

// Turns the list kind onto another type, so it runs last.
async function proveListsOnACollection({
  marfa,
  url,
  google,
  settled,
  problems,
}: {
  marfa: MarfaClient;
  url: string;
  google: GoogleTasksStub;
  settled: () => Promise<void>;
  problems: () => Promise<string>;
}): Promise<void> {
  const collection = "core.collection";
  await check(
    `google-tasks: with lists mapped onto ${collection}, tasks keep their list on both sides`,
    async () => {
      const installer = createClient({
        baseUrl: url,
        credential: installerKeyAt(url),
      });
      const path = { name: plugin };
      const held = await installer.GET("/plugins/{name}/connector/mapping", {
        params: { path },
      });
      assert.ok(held.data, JSON.stringify(held.error));
      const saved = await installer.PUT("/plugins/{name}/connector/mapping", {
        params: { path },
        body: {
          version: held.data.version,
          kinds: {
            list: {
              enabled: true,
              target_type: collection,
              tier: "feed",
              fields: { title: { from: "title" } },
            },
          },
        },
      });
      assert.ok(saved.data, JSON.stringify(saved.error));

      google.addList("Errands");
      const second = google.addList("Other");
      const parcel = google.add("Post the parcel", { list: second.id });
      await settled();

      const rows = async (type: string): Promise<Item[]> => {
        const { data, error } = await marfa.GET("/items", {
          params: { query: { type, limit: 200 } },
        });
        assert.ok(data, JSON.stringify(error));
        return data.data.map((row) => ("item" in row ? row.item : row));
      };
      const list = (await rows(collection)).find(
        (row) => row.properties["list_id"] === second.id,
      );
      assert.equal(list?.type, collection);
      const listsOf = async (id: string): Promise<string[]> => {
        const { data, error } = await marfa.GET("/items/{id}/edges", {
          params: { path: { id }, query: { edge_type: "in-collection" } },
        });
        assert.ok(data, JSON.stringify(error));
        return data.data.map((edge) => edge.to_id);
      };
      const synced = (await rows(taskType)).find(
        (row) => row.properties["task_id"] === parcel.id,
      );
      assert.ok(synced);
      assert.deepEqual(await listsOf(synced.id), [list.id]);

      const made = await create(marfa, taskType, {
        title: "Made in the second list",
        status: "not_started",
      });
      const { error, response } = await marfa.POST("/edges", {
        body: {
          from_id: made.id,
          to_id: list.id,
          edge_type: "in-collection",
        },
      });
      assert.ok(response.ok, JSON.stringify(error));
      await settled();
      assert.deepEqual(
        [...google.tasks.values()]
          .filter((task) => task.title === "Made in the second list")
          .map((task) => task.list),
        [second.id],
      );
      assert.deepEqual(await listsOf(made.id), [list.id]);
      assert.equal(await problems(), "");
      return "a task read from a list and one made in Marfa are both in it, with no condition";
    },
  );
}

export async function proveGoogleTasks(
  marfa: MarfaClient,
  url: string,
  armFault: ProofServer["armFault"],
): Promise<void> {
  const google = await new GoogleTasksStub().start();
  const provider = new GoogleProvider([
    "https://www.googleapis.com/auth/tasks",
  ]);
  google.other = (path, body) => provider.answer(path, body);
  const directory = await mkdtemp(join(tmpdir(), "proof-google-tasks-"));
  const owner = createClient({ baseUrl: url, credential: managerKeyAt(url) });
  try {
    await armFault("sign-in-provider", google.url);
    const key = await hostMintedKey(url, plugin);
    await setSettings(url, plugin, {
      google_client_id: clientId,
      google_client_secret: clientSecret,
    });
    await signInToGoogle(url, plugin, "proof-code");
    const entry = join(directory, "google-tasks.connector.mjs");
    await bundleProof(source, entry);
    const connector = new ConnectorUnderProof(
      plugin,
      url,
      key.key,
      { PROOF_GOOGLE_URL: google.url },
      entry,
      false,
    );
    const run = async (code = 0): Promise<void> => {
      const ran = await connector.once();
      assert.equal(ran.code, code, ran.output);
    };
    const problems = async (): Promise<string> =>
      Object.entries((await registration(owner, key.id)).problems)
        .map(([name, said]) => `${name}: ${said}`)
        .join("\n");
    const confirm = async (value: string | null): Promise<void> => {
      const set = await owner.PATCH("/plugins/{name}/connector/settings", {
        params: { path: { name: plugin } },
        body: { google_tasks_confirm_deletes: value },
      });
      assert.ok(set.data, JSON.stringify(set.error));
    };

    const only = <T>(found: readonly T[], what: string): T => {
      assert.equal(found.length, 1, what);
      return found[0] as T;
    };

    const rows = async (type: string): Promise<Item[]> => {
      const { data, error } = await marfa.GET("/items", {
        params: { query: { type, state: "any", limit: 200 } },
      });
      assert.ok(data, JSON.stringify(error));
      return data.data.map((row) => ("item" in row ? row.item : row));
    };
    const rowOf = async (of: StubTask | StubList): Promise<Item> => {
      const isList = google.lists.has(of.id);
      const found = (await rows(isList ? listType : taskType)).filter(
        (row) => row.properties[isList ? "list_id" : "task_id"] === of.id,
      );
      return only(found, `the rows of "${of.title}"`);
    };
    const edgesOf = async (
      row: Item,
      end: "edges" | "backrefs",
      edge_type: string,
    ) => {
      const { data, error } = await marfa.GET(`/items/{id}/${end}`, {
        params: { path: { id: row.id }, query: { edge_type } },
      });
      assert.ok(data, JSON.stringify(error));
      return data.data;
    };
    /** The task's list, then the task it is under. */
    const placeOf = async (of: StubTask): Promise<(string | undefined)[]> => {
      const row = await rowOf(of);
      const lists = await edgesOf(row, "edges", "in-collection");
      const parents = await edgesOf(row, "backrefs", "parent-of");
      assert.ok(parents.length < 2, JSON.stringify(parents));
      const ids = [only(lists, "its lists").to_id, parents[0]?.from_id];
      const all = [...(await rows(listType)), ...(await rows(taskType))];
      return ids.map(
        (id) =>
          all.find((one) => one.id === id)?.properties["title"] as
            string | undefined,
      );
    };
    const connect = async (
      from: Item,
      to: Item,
      type: string,
    ): Promise<void> => {
      const { error, response } = await marfa.POST("/edges", {
        body: { from_id: from.id, to_id: to.id, edge_type: type },
      });
      assert.ok(response.ok, JSON.stringify(error));
    };
    const moveTo = async (task: StubTask, list: StubList): Promise<void> => {
      const row = await rowOf(task);
      for (const { id } of await edgesOf(row, "edges", "in-collection")) {
        const { error, response } = await marfa.DELETE("/edges/{id}", {
          params: { path: { id } },
        });
        assert.ok(response.ok, JSON.stringify(error));
      }
      await connect(row, await rowOf(list), "in-collection");
    };
    const holding = (title: string): StubTask[] =>
      [...google.tasks.values()].filter(
        (one) => one.title === title && !one.deleted,
      );
    const sent = (): number =>
      google.calls.filter((call) => !call.startsWith("GET ")).length;
    const picture = async (): Promise<string[]> =>
      [...(await rows(listType)), ...(await rows(mappedType))].map(
        ({ id, version, state, properties }) =>
          `${String(properties["title"])} ${id} ${String(version)} ${state}`,
      );
    /** Two more runs, which change nothing on either side. */
    const settled = async (): Promise<void> => {
      await run();
      const before = [await picture(), sent()];
      await run();
      assert.deepEqual([await picture(), sent()], before);
    };
    const work = google.addList("Work");
    const report = google.add("Write the report", {
      list: work.id,
      notes: "Two pages",
      due: "2031-03-14T00:00:00.000Z",
      deadline: { year: 2031, month: 3, day: 20 },
    });
    const figures = google.add("Find the figures", { parent: report.id });
    const invoice = google.add("Send the invoice", { list: work.id });
    google.tick(invoice);
    const call = google.add("Call the garage");
    const milk = google.add("Buy milk");
    const bins = google.add("Bins out", { repeats: true });
    const assigned = google.add("Review the plan", { assigned: "DOCUMENT" });
    for (let at = 0; at < 120; at += 1) google.add(`Task ${String(at)}`);

    await check(
      "google-tasks: the first sync reads every list and task, one done and hidden among them, with its day, its deadline, its list and the task it is under",
      async () => {
        await run();
        const row = await rowOf(report);
        const done = await rowOf(invoice);
        assert.deepEqual(
          [
            row.properties["body"],
            row.properties["due_at"],
            row.properties["precision"],
            row.properties["deadline"],
            row.properties["status"],
          ],
          ["Two pages", "2031-03-14", "day", "2031-03-20", "not_started"],
        );
        assert.equal(done.properties["status"], "completed");
        assert.equal(
          new Date(String(done.properties["completed_at"])).toISOString(),
          invoice.completed,
        );
        assert.deepEqual(await placeOf(report), ["Work", undefined]);
        assert.deepEqual(await placeOf(figures), ["Work", "Write the report"]);
        assert.equal(
          (await rowOf(assigned)).properties["assigned_from"],
          "document",
        );
        assert.equal((await rowOf(google.home)).properties["is_default"], true);
        const counts = [(await rows(listType)).length, google.tasks.size];
        assert.deepEqual(counts, [2, 127]);
        assert.equal(await problems(), "");
        await settled();
        assert.equal(sent(), 0);
        return "2 lists and 127 tasks, and the runs after changed nothing on either side";
      },
    );

    await check(
      "google-tasks: each kind of change made in Google reaches Marfa",
      async () => {
        google.edit(call, {
          title: "Call the garage about the brakes",
          due: "2031-04-01T00:00:00.000Z",
        });
        google.tick(milk);
        google.move(bins, { list: work });
        google.move(figures, {});
        google.renameList(work, "Work 2031");
        const home = google.addList("House");
        const paint = google.add("Paint the door", { list: home.id });
        const brush = google.add("Buy a brush", { parent: paint.id });
        const stray = google.add("Stray");
        await run();
        google.remove(stray);
        google.dropList(home);
        await run();
        const row = await rowOf(call);
        assert.deepEqual(
          [row.properties["title"], row.properties["due_at"]],
          ["Call the garage about the brakes", "2031-04-01"],
        );
        assert.equal((await rowOf(milk)).properties["status"], "completed");
        assert.deepEqual(await placeOf(bins), ["Work 2031", undefined]);
        assert.deepEqual(await placeOf(figures), ["Work 2031", undefined]);
        const states = (await rows(taskType)).flatMap((one) =>
          [paint, brush, stray].some(
            (gone) => gone.id === one.properties["task_id"],
          )
            ? [one.state]
            : [],
        );
        assert.deepEqual(states, ["archived", "archived", "archived"]);
        assert.equal(
          only(
            (await rows(listType)).filter(
              (one) => one.properties["list_id"] === home.id,
            ),
            "the rows of the list deleted in Google",
          ).state,
          "archived",
        );
        await settled();
        assert.equal(sent(), 0);
        return "an edit, a tick, a move, an un-nest, a rename, two tasks and a list made, and a task and a list deleted";
      },
    );

    await check(
      "google-tasks: each kind of change made in Marfa reaches Google once, a time of day staying in Marfa",
      async () => {
        await edit(marfa, await rowOf(report), {
          title: "Write the long report",
          body: "Four pages",
          due_at: "2031-03-15T09:30:00Z",
          precision: "time",
          timezone: "Europe/London",
          deadline: "2031-03-21",
        });
        await edit(marfa, await rowOf(call), { status: "completed" });
        await edit(marfa, await rowOf(milk), { status: "not_started" });
        await moveTo(milk, work);
        await connect(await rowOf(report), await rowOf(figures), "parent-of");
        await edit(marfa, await rowOf(work), { title: "Work" });
        const garden = await create(marfa, listType, { title: "Garden" });
        const dig = await create(marfa, taskType, {
          title: "Dig the bed",
          status: "not_started",
        });
        await connect(dig, garden, "in-collection");
        const spade = await create(marfa, taskType, {
          title: "Clean the spade",
          status: "not_started",
        });
        await connect(dig, spade, "parent-of");
        await settled();
        assert.deepEqual(
          [report.title, report.notes, report.due, report.deadline],
          [
            "Write the long report",
            "Four pages",
            "2031-03-15T00:00:00.000Z",
            { year: 2031, month: 3, day: 21 },
          ],
        );
        const held = (await rowOf(report)).properties;
        assert.equal(
          Date.parse(String(held["due_at"])),
          Date.UTC(2031, 2, 15, 9, 30),
        );
        assert.equal(held["precision"], "time");
        assert.equal(call.status, "completed");
        assert.deepEqual([milk.status, milk.list], ["needsAction", work.id]);
        assert.equal(figures.parent, report.id);
        assert.equal(work.title, "Work");
        const list = only(
          [...google.lists.values()].filter((one) => one.title === "Garden"),
          "the lists named Garden",
        );
        const bed = only(holding("Dig the bed"), "the tasks to dig the bed");
        const clean = only(holding("Clean the spade"), "the spade's tasks");
        assert.deepEqual(
          [bed.list, clean.list, clean.parent],
          [list.id, list.id, bed.id],
        );
        assert.equal(await problems(), "");
        return "an edit, a completion and its undoing, a move, a nest, a rename, and a list, a task and a subtask made";
      },
    );

    await check(
      "google-tasks: a task put in Marfa's bin is deleted in Google with its subtask, and a restore brings back the same two",
      async () => {
        const size = google.tasks.size;
        await trash(marfa, (await rowOf(report)).id);
        await settled();
        assert.deepEqual([report.deleted, figures.deleted], [true, true]);
        await restore(marfa, (await rowOf(report)).id);
        await settled();
        assert.deepEqual([report.deleted, figures.deleted], [false, false]);
        assert.equal(figures.parent, report.id);
        assert.equal(google.tasks.size, size);
        assert.deepEqual(
          [(await rowOf(report)).state, (await rowOf(figures)).state],
          ["active", "active"],
        );
        assert.deepEqual(await placeOf(figures), [
          "Work",
          "Write the long report",
        ]);
        return "the same two tasks, the subtask back under its task";
      },
    );

    await check(
      "google-tasks: a task deleted from Marfa and restored in Google brings its row out of the bin, and one purged in Marfa before a run saw the restore stays in Google",
      async () => {
        const seen = google.add("Restored and seen");
        const missed = google.add("Restored while away");
        await run();
        const [row, gone] = [await rowOf(seen), await rowOf(missed)];
        for (const { id } of [row, gone]) await trash(marfa, id);
        await settled();
        assert.deepEqual([seen.deleted, missed.deleted], [true, true]);
        const before = sent();
        for (const task of [seen, missed])
          google.edit(task, { deleted: false });
        await pause(20);
        await purge(marfa, gone.id);
        await run();
        const said = await problems();
        assert.match(said, new RegExp(`^revived:${row.id}: `, "m"));
        assert.match(said, /still holds "Restored while away"/);
        await settled();
        assert.equal((await rowOf(seen)).state, "active");
        assert.deepEqual([seen.deleted, missed.deleted], [false, false]);
        assert.equal(sent(), before);
        google.edit(missed, { deleted: true });
        await settled();
        assert.equal(await problems(), "");
        return "one row back and one task kept, each with a condition, and nothing sent to Google";
      },
    );

    await check(
      "google-tasks: a task deleted for good with its subtask while Google is down goes with it once Google answers",
      async () => {
        const party = google.add("Plan the party");
        const cake = google.add("Order the cake", { parent: party.id });
        await settled();
        const both = [await rowOf(party), await rowOf(cake)];
        await trash(marfa, (await rowOf(party)).id);
        for (const { id } of both) await purge(marfa, id);
        google.arm(/^DELETE .*\/tasks\//, { kind: "down" });
        const ran = await connector.once();
        assert.deepEqual([party.deleted, cake.deleted], [false, false]);
        assert.match(ran.output, /Google answered/);
        await settled();
        assert.deepEqual([party.deleted, cake.deleted], [true, true]);
        assert.equal(await problems(), "");
        return "both tasks deleted by the next run, the subtask's row long gone from Marfa";
      },
    );

    await check(
      "google-tasks: a task changed on both sides keeps both changes, and the later one where they meet, with a copy of a change from Marfa that lost",
      async () => {
        google.edit(call, { notes: "Ask for Sam" });
        google.edit(invoice, { title: "Google was first" });
        // Each side dates its own changes, so two in one millisecond have no order.
        await pause(20);
        await edit(marfa, await rowOf(call), { title: "Ring the garage" });
        await edit(marfa, await rowOf(invoice), { title: "Marfa was later" });
        await edit(marfa, await rowOf(milk), { title: "Marfa was first" });
        await pause(20);
        google.edit(milk, { title: "Google was later" });
        await settled();
        for (const [task, title, notes] of [
          [call, "Ring the garage", "Ask for Sam"],
          [invoice, "Marfa was later", undefined],
          [milk, "Google was later", undefined],
        ] as const) {
          const { properties } = await rowOf(task);
          assert.deepEqual(
            [task.title, task.notes, properties["title"], properties["body"]],
            [title, notes, title, notes],
          );
        }
        assert.match(await problems(), /"Marfa was first" holds a change/);
        const copy = only(
          (await rows(taskType)).filter(
            (one) => one.properties["title"] === "Marfa was first",
          ),
          "the copies of the change that lost",
        );
        await trash(marfa, copy.id);
        await settled();
        assert.equal(await problems(), "");
        return "a title from Marfa and notes from Google on one task, the later title on two others, and the earlier one from Marfa in a copy to bin";
      },
    );

    await check(
      "google-tasks: a connector stopped midway, after Google made a task and before it said so, makes it once and sends the rest when it starts again",
      async () => {
        await create(marfa, taskType, {
          title: "Made as it stopped",
          status: "not_started",
        });
        await edit(marfa, await rowOf(call), { body: "Ask for Alex" });
        google.arm(/^POST .*\/tasks$/, { kind: "hung", after: true });
        await connector.stopped(["--once"], () => google.hung());
        only(holding("Made as it stopped"), "the tasks made by then");
        assert.equal(call.notes, "Ask for Sam");
        await settled();
        only(holding("Made as it stopped"), "the tasks made after it");
        only(
          (await rows(taskType)).filter(
            (one) => one.properties["title"] === "Made as it stopped",
          ),
          "the rows of the task",
        );
        assert.equal(call.notes, "Ask for Alex");
        return "one task in Google and one row, and the edit that waited went";
      },
    );

    await check(
      "google-tasks: a create whose answer is lost is made once",
      async () => {
        const row = await create(marfa, taskType, {
          title: "Answer lost",
          status: "not_started",
        });
        google.arm(/^POST .*\/tasks$/, { kind: "lost" });
        await connector.once();
        await settled();
        const task = only(holding("Answer lost"), "the tasks in Google");
        assert.equal((await rowOf(task)).id, row.id);
        return "one task in Google, held by the row it was made from";
      },
    );

    await check(
      "google-tasks: running on a schedule, an edit made in Marfa is sent at the next look, and what changed in Google before it arrives in a run that starts within the looks after",
      async () => {
        const { reported_at } = await lastRun(owner, key.id);
        await connector.looking(async () => {
          await until(
            async () =>
              (await lastRun(owner, key.id)).reported_at !== reported_at,
            "the scheduled run",
          );
          google.edit(milk, { title: "Changed in Google" });
          await edit(marfa, await rowOf(call), { title: "Changed in Marfa" });
          await until(
            () => Promise.resolve(call.title === "Changed in Marfa"),
            "the edit reaching Google",
          );
          // The connector asks Google what changed at most once a minute.
          await until(
            async () =>
              (await rowOf(milk)).properties["title"] === "Changed in Google",
            "Google's change reaching its row",
            90_000,
          );
        });
        await settled();
        return "the edit was in Google, Google's change was in its row within a minute and a half of an hour's interval, and later runs changed nothing";
      },
    );

    await check(
      "google-tasks: while Google throttles every read, runs fail, archive nothing and lose no change, and the next run goes on",
      async () => {
        for (const fault of [
          { kind: "throttled", retryAfter: 1 },
          { kind: "quota" },
        ] as const) {
          const inGoogle = `In Google, ${fault.kind}`;
          const inMarfa = `In Marfa, ${fault.kind}`;
          google.edit(milk, { title: inGoogle });
          await edit(marfa, await rowOf(call), { title: inMarfa });
          const before = await picture();
          google.arm(/^GET .*\/tasks$/, fault, 1000);
          const ran = await connector.once();
          google.disarm();
          assert.equal(ran.code, 1, ran.output);
          assert.match(ran.output, /Google answered/);
          assert.deepEqual(await picture(), before);
          // Until the time Google gave, a run asks it for nothing.
          const { output } = await connector.once();
          const until = /requests wait until (\S+Z)/.exec(output)?.[1];
          if (until !== undefined)
            await pause(Math.min(Date.parse(until) - Date.now() + 100, 5000));
          await settled();
          assert.equal(call.title, inMarfa);
          assert.equal((await rowOf(milk)).properties["title"], inGoogle);
        }
        return "a run told to wait and a run over the quota each failed and moved no row, and both edits went after each";
      },
    );

    await check(
      "google-tasks: once access is removed the connector stops with exit 4 and asks for a sign-in, and after it the changes made meanwhile go both ways",
      async () => {
        await provider.end();
        const before = await picture();
        await run(4);
        assert.match(await problems(), /google:reconnect: /);
        assert.deepEqual(await picture(), before);
        google.edit(milk, { title: "Changed while away" });
        await edit(marfa, await rowOf(call), { title: "Waiting in Marfa" });
        await run(4);
        provider.ended = false;
        await signInToGoogle(url, plugin, "proof-code-2");
        await settled();
        assert.equal(call.title, "Waiting in Marfa");
        assert.equal(
          (await rowOf(milk)).properties["title"],
          "Changed while away",
        );
        assert.equal(await problems(), "");
        return "nothing archived while away, then both edits arrived";
      },
    );

    await check(
      "google-tasks: a list in Marfa's bin stays in Google until its owner confirms, naming its tasks, and then goes with them",
      async () => {
        const list = only(
          [...google.lists.values()].filter((one) => one.title === "Garden"),
          "the lists named Garden",
        );
        const held = [...google.tasks.values()].filter(
          (one) => one.list === list.id,
        );
        await trash(marfa, (await rowOf(list)).id);
        // What else waits goes meanwhile.
        await edit(marfa, await rowOf(call), { title: "Sent while it waits" });
        await run();
        await run();
        assert.ok(google.lists.has(list.id));
        assert.equal(call.title, "Sent while it waits");
        const said = await problems();
        assert.match(said, /the list "Garden" and its 2 tasks/);
        const value = /google_tasks_confirm_deletes=([^\s`]+)/.exec(said)?.[1];
        assert.ok(value, said);
        await confirm(value);
        await run();
        await confirm(null);
        await settled();
        assert.ok(!google.lists.has(list.id));
        const ids = held.map((one) => one.id);
        const states = (await rows(taskType)).flatMap((one) =>
          ids.includes(String(one.properties["task_id"])) ? [one.state] : [],
        );
        assert.deepEqual(states, ["archived", "archived"]);
        assert.equal(await problems(), "");
        return `it waited two runs as ${value}, then went with its 2 tasks, whose rows are archived`;
      },
    );

    await check(
      "google-tasks: a task completed a run after its completion time was set completes in Google at that time",
      async () => {
        const task = google.add("Return the books");
        await settled();
        const completed_at = "2026-09-20T10:00:00.000Z";
        await edit(marfa, await rowOf(task), { completed_at });
        await run();
        assert.equal(task.status, "needsAction");
        await edit(marfa, await rowOf(task), { status: "completed" });
        await settled();
        assert.equal(task.status, "completed");
        for (const at of [
          task.completed,
          (await rowOf(task)).properties["completed_at"],
        ])
          assert.equal(Date.parse(String(at)), Date.parse(completed_at));
        return `both hold it completed at ${String(task.completed)}`;
      },
    );

    await check(
      "google-tasks: with tasks mapped onto another type, the conflicted copies the kit and Marfa make are binned and deleted for good, and the task stands in Google with its latest text until its own row, tagged as a copy by hand, is binned",
      async () => {
        const mapping = await createClient({
          baseUrl: url,
          credential: installerKeyAt(url),
        }).PUT("/plugins/{name}/connector/mapping", {
          params: { path: { name: plugin } },
          body: {
            version: 0,
            kinds: {
              task: { enabled: true, target_type: mappedType, tier: "feed" },
            },
          },
        });
        assert.ok(mapping.data, JSON.stringify(mapping.error));
        const task = google.add("Mapped", { notes: "First" });
        await run();
        const rowsBy = async (field: string, value: string): Promise<Item[]> =>
          (await rows(mappedType)).filter(
            (one) => one.properties[field] === value,
          );
        const row = only(await rowsBy("task_id", task.id), "the task's rows");
        assert.equal(row.type, mappedType);

        await edit(marfa, row, { body: "Lost to Google" });
        await pause(20);
        google.edit(task, { notes: "Kept from Google" });
        await run();
        const kits = only(await rowsBy("body", "Lost to Google"), "its copies");

        // Two edits of one version, so Marfa keeps the second beside the first.
        const now = only(await rowsBy("task_id", task.id), "the task's rows");
        await edit(marfa, now, { body: "Kept in Marfa" });
        const second = await marfa.PATCH("/items/{id}", {
          params: { path: { id: now.id }, query: { conflict: "auto" } },
          body: { version: now.version, properties: { body: "Lost in Marfa" } },
        });
        assert.ok(second.data, JSON.stringify(second.error));
        const marfas = only(
          await rowsBy("body", "Lost in Marfa"),
          "its copies",
        );
        assert.deepEqual(
          [kits.properties["task_id"], marfas.properties["task_id"]],
          [undefined, task.id],
        );
        await run();
        assert.equal(task.notes, "Kept in Marfa");

        const calls = sent();
        for (const { id } of [kits, marfas]) await trash(marfa, id);
        await run();
        for (const { id } of [kits, marfas]) await purge(marfa, id);
        await settled();
        assert.equal(sent(), calls);
        assert.deepEqual([task.deleted, task.notes], [false, "Kept in Marfa"]);
        assert.equal(await problems(), "");

        // A tag put on the task's own row by hand makes it no copy.
        await setTags(marfa, row.id, ["conflicted-copy"]);
        await trash(marfa, row.id);
        await run();
        assert.equal(task.deleted, true);
        // Left in the bin, it would be named once the kind is mapped back.
        await purge(marfa, row.id);
        await settled();
        return `Marfa's copy held the link ${task.id} and the kit's none; neither sent anything, and the task went only with its own row, which a person had tagged as a copy`;
      },
    );
    await proveListsOnACollection({ marfa, url, google, settled, problems });
    await proveCompletionAlone(marfa, url, google, run);
  } finally {
    await google.stop();
    await rm(directory, { recursive: true, force: true });
  }
}

async function proveCompletionAlone(
  marfa: MarfaClient,
  url: string,
  google: GoogleTasksStub,
  run: () => Promise<void>,
): Promise<void> {
  await check(
    "google-tasks: a completion time edited under a mapping that leaves the status out keeps the task completed",
    async () => {
      const owner = createClient({
        baseUrl: url,
        credential: installerKeyAt(url),
      });
      const path = { params: { path: { name: plugin } } };
      const mapping = await owner.GET(
        "/plugins/{name}/connector/mapping",
        path,
      );
      assert.ok(mapping.data, JSON.stringify(mapping.error));
      const saved = await owner.PUT("/plugins/{name}/connector/mapping", {
        ...path,
        body: {
          version: mapping.data.version,
          kinds: {
            task: {
              enabled: true,
              target_type: "core.task",
              tier: "feed",
              fields: {
                title: { from: "title" },
                completed_at: { from: "completed_at" },
              },
            },
          },
        },
      });
      assert.ok(saved.data, JSON.stringify(saved.error));
      const task = google.add("Post the letter");
      google.tick(task);
      await run();
      const row = [...(await rowsOf(marfa, "core.task", plugin))].find(
        ([source_id]) => source_id.endsWith(`:${task.id}`),
      )?.[1];
      assert.ok(row, "the task's row on core.task");
      await edit(marfa, row, {
        completed_at: "2026-09-20T10:00:00.000Z",
      });
      await run();
      assert.equal(task.status, "completed");
      assert.equal(
        Date.parse(String(task.completed)),
        Date.UTC(2026, 8, 20, 10),
      );
      return `Google holds it completed at ${String(task.completed)}`;
    },
  );
}
