import { execFile, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { exampleType } from "./example-type.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");
const token = "example-vendor-token";

interface VendorItem {
  id: string;
  title?: string;
  url?: string;
  note?: string;
  created: string;
  updated?: string;
  deleted?: boolean;
}

interface VendorWrite {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
  idempotencyKey: string | undefined;
}

function withoutNulls(
  body: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(body ?? {}).filter(([, value]) => value !== null),
  );
}

let marfa: ScriptedServer;
let vendor: Server;
let vendorUrl: string;
let vendorCalls: string[];
let items: VendorItem[];
let writes: VendorWrite[];
let refuseNextWrite: number | undefined;
let refuseNextPut: number | undefined;
let loseNext: string | undefined;
let allowed: number;
let readOnlyToken: boolean;
let unlisted: Set<string>;
let failLookup: Set<string>;
let forbidden: Set<string>;
let tokenEnded: boolean;

beforeEach(async () => {
  marfa = await new ScriptedServer("example", {
    types: ["example.item"],
  }).start();
  marfa.installType(exampleType());
  items = [];
  writes = [];
  refuseNextWrite = undefined;
  refuseNextPut = undefined;
  loseNext = undefined;
  allowed = Infinity;
  readOnlyToken = false;
  unlisted = new Set();
  failLookup = new Set();
  forbidden = new Set();
  tokenEnded = false;
  let made = 0;
  const madeByKey = new Map<string, string>();
  // A day behind the scripted server's clock, so a change in Marfa is later
  // than the vendor's.
  let vendorClock = Date.parse("2026-09-24T00:00:00.000Z");
  const stamp = (): string => {
    vendorClock += 1000;
    return new Date(vendorClock).toISOString();
  };
  vendorCalls = [];
  vendor = createServer((req, res) => {
    vendorCalls.push(`${req.method ?? ""} ${req.url ?? ""}`);
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (tokenEnded || req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end();
        return;
      }
      allowed -= 1;
      if (allowed < 0) {
        res.writeHead(429).end();
        return;
      }
      if (readOnlyToken && req.method !== "GET") {
        res.writeHead(403).end();
        return;
      }
      const named = /^\/items\/(.+)$/.exec(req.url ?? "/")?.[1];
      if (named !== undefined && forbidden.has(decodeURIComponent(named))) {
        res.writeHead(403).end();
        return;
      }
      // What follows still lands: only its answer is lost.
      if (loseNext === req.method) {
        loseNext = undefined;
        res.destroy();
      }
      const text = Buffer.concat(chunks).toString("utf8");
      const body =
        text === "" ? undefined : (JSON.parse(text) as Record<string, unknown>);
      const path = req.url ?? "/";
      const method = req.method ?? "GET";
      const one = /^\/items\/(.+)$/.exec(path);
      if (method === "GET" && one !== null) {
        if (failLookup.has(decodeURIComponent(one[1] ?? ""))) {
          res.writeHead(500).end();
          return;
        }
        const found = items.find(
          (item) => item.id === decodeURIComponent(one[1] ?? ""),
        );
        if (found === undefined) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(found));
        return;
      }
      if (method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            account: "acct",
            items: items.filter((item) => !unlisted.has(item.id)),
          }),
        );
        return;
      }
      const idempotencyKey = req.headers["idempotency-key"];
      writes.push({
        method,
        path,
        body,
        idempotencyKey:
          typeof idempotencyKey === "string" ? idempotencyKey : undefined,
      });
      if (method === "PUT" && refuseNextPut !== undefined) {
        res.writeHead(refuseNextPut).end();
        refuseNextPut = undefined;
        return;
      }
      if (refuseNextWrite !== undefined) {
        res.writeHead(refuseNextWrite).end();
        refuseNextWrite = undefined;
        return;
      }
      const id = decodeURIComponent(path.replace(/^\/items\/?/, ""));
      const ok = { "Content-Type": "application/json" };
      if (method === "POST") {
        const known =
          idempotencyKey === undefined
            ? undefined
            : madeByKey.get(String(idempotencyKey));
        if (known !== undefined) {
          res.writeHead(200, ok).end(JSON.stringify({ id: known }));
          return;
        }
        made += 1;
        const at = stamp();
        const item: VendorItem = {
          id: `made-${String(made)}`,
          ...(withoutNulls(body) as Partial<VendorItem>),
          created: at,
          updated: at,
        };
        items.push(item);
        if (idempotencyKey !== undefined) {
          madeByKey.set(String(idempotencyKey), item.id);
        }
        res.writeHead(200, ok).end(JSON.stringify({ id: item.id }));
        return;
      }
      const found = items.find((item) => item.id === id);
      if (found === undefined) {
        res.writeHead(404).end();
        return;
      }
      if (method === "DELETE") {
        found.deleted = true;
      } else {
        for (const [key, value] of Object.entries(body ?? {})) {
          if (value === null) Reflect.deleteProperty(found, key);
          else Reflect.set(found, key, value);
        }
      }
      found.updated = stamp();
      res.writeHead(200, ok).end(JSON.stringify({ id }));
    });
  });
  await new Promise<void>((done) => vendor.listen(0, "127.0.0.1", done));
  vendorUrl = `http://127.0.0.1:${String((vendor.address() as AddressInfo).port)}/`;
});

afterEach(async () => {
  await marfa.stop();
  vendor.closeAllConnections();
  await new Promise((done) => vendor.close(done));
});

