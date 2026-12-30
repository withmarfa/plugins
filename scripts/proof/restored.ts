import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { gunzipSync, gzipSync } from "node:zlib";
import { createClient, type MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  create,
  edit,
  hostMintedKey,
  purge,
  registration,
  restore,
  rowsOf,
  setTags,
  trash,
  type Item,
} from "./connector.js";
import { installerKeyAt, installTypes } from "./install.js";
import { ProofServer } from "./server.js";
import { TodoistStub } from "./todoist-stub.js";

const own = "todoist.task";
const left = "common.ticket.task";

const wholeInstance = {
  label: "restore proof",
  source: "restore-proof",
  permissions: [
    "backups.manage",
    "config.manage",
    "connectors.manage",
    "keys.manage",
    "schema.write",
    "blobs.manage",
    "items.purge",
  ],
  type_permissions: { "*": "write" },
  extension_permissions: { "*": "write" },
  edge_permissions: { "*": "write" },
  metadata_permissions: { "*": "write" },
  profile_permissions: { "*": "write" },
};

async function archiveOf(url: string, key: string): Promise<Buffer> {
  const answer = await fetch(`${url}/export?format=archive&state=any`, {
    headers: { authorization: `Bearer ${key}` },
  });
  if (!answer.ok)
    throw new Error(`the export was refused: ${await answer.text()}`);
  return Buffer.from(await answer.arrayBuffer());
}

