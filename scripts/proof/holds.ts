import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createClient, type MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  lastRun,
  purge,
  registration,
  restore,
  rowsOf,
  trash,
} from "./connector.js";
import { connectorKey } from "./host.js";
import { installerKeyAt } from "./install.js";
import { holdsType, type HeldVendor } from "./holds-connector.js";
import type { ProofServer } from "./server.js";
import { runMarfa } from "../release/plugins.ts";

const name = "proof-holds";
const entry = resolve(import.meta.dirname, "holds-connector.js");
const names = (from: number, to: number): string[] =>
  Array.from({ length: to - from }, (_, at) => `e${String(from + at)}`);

export async function proveHolds(
  marfa: MarfaClient,
  url: string,
  socket: string,
  mintKey: ProofServer["mintKey"],
): Promise<void> {
  const work = await mkdtemp(join(tmpdir(), "plugins-proof-holds-"));
  const log = join(work, "log");
  try {
    const minted = await connectorKey(url, name, entry);
    const own = createClient({ baseUrl: url, credential: minted.key });
    const connector = new ConnectorUnderProof(
      name,
      url,
      minted.key,
      { PROOF_HOLDS_LOG: log },
      entry,
    );
    const run = async (
      vendor: HeldVendor,
      settings: Record<string, string> = {},
    ) => {
      await writeFile(log, "");
      const ran = await connector.run(["--once"], {
        PROOF_HOLDS_VENDOR: JSON.stringify(vendor),
        ...settings,
      });
      const noted = (await readFile(log, "utf8")).split("\n").filter(Boolean);
      return { ...ran, noted };
    };
    const problems = async (): Promise<Record<string, string>> =>
      (await registration(own, minted.id)).problems;
    const valueIn = (message: string | undefined, setting: string): string => {
      const found = new RegExp(`${setting}=(\\S+) for one run`).exec(
        message ?? "",
      );
      assert.ok(found?.[1], `no value in ${String(message)}`);
      return found[1];
    };
    const active = async (list: readonly string[]) => {
      const rows = await rowsOf(marfa, holdsType, name);
      return list.filter((one) => rows.get(one)?.state === "active").length;
    };

    await check(
      "kit holds: a run whose archives exceed 20 rows and a quarter of a kind archives none of them, writes the rest, and one confirmation releases that batch once",
      async () => {
        const seeded = await run({ held: names(0, 40), gone: [], size: 40 });
        assert.equal(seeded.code, 0, seeded.output);
        const vendor = {
          held: [...names(30, 40), "e40"],
          gone: names(0, 30),
          size: 11,
        };
        const held = await run(vendor);
        assert.equal(held.code, 0, held.output);
        assert.equal(await active(names(0, 30)), 30);
        assert.equal(await active(["e40"]), 1);
        const message = (await problems())["archives-held"];
        assert.ok(message?.includes("30 of the 41 active Entry rows"), message);
        const value = valueIn(message, "proof_holds_confirm_archives");
        const released = await run(vendor, {
          proof_holds_confirm_archives: value,
        });
        assert.equal(released.code, 0, released.output);
        assert.equal(await active(names(0, 30)), 0);
        assert.equal((await problems())["archives-held"], undefined);
        // The value left set releases no later batch.
        const later = {
          held: ["e40"],
          gone: [...names(0, 40)],
          size: 1,
        };
        for (const one of names(0, 30)) {
          const row = (await rowsOf(marfa, holdsType, name)).get(one);
          assert.ok(row);
          const restored = await marfa.POST("/items/{id}/transition", {
            params: { path: { id: row.id } },
            body: { state: "active" },
          });
          assert.ok(restored.data, JSON.stringify(restored.error));
        }
        const again = await run(later, { proof_holds_confirm_archives: value });
        assert.equal(again.code, 0, again.output);
        assert.equal(await active(names(0, 40)), 40);
        const stale = (await problems())["archives-held"];
        assert.ok(stale?.includes("which was set for an earlier batch"), stale);
        return "30 of 41 held while e40 was written; the value released them; left set, it released none of 40 later";
      },
    );

    await check(
      "kit holds: trashes and purges that with the vendor's cascades would delete more than 20 and a quarter of the library stop the run before the vendor is read, and one confirmation releases that batch once",
      async () => {
        const library = names(100, 200);
        const seeded = await run({ held: library, gone: [], size: 100 });
        assert.equal(seeded.code, 0, seeded.output);
        const rows = await rowsOf(marfa, holdsType, name);
        for (const [at, one] of ["e100", "e101", "e102"].entries()) {
          const row = rows.get(one);
          assert.ok(row);
          const edited = await marfa.PATCH("/items/{id}", {
            params: { path: { id: row.id } },
            body: {
              version: row.version,
              properties: { children: "10" },
              properties_mode: "merge",
            },
          });
          assert.ok(edited.data, JSON.stringify(edited.error));
          await trash(marfa, row.id);
          if (at === 2) await purge(marfa, row.id);
        }
        const vendor = { held: library, gone: [], size: 100 };
        const held = await run(vendor);
        assert.equal(held.code, 1, held.output);
        assert.deepEqual(held.noted, []);
        const message = (await problems())["deletes-held"];
        assert.ok(
          message?.includes("33 of the 100 entries in the library"),
          message,
        );
        const value = valueIn(message, "proof_holds_confirm_deletes");
        assert.ok(value.startsWith("33:"), value);
        const released = await run(vendor, {
          proof_holds_confirm_deletes: value,
        });
        assert.equal(released.code, 0, released.output);
        assert.deepEqual(
          released.noted.filter((line) => line.startsWith("delete")).sort(),
          ["delete e100", "delete e101", "delete e102"],
        );
        assert.equal((await problems())["deletes-held"], undefined);
        return `33 of 100 held before any read, as ${value}; that value carried the three deletes`;
      },
    );
    await check(
      "kit holds: what is left of a held batch of archives or deletes waits for its own value, however few are left, and nothing is archived or deleted that the vendor has again or the owner restored",
      async () => {
        // The 40 archives the first statement left held.
        const held = [...names(0, 38), "e40", ...names(103, 200)];
        const shrunk = await run({ held, gone: [], size: 100 });
        assert.equal(shrunk.code, 0, shrunk.output);
        assert.equal(await active(names(0, 40)), 40);
        const message = (await problems())["archives-held"];
        assert.ok(
          message?.includes("what is left of a batch held earlier"),
          message,
        );
        const value = valueIn(message, "proof_holds_confirm_archives");
        assert.ok(value.startsWith("2:"), value);

        const rows = await rowsOf(marfa, holdsType, name);
        const binned = names(110, 140).map((one) => rows.get(one)?.id ?? "");
        for (const id of binned) await trash(marfa, id);
        const vendor = { held, gone: [], size: 100 };
        assert.equal((await run(vendor)).code, 1);
        for (const id of binned.slice(0, 27)) await restore(marfa, id);
        const partly = await run(vendor);
        assert.equal(partly.code, 1, partly.output);
        assert.deepEqual(partly.noted, []);
        const left = (await problems())["deletes-held"];
        assert.ok(
          left?.includes("up to 3 of the entries in the proof vendor"),
          left,
        );
        for (const id of binned.slice(27)) await restore(marfa, id);

        const last = await run(vendor, { proof_holds_confirm_archives: value });
        assert.equal(last.code, 0, last.output);
        assert.deepEqual(
          last.noted.filter((line) => line.startsWith("delete")),
          [],
        );
        assert.equal(await active(names(0, 38)), 38);
        assert.equal(await active(["e38", "e39"]), 0);
        const kept = await problems();
        assert.equal(kept["archives-held"], undefined);
        assert.equal(kept["deletes-held"], undefined);
        return `2 of 40 archives and 3 of 30 deletes still waited; ${value} archived those 2, and restoring the 3 deleted none`;
      },
    );
    await check(
      "kit holds: a delete the connector names waits alone for the owner's value, then goes after every other change, and not while a row it would take has one the vendor has not answered",
      async () => {
        const library = { held: ["e500", "e501", "e502"], gone: [], size: 100 };
        const seeded = await run(library);
        assert.equal(seeded.code, 0, seeded.output);
        const rows = await rowsOf(marfa, holdsType, name);
        const [list, inside, other] = ["e500", "e501", "e502"].map((one) =>
          rows.get(one),
        );
        assert.ok(list && inside && other);
        await trash(marfa, list.id);
        await trash(marfa, other.id);
        const vendor = { ...library, takes: { e500: ["e501"] } };
        const asked = await run(vendor);
        assert.equal(asked.code, 0, asked.output);
        assert.deepEqual(asked.noted, ["read", "delete e502"]);
        const message = (await problems())["deletes-waiting"];
        assert.ok(message?.includes("the entry e500 and the 1 in it"), message);
        const value =
          /^Set proof_holds_confirm_deletes=(\S+) /.exec(message ?? "")?.[1] ??
          "";
        assert.ok(value.startsWith("2:"), message);

        const edited = await marfa.PATCH("/items/{id}", {
          params: { path: { id: inside.id } },
          body: {
            version: inside.version,
            properties: { children: "1" },
            properties_mode: "merge",
          },
        });
        assert.ok(edited.data, JSON.stringify(edited.error));
        const confirmed = { proof_holds_confirm_deletes: value };
        const blocked = await run({ ...vendor, down: ["e501"] }, confirmed);
        assert.equal(blocked.code, 0, blocked.output);
        assert.deepEqual(blocked.noted, ["read"]);
        const waiting = (await problems())["deletes-waiting"];
        assert.ok(waiting?.includes(inside.id), waiting);

        const sent = await run(vendor, confirmed);
        assert.equal(sent.code, 0, sent.output);
        assert.deepEqual(
          sent.noted.filter((line) => line !== "read"),
          ["change e501", "delete e500"],
        );
        assert.equal((await problems())["deletes-waiting"], undefined);
        return `e500 waited as ${value} while e502 went; confirmed, it waited for e501 and then went last`;
      },
    );
    await check(
      "kit holds: the purge of a row whose delete the connector names is never sent, even with the value shown set, and a condition says the vendor keeps it",
      async () => {
        const library = { held: ["e510", "e511", "e512"], gone: [], size: 100 };
        const seeded = await run(library);
        assert.equal(seeded.code, 0, seeded.output);
        const rows = await rowsOf(marfa, holdsType, name);
        const [waits, between, other] = ["e510", "e511", "e512"].map((one) =>
          rows.get(one),
        );
        assert.ok(waits && between && other);
        await trash(marfa, waits.id);
        const vendor = { ...library, takes: { e510: ["e900"], e511: [] } };
        const asked = await run(vendor);
        assert.equal(asked.code, 0, asked.output);
        assert.deepEqual(asked.noted, ["read"]);
        const message = (await problems())["deletes-waiting"];
        const value =
          /^Set proof_holds_confirm_deletes=(\S+) /.exec(message ?? "")?.[1] ??
          "";
        assert.ok(value.startsWith("2:"), message);
        await purge(marfa, waits.id);
        for (const row of [between, other]) {
          await trash(marfa, row.id);
          await purge(marfa, row.id);
        }

        const ran = await run(vendor, { proof_holds_confirm_deletes: value });
        assert.equal(ran.code, 0, ran.output);
        assert.deepEqual(ran.noted, ["read", "delete e512"]);
        const kept = await problems();
        assert.equal(kept["deletes-waiting"], undefined);
        const said = kept["purges-unconfirmed"];
        assert.ok(said?.includes("the entry e510 and the 1 in it"), said);
        assert.ok(said?.includes("the entry e511 and the 0 in it"), said);
        const next = await run(vendor, { proof_holds_confirm_deletes: value });
        assert.equal(next.code, 0, next.output);
        assert.deepEqual(next.noted, ["read"]);
        assert.equal((await problems())["purges-unconfirmed"], undefined);
        return `e510, purged while it waited as ${value}, and e511, binned and purged between two runs, were never sent; e512, which no one named, was`;
      },
    );

    await check(
      "kit purge: a purge isn't sent once its item was changed at the vendor or restored from a backup, and a condition names the row",
      async () => {
        const library = { held: names(520, 524), gone: [], size: 100 };
        const seeded = await run(library);
        assert.equal(seeded.code, 0, seeded.output);
        const rows = await rowsOf(marfa, holdsType, name);
        const [edited, untouched, lost, restored] = library.held.map((one) =>
          rows.get(one),
        );
        assert.ok(edited && untouched && lost && restored);
        const forGood = async (id: string): Promise<void> => {
          await trash(marfa, id);
          await purge(marfa, id);
        };
        await forGood(edited.id);
        await forGood(untouched.id);
        const changed = { e520: new Date().toISOString() };
        const sent = await run({ ...library, changed });
        assert.equal(sent.code, 0, sent.output);
        assert.deepEqual(sent.noted, ["read", "delete e521"]);
        const back = (await rowsOf(marfa, holdsType, name)).get("e520");
        assert.ok(back && back.id !== edited.id);
        const said = (await problems())["purges-let-go:returned"];
        assert.ok(said?.includes(back.id), said);

        await forGood(lost.id);
        const archive = join(work, "backup.tar");
        const exported = await runMarfa(["export", "--output", archive], {
          env: { MARFA_API_URL: url, MARFA_API_KEY: installerKeyAt(url) },
        });
        assert.equal(exported.code, 0, exported.stderr);
        await forGood(restored.id);
        const later = { ...library, held: ["e520", "e522", "e523"], changed };
        const waits = await run({ ...later, down: ["e522", "e523"] });
        assert.deepEqual(waits.noted, ["read"], waits.output);
        const written = await runMarfa([
          "--socket",
          socket,
          "restore",
          archive,
        ]);
        assert.equal(written.code, 0, written.stderr);
        const next = await run(later);
        assert.equal(next.code, 0, next.output);
        assert.deepEqual(next.noted, ["read", "delete e522"]);
        const again = (await rowsOf(marfa, holdsType, name)).get("e523");
        assert.equal(again?.id, restored.id);
        const named = (await problems())["purges-let-go:returned"];
        assert.ok(named?.includes(restored.id), named);
        return "e520, changed after its purge, and e523, restored from an archive, kept their entries; e521 and e522 were deleted";
      },
    );

    await check(
      "kit purge: Marfa holds the link of a purged item until its delete is done, a link that a restored backup brings deletes nothing, and agreements without a link get one",
      async () => {
        const path = { id: (await registration(own, minted.id)).id };
        const links = async (): Promise<string[]> => {
          const listed = await own.GET("/connectors/{id}/agreements/purged", {
            params: { path },
          });
          assert.ok(listed.data, JSON.stringify(listed.error));
          return listed.data.data.map(({ link }) => link);
        };
        const library = { held: ["e540", "e541"], gone: [], size: 100 };
        const seeded = await run(library);
        assert.equal(seeded.code, 0, seeded.output);
        const gone = (await rowsOf(marfa, holdsType, name)).get("e540");
        assert.ok(gone);
        await trash(marfa, gone.id);
        await purge(marfa, gone.id);
        const later = { ...library, held: ["e541"] };
        const waits = await run({ ...later, down: ["e540"] });
        assert.deepEqual(waits.noted, ["read"], waits.output);
        assert.deepEqual(await links(), [`${holdsType} e540`]);
        const archive = join(work, "purged.tar");
        const exported = await runMarfa(["export", "--output", archive], {
          env: { MARFA_API_URL: url, MARFA_API_KEY: installerKeyAt(url) },
        });
        assert.equal(exported.code, 0, exported.stderr);
        const sent = await run(later);
        assert.deepEqual(sent.noted, ["read", "delete e540"], sent.output);
        assert.deepEqual(await links(), []);
        // By then the state knows nothing more of that delete.
        assert.equal((await run(later)).code, 0);

        const written = await runMarfa([
          "--socket",
          socket,
          "restore",
          archive,
        ]);
        assert.equal(written.code, 0, written.stderr);
        assert.deepEqual(await links(), [`${holdsType} e540`]);
        const restored = await run(later);
        assert.deepEqual(restored.noted, ["read"], restored.output);
        const said = (await problems())["purges-left:restored"];
        assert.ok(said?.includes("e540"), said);
        assert.deepEqual(await links(), []);

        const agreed = async () => {
          const listed = await own.GET("/connectors/{id}/agreements", {
            params: { path, query: { limit: 200 } },
          });
          assert.ok(listed.data, JSON.stringify(listed.error));
          return listed.data.data;
        };
        const process = "proof-holds-earlier";
        const held = await own.POST("/connectors/{id}/hold", {
          params: { path },
          body: { process },
        });
        assert.ok(held.data, JSON.stringify(held.error));
        const before = await agreed();
        const bare = await own.POST("/connectors/{id}/agreements", {
          params: { path },
          body: {
            process,
            set: before.map(({ item_id, waiting, record }) => ({
              item_id,
              waiting,
              record,
            })),
          },
        });
        assert.ok(bare.data, JSON.stringify(bare.error));
        const kept = await own.GET("/connectors/{id}/state", {
          params: { path },
        });
        assert.ok(kept.data, JSON.stringify(kept.error));
        const state: Record<string, unknown> = { ...kept.data.state };
        assert.ok("linked" in state);
        Reflect.deleteProperty(state, "linked");
        const put = await own.PUT("/connectors/{id}/state", {
          params: { path },
          body: { process, state },
        });
        assert.ok(put.data, JSON.stringify(put.error));
        await own.DELETE("/connectors/{id}/hold", {
          params: { path, query: { process } },
        });
        assert.ok((await agreed()).every(({ link }) => link === null));
        const given = await run(later);
        assert.equal(given.code, 0, given.output);
        const after = await agreed();
        assert.ok(after.length > 0);
        assert.ok(
          after.every(({ link, record: { link: agreedLink } }) =>
            typeof agreedLink === "string"
              ? link === `${holdsType} ${agreedLink}`
              : link === null,
          ),
          JSON.stringify(after),
        );
        return `the link of e540 stood until its delete and was cleared after it; restored, it was named and deleted nothing; ${String(after.length)} agreements got their link back`;
      },
    );

    await check(
      "kit purge: after a backup is restored without its agreements, a purge is sent only for an item the connector agreed, and a condition names the other",
      async () => {
        const library = { held: ["e530", "e531"], gone: [], size: 100 };
        const seeded = await run(library);
        assert.equal(seeded.code, 0, seeded.output);
        const rows = await rowsOf(marfa, holdsType, name);
        const [returned, agreed] = library.held.map((one) => rows.get(one));
        assert.ok(returned && agreed);
        const forGood = async (id: string): Promise<void> => {
          await trash(marfa, id);
          await purge(marfa, id);
        };
        // Its export leaves agreements out, which take `connectors.manage`.
        const reader = await mintKey({
          label: "proof-holds-reader",
          source: "proof-holds-reader",
          type_permissions: { [holdsType]: "read" },
          default_tier: "feed",
          permissions: [],
          edge_permissions: {},
          extension_permissions: {},
          metadata_permissions: {},
          profile_permissions: {},
        });
        const archive = join(work, "items.tar");
        const exported = await runMarfa(["export", "--output", archive], {
          env: { MARFA_API_URL: url, MARFA_API_KEY: reader.key },
        });
        assert.equal(exported.code, 0, exported.stderr);
        await forGood(returned.id);
        const later = { ...library, held: [] };
        const first = await run(later);
        assert.deepEqual(first.noted, ["read", "delete e530"], first.output);
        const written = await runMarfa([
          "--socket",
          socket,
          "restore",
          archive,
        ]);
        assert.equal(written.code, 0, written.stderr);
        const read = await run(later);
        assert.deepEqual(read.noted, ["read"], read.output);
        await forGood(returned.id);
        await forGood(agreed.id);
        const sent = await run(later);
        assert.equal(sent.code, 0, sent.output);
        assert.deepEqual(sent.noted, ["read", "delete e531"]);
        const said = (await problems())[`purge-unvouched:${returned.id}`];
        assert.ok(said?.includes("is not carried"), said);
        return "e530, which nothing was agreed for, kept its entry; e531 was deleted";
      },
    );

    await check(
      "kit marks: an entry's reason marks its row read only for a person, and an entry with none clears it",
      async () => {
        const reason = "The vendor locked this entry.";
        const marked = await run({
          held: ["e300", "e301"],
          gone: [],
          size: 2,
          marked: { e300: reason },
        });
        assert.equal(marked.code, 0, marked.output);
        let rows = await rowsOf(marfa, holdsType, name);
        assert.equal(rows.get("e300")?.read_only_reason, reason);
        assert.equal(rows.get("e301")?.read_only_reason, null);
        const cleared = await run({
          held: ["e300", "e301"],
          gone: [],
          size: 2,
        });
        assert.equal(cleared.code, 0, cleared.output);
        rows = await rowsOf(marfa, holdsType, name);
        assert.equal(rows.get("e300")?.read_only_reason, null);
        return `e300 read "${reason}", then nothing once the vendor stopped marking it`;
      },
    );

    await check(
      "kit purge: a row the vendor withdrew is trashed and purged in one run, counted as purged, and never carried back to the vendor",
      async () => {
        // The first statement leaves e0 to e39 held as gone; sending them again ends that hold.
        const kept = [...names(0, 40), ...names(401, 410)];
        const seeded = await run({
          held: [...kept, "e400"],
          gone: [],
          size: 50,
        });
        assert.equal(seeded.code, 0, seeded.output);
        const before = (await rowsOf(marfa, holdsType, name)).get("e400");
        assert.ok(before);
        const withdrawn = await run({
          held: kept,
          gone: [],
          size: 49,
          withdrawn: ["e400"],
        });
        assert.equal(withdrawn.code, 0, withdrawn.output);
        const after = (await rowsOf(marfa, holdsType, name)).get("e400");
        assert.equal(after, undefined, withdrawn.output);
        const gone = await marfa.GET("/items/{id}", {
          params: { path: { id: before.id } },
        });
        assert.equal(gone.response.status, 404);
        const { summary } = await lastRun(own, minted.id);
        assert.ok(summary?.includes("purged 1"), String(summary));
        const next = await run({ held: kept, gone: [], size: 49 });
        assert.equal(next.code, 0, next.output);
        const carried = [...withdrawn.noted, ...next.noted].filter((line) =>
          line.startsWith("delete"),
        );
        assert.deepEqual(carried, []);
        return `e400 went from active to purged in one run (${String(summary)}); the vendor was told of no delete`;
      },
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