const environment = (given: Record<string, unknown> = {}) =>
  marfa.processEnv({
    PATH: process.env["PATH"],
    MARFA_API_URL: marfa.url,
    MARFA_API_KEY: marfa.key,
    example_url: vendorUrl,
    example_token: token,
    ...given,
  });

async function once(
  given: Record<string, unknown> = {},
): Promise<{ code: number; output: string }> {
  try {
    const { stderr } = await run("node", [built, "--once"], {
      timeout: 30_000,
      env: environment(given),
    });
    return { code: 0, output: stderr };
  } catch (error) {
    const failed = error as { code: number; stderr: string };
    return { code: failed.code, output: failed.stderr };
  }
}

function listOf(count: number): VendorItem[] {
  return Array.from({ length: count }, (_, at) => ({
    id: String(at),
    title: `Item ${String(at)}`,
    created: "2026-09-01T10:00:00.000Z",
  }));
}

const deleted = (): number =>
  items.filter((item) => item.deleted === true).length;

const conditions = (): Record<string, string> =>
  marfa.problems.get("example") ?? {};

function confirmation(condition: string, setting: string): string {
  const held = conditions()[condition] ?? "";
  const value = new RegExp(`${setting}=(\\S+) for one run`).exec(held)?.[1];
  if (value === undefined) throw new Error(`nothing is held: ${held}`);
  return value;
}

