import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { join, resolve } from "node:path";
import { createClient, type MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import { Proxy } from "./checkpoint.js";
import {
  ConnectorUnderProof,
  edit,
  item,
  registration,
  rowsOf,
  setTags,
  tagsOf,
} from "./connector.js";
import { connectorKey } from "./host.js";
import { installerKeyAt } from "./install.js";
import { bookmarkType, clipType, fields, type Held } from "./tags-connector.js";

const source = "proof-tags";

interface Carried {
  id: string;
  changed: string[];
  tags?: { added: string[]; removed: string[] };
  favorite?: boolean;
}

const sorted = (tags: readonly string[]): string[] => [...tags].sort();

// Needs a server whose plugins may declare `tags` and `favorite` on a kind; `MARFA_SERVER_BIN` names one before the pin reaches it.
export async function proveTags(
  url: string,
  marfa: MarfaClient,
): Promise<void> {
  const entry = resolve(import.meta.dirname, "tags-connector.js");
  const key = await connectorKey(url, source, entry);
  const directory = await mkdtemp(join(tmpdir(), "proof-tags-"));
  const vendorPath = join(directory, "vendor.json");
  const journal = join(directory, "journal");
  await writeFile(journal, "");
  const owner = createClient({ baseUrl: url, credential: installerKeyAt(url) });
  try {
    const runner = new ConnectorUnderProof(
      source,
      url,
      key.key,
      { PROOF_VENDOR: vendorPath, PROOF_JOURNAL: journal },
      entry,
    );
    const vendor = async (): Promise<Held> =>
      JSON.parse(await readFile(vendorPath, "utf8")) as Held;
    const keep = (held: Held): Promise<void> =>
      writeFile(vendorPath, JSON.stringify(held));
    const run = async (more: Record<string, string> = {}): Promise<number> => {
      const result = await runner.run(["--once"], more);
      return result.code;
    };
    const runClean = async (): Promise<void> => {
      const result = await runner.run(["--once"]);
      assert.equal(result.code, 0, result.output);
    };
    const afterHold = async (): Promise<void> => {
      for (;;) {
        const result = await runner.run(["--once"]);
        assert.equal(result.code, 0, result.output);
        const until = /another process holds this connector until (\S+?),/.exec(
          result.output,
        )?.[1];
        if (until === undefined) return;
        await sleep(Math.max(0, Date.parse(until) - Date.now()) + 1000);
      }
    };
    const carried = async (): Promise<Carried[]> =>
      (await readFile(journal, "utf8"))
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Carried);
    const idOf = async (type: string, name: string): Promise<string> => {
      const row = (await rowsOf(marfa, type, source)).get(name);
      assert.ok(row, `${name} was not written`);
      return row.id;
    };
    let mappingVersion = 0;
    const map = async (bookmark: Record<string, unknown>): Promise<void> => {
      const { data, error } = await owner.PUT(
        "/plugins/{name}/connector/mapping",
        {
          params: { path: { name: source } },
          // The pinned client predates `tags` and `favorite` on a kind.
          body: {
            version: mappingVersion,
            kinds: { bookmark },
          } as never,
        },
      );
      assert.ok(data, `the mapping was refused: ${JSON.stringify(error)}`);
      mappingVersion = data.version;
    };

    await keep({
      bookmark: {
        b1: { tags: ["a", "b", "favorite", "conflicted-copy"], favorite: true },
      },
      clip: { c1: { tags: ["x"], favorite: false } },
    });
    let b1 = "";
    await check(
      "tags: a service's tags and favorite land as Marfa tags, keeping out and naming the tags Marfa holds for itself",
      async () => {
        await runClean();
        b1 = await idOf(bookmarkType, "b1");
        assert.deepEqual(await tagsOf(marfa, b1), ["a", "b", "favorite"]);
        assert.deepEqual(await tagsOf(marfa, await idOf(clipType, "c1")), [
          "x",
        ]);
        const self = createClient({ baseUrl: url, credential: key.key });
        const problems = (await registration(self, key.id)).problems;
        const named = Object.entries(problems).find(([at]) =>
          at.startsWith("tags-vendor:"),
        );
        assert.ok(
          named,
          `no condition names them: ${JSON.stringify(problems)}`,
        );
        assert.match(named[1], /favorite/);
        assert.match(named[1], /conflicted-copy/);
        assert.deepEqual(await carried(), []);
        return `b1 holds a, b and favorite; ${named[1]}`;
      },
    );

    await check(
      "tags: a tag added in Marfa reaches the service as a change of tags alone, which moves no field, and Marfa's conflicted-copy never leaves",
      async () => {
        const before = (await item(marfa, b1)).version;
        await setTags(marfa, b1, [
          "a",
          "b",
          "favorite",
          "m",
          "conflicted-copy",
        ]);
        await runClean();
        const sent = await carried();
        assert.deepEqual(sent, [
          { id: "b1", changed: [], tags: { added: ["m"], removed: [] } },
        ]);
        const thing = (await vendor()).bookmark["b1"];
        assert.deepEqual(sorted(thing?.tags ?? []), [
          "a",
          "b",
          "conflicted-copy",
          "favorite",
          "m",
        ]);
        assert.equal((await item(marfa, b1)).version, before);
        await runClean();
        assert.equal(
          (await carried()).length,
          1,
          "a settled tag was sent again",
        );
        return `sent ${JSON.stringify(sent[0]?.tags)}; version ${String(before)} kept; nothing sent again`;
      },
    );

    await check("tags: a tag added at the service reaches Marfa", async () => {
      const held = await vendor();
      held.bookmark["b1"]?.tags.push("v");
      await keep(held);
      await runClean();
      assert.deepEqual(await tagsOf(marfa, b1), [
        "a",
        "b",
        "conflicted-copy",
        "favorite",
        "m",
        "v",
      ]);
      assert.equal((await carried()).length, 1);
      return "b1 holds v in Marfa, and nothing was sent back";
    });

    await check(
      "tags: a tag or favorite removed on one side is removed on the other",
      async () => {
        const held = await vendor();
        const thing = held.bookmark["b1"];
        assert.ok(thing);
        thing.tags = thing.tags.filter((tag) => tag !== "a");
        await keep(held);
        await setTags(marfa, b1, ["a", "conflicted-copy", "m", "v"]);
        await runClean();
        assert.deepEqual(await tagsOf(marfa, b1), [
          "conflicted-copy",
          "m",
          "v",
        ]);
        const now = (await vendor()).bookmark["b1"];
        assert.deepEqual(sorted(now?.tags ?? []), [
          "conflicted-copy",
          "favorite",
          "m",
          "v",
        ]);
        assert.equal(now?.favorite, false);
        return `Marfa holds ${(await tagsOf(marfa, b1)).join(", ")}; the service holds ${sorted(now.tags).join(", ")}, no favorite`;
      },
    );

    await check(
      "tags: a run stopped between Marfa's write and the agreement, with both sides changing before and after, loses and doubles no tag",
      async () => {
        let held = await vendor();
        held.bookmark["b1"]?.tags.push("v1");
        await keep(held);
        await setTags(marfa, b1, [...(await tagsOf(marfa, b1)), "m1"]);
        const code = await run({ PROOF_STOP_ON_CHANGE: "1" });
        assert.notEqual(code, 0, "the run was not stopped");
        // Marfa's write landed before the stop; the service has not taken m1.
        assert.deepEqual(await tagsOf(marfa, b1), [
          "conflicted-copy",
          "m",
          "m1",
          "v",
          "v1",
        ]);
        assert.ok(!(await vendor()).bookmark["b1"]?.tags.includes("m1"));

        held = await vendor();
        held.bookmark["b1"]?.tags.push("v2");
        await keep(held);
        await setTags(marfa, b1, [...(await tagsOf(marfa, b1)), "m2"]);
        // The stopped process still holds the connector, as a crash leaves
        // it: the next run waits the hold out, as the host's restart would.
        await afterHold();
        await runClean();
        const expected = ["conflicted-copy", "m", "m1", "m2", "v", "v1", "v2"];
        assert.deepEqual(await tagsOf(marfa, b1), expected);
        const list = (await vendor()).bookmark["b1"]?.tags ?? [];
        assert.deepEqual(sorted(list), [
          "conflicted-copy",
          "favorite",
          "m",
          "m1",
          "m2",
          "v",
          "v1",
          "v2",
        ]);
        assert.equal(new Set(list).size, list.length, "a tag was doubled");
        return `stopped with exit ${String(code)}; both sides then hold ${expected.join(", ")}, once each`;
      },
    );

    await check(
      "tags: a kind Marfa only reads keeps a tag a person added in Marfa, sends nothing, and puts back a service tag removed in Marfa",
      async () => {
        const c1 = await idOf(clipType, "c1");
        const held = await vendor();
        held.clip["c1"]?.tags.push("y");
        await keep(held);
        await setTags(marfa, c1, ["x", "mine"]);
        const sentBefore = (await carried()).length;
        await runClean();
        assert.deepEqual(await tagsOf(marfa, c1), ["mine", "x", "y"]);
        await setTags(marfa, c1, ["mine", "y"]);
        await runClean();
        assert.deepEqual(await tagsOf(marfa, c1), ["mine", "x", "y"]);
        assert.equal((await carried()).length, sentBefore);
        assert.deepEqual(sorted((await vendor()).clip["c1"]?.tags ?? []), [
          "x",
          "y",
        ]);
        return "c1 holds mine, x and y in Marfa; the service holds x and y; nothing sent";
      },
    );

    await check(
      "tags: mapped to none, the service's tags stay out of Marfa, the favorite still lands, and no tag already on an item is removed",
      async () => {
        await map({ tags: "none" });
        const held = await vendor();
        held.bookmark["b2"] = { tags: ["p"], favorite: true };
        held.bookmark["b1"]?.tags.push("n");
        await keep(held);
        const b1Before = await tagsOf(marfa, b1);
        await runClean();
        const b2 = await idOf(bookmarkType, "b2");
        assert.deepEqual(await tagsOf(marfa, b2), ["favorite"]);
        assert.deepEqual(await tagsOf(marfa, b1), b1Before);
        const sent = (await carried()).filter((one) => one.tags !== undefined);
        assert.ok(
          sent.every((one) => one.id !== "b2"),
          "a tag of b2 was sent",
        );
        return `b2 holds only favorite; b1 keeps ${b1Before.join(", ")}`;
      },
    );

    await check(
      "tags: mapped to a field, the service's tags fill it, a tag added there reaches the service, and no Marfa tag is removed",
      async () => {
        await map({ tags: { field: "labels" } });
        const b1Before = await tagsOf(marfa, b1);
        await runClean();
        const b2 = await idOf(bookmarkType, "b2");
        assert.deepEqual(sorted(labelsOf(await item(marfa, b2))), ["p"]);
        assert.deepEqual(await tagsOf(marfa, b1), b1Before);
        assert.deepEqual(await tagsOf(marfa, b2), ["favorite"]);

        await edit(marfa, await item(marfa, b2), { labels: ["p", "r"] });
        await runClean();
        assert.deepEqual(sorted((await vendor()).bookmark["b2"]?.tags ?? []), [
          "p",
          "r",
        ]);
        return `b2's labels hold p; r added there reached the service; b1 keeps ${b1Before.join(", ")}`;
      },
    );

    const ownersType = async (id: string, items_type: string) => {
      const { error } = await marfa.POST("/types", {
        body: {
          id,
          label: id,
          description: "A type of the owner's that keeps topics in a list.",
          link_field: "vendor_id",
          fields: { ...fields, topics: { type: "array", items_type } },
        } as never,
      });
      assert.equal(error, undefined, JSON.stringify(error));
    };
    const rewriteOnto = async (
      target_type: string,
      tags: unknown,
    ): Promise<void> => {
      await map({ target_type, tags });
      const { error } = await owner.POST(
        "/plugins/{name}/connector/mapping/rewrite",
        { params: { path: { name: source } }, body: { kinds: ["bookmark"] } },
      );
      assert.equal(error, undefined, JSON.stringify(error));
    };
    const bothHold = async (type: string, field: string): Promise<string> => {
      const rows = await rowsOf(marfa, type, source);
      const { bookmark } = await vendor();
      for (const [name, { tags }] of Object.entries(bookmark))
        assert.deepEqual(
          sorted((rows.get(name)?.properties[field] ?? []) as string[]),
          sorted(tags).filter(
            (tag) => tag !== "favorite" && tag !== "conflicted-copy",
          ),
          `${name} on ${type}`,
        );
      return Object.keys(bookmark).join(" and ");
    };

    await ownersType("proof.shelf", "string");
    await check(
      "tags: a rewrite to another type that Marfa's failure cuts short after one row, then mapped back, removes no tag at the service",
      async () => {
        const before = await vendor();
        const sentBefore = (await carried()).length;
        await rewriteOnto("proof.shelf", "marfa");
        const proxy = new Proxy(url);
        await proxy.start();
        let moves = 0;
        proxy.before = ({ method, input }) =>
          method === "PATCH" && input["retype"] === true && ++moves > 1
            ? 503
            : undefined;
        try {
          const cut = await new ConnectorUnderProof(
            source,
            proxy.url,
            key.key,
            { PROOF_VENDOR: vendorPath, PROOF_JOURNAL: journal },
            entry,
            url,
          ).once();
          assert.notEqual(cut.code, 0, cut.output);
        } finally {
          await proxy.stop();
        }
        assert.equal((await rowsOf(marfa, "proof.shelf", source)).size, 1);
        assert.equal((await rowsOf(marfa, bookmarkType, source)).size, 1);

        await rewriteOnto(bookmarkType, { field: "labels" });
        await runClean();
        await runClean();
        assert.deepEqual(await vendor(), before);
        assert.equal((await carried()).length, sentBefore);
        return `one of two rows moved before the run failed; ${await bothHold(bookmarkType, "labels")} are back with every tag, and nothing was sent`;
      },
    );

    await check(
      "tags: a list of numbers in the field a new mapping keeps the tags in does not hold the rewrite open",
      async () => {
        await ownersType("proof.numbered", "number");
        await rewriteOnto("proof.numbered", "marfa");
        await runClean();
        const row = (await rowsOf(marfa, "proof.numbered", source)).get("b2");
        assert.ok(row);
        await edit(marfa, row, { topics: [1, 2] });
        await rewriteOnto("proof.shelf", { field: "topics" });
        await runClean();
        assert.equal(
          (await rowsOf(marfa, "proof.numbered", source)).size,
          0,
          "a row was not moved",
        );
        return `${await bothHold("proof.shelf", "topics")} moved, with the service's tags in topics`;
      },
    );

    await check(
      "tags: rows whose create's answer was lost follow a tag and the favorite removed at the service since, and keep a tag a person added",
      async () => {
        await rewriteOnto(bookmarkType, "marfa");
        await runClean();
        const held = await vendor();
        held.bookmark["b3"] = { tags: ["x", "y"], favorite: true };
        held.bookmark["b4"] = { tags: ["x"], favorite: false };
        await keep(held);
        const proxy = new Proxy(url);
        await proxy.start();
        proxy.after = ({ path }) => path === "/items/bulk";
        try {
          const cut = await new ConnectorUnderProof(
            source,
            proxy.url,
            key.key,
            { PROOF_VENDOR: vendorPath, PROOF_JOURNAL: journal },
            entry,
            url,
          ).once();
          assert.notEqual(cut.code, 0, cut.output);
        } finally {
          await proxy.stop();
        }
        const b3 = await idOf(bookmarkType, "b3");
        const b4 = await idOf(bookmarkType, "b4");
        assert.deepEqual(await tagsOf(marfa, b3), ["favorite", "x", "y"]);
        await setTags(marfa, b4, ["x", "mine"]);
        held.bookmark["b3"] = { tags: ["y"], favorite: false };
        await keep(held);
        const sentBefore = (await carried()).length;
        await runClean();
        await runClean();
        assert.deepEqual(await tagsOf(marfa, b3), ["y"]);
        assert.deepEqual((await vendor()).bookmark["b3"], held.bookmark["b3"]);
        assert.deepEqual(await tagsOf(marfa, b4), ["mine", "x"]);
        const sent = (await carried()).slice(sentBefore);
        assert.deepEqual(
          sent.map(({ id, tags }) => [id, tags]),
          [["b4", { added: ["mine"], removed: [] }]],
        );
        return "b3 holds y alone on both sides, and only b4's mine was sent";
      },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function labelsOf(row: { properties: Record<string, unknown> }): string[] {
  const value = row.properties["labels"];
  assert.ok(Array.isArray(value), `labels is ${JSON.stringify(value)}`);
  return value as string[];
}