// The archive as a machine whose clock ran an hour ahead would have made it.
function hourAhead(archive: Buffer): Buffer {
  const folder = mkdtempSync(join(tmpdir(), "restore-proof-"));
  const tar = (args: string[], input?: Buffer): Buffer =>
    execFileSync("tar", args, {
      cwd: folder,
      input,
      maxBuffer: 1 << 28,
      // macOS otherwise adds entries of its own.
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
  try {
    tar(["-xf", "-"], archive);
    const names = tar(["-tf", "-"], archive).toString().trim().split("\n");
    // Not what the connector kept, whose journal is known by a hash of it.
    for (const name of ["items", "versions", "edges"].map(
      (one) => `${one}.ndjson.gz`,
    )) {
      const path = join(folder, name);
      const lines = gunzipSync(readFileSync(path)).toString();
      const moved = lines.replace(
        /(?<=")\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z(?=")/g,
        (time) => new Date(Date.parse(time) + 3_600_000).toISOString(),
      );
      writeFileSync(path, gzipSync(moved));
    }
    return tar(["--format", "ustar", "-cf", "-", ...names]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

// Marfa restores for a person's sign-in or its own machine, never for a key.
async function restoreInto(
  socketPath: string,
  archive: Buffer,
): Promise<string> {
  const { statusCode, said } = await new Promise<{
    statusCode: number | undefined;
    said: string;
  }>((resolve, reject) => {
    const sending = request(
      {
        socketPath,
        path: "/restore",
        method: "POST",
        headers: { "content-type": "application/x-tar" },
      },
      (answer) => {
        text(answer).then((said) => {
          resolve({ statusCode: answer.statusCode, said });
        }, reject);
      },
    );
    sending.once("error", reject);
    sending.end(archive);
  });
  if (statusCode !== 200) throw new Error(`the restore was refused: ${said}`);
  return said;
}

// Leaves the connector's state as a kit before v0.0.54 kept it.
async function forgetInstance(
  baseUrl: string,
  { id: keyId, key: credential }: { readonly id: string; readonly key: string },
): Promise<void> {
  const marfa = createClient({ baseUrl, credential });
  const { id } = await registration(marfa, keyId);
  const params = { path: { id } };
  const process = "restore-proof";
  const kept = await marfa.GET("/connectors/{id}/state", { params });
  assert.ok(kept.data, JSON.stringify(kept.error));
  const { state } = kept.data;
  assert.equal(typeof state["instance"], "string");
  Reflect.deleteProperty(state, "instance");
  const taken = await marfa.POST("/connectors/{id}/hold", {
    params,
    body: { process },
  });
  assert.ok(taken.data, JSON.stringify(taken.error));
  const saved = await marfa.PUT("/connectors/{id}/state", {
    params,
    body: { process, state },
  });
  assert.ok(saved.data, JSON.stringify(saved.error));
}

// What each command asks of Todoist, but for what one alone names.
const asked = (todoist: TodoistStub, from: number): string[] =>
  todoist
    .commands()
    .slice(from)
    .map(({ type, args }) =>
      [type, args["id"] ?? args["content"], args["description"]]
        .filter((part) => part !== undefined && part !== "")
        .join(" "),
    )
    .sort();

export async function proveRestoredBackup(
  marfa: MarfaClient,
  url: string,
  mintKey: ProofServer["mintKey"],
): Promise<void> {
  const todoist = await new TodoistStub("todoist-proof-token").start();
  const other = new ProofServer();
  const third = new ProofServer();
  try {
    const at = (
      where: string,
      key: { readonly key: string },
    ): ((exits?: boolean) => Promise<string>) => {
      const runner = new ConnectorUnderProof("todoist", where, key.key, {
        todoist_api_token: "todoist-proof-token",
        todoist_api_url: todoist.url,
      });
      return async (exits = true) => {
        const { code, output } = await runner.once();
        if ((code === 0) !== exits)
          throw new Error(`the run exited ${String(code)}: ${output}`);
        return output;
      };
    };
    const rowIn = async (
      client: MarfaClient,
      id: string,
      type = own,
    ): Promise<Item> => {
      const found = (await rowsOf(client, type, "todoist")).get(
        `${todoist.account}:${id}`,
      );
      if (found === undefined) throw new Error(`no ${type} for task ${id}`);
      return found;
    };
    const refuse = (
      when?: (request: { commands?: unknown[] | undefined }) => boolean,
    ): void => {
      todoist.forgetRefusals();
      for (let time = 0; time < 99; time += 1)
        todoist.refuseNext(503, when && { when });
    };
    let version = 0;
    const mapOnto = async (where: string, type: string): Promise<void> => {
      const owner = createClient({
        baseUrl: where,
        credential: installerKeyAt(where),
      });
      const params = { path: { name: "todoist" } };
      const fields = ["title", "description", "status"];
      const saved = await owner.PUT("/plugins/{name}/connector/mapping", {
        params,
        body: {
          version,
          kinds: {
            task: {
              enabled: true,
              target_type: type,
              ...(type !== own && {
                fields: Object.fromEntries(
                  fields.map((field) => [field, { from: field }]),
                ),
              }),
            },
          },
        },
      });
      if (saved.data === undefined)
        throw new Error(`no mapping: ${JSON.stringify(saved.error)}`);
      version = saved.data.version;
      const { error } = await owner.POST(
        "/plugins/{name}/connector/mapping/rewrite",
        { params, body: { kinds: ["task"] } },
      );
      if (error !== undefined)
        throw new Error(`no rewrite: ${JSON.stringify(error)}`);
    };

    const first = await hostMintedKey(url, "todoist");
    const run = at(url, first);
    const names = ["edited", "unread", "binned", "purged", "tagged", "done"];
    const early = ["edit", "bin", "purge", "tag", "done"].map(
      (what) => `early-${what}`,
    );
    const waits = ["waits", "waits-old-bin", "waits-early-bin", "waits-purge"];
    todoist.put(
      ...[...names, ...early, ...waits, "new-edit", "new-bin", "new-purge"].map(
        (id) => todoist.task(id, { content: id }),
      ),
    );
    await installTypes(url, "tickets");
    let sent = 0;
    await check(
      "restored-backup: edits, a trash, a purge, a label, a completed task and a new one wait to be sent to Todoist, an edit and a trash of them on a type their kind has left",
      async () => {
        await run();
        await mapOnto(url, left);
        await run();
        for (const id of waits)
          await edit(marfa, await rowIn(marfa, id, left), {
            status: "backlog",
          });
        await run();
        await mapOnto(url, own);
        await run();
        for (const id of waits)
          assert.equal((await rowIn(marfa, id, left)).type, left);
        await edit(marfa, await rowIn(marfa, "edited"), {
          description: "Old words",
        });
        const { id: purged } = await rowIn(marfa, "purged");
        await trash(marfa, (await rowIn(marfa, "binned")).id);
        await trash(marfa, purged);
        await purge(marfa, purged);
        await setTags(marfa, (await rowIn(marfa, "tagged")).id, ["Old"]);
        await edit(marfa, await rowIn(marfa, "done"), { status: "completed" });
        await create(marfa, own, { title: "Old task" });
        await edit(marfa, await rowIn(marfa, "waits", left), {
          description: "Old words",
        });
        refuse(({ commands }) => (commands?.length ?? 0) > 0);
        await run().catch(() => undefined);
        await edit(marfa, await rowIn(marfa, "unread"), {
          description: "Old words",
        });
        await trash(marfa, (await rowIn(marfa, "waits-old-bin", left)).id);
        const named = asked(todoist, 0);
        assert.ok(named.length > 0, "nothing was tried");
        return `Todoist answered 503 to each of ${String(named.length)}: ${named.join(", ")}`;
      },
    );

    const { key: whole } = await mintKey(wholeInstance);
    const archive = await archiveOf(url, whole);
    const booted = await other.boot();
    const there = createClient({
      baseUrl: booted.url,
      credential: booted.key,
    });
    const said = await restoreInto(other.socket, hourAhead(archive));
    const key = await hostMintedKey(booted.url, "todoist");
    const runThere = at(booted.url, key);
    const manager = createClient({
      baseUrl: booted.url,
      credential: booted.managementKey,
    });
    const problems = async (): Promise<string> =>
      Object.entries((await registration(manager, key.id)).problems)
        .map(([name, message]) => `${name}: ${message}`)
        .join("\n");

    await check(
      "restored-backup: another Marfa, restored from its archive with the times of its items an hour ahead, sends Todoist none of it and says so, but sends what is done there before the first run and after it, which Todoist stopped",
      async () => {
        // Somebody works on in Todoist after the backup.
        for (const id of ["edited", "waits"])
          todoist.edit(id, { description: "Newer words" });
        await edit(there, await rowIn(there, "early-edit"), {
          description: "New words",
        });
        await edit(there, await rowIn(there, "early-done"), {
          status: "completed",
        });
        await trash(there, (await rowIn(there, "early-bin")).id);
        await trash(there, (await rowIn(there, "waits-early-bin", left)).id);
        const gone = (await rowIn(there, "early-purge")).id;
        await trash(there, gone);
        await purge(there, gone);
        const tagged = (await rowIn(there, "early-tag")).id;
        await setTags(there, tagged, ["New"]);
        await create(there, own, { title: "Early task" });
        refuse();
        await runThere(false);
        const first = await problems();
        await edit(there, await rowIn(there, "new-edit"), {
          description: "New words",
        });
        const purged = (await rowIn(there, "new-purge")).id;
        await trash(there, (await rowIn(there, "new-bin")).id);
        const waited = (await rowIn(there, "waits-purge", left)).id;
        for (const id of [purged, waited]) {
          await trash(there, id);
          await purge(there, id);
        }
        await create(there, own, { title: "New task" });
        todoist.forgetRefusals();
        sent = todoist.commands().length;
        await runThere();
        const now = asked(todoist, sent);
        assert.deepEqual(now, [
          "item_add Early task",
          "item_add New task",
          "item_close early-done",
          "item_delete early-bin",
          "item_delete early-purge",
          "item_delete new-bin",
          "item_delete new-purge",
          "item_delete waits-early-bin",
          "item_delete waits-purge",
          "item_update early-edit New words",
          "item_update early-tag",
          "item_update new-edit New words",
        ]);
        sent = todoist.commands().length;
        await runThere();
        await runThere();
        assert.deepEqual(asked(todoist, sent), []);
        for (const part of [
          "restored: ",
          "purges-let-go:restored: 1 purge",
          `restored-binned:${own}: 2 rows`,
          (await rowIn(there, "binned")).id,
          (await rowIn(there, "waits-old-bin", left)).id,
          `restored-made:${own}: 1 row`,
          `restored-changed:${own}: `,
        ])
          assert.ok(first.includes(part), `${part} is not in ${first}`);
        assert.ok(!first.includes(tagged), `${tagged} is in ${first}`);
        assert.doesNotMatch(first, /last turned on|no longer holds/);
        const last = await problems();
        for (const id of ["unread", "done"])
          assert.ok(
            last.includes(`on ${(await rowIn(there, id)).id} waited in the`),
            `${id} is not in ${last}`,
          );
        assert.equal(
          (await rowIn(there, "edited")).properties["description"],
          "Newer words",
        );
        return `restored ${said.slice(0, 32)}; ${now.join(", ")}; ${first}`;
      },
    );

    await check(
      "restored-backup: the item that waited moves once its word fits, and its edit from the backup isn't sent over Todoist's newer one",
      async () => {
        await edit(there, await rowIn(there, "waits", left), {
          status: "not_started",
        });
        await runThere();
        await runThere();
        assert.deepEqual(asked(todoist, sent), []);
        const row = await rowIn(there, "waits");
        assert.equal(row.properties["description"], "Newer words");
        return `on ${row.type} with ${row.properties["description"]}`;
      },
    );

    await check(
      "restored-backup: an edit from the backup typed again, and an item from its bin restored and trashed again, reach Todoist",
      async () => {
        await edit(there, await rowIn(there, "unread"), {
          description: "New words",
        });
        const { id } = await rowIn(there, "binned");
        await restore(there, id);
        await runThere();
        await trash(there, id);
        await runThere();
        const later = asked(todoist, sent);
        for (const one of [
          "item_update unread New words",
          "item_delete binned",
        ])
          assert.ok(later.includes(one), later.join(", "));
        return later.join(", ");
      },
    );

    await check(
      "restored-backup: a third Marfa, restored from a backup whose state names no instance, as a kit before v0.0.54 kept it, sends Todoist none of it either",
      async () => {
        await edit(marfa, await rowIn(marfa, "tagged"), {
          description: "Old words",
        });
        await forgetInstance(url, first);
        const old = await archiveOf(url, whole);
        const last = await third.boot();
        const beyond = createClient({
          baseUrl: last.url,
          credential: last.key,
        });
        await restoreInto(third.socket, old);
        await edit(beyond, await rowIn(beyond, "early-edit"), {
          description: "Later words",
        });
        const runBeyond = at(
          last.url,
          await hostMintedKey(last.url, "todoist"),
        );
        sent = todoist.commands().length;
        await runBeyond();
        await runBeyond();
        const now = asked(todoist, sent);
        assert.deepEqual(now, ["item_update early-edit Later words"]);
        return now.join(", ");
      },
    );
  } finally {
    await third.stop();
    await other.stop();
    await todoist.close();
  }
}