describe("the template, run as a process", () => {
  it("writes its rows to the installed type, and nothing on a second run", async () => {
    items = [
      {
        id: "1",
        title: "One",
        url: "https://example.com/1",
        created: "2026-09-01T10:00:00.000Z",
      },
      {
        id: "2",
        title: "Two",
        note: "a note",
        created: "2026-09-02T10:00:00.000Z",
      },
    ];
    expect((await once()).code).toBe(0);
    expect(marfa.types.has("example.item")).toBe(true);
    expect(
      marfa.rows.map((row) => [row.source_id, row.tier, row.properties]),
    ).toEqual([
      [
        "acct:1",
        "feed",
        { example_id: "1", title: "One", url: "https://example.com/1" },
      ],
      ["acct:2", "feed", { example_id: "2", title: "Two", note: "a note" }],
    ]);
    expect(marfa.runs.at(-1)?.summary).toBe(
      "created 2, updated 0, archived 0, unchanged 0, skipped 0, pushed 0, its own writes 0, conflicts 0",
    );

    expect((await once()).code).toBe(0);
    expect(marfa.runs.at(-1)?.summary).toBe(
      "created 0, updated 0, archived 0, unchanged 2, skipped 0, pushed 0, its own writes 2, conflicts 0",
    );
    expect(writes).toEqual([]);
  });

  it("archives an item the vendor deleted, which needs no title to be", async () => {
    items = listOf(2);
    expect((await once()).code).toBe(0);
    items[1] = { id: "1", created: "2026-09-01T10:00:00.000Z", deleted: true };
    expect((await once()).code).toBe(0);
    expect(marfa.row("acct:1").state).toBe("archived");
    expect(marfa.runs.at(-1)?.summary).toMatch(/archived 1, /);
  });

  it("carries a row a person made to the vendor and links it, and a change and a trash back", async () => {
    items = [{ id: "1", title: "One", created: "2026-09-01T10:00:00.000Z" }];
    const theirs = marfa.insert(
      undefined,
      { title: "Theirs", note: "made in Marfa" },
      "example.item",
      "person",
    );
    expect((await once()).code).toBe(0);
    expect(writes).toEqual([
      {
        method: "POST",
        path: "/items",
        body: { title: "Theirs", url: null, note: "made in Marfa" },
        idempotencyKey: theirs.id,
      },
    ]);
    expect(marfa.byId(theirs.id).properties["example_id"]).toBe("made-1");
    expect(marfa.rows).toHaveLength(2);

    const mine = marfa.row("acct:1");
    marfa.edit(mine.id, { title: "One, edited in Marfa" });
    marfa.trash(theirs.id);
    writes.length = 0;
    expect((await once()).code).toBe(0);
    expect(writes).toEqual([
      {
        method: "PUT",
        path: "/items/1",
        body: { title: "One, edited in Marfa" },
        idempotencyKey: undefined,
      },
      {
        method: "DELETE",
        path: "/items/made-1",
        body: undefined,
        idempotencyKey: undefined,
      },
    ]);
    expect(items.find((item) => item.id === "1")?.title).toBe(
      "One, edited in Marfa",
    );
    expect(items.find((item) => item.id === "made-1")?.deleted).toBe(true);
    expect(marfa.runs.at(-1)?.summary).toMatch(/pushed 2, /);
    expect(marfa.rows).toHaveLength(2);
  });

  it("brings the vendor's item back when the row is restored, and deletes it again on a purge", async () => {
    items = [{ id: "1", title: "One", created: "2026-09-01T10:00:00.000Z" }];
    expect((await once()).code).toBe(0);
    const mine = marfa.row("acct:1");
    marfa.trash(mine.id);
    expect((await once()).code).toBe(0);
    expect(items[0]?.deleted).toBe(true);

    marfa.restore(mine.id);
    writes.length = 0;
    expect((await once()).code).toBe(0);
    expect(writes.map((write) => [write.method, write.path])).toEqual([
      ["PUT", "/items/1"],
    ]);
    expect(writes[0]?.body).toEqual({ deleted: false });
    expect(items[0]?.deleted).toBe(false);
    expect(marfa.row("acct:1").state).toBe("active");
    expect(marfa.runs.at(-1)?.summary).toMatch(/archived 0, .*pushed 1/);

    marfa.trash(mine.id);
    marfa.purge("acct:1");
    writes.length = 0;
    expect((await once()).code).toBe(0);
    expect(writes.map((write) => [write.method, write.path])).toEqual([
      ["DELETE", "/items/1"],
    ]);
    expect(marfa.rows).toHaveLength(0);
  });

  it("brings the vendor's item back when the row is restored and edited before the next run", async () => {
    items = [{ id: "1", title: "One", created: "2026-09-01T10:00:00.000Z" }];
    expect((await once()).code).toBe(0);
    const mine = marfa.row("acct:1");
    marfa.trash(mine.id);
    expect((await once()).code).toBe(0);
    marfa.restore(mine.id);
    marfa.edit(mine.id, { title: "One, back" });
    writes.length = 0;
    expect((await once()).code).toBe(0);
    expect(
      writes.map((write) => [write.method, write.body?.["deleted"]]),
    ).toEqual([["PUT", false]]);
    expect(items[0]?.deleted).toBe(false);
    expect((await once()).code).toBe(0);
    expect(marfa.row("acct:1").state).toBe("active");
  });

  it("keeps a restored row whose item the vendor no longer has, and says that it waits", async () => {
    items = listOf(2);
    expect((await once()).code).toBe(0);
    const row = marfa.row("acct:0");
    marfa.trash(row.id);
    expect((await once()).code).toBe(0);
    items = items.slice(1);
    marfa.restore(row.id);
    expect((await once()).code).toBe(0);
    expect((await once()).code).toBe(0);
    expect(marfa.byId(row.id).state).toBe("active");
    expect(conditions()[`change-refused:${row.id}`]).toContain("404");
  });

  it("keeps a change the vendor refuses, unsent until the row changes, and the run lands", async () => {
    items = [{ id: "1", title: "One", created: "2026-09-01T10:00:00.000Z" }];
    expect((await once()).code).toBe(0);
    const mine = marfa.row("acct:1");
    marfa.edit(mine.id, { title: "One, refused" });
    refuseNextWrite = 422;
    expect((await once()).code).toBe(0);
    expect(marfa.runs.at(-1)?.outcome).toBe("succeeded");
    expect(marfa.runs.at(-1)?.summary).toContain(
      `the change to ${mine.id} was refused, so it waits until the row changes in Marfa: the example vendor answered 422`,
    );
    writes.length = 0;
    expect((await once()).code).toBe(0);
    expect(writes).toEqual([]);
    expect(marfa.byId(mine.id).properties["title"]).toBe("One, refused");
    marfa.edit(mine.id, { title: "One, taken" });
    expect((await once()).code).toBe(0);
    expect(items[0]?.title).toBe("One, taken");
  });

  it("sends an edit again on the next run where the vendor answered 503, and never takes the vendor's old value over it", async () => {
    items = [{ id: "1", title: "One", created: "2026-09-01T10:00:00.000Z" }];
    expect((await once()).code).toBe(0);
    const mine = marfa.row("acct:1");
    marfa.edit(mine.id, { title: "One, edited" });
    refuseNextWrite = 503;
    expect((await once()).code).toBe(0);
    expect(marfa.runs.at(-1)?.outcome).toBe("succeeded");
    expect(marfa.runs.at(-1)?.summary).toContain(
      "1 change waits: the example vendor answered 503",
    );
    expect(items[0]?.title).toBe("One");
    expect((await once()).code).toBe(0);
    expect(items[0]?.title).toBe("One, edited");
    expect(marfa.byId(mine.id).properties["title"]).toBe("One, edited");
  });

  it("deletes on the next run where the vendor answered a trash with 429", async () => {
    items = [{ id: "1", title: "One", created: "2026-09-01T10:00:00.000Z" }];
    expect((await once()).code).toBe(0);
    marfa.trash(marfa.row("acct:1").id);
    refuseNextWrite = 429;
    expect((await once()).code).toBe(0);
    expect(items[0]?.deleted).toBeUndefined();
    expect((await once()).code).toBe(0);
    expect(items[0]?.deleted).toBe(true);
  });

  it("sends a create the vendor refused again under a key of its own once the row changes", async () => {
    const theirs = marfa.insert(
      undefined,
      { title: "Theirs" },
      "example.item",
      "person",
    );
    refuseNextWrite = 422;
    expect((await once()).code).toBe(0);
    expect(items).toEqual([]);
    marfa.edit(theirs.id, { title: "Theirs, shorter" });
    expect((await once()).code).toBe(0);
    const keys = writes
      .filter((write) => write.method === "POST")
      .map((write) => write.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(theirs.id);
    expect(keys[1]).not.toBe(theirs.id);
    expect(marfa.byId(theirs.id).properties["example_id"]).toBe("made-1");
  });

  it("sends what the row holds now after a create the vendor answers with what an earlier try made", async () => {
    const theirs = marfa.insert(
      undefined,
      { title: "Theirs", note: "Cleared since" },
      "example.item",
      "person",
    );
    marfa.refuseNext(`PATCH /items/${theirs.id}`, 503, "unavailable");
    expect((await once()).code).not.toBe(0);
    expect(items.map((item) => item.title)).toEqual(["Theirs"]);
    marfa.edit(theirs.id, { title: "Theirs, edited", note: undefined });
    expect((await once()).code).toBe(0);
    expect(items).toMatchObject([{ title: "Theirs, edited" }]);
    expect(items[0]).not.toHaveProperty("note");
    expect((await once()).code).toBe(0);
    expect(marfa.byId(theirs.id).properties).toEqual({
      example_id: "made-1",
      title: "Theirs, edited",
    });
  });

  it("makes one item and one row where the answer to a create is lost, and reads in the other new items meanwhile", async () => {
    items = listOf(1);
    expect((await once()).code).toBe(0);
    items.push({ ...items[0], id: "new", created: "2026-09-02" });
    const theirs = marfa.insert(
      undefined,
      { title: "Theirs" },
      "example.item",
      "person",
    );
    loseNext = "POST";
    expect((await once()).code).toBe(0);
    expect(marfa.rows.map((row) => row.properties["example_id"])).toEqual([
      "0",
      undefined,
      "new",
    ]);
    expect(conditions()["unclaimed"]).toContain(theirs.id);
    expect((await once()).code).toBe(0);
    expect(marfa.byId(theirs.id).properties["example_id"]).toBe("made-1");
    expect([items.length, marfa.rows.length]).toEqual([3, 3]);
    expect(conditions()).toEqual({});
  });

  it("deletes what a create with no answer made once its row is in the bin, brings it back with the row, and asks nothing for one the vendor refused", async () => {
    const make = (title: string) =>
      marfa.insert(undefined, { title }, "example.item", "person");
    const refused = make("Refused");
    refuseNextWrite = 422;
    expect((await once()).code).toBe(0);
    const lost = make("Lost");
    loseNext = "POST";
    expect((await once()).code).toBe(0);
    marfa.trash(refused.id);
    marfa.trash(lost.id);
    writes.length = 0;
    expect((await once()).code).toBe(0);
    expect(writes.map((write) => [write.method, write.path])).toEqual([
      ["POST", "/items"],
      ["DELETE", "/items/made-1"],
    ]);
    expect((await once()).code).toBe(0);
    expect(items.map((item) => item.deleted)).toEqual([true]);
    expect(marfa.rows.filter((row) => row.state === "active")).toEqual([]);

    marfa.restore(lost.id);
    expect((await once()).code).toBe(0);
    expect(items.map((item) => item.deleted)).toEqual([false]);
  });

  it("links a replayed create before updating it, so a refused update leaves one item, linked", async () => {
    const theirs = marfa.insert(
      undefined,
      { title: "Theirs" },
      "example.item",
      "person",
    );
    marfa.refuseNext(`PATCH /items/${theirs.id}`, 503, "unavailable");
    expect((await once()).code).not.toBe(0);
    marfa.edit(theirs.id, { title: "Theirs, edited" });
    refuseNextPut = 422;
    expect((await once()).code).toBe(0);
    expect(marfa.byId(theirs.id).properties["example_id"]).toBe("made-1");
    marfa.edit(theirs.id, { title: "Theirs, edited again" });
    expect((await once()).code).toBe(0);
    expect(items.map((item) => [item.id, item.title])).toEqual([
      ["made-1", "Theirs, edited again"],
    ]);
    expect(marfa.byId(theirs.id).properties["example_id"]).toBe("made-1");
  });

  it("exits 4 when the vendor refuses the token, naming the setting and never its value", async () => {
    const { code, output } = await once({ example_token: "wrong-token-value" });
    expect(code).toBe(4);
    expect(marfa.runs.at(-1)?.outcome).toBe("failed");
    expect(marfa.runs.at(-1)?.error).toContain("example_token");
    expect(output).toContain("example_token");
    expect(output).not.toContain("wrong-token-value");
  });

  it("leaves out an item with no title and says so on every run it lasts", async () => {
    items = [
      { id: "1", title: "One", created: "2026-09-01T10:00:00.000Z" },
      { id: "2", created: "2026-09-02T10:00:00.000Z" },
    ];
    expect((await once()).code).toBe(0);
    expect(marfa.rows.map((row) => row.source_id)).toEqual(["acct:1"]);
    expect(marfa.runs.at(-1)?.summary).toContain("an item has no title");
    expect((await once()).code).toBe(0);
    expect(marfa.runs).toHaveLength(2);
    expect(marfa.runs.at(-1)?.summary).toContain("unchanged 1");
    expect(marfa.runs.at(-1)?.summary).toContain("an item has no title");
  });

  it("sends no edit over an item that lost its title, listed or not, and counts both", async () => {
    items = listOf(2);
    expect((await once()).code).toBe(0);
    unlisted.add("1");
    for (const item of items) {
      delete item.title;
      item.note = "Newer";
      marfa.edit(marfa.row(`acct:${item.id}`).id, { note: "Edited" });
    }
    expect((await once()).code).toBe(0);
    expect(conditions()["untitled"]).toContain("2 items");
    expect(writes).toEqual([]);
  });

  it("clears at the vendor what was cleared in Marfa, and keeps it cleared", async () => {
    items = [
      {
        id: "1",
        title: "One",
        note: "a note",
        created: "2026-09-01T10:00:00.000Z",
        updated: "2026-09-01T10:00:00.000Z",
      },
    ];
    expect((await once()).code).toBe(0);
    const mine = marfa.row("acct:1");
    marfa.rewrite("acct:1", { example_id: "1", title: "One" });
    writes.length = 0;
    expect((await once()).code).toBe(0);
    expect(writes[0]?.body).toEqual({ note: null });
    expect(items[0]).not.toHaveProperty("note");
    expect((await once()).code).toBe(0);
    expect(marfa.byId(mine.id).properties).toEqual({
      example_id: "1",
      title: "One",
    });
    expect(marfa.runs.at(-1)?.summary).toMatch(/^created 0, updated 0, /);
  });

  it("never clears at the vendor a field the owner's mapping leaves out", async () => {
    items = listOf(1);
    Object.assign(items[0] ?? {}, { note: "Kept at the vendor" });
    marfa.mapping = {
      version: 1,
      kinds: {
        item: {
          enabled: true,
          target_type: "example.item",
          tier: "feed",
          fields: { title: { from: "title" }, url: { from: "url" } },
        },
      },
      rewrites: [],
    };
    marfa.saveMapping();
    expect((await once()).code).toBe(0);
    const { id } = marfa.row("acct:0");
    marfa.edit(id, { title: "Edited" });
    expect((await once()).code).toBe(0);
    marfa.trash(id);
    expect((await once()).code).toBe(0);
    marfa.restore(id);
    const theirs = marfa.insert(
      undefined,
      { title: "Theirs" },
      "example.item",
      "person",
    );
    marfa.refuseNext(`PATCH /items/${theirs.id}`, 503, "unavailable");
    expect((await once()).code).not.toBe(0);
    Object.assign(items[1] ?? {}, { note: "Added at the vendor" });
    expect((await once()).code).toBe(0);
    expect(items).toMatchObject([
      { title: "Edited", note: "Kept at the vendor", deleted: false },
      { title: "Theirs", note: "Added at the vendor" },
    ]);
  });

  it("keeps at the vendor a field that the owner's mapping moved after a create with no answer", async () => {
    const note = "https://example.com/mine";
    const mapped = (fields: Record<string, { from: string }>): void => {
      marfa.mapping = {
        version: marfa.mapping.version + 1,
        kinds: {
          item: {
            enabled: true,
            target_type: "example.item",
            tier: "feed",
            fields,
          },
        },
        rewrites: [],
      };
      marfa.saveMapping();
    };
    mapped({ title: { from: "title" }, note: { from: "note" } });
    const { id } = marfa.insert(
      undefined,
      { title: "Mine", note },
      "example.item",
      "person",
    );
    loseNext = "POST";
    expect((await once()).code).toBe(0);
    mapped({ title: { from: "title" }, url: { from: "note" } });
    marfa.edit(id, { title: "Mine, edited" });
    expect((await once()).code).toBe(0);
    expect(items).toMatchObject([
      { id: "made-1", title: "Mine, edited", note },
    ]);
    expect(marfa.byId(id).properties).toMatchObject({
      example_id: "made-1",
      url: note,
    });
  });

  it("keeps what somebody changed at the vendor after a create with no answer", async () => {
    const { id } = marfa.insert(
      undefined,
      { title: "Mine", note: "https://example.com/mine" },
      "example.item",
      "person",
    );
    loseNext = "POST";
    expect((await once()).code).toBe(0);
    const theirs = {
      note: "https://example.com/theirs",
      updated: new Date(Date.now() + 1000).toISOString(),
    };
    Object.assign(items[0] ?? {}, theirs);
    marfa.edit(id, { title: "Mine, edited" });
    expect((await once()).code).toBe(0);
    const now = { title: "Mine, edited", note: theirs.note };
    expect(items).toMatchObject([{ id: "made-1", ...now }]);
    expect(marfa.byId(id).properties).toMatchObject(now);
  });

  it("keeps what somebody changed at the vendor though the look at what the create made fails", async () => {
    const { id } = marfa.insert(
      undefined,
      { title: "Mine", note: "https://example.com/mine" },
      "example.item",
      "person",
    );
    loseNext = "POST";
    expect((await once()).code).toBe(0);
    const theirs = {
      note: "https://example.com/theirs",
      updated: new Date(Date.now() + 1000).toISOString(),
    };
    Object.assign(items[0] ?? {}, theirs);
    // A link written before the look would make the row the later one.
    marfa.advance(Date.now() + 5000 - marfa.time);
    failLookup.add("made-1");
    await once();
    failLookup.delete("made-1");
    expect((await once()).code).toBe(0);
    const now = { title: "Mine", note: theirs.note };
    expect(items).toMatchObject([{ id: "made-1", ...now }]);
    expect(marfa.byId(id).properties).toMatchObject(now);
  });

  it("makes no second item where the vendor doesn't show what a create made yet", async () => {
    const { id } = marfa.insert(
      undefined,
      { title: "Mine" },
      "example.item",
      "person",
    );
    loseNext = "POST";
    expect((await once()).code).toBe(0);
    const late = items.splice(0);
    expect((await once()).code).toBe(0);
    items.push(...late);
    expect((await once()).code).toBe(0);
    marfa.edit(id, { title: "Mine, edited" });
    expect((await once()).code).toBe(0);
    expect(items).toMatchObject([{ id: "made-1", title: "Mine, edited" }]);
    expect(marfa.rows).toHaveLength(1);
  });

  it("counts a plain edit as no conflict when the vendor lists the item unchanged", async () => {
    items = [
      {
        id: "1",
        title: "One",
        created: "2026-09-01T10:00:00.000Z",
        updated: "2026-09-01T10:00:00.000Z",
      },
    ];
    expect((await once()).code).toBe(0);
    marfa.edit(marfa.row("acct:1").id, { title: "One, edited in Marfa" });
    expect((await once()).code).toBe(0);
    expect(marfa.runs.at(-1)?.summary).toBe(
      "created 0, updated 0, archived 0, unchanged 1, skipped 0, pushed 1, its own writes 1, conflicts 0",
    );
    expect(items[0]?.title).toBe("One, edited in Marfa");
  });

  it("carries a second edit made after a carried one, and counts no conflict on the vendor's copy of the first", async () => {
    items = [
      {
        id: "1",
        title: "One",
        created: "2026-09-01T10:00:00.000Z",
        updated: "2026-09-01T10:00:00.000Z",
      },
    ];
    expect((await once()).code).toBe(0);
    const mine = marfa.row("acct:1");
    marfa.edit(mine.id, { title: "A" });
    expect((await once()).code).toBe(0);
    expect(items[0]?.title).toBe("A");
    marfa.edit(mine.id, { title: "B" });
    expect((await once()).code).toBe(0);
    expect(items[0]?.title).toBe("B");
    expect(marfa.byId(mine.id).properties["title"]).toBe("B");
    expect(marfa.runs.at(-1)?.summary).toBe(
      "created 0, updated 0, archived 0, unchanged 1, skipped 0, pushed 1, its own writes 0, conflicts 0",
    );
    expect((await once()).code).toBe(0);
    expect(marfa.runs.at(-1)?.summary).toMatch(
      /^created 0, updated 0, archived 0, unchanged 1, skipped 0, pushed 0, its own writes 0, conflicts 0$/,
    );
  });

  it("takes an item already gone as deleted, sends one create under a repeated key, and names a link another row carries", async () => {
    items = [{ id: "1", title: "One", created: "2026-09-01T10:00:00.000Z" }];
    expect((await once()).code).toBe(0);
    marfa.trash(marfa.row("acct:1").id);
    refuseNextWrite = 404;
    expect((await once()).code).toBe(0);
    expect(marfa.runs.at(-1)?.summary).toMatch(
      /pushed 1, its own writes 1, conflicts 0$/,
    );

    const theirs = marfa.insert(
      undefined,
      { title: "Theirs" },
      "example.item",
      "person",
    );
    marfa.refuseNext(`PATCH /items/${theirs.id}`, 503, "unavailable");
    expect((await once()).code).not.toBe(0);
    expect((await once()).code).toBe(0);
    expect(writes.filter((write) => write.method === "POST")).toHaveLength(2);
    expect(items.filter((item) => item.title === "Theirs")).toHaveLength(1);
    expect(marfa.byId(theirs.id).properties["example_id"]).toBe("made-1");

    const holder = marfa.insert(
      undefined,
      { title: "Holder", example_id: "made-2" },
      "example.item",
      "person",
    );
    const taken = marfa.insert(
      undefined,
      { title: "Taken" },
      "example.item",
      "person",
    );
    expect((await once()).code).toBe(0);
    expect(marfa.byId(taken.id).properties["example_id"]).toBeUndefined();
    expect(marfa.runs.at(-1)?.summary).toContain(
      `the link made-2 is already carried by ${holder.id}`,
    );
  });

  it("exits 4 on a refused token during a push, and offers the change again", async () => {
    items = listOf(1);
    expect((await once()).code).toBe(0);
    marfa.edit(marfa.row("acct:0").id, { title: "Edited" });
    refuseNextWrite = 401;
    expect((await once()).code).toBe(4);
    expect(marfa.runs.at(-1)?.outcome).toBe("failed");
    expect(items[0]?.title).toBe("Item 0");
    expect((await once()).code).toBe(0);
    expect(items[0]?.title).toBe("Edited");
  });

  it("exits 4 where the token may not make an item, and sends each change under one that may", async () => {
    items = listOf(1);
    expect((await once()).code).toBe(0);
    marfa.edit(marfa.row("acct:0").id, { title: "Edited" });
    readOnlyToken = true;
    expect((await once()).code).toBe(0);
    expect(Object.values(conditions()).join()).toContain("403");
    marfa.insert(undefined, { title: "Theirs" }, "example.item", "person");
    expect((await once()).code).toBe(4);
    expect(marfa.runs.at(-1)?.error).toContain("example_token");
    readOnlyToken = false;
    expect((await once()).code).toBe(0);
    expect(items.map((item) => item.title)).toEqual(["Edited", "Theirs"]);
  });

  it("goes on past an item this account may not change, and says which row waits", async () => {
    items = listOf(2);
    expect((await once()).code).toBe(0);
    const [barred, open] = [marfa.row("acct:0"), marfa.row("acct:1")];
    marfa.edit(barred.id, { title: "Barred, edited" });
    marfa.edit(open.id, { title: "Open, edited" });
    forbidden.add("0");
    expect((await once()).code).toBe(0);
    expect(items.map((item) => item.title)).toEqual(["Item 0", "Open, edited"]);
    expect(Object.values(conditions()).join()).toContain(barred.id);
    expect(marfa.byId(barred.id).properties["title"]).toBe("Barred, edited");
  });

  it("goes on past an unlisted item this account may not read, keeping its row, and sends no edit over it", async () => {
    items = listOf(2);
    expect((await once()).code).toBe(0);
    const row = marfa.row("acct:0");
    unlisted.add("0");
    forbidden.add("0");
    items[0] = { ...items[0], id: "0", note: "Newer", created: "2026-09-01" };
    marfa.edit(row.id, { title: "Edited" });
    expect((await once()).code).toBe(0);
    expect(marfa.byId(row.id).state).toBe("active");
    expect(conditions()["unreadable"]).toContain("1 item");
    expect(writes).toEqual([]);
    forbidden.clear();
    expect((await once()).code).toBe(0);
    expect(items[0]).toMatchObject({ title: "Edited", note: "Newer" });
    expect(conditions()).toEqual({});
  });

  it("holds a large batch of deletes until the owner confirms it", async () => {
    items = listOf(30);
    expect((await once()).code).toBe(0);
    for (const row of marfa.rows.slice(0, 25)) marfa.trash(row.id);
    expect((await once()).code).toBe(1);
    expect(deleted()).toBe(0);
    expect(conditions()["deletes-held"]).toContain(
      "25 of the 30 items in the account",
    );
    const value = confirmation("deletes-held", "example_confirm_deletes");
    expect((await once({ example_confirm_deletes: value })).code).toBe(0);
    expect(deleted()).toBe(25);
    expect(conditions()).toEqual({});
  });

  it("holds the last few of a large batch until the owner confirms them", async () => {
    items = listOf(30);
    expect((await once()).code).toBe(0);
    const trashed = marfa.rows.slice(0, 25);
    for (const row of trashed) marfa.trash(row.id);
    expect((await once()).code).toBe(1);
    for (const row of trashed.slice(5)) marfa.restore(row.id);
    expect((await once()).code).toBe(1);
    expect(deleted()).toBe(0);
    const value = confirmation("deletes-held", "example_confirm_deletes");
    expect((await once({ example_confirm_deletes: value })).code).toBe(0);
    expect(deleted()).toBe(5);
  });

  it("goes on after the vendor refuses each delete of a large batch", async () => {
    items = listOf(30);
    expect((await once()).code).toBe(0);
    for (const row of marfa.rows.slice(0, 25)) marfa.trash(row.id);
    for (const { id } of items.slice(0, 25)) forbidden.add(id);
    expect((await once()).code).toBe(1);
    const value = confirmation("deletes-held", "example_confirm_deletes");
    expect((await once({ example_confirm_deletes: value })).code).toBe(0);
    expect((await once()).code).toBe(0);
    expect(Object.values(conditions()).join()).toContain(
      "waits until the row is restored in Marfa: the example vendor answered 403",
    );
  });

  it("holds a large batch of deletes of items the listing leaves out", async () => {
    items = listOf(30);
    expect((await once()).code).toBe(0);
    for (const row of marfa.rows.slice(0, 25)) marfa.trash(row.id);
    for (const { id } of items.slice(0, 25)) unlisted.add(id);
    expect((await once()).code).toBe(1);
    expect(deleted()).toBe(0);
  });

  it("asks nothing about purges of what the vendor lists as deleted", async () => {
    items = listOf(30);
    expect((await once()).code).toBe(0);
    for (const row of marfa.rows.slice(0, 25)) marfa.trash(row.id);
    for (const item of items.slice(0, 25)) {
      item.deleted = true;
      marfa.purge(`acct:${item.id}`);
    }
    expect((await once()).code).toBe(0);
    expect(conditions()).toEqual({});
  });

  it("finishes more purges than the vendor takes requests in a run", async () => {
    items = listOf(300);
    expect((await once()).code).toBe(0);
    for (const { id } of items.splice(0, 60)) {
      marfa.trash(marfa.row(`acct:${id}`).id);
      marfa.purge(`acct:${id}`);
    }
    for (let runs = 0; runs < 2; runs += 1) {
      allowed = 40;
      expect((await once()).code).toBe(0);
    }
    expect(conditions()).toEqual({});
  });

  it("holds a large batch of archives until the owner confirms it", async () => {
    items = listOf(30);
    expect((await once()).code).toBe(0);
    const archived = (): number =>
      marfa.rows.filter((row) => row.state === "archived").length;
    items = items.slice(25);
    expect((await once()).code).toBe(0);
    expect(archived()).toBe(0);
    const value = confirmation("archives-held", "example_confirm_archives");
    expect((await once({ example_confirm_archives: value })).code).toBe(0);
    expect(archived()).toBe(25);
    expect(conditions()).toEqual({});
  });

  it("carries nothing for a row a person archived", async () => {
    items = [{ id: "1", title: "One", created: "2026-09-01T10:00:00.000Z" }];
    expect((await once()).code).toBe(0);
    marfa.transition(marfa.row("acct:1").id, "archived");
    expect((await once()).code).toBe(0);
    expect(writes).toEqual([]);
    expect(marfa.runs.at(-1)?.summary).toMatch(/pushed 1, /);
  });

  it("stops the run without its token, naming the setting, exits 4 and writes nothing", async () => {
    items = [{ id: "1", title: "One", created: "2026-09-01T10:00:00.000Z" }];
    const { code, output } = await once({ example_token: undefined });
    expect(code).toBe(4);
    expect(output).toContain("Access token (example_token)");
    expect(marfa.rows).toEqual([]);
    expect(vendorCalls).toEqual([]);
    expect((await once()).code).toBe(0);
    expect(marfa.rows.length).toBe(1);
  });

  it("archives an item the vendor no longer lists and no longer has", async () => {
    items = listOf(2);
    expect((await once()).code).toBe(0);
    items = items.slice(0, 1);
    expect((await once()).code).toBe(0);
    expect(marfa.row("acct:1").state).toBe("archived");
    expect(marfa.runs.at(-1)?.summary).toMatch(/archived 1, /);
  });

  it("leaves an item the listing left out but the vendor still has", async () => {
    items = [
      { id: "1", title: "One", created: "2026-09-01T10:00:00.000Z" },
      { id: "2", title: "Two", created: "2026-09-02T10:00:00.000Z" },
    ];
    expect((await once()).code).toBe(0);
    unlisted.add("2");
    expect((await once()).code).toBe(0);
    expect(marfa.row("acct:2").state).toBe("active");
    expect(marfa.runs.at(-1)?.summary).toMatch(/archived 0, /);
  });

  it("looks up what the listing leaves out on the schedule alone", async () => {
    items = listOf(2);
    expect((await once()).code).toBe(0);
    unlisted.add("0");
    const row = marfa.row("acct:0");
    const child = spawn(
      "node",
      [built, "--every", "1h", "--look-every", "1s"],
      {
        stdio: "ignore",
        env: environment(),
      },
    );
    try {
      await vi.waitFor(
        () => {
          expect(marfa.runs).toHaveLength(2);
        },
        { timeout: 20_000 },
      );
      marfa.edit(row.id, { title: "Edited" });
      await vi.waitFor(
        () => {
          expect(marfa.runs).toHaveLength(3);
        },
        { timeout: 20_000 },
      );
    } finally {
      child.kill();
    }
    expect(vendorCalls.filter((call) => call === "GET /items/0")).toHaveLength(
      1,
    );
    expect(writes).toEqual([]);
    expect((await once()).code).toBe(0);
    expect(items[0]?.title).toBe("Edited");
  });

  it("reads an item the listing left out before it sends an edit of it", async () => {
    items = listOf(2);
    expect((await once()).code).toBe(0);
    const row = marfa.row("acct:0");
    unlisted.add("0");
    items[0] = { ...items[0], id: "0", note: "Newer", created: "2026-09-01" };
    marfa.edit(row.id, { title: "Edited" });
    expect((await once()).code).toBe(0);
    expect(items[0]).toMatchObject({ title: "Edited", note: "Newer" });
    expect(marfa.byId(row.id).properties).toMatchObject({
      title: "Edited",
      note: "Newer",
    });
  });

  it("keeps the row of an item whose lookup failed, and archives the rest that is gone", async () => {
    items = listOf(4);
    expect((await once()).code).toBe(0);
    items = items.slice(0, 2);
    failLookup.add("2");
    expect((await once()).code).toBe(0);
    expect(marfa.rows.map((row) => row.state)).toEqual([
      "active",
      "active",
      "active",
      "archived",
    ]);
    expect(conditions()["unreadable"]).toContain("1 item");
  });

  it("fails the run, to be tried again, when the vendor does not answer a read", async () => {
    items = [{ id: "1", title: "One", created: "2026-09-01T10:00:00.000Z" }];
    loseNext = "GET";
    const { code, output } = await once();
    expect(code).toBe(1);
    expect(output).toContain("the example vendor did not answer");
    expect(marfa.runs.at(-1)?.outcome).toBe("failed");
    expect((await once()).code).toBe(0);
    expect(marfa.rows.map((row) => row.source_id)).toEqual(["acct:1"]);
  });

  it("waits a change to the next run when the vendor does not answer a write", async () => {
    items = [{ id: "1", title: "One", created: "2026-09-01T10:00:00.000Z" }];
    expect((await once()).code).toBe(0);
    const mine = marfa.row("acct:1");
    marfa.edit(mine.id, { title: "One, edited" });
    loseNext = "PUT";
    expect((await once()).code).toBe(0);
    expect(marfa.runs.at(-1)?.outcome).toBe("succeeded");
    expect(marfa.runs.at(-1)?.summary).toContain(
      "1 change waits: the example vendor did not answer",
    );
    expect((await once()).code).toBe(0);
    expect(items[0]?.title).toBe("One, edited");
    expect(conditions()).toEqual({});
  });

  it.each([
    ["an address that is not one", { example_url: "not an address" }],
    [
      "an address that is not the vendor's",
      { example_url: "https://api.example.com.vendor.example" },
    ],
  ])("stops the run, exits 4 and writes nothing, on %s", async (_, given) => {
    items = [{ id: "1", title: "One", created: "2026-09-01T10:00:00.000Z" }];
    const { code, output } = await once(given);
    expect(code).toBe(4);
    expect(output).toContain("the connector cannot run with its settings: ");
    expect(output).toContain("example_url");
    expect(marfa.rows).toEqual([]);
    expect(vendorCalls).toEqual([]);
  });

  it.each(["", "/"])(
    "reaches the same place on a base address ending in %j",
    async (ending) => {
      const reached: string[] = [];
      const prefixed = createServer((req, res) => {
        reached.push(`${req.method ?? ""} ${req.url ?? ""}`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            account: "acct",
            items: [
              { id: "1", title: "One", created: "2026-09-01T10:00:00.000Z" },
            ],
          }),
        );
      });
      await new Promise<void>((done) => prefixed.listen(0, "127.0.0.1", done));
      try {
        const port = String((prefixed.address() as AddressInfo).port);
        const { code } = await once({
          example_url: `http://127.0.0.1:${port}/api${ending}`,
        });
        expect(code).toBe(0);
        expect(reached).toEqual(["GET /api/items"]);
        expect(marfa.rows.map((row) => row.source_id)).toEqual(["acct:1"]);
      } finally {
        prefixed.closeAllConnections();
        await new Promise((done) => prefixed.close(done));
      }
    },
  );
});
