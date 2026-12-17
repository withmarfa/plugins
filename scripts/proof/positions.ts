import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createClient, type MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import { ConnectorUnderProof, restore, rowsOf, trash } from "./connector.js";
import { connectorKey } from "./host.js";

type Messages = [string, number?][];

export async function provePositions(
  url: string,
  owner: MarfaClient,
): Promise<void> {
  await check(
    "a connector writes the position its vendor gives a connection, rewrites only the edge the vendor moved, carries a position a person moved in Marfa as moved without writing the vendor's back, holds the vendor's positions into that thread until that move is carried and then writes them though the vendor names the message no more, and keeps the position of a connection to a thread in the bin in step",
    async () => {
      const source = "proof-positions",
        type = "proof.positions.message";
      const entry = resolve(import.meta.dirname, "positions-connector.js");
      const key = await connectorKey(url, source, entry);
      const marfa = createClient({ baseUrl: url, credential: key.key });
      const directory = await mkdtemp(join(tmpdir(), "proof-positions-"));
      const journal = join(directory, "journal");
      await writeFile(journal, "");
      try {
        const runner = new ConnectorUnderProof(
          source,
          url,
          key.key,
          { PROOF_JOURNAL: journal },
          entry,
        );
        const run = async (messages: Messages) => {
          const result = await runner.run(["--once"], {
            PROOF_MESSAGES: JSON.stringify(messages),
          });
          assert.equal(result.code, 0, result.output);
        };
        const carried = async () =>
          (await readFile(journal, "utf8"))
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => JSON.parse(line) as unknown);
        const thread = async () => {
          const held = await rowsOf(marfa, type, source);
          const id = held.get("thread")?.id;
          assert.ok(id, "the thread was not written");
          const { data, error } = await marfa.GET("/items/{id}/backrefs", {
            params: { path: { id }, query: { edge_type: "in-thread" } },
          });
          assert.ok(data, JSON.stringify(error));
          const name = new Map(
            [...held].map(([sourceId, row]) => [row.id, sourceId]),
          );
          return new Map(
            data.data.map((edge) => [
              name.get(edge.from_id) ?? edge.from_id,
              edge,
            ]),
          );
        };
        const positions = async (): Promise<Record<string, unknown>> =>
          Object.fromEntries(
            [...(await thread())].map(([name, edge]) => [
              name,
              edge.properties["position"],
            ]),
          );
        const versions = async (): Promise<Record<string, number>> =>
          Object.fromEntries(
            [...(await thread())].map(([name, edge]) => [name, edge.version]),
          );

        await run([
          ["a", 1],
          ["b", 2],
          ["c", 3],
        ]);
        assert.deepEqual(await positions(), { a: 1, b: 2, c: 3 });

        const first = await versions();
        await run([
          ["a", 1],
          ["b", 2],
          ["c", 3],
        ]);
        assert.deepEqual(await versions(), first);

        await run([
          ["a", 1],
          ["b", 5],
          ["c", 3],
        ]);
        assert.deepEqual(await positions(), { a: 1, b: 5, c: 3 });
        const second = await versions();
        assert.deepEqual({ ...second, b: first["b"] }, first);
        assert.notEqual(second["b"], first["b"]);
        assert.deepEqual(await carried(), []);

        const edge = (await thread()).get("c");
        assert.ok(edge);
        const placed = await owner.PATCH("/edges/{id}", {
          params: { path: { id: edge.id } },
          body: { version: edge.version, properties: { position: 7 } },
        });
        assert.ok(placed.data, JSON.stringify(placed.error));
        await run([
          ["a", 1],
          ["b", 6],
          ["c", 3],
        ]);
        assert.deepEqual(await carried(), [
          { message: "c", added: [], removed: [], moved: [["thread", 7]] },
        ]);
        assert.deepEqual(await positions(), { a: 1, b: 5, c: 7 });
        await run([
          ["a", 1],
          ["b", 6],
          ["c", 7],
        ]);
        assert.deepEqual(await positions(), { a: 1, b: 6, c: 7 });

        const third = await versions();
        await run([["a", 1], ["b"], ["c", 7]]);
        assert.deepEqual(await versions(), third);
        assert.deepEqual(await positions(), { a: 1, b: 6, c: 7 });
        assert.equal((await carried()).length, 1);

        const threadId = (await rowsOf(marfa, type, source)).get("thread")?.id;
        assert.ok(threadId);
        await trash(owner, threadId);
        await run([
          ["a", 1],
          ["b", 6],
          ["c", 9],
        ]);
        assert.deepEqual(await positions(), { a: 1, b: 6, c: 9 });
        await restore(owner, threadId);
        const fourth = await versions();
        await run([
          ["a", 1],
          ["b", 6],
          ["c", 9],
        ]);
        assert.deepEqual(await versions(), fourth);
        assert.equal(
          (await carried()).filter(
            (line) => (line as { message: string }).message !== "thread",
          ).length,
          1,
        );

        const moving = (await thread()).get("a");
        assert.ok(moving);
        const moved = await owner.PATCH("/edges/{id}", {
          params: { path: { id: moving.id } },
          body: { version: moving.version, properties: { position: 8 } },
        });
        assert.ok(moved.data, JSON.stringify(moved.error));
        await run([
          ["a", 1],
          ["b", 2],
          ["c", 9],
        ]);
        assert.deepEqual((await carried()).at(-1), {
          message: "a",
          added: [],
          removed: [],
          moved: [["thread", 8]],
        });
        assert.deepEqual(await positions(), { a: 8, b: 6, c: 9 });
        // As a vendor read by a cursor, which reports b's move once.
        await run([
          ["a", 8],
          ["c", 9],
        ]);
        assert.deepEqual(await positions(), { a: 8, b: 2, c: 9 });
        return "positions 1, 2 and 3 written, a quiet run and a run whose entry names no position write no edge, the vendor's move of b rewrites only b's edge, a person's move of c to 7 reaches onChange as moved and stays 7 while the vendor's move of b to 6 in the same run waits for the next one, and with the thread in the bin the vendor's move of c to 9 is written to the edge it kept and agreed, so the run after the restore writes nothing; a person's move of a to 8 holds the vendor's one report of b at 2, which the next run writes though it names b no more";
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
}
