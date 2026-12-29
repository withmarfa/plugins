import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { resolve } from "node:path";
import { createClient, type MarfaClient } from "@withmarfa/client";
import type { Entry } from "@withmarfa/connector";
import { check } from "./check.js";
import { Proxy } from "./checkpoint.js";
import {
  ConnectorUnderProof,
  item,
  registration,
  rowsOf,
  trash,
  purge,
  type Item,
} from "./connector.js";
import { connectorKey } from "./host.js";
import { ProofServer } from "./server.js";

const entry = resolve(import.meta.dirname, "watch-checkpoint-connector.js");
const one = (id = "one", link = id): Entry => ({
  source_id: id,
  properties: { title: "Vendor title", note: "Vendor note", vendor_id: link },
});
function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}
const agreements = (request: { method: string; path: string }) =>
  request.method === "POST" && request.path.endsWith("/agreements");
const states = (request: { method: string; path: string }) =>
  request.method === "PUT" && request.path.endsWith("/state");
function side(properties: Record<string, unknown>) {
  return Object.fromEntries(
    ["title", "note", "vendor_id"].map((field) => [
      field,
      createHash("sha1")
        .update(JSON.stringify(properties[field]))
        .digest("hex")
        .slice(0, 16),
    ]),
  );
}
interface Push {
  kind: string;
  changed: string[];
  item: Item;
}
interface Event {
  stage: string;
  result?: { committed: boolean; reason?: string };
}
class Control {
  entries: Entry[] = [one()];
  checkpoint = true;
  archived: string[] = [];
  mode: "accept" | "refused" | "declined" | "unreachable" = "accept";
  pushes: Push[] = [];
  answerProperties: Record<string, unknown> = {};
  events: Event[] = [];
  observe: (event: Event) => Promise<void> | void = () => undefined;
  error: unknown;
  url = "";
  readonly server = createServer((req, res) => {
    void this.answer(req, res).catch((error: unknown) => {
      this.error = error;
      res.destroy();
    });
  });
  private async answer(req: IncomingMessage, res: ServerResponse) {
    let text = "";
    for await (const chunk of req) text += (chunk as Buffer).toString();
    res.setHeader("Content-Type", "application/json");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.url === "/entries")
      res.end(
        JSON.stringify({
          entries: this.entries,
          archived: this.archived,
          checkpoint: this.checkpoint,
        }),
      );
    else if (req.url === "/observe") {
      const event = JSON.parse(text) as Event;
      this.events.push(event);
      await this.observe(event);
      res.end("{}");
    } else if (req.url === "/push") {
      const pushed = JSON.parse(text) as Push;
      this.pushes.push(pushed);
      res.statusCode = {
        accept: 200,
        refused: 400,
        declined: 409,
        unreachable: 503,
      }[this.mode];
      const found = this.entries.find(
        (value) =>
          value.properties["vendor_id"] === pushed.item.properties["vendor_id"],
      );
      if (this.mode === "accept")
        required(found).properties = {
          ...pushed.item.properties,
          ...this.answerProperties,
        };
      res.end(JSON.stringify(found ?? {}));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  }
  async start() {
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    const address = this.server.address();
    assert.ok(address !== null && typeof address !== "string");
    this.url = `http://127.0.0.1:${String(address.port)}`;
  }
  async stop() {
    this.server.closeAllConnections();
    await new Promise<void>((done) =>
      this.server.close(() => {
        done();
      }),
    );
  }
}
interface Written {
  item_id: string;
  waiting: boolean;
  record: Record<string, unknown>;
}
class Fixture {
  readonly control = new Control();
  readonly proxy: Proxy;
  readonly own: MarfaClient;
  private connector: ConnectorUnderProof | undefined;
  private constructor(
    readonly source: string,
    url: string,
    readonly keyId: string,
    key: string,
  ) {
    this.control.entries = [one("one", `${source}:one`)];
    this.proxy = new Proxy(url);
    this.own = createClient({ baseUrl: url, credential: key });
  }
  static async create(
    url: string,
    source: string,
    outbound = false,
  ): Promise<Fixture> {
    const env = {
      PROOF_SOURCE: source,
      ...(outbound && { PROOF_OUTBOUND: "true" }),
    };
    const key = await connectorKey(url, source, entry, { env });
    const fixture = new Fixture(source, url, key.id, key.key);
    await fixture.control.start();
    await fixture.proxy.start();
    fixture.connector = new ConnectorUnderProof(
      source,
      fixture.proxy.url,
      key.key,
      { PROOF_CONTROL_URL: fixture.control.url, ...env },
      entry,
      false,
    );
    return fixture;
  }
  async id() {
    return (await registration(this.own, this.keyId)).id;
  }
  async rows() {
    return rowsOf(this.own, `proof.${this.source}.item`, this.source);
  }
  async held(ids: string[]): Promise<Written[]> {
    const answer = await this.own.POST("/connectors/{id}/agreements/lookup", {
      params: { path: { id: await this.id() } },
      body: { item_ids: ids },
    });
    return required(answer.data).data;
  }
  async state() {
    const answer = await this.own.GET("/connectors/{id}/state", {
      params: { path: { id: await this.id() } },
    });
    return required(answer.data).state;
  }
  async run() {
    const result = await required(this.connector).once();
    if (
      this.proxy.error instanceof Error &&
      this.proxy.error.name !== "AbortError"
    )
      throw this.proxy.error;
    if (this.control.error !== undefined)
      throw new Error("watch proof observation failed", {
        cause: this.control.error,
      });
    return result;
  }
  async succeeds(): Promise<void> {
    const result = await this.run();
    assert.equal(result.code, 0, result.output);
  }
  reset() {
    this.control.pushes = [];
    this.control.events = [];
    this.control.observe = () => undefined;
  }
  async stop() {
    await this.proxy.stop();
    await this.control.stop();
  }
}

async function edit(
  admin: MarfaClient,
  row: Item,
  title: string,
  note: string,
) {
  const answer = await admin.PATCH("/items/{id}", {
    params: { path: { id: row.id } },
    body: {
      version: row.version,
      properties: { title, note },
      properties_mode: "merge",
    },
  });
  return required(answer.data).item;
}

export async function proveOutbound(
  admin: MarfaClient,
  url: string,
): Promise<void> {
  await check(
    "outbound journal: real saved and confirmed intents survive lost acknowledgments without losing newer edits",
    async () => {
      const test = await Fixture.create(url, "proof-outbound", true);
      try {
        await test.succeeds();
        test.control.checkpoint = false;
        const row = required((await test.rows()).get("one"));
        await edit(admin, row, "Captured title", "Captured note");
        test.proxy.after = (request, response) => {
          const state = request.input["state"] as
            Record<string, unknown> | undefined;
          return (
            states(request) && response.ok && Array.isArray(state?.["outbound"])
          );
        };
        assert.equal((await test.run()).code, 1);
        assert.equal(test.control.pushes.length, 0);
        assert.equal(((await test.state())["outbound"] as unknown[]).length, 1);
        test.proxy.after = (request, response) => {
          const state = request.input["state"] as
            Record<string, unknown> | undefined;
          const records = state?.["outbound"] as
            { acknowledged: boolean }[] | undefined;
          return (
            states(request) &&
            response.ok &&
            records?.[0]?.acknowledged === true
          );
        };
        assert.equal((await test.run()).code, 1);
        assert.equal(test.control.pushes.length, 1);
        assert.equal(
          test.control.pushes[0]?.item.properties["title"],
          "Captured title",
        );
        await edit(
          admin,
          required((await test.rows()).get("one")),
          "Newer title",
          "Newer note",
        );
        test.proxy.after = () => false;
        await test.succeeds();
        assert.equal(test.control.pushes.length, 1);
        assert.equal((await test.state())["outbound"], undefined);
        assert.equal(
          required((await test.rows()).get("one")).properties["title"],
          "Newer title",
        );
        assert.equal(required((await test.held([row.id]))[0]).waiting, true);
        await test.succeeds();
        assert.equal(test.control.pushes.length, 2);
        assert.equal(
          test.control.pushes[1]?.item.properties["title"],
          "Newer title",
        );
        test.control.answerProperties = { note: "Unsent readback note" };
        await edit(
          admin,
          required((await test.rows()).get("one")),
          "Readback title",
          "Newer note",
        );
        test.proxy.after = (request, response) => {
          const state = request.input["state"] as
            Record<string, unknown> | undefined;
          const records = state?.["outbound"] as
            { acknowledged: boolean }[] | undefined;
          return (
            states(request) &&
            response.ok &&
            records?.[0]?.acknowledged === true
          );
        };
        assert.equal((await test.run()).code, 1);
        await edit(
          admin,
          required((await test.rows()).get("one")),
          "Still newer title",
          "Newer note",
        );
        test.proxy.after = () => false;
        await test.succeeds();
        const adopted = required((await test.rows()).get("one"));
        assert.equal(adopted.properties["note"], "Unsent readback note");
        assert.equal(adopted.properties["title"], "Still newer title");
        assert.equal(test.control.pushes.length, 3);
        return "separate real connector processes; durable save before HTTP; confirmed ACK lost after apply; no replay after confirmation; unsent readback adopted and newer local edit retained";
      } finally {
        await test.stop();
      }
    },
  );
}

export async function proveWatchCheckpoint(
  admin: MarfaClient,
  url: string,
): Promise<void> {
  await check(
    "watch prerequisites: unchanged rows rescan after an actual agreement ACK and restart",
    async () => {
      const test = await Fixture.create(url, "proof-watch-rescan");
      try {
        await test.succeeds();
        const row = required((await test.rows()).get("one"));
        const before = required((await test.held([row.id]))[0]);
        let acknowledged = false;
        test.proxy.after = async (request, response) => {
          if (agreements(request) && !acknowledged) {
            const answer = (await response.clone().json()) as {
              written: number;
              skipped: string[];
            };
            assert.equal(answer.written, 1);
            assert.deepEqual(answer.skipped, []);
            assert.deepEqual(
              required((await test.held([row.id]))[0]).record,
              before.record,
            );
            acknowledged = true;
          }
          return false;
        };
        test.control.observe = (event) => {
          if (event.stage === "before-rescan") assert.equal(acknowledged, true);
        };
        await test.succeeds();
        assert.equal(acknowledged, true);
        assert.deepEqual((await test.state())["state"], { page: 2 });
        assert.equal(
          required((await test.rows()).get("one")).version,
          row.version,
        );
        assert.deepEqual(
          required((await test.held([row.id]))[0]).record,
          before.record,
        );
        test.reset();
        test.proxy.after = () => false;
        await test.succeeds();
        assert.deepEqual((await test.state())["state"], { page: 3 });
        assert.equal(required((await test.rows()).get("one")).id, row.id);
        assert.equal(
          required((await test.rows()).get("one")).version,
          row.version,
        );
        return "real watch agreement acknowledged before rescan; pages 1,2,3 across separate processes; identical row ID/version/full record";
      } finally {
        await test.stop();
      }
    },
  );

  for (const mode of ["refused", "unreachable"] as const) {
    await check(
      `watch prerequisites: ${mode} intent survives page checkpoints and settles only after the real vendor accepts`,
      async () => {
        const test = await Fixture.create(url, `proof-watch-${mode}`);
        try {
          await test.succeeds();
          const row = required((await test.rows()).get("one"));
          const changed = await edit(admin, row, "Person title", "Person note");
          test.control.mode = mode;
          test.control.checkpoint = false;
          test.reset();
          await test.succeeds();
          assert.equal(test.control.pushes.length, 1);
          assert.deepEqual(required(test.control.pushes[0]).changed.sort(), [
            "note",
            "title",
          ]);
          const pending = required((await test.held([row.id]))[0]);
          assert.equal(pending.waiting, true);
          assert.deepEqual(
            pending.record["vendor"],
            side(required(test.control.entries[0]).properties),
          );
          assert.deepEqual(
            pending.record["marfa"],
            side(required(test.control.entries[0]).properties),
          );
          assert.deepEqual(
            Object.keys(pending.record["waiting"] as object).sort(),
            ["note", "title"],
          );
          assert.equal(pending.record["state"], "active");
          assert.equal(pending.record["link"], `${test.source}:one`);
          if (mode === "refused") assert.ok(pending.record["refused"]);
          else assert.equal(pending.record["refused"], undefined);
          let ack = false;
          test.proxy.after = async (request, response) => {
            if (agreements(request) && !ack) {
              assert.equal(response.status, 200);
              assert.deepEqual(
                required((await test.held([row.id]))[0]).record,
                pending.record,
              );
              ack = true;
            }
            return false;
          };
          test.control.checkpoint = true;
          for (const page of [2, 3]) {
            test.reset();
            ack = false;
            test.control.observe = async (event) => {
              if (event.stage === "before-rescan") assert.equal(ack, true);
              if (event.stage === "checkpoint") {
                assert.deepEqual(event.result, { committed: true });
                assert.deepEqual((await test.state())["state"], { page });
                // The read before it says that nothing sent had landed.
                const { record } = required((await test.held([row.id]))[0]);
                assert.deepEqual(
                  { ...record, sent: undefined },
                  { ...pending.record, sent: undefined },
                );
              }
            };
            const ran = await test.run();
            assert.equal(ran.code, 0, ran.output);
            assert.deepEqual(
              required((await test.held([row.id]))[0]).record,
              pending.record,
            );
            assert.equal(
              test.control.pushes.length,
              mode === "refused" ? 0 : 1,
            );
            assert.deepEqual(
              required((await test.rows()).get("one")).properties,
              changed.properties,
            );
          }
          test.reset();
          test.proxy.after = () => false;
          if (mode === "refused")
            await edit(
              admin,
              required((await test.rows()).get("one")),
              "Person changed intent",
              "Person changed note",
            );
          test.control.mode = "accept";
          await test.succeeds();
          assert.equal(test.control.pushes.length, 1);
          const settledRow = required((await test.rows()).get("one"));
          const settled = required((await test.held([row.id]))[0]);
          assert.equal(settled.waiting, false);
          assert.equal(settled.record["waiting"], undefined);
          assert.equal(settled.record["refused"], undefined);
          assert.deepEqual(
            settled.record["vendor"],
            side(settledRow.properties),
          );
          assert.deepEqual(
            settled.record["marfa"],
            side(settledRow.properties),
          );
          assert.equal(settled.record["link"], `${test.source}:one`);
          assert.equal(settled.record["state"], "active");
          assert.deepEqual(
            required(test.control.entries[0]).properties,
            settledRow.properties,
          );
          assert.equal(
            settledRow.properties["title"],
            mode === "refused" ? "Person changed intent" : "Person title",
          );
          assert.equal(
            settledRow.properties["note"],
            mode === "refused" ? "Person changed note" : "Person note",
          );
          test.reset();
          await test.succeeds();
          assert.equal(test.control.pushes.length, 0);
          assert.deepEqual(
            required((await test.held([row.id]))[0]).record,
            settled.record,
          );
          return `page2 and page3 ACK before late outbound drain; ${mode === "refused" ? "suppressed until real title/note change" : "one real retry each completed read"}; full pending ${JSON.stringify(pending.record)}; full settled ${JSON.stringify(settled.record)}`;
        } finally {
          await test.stop();
        }
      },
    );
  }

  await check(
    "watch prerequisites: unusable acknowledgments stop the reader, final retries and state saves",
    async () => {
      for (const cut of [
        "refused",
        "server-error",
        "malformed",
        "lost-applied",
      ] as const) {
        const test = await Fixture.create(url, `proof-watch-cut-${cut}`);
        try {
          await test.succeeds();
          const row = required((await test.rows()).get("one"));
          const kept = await test.state();
          test.reset();
          const from = test.proxy.requests.length;
          let reached = false;
          test.proxy.before = (request) => {
            if (!agreements(request)) return undefined;
            reached = true;
            if (cut === "refused") return 400;
            if (cut === "server-error") return 503;
            if (cut === "malformed")
              return {
                status: 200,
                value: { written: -1, cleared: 0, skipped: [] },
              };
            return undefined;
          };
          test.proxy.after = async (request, response) => {
            if (!agreements(request)) return false;
            if (cut === "lost-applied") {
              assert.equal(response.status, 200);
              assert.deepEqual(await response.clone().json(), {
                written: 1,
                cleared: 0,
                skipped: [],
              });
              const expected = (request.input["set"] as Written[])[0];
              assert.deepEqual(
                required((await test.held([row.id]))[0]).record,
                required(expected).record,
              );
              return true;
            }
            return false;
          };
          const stopped = await test.run();
          assert.equal(stopped.code, 1, stopped.output);
          assert.equal(reached, true);
          assert.deepEqual(test.control.events, []);
          assert.deepEqual(test.control.pushes, []);
          const asked = test.proxy.requests.slice(from);
          assert.equal(asked.filter(agreements).length, 1);
          assert.equal(asked.filter(states).length, 0);
          assert.deepEqual(await test.state(), kept);
          test.proxy.before = () => undefined;
          test.proxy.after = () => false;
          test.reset();
          await test.succeeds();
          assert.deepEqual((await test.state())["state"], { page: 2 });
        } finally {
          await test.stop();
        }
      }
      return "actual boundary 400/503, malformed count and lost-after-real-apply: reader absent, one prerequisite request, zero final state requests, original page/cursor retained; fresh processes recover";
    },
  );

  await check(
    "watch prerequisites: an agreement skipped for a purged item stops nothing",
    async () => {
      const test = await Fixture.create(url, "proof-watch-skipped");
      try {
        await test.succeeds();
        const { id } = required((await test.rows()).get("one"));
        test.reset();
        let skipped: string[] | undefined;
        test.proxy.before = async (request) => {
          if (!agreements(request) || skipped !== undefined) return undefined;
          skipped = [];
          await trash(admin, id);
          await purge(admin, id);
          return undefined;
        };
        test.proxy.after = async (request, response) => {
          if (agreements(request) && skipped?.length === 0)
            ({ skipped } = (await response.clone().json()) as {
              skipped: string[];
            });
          return false;
        };
        await test.succeeds();
        assert.deepEqual(skipped, [id]);
        assert.deepEqual((await test.state())["state"], { page: 2 });
        return "the run went on to its vendor and kept its page";
      } finally {
        await test.stop();
      }
    },
  );

  await check(
    "watch: a person's new item that leaves the type before a run is let go, and is carried once it is back",
    async () => {
      const test = await Fixture.create(url, "proof-watch-left");
      try {
        await test.succeeds();
        const cursor = (await test.state())["cursor"];
        const type = `proof.${test.source}.item`;
        const made = await admin.POST("/items", {
          body: { type, properties: { title: "Theirs" } },
        });
        const retype = async (item: Item, to: string) => {
          const answer = await admin.PATCH("/items/{id}", {
            params: { path: { id: item.id } },
            body: { type: to, retype: true, version: item.version },
          });
          assert.ok(answer.data, JSON.stringify(answer.error));
          return answer.data.item;
        };
        const left = await retype(required(made.data).item, "core.note");
        test.control.entries.push(one("two", `${test.source}:two`));
        test.reset();
        await test.succeeds();
        assert.equal(test.control.pushes.length, 0);
        assert.deepEqual(await test.held([left.id]), []);
        assert.ok((await test.rows()).has("two"));
        assert.notEqual((await test.state())["cursor"], cursor);

        await retype(left, type);
        test.control.mode = "refused";
        await test.succeeds();
        assert.deepEqual(
          test.control.pushes.map(({ item }) => item.id),
          [left.id],
        );
        return "the run with the item on core.note succeeded, moved the cursor, wrote the vendor's new row, kept no agreement and sent nothing; back on the type, the item was sent once";
      } finally {
        await test.stop();
      }
    },
  );

  await check(
    "watch prerequisites: a later boundary batch failure retains the first 500 and never enters the reader",
    async () => {
      const test = await Fixture.create(url, "proof-watch-batches");
      try {
        test.control.entries = Array.from({ length: 501 }, (_, n) =>
          one(String(n)),
        );
        await test.succeeds();
        const kept = await test.state();
        const rows = await test.rows();
        assert.equal(rows.size, 501);
        let first: Written[] = [],
          batches = 0;
        test.reset();
        const from = test.proxy.requests.length;
        test.proxy.before = async (request) => {
          if (!agreements(request)) return undefined;
          batches += 1;
          const set = request.input["set"] as Written[];
          if (batches === 1) {
            assert.equal(set.length, 500);
            first = structuredClone(set);
          }
          if (batches === 2) {
            assert.equal(set.length, 1);
            const durable = await test.held(
              first.map((value) => value.item_id),
            );
            assert.equal(durable.length, 500);
            const byId = new Map(
              durable.map((value) => [value.item_id, value]),
            );
            for (const expected of first) {
              const actual = required(byId.get(expected.item_id));
              assert.deepEqual(actual.record, expected.record);
              assert.equal(actual.waiting, expected.waiting);
            }
            return 503;
          }
          return undefined;
        };
        const stopped = await test.run();
        assert.equal(stopped.code, 1, stopped.output);
        assert.equal(batches, 2);
        assert.deepEqual(test.control.events, []);
        assert.equal(test.proxy.requests.slice(from).filter(states).length, 0);
        assert.deepEqual(await test.state(), kept);
        test.proxy.before = () => undefined;
        test.reset();
        await test.succeeds();
        assert.deepEqual((await test.state())["state"], { page: 2 });
        assert.equal((await test.rows()).size, 501);
        return "true 500+1 watch prerequisite batches; every first500 exact ID/record/waiting value inspected after server ACK; second503 blocks reader/cursor; fresh rescan commits page2";
      } finally {
        await test.stop();
      }
    },
  );

  await check(
    "own writes: an archive whose agreement was never saved is known by the key Marfa names, and a person's archive is still sent",
    async () => {
      const test = await Fixture.create(url, "proof-watch-archive");
      try {
        test.control.checkpoint = false;
        const entries = ["one", "two"].map((id) =>
          one(id, `${test.source}:${id}`),
        );
        test.control.entries = entries;
        await test.succeeds();
        const { id } = required((await test.rows()).get("one"));
        test.control.entries = entries.slice(1);
        test.control.archived = [`${test.source}:one`];
        let archived = false;
        test.proxy.before = (request) => {
          archived ||= request.path.startsWith(`/items/${id}/transition`);
          return archived && agreements(request) ? 503 : undefined;
        };
        assert.equal((await test.run()).code, 1);
        assert.equal((await item(admin, id)).state, "archived");
        assert.equal(
          required((await test.held([id]))[0]).record["state"],
          "active",
        );
        test.proxy.before = () => undefined;
        test.reset();
        await test.succeeds();
        assert.equal(test.control.pushes.length, 0);
        const { record } = required((await test.held([id]))[0]);
        assert.equal(record["state"], "archived");
        assert.equal(record["stateBy"], "vendor");

        test.control.entries = entries;
        test.control.archived = [];
        await test.succeeds();
        assert.equal((await item(admin, id)).state, "active");
        assert.equal(test.control.pushes.length, 0);
        const put = await admin.POST("/items/{id}/transition", {
          params: { path: { id } },
          body: { state: "archived" },
        });
        assert.ok(put.data, JSON.stringify(put.error));
        await test.succeeds();
        assert.deepEqual(
          test.control.pushes.map((push) => [push.kind, push.item.id]),
          [["archived", id]],
        );
        return "the agreements refused after the real transition; the next run agrees the archive as the vendor's and pushes nothing, the vendor's next entry brings the row back, and the owner's own archive is pushed";
      } finally {
        await test.stop();
      }
    },
  );

  await check(
    "own writes: a declined change to connections is put back over none that a person drew since they were read",
    async () => {
      const test = await Fixture.create(url, "proof-watch-edges");
      try {
        test.control.checkpoint = false;
        const related = `proof.${test.source}.related`;
        const names = ["one", "two", "three", "four"];
        const [first, ...others] = names.map((id) =>
          one(id, `${test.source}:${id}`),
        );
        test.control.entries = [
          {
            ...required(first),
            connections: {
              [related]: [
                {
                  type: `proof.${test.source}.item`,
                  id: `${test.source}:two`,
                },
              ],
            },
          },
          ...others,
        ];
        await test.succeeds();
        await test.succeeds();
        const rows = await test.rows();
        const [from, two, three, four] = names.map(
          (name) => required(rows.get(name)).id,
        ) as [string, string, string, string];
        const edges = async () =>
          required(
            (
              await admin.GET("/items/{id}/edges", {
                params: { path: { id: from }, query: { edge_type: related } },
              })
            ).data,
          ).data;
        const draw = async (to: string) => {
          const drawn = await admin.POST("/edges", {
            body: { from_id: from, to_id: to, edge_type: related },
          });
          assert.ok(drawn.data, JSON.stringify(drawn.error));
        };
        assert.deepEqual(
          (await edges()).map((edge) => edge.to_id),
          [two],
        );
        const removed = await admin.DELETE("/edges/{id}", {
          params: { path: { id: required((await edges())[0]).id } },
        });
        assert.ok(removed.response.ok);
        await draw(three);
        // An entry that says nothing of its connections leaves them as they are.
        test.control.entries = [required(first), ...others];
        test.control.mode = "declined";
        const answers: number[] = [];
        test.proxy.before = async (request) => {
          if (
            request.method === "PATCH" &&
            request.path === `/items/${from}` &&
            answers.length === 0
          )
            await draw(four);
          return undefined;
        };
        test.proxy.after = (request, response) => {
          if (request.method === "PATCH" && request.path === `/items/${from}`)
            answers.push(response.status);
          return false;
        };
        test.reset();
        await test.succeeds();
        assert.equal(test.control.pushes.length, 1);
        assert.deepEqual(answers, [409, 200]);
        assert.deepEqual(
          (await edges()).map((edge) => edge.to_id).sort(),
          [two, four].sort(),
        );
        return "Marfa refuses the first whole list with 409 for the connection drawn after the read, and the second, read again, puts back the declined one and keeps the new one";
      } finally {
        await test.stop();
      }
    },
  );

  await check(
    "watch prerequisites: a real 1-second hold fences the boundary behind its successor",
    async () => {
      const server = new ProofServer(1000);
      let test: Fixture | undefined;
      let takeover: Promise<void> | undefined;
      try {
        const boot = await server.boot();
        test = await Fixture.create(boot.url, "proof-watch-fence");
        const fixture = test;
        await fixture.succeeds();
        const row = required((await fixture.rows()).get("one"));
        const id = await fixture.id();
        let cut = false,
          blockRenewals = false;
        const from = fixture.proxy.requests.length;
        fixture.reset();
        fixture.proxy.before = async (request) => {
          if (
            blockRenewals &&
            request.method === "POST" &&
            request.path.endsWith("/hold")
          )
            return 503;
          if (!agreements(request) || cut) return undefined;
          cut = true;
          blockRenewals = true;
          takeover = (async () => {
            await new Promise((done) => setTimeout(done, 1250));
            const process = randomUUID();
            const taken = await fixture.own.POST("/connectors/{id}/hold", {
              params: { path: { id } },
              body: { process },
            });
            assert.equal(required(taken.data).ttl_seconds, 1);
            const state = await fixture.own.PUT("/connectors/{id}/state", {
              params: { path: { id } },
              body: {
                process,
                state: { state: { successor: 141 } },
              },
            });
            assert.ok(state.data);
            const written = await fixture.own.POST(
              "/connectors/{id}/agreements",
              {
                params: { path: { id } },
                body: {
                  process,
                  set: [
                    {
                      item_id: row.id,
                      waiting: false,
                      record: { successor: 141 },
                    },
                  ],
                },
              },
            );
            assert.equal(required(written.data).written, 1);
            const released = await fixture.own.DELETE("/connectors/{id}/hold", {
              params: { path: { id }, query: { process } },
            });
            assert.equal(released.response.ok, true);
          })();
          await takeover;
          return undefined;
        };
        const stopped = await fixture.run();
        assert.equal(stopped.code, 1, stopped.output);
        assert.equal(cut, true);
        if (takeover === undefined)
          throw new Error(`boundary takeover not reached: ${stopped.output}`);
        await takeover;
        assert.deepEqual(fixture.control.events, []);
        assert.deepEqual((await fixture.state())["state"], { successor: 141 });
        assert.deepEqual(required((await fixture.held([row.id]))[0]).record, {
          successor: 141,
        });
        const old = fixture.proxy.requests
          .slice(from)
          .find(
            (request) =>
              request.method === "POST" && request.path.endsWith("/hold"),
          )?.input["process"];
        assert.equal(typeof old, "string");
        if (typeof old !== "string") throw new Error("old hold missing");
        const staleState = await fixture.own.PUT("/connectors/{id}/state", {
          params: { path: { id } },
          body: {
            process: old,
            state: { state: { stale: true } },
          },
        });
        const staleAgreement = await fixture.own.POST(
          "/connectors/{id}/agreements",
          {
            params: { path: { id } },
            body: {
              process: old,
              set: [
                { item_id: row.id, waiting: false, record: { stale: true } },
              ],
            },
          },
        );
        assert.equal(staleState.response.status, 409);
        assert.equal(staleAgreement.response.status, 409);
        assert.deepEqual((await fixture.state())["state"], { successor: 141 });
        assert.deepEqual(required((await fixture.held([row.id]))[0]).record, {
          successor: 141,
        });
        return "original ttl1000, actual boundary cut,1250ms successor wait; reader absent; successor state/agreement preserved; both real stale doors409";
      } finally {
        await takeover?.catch(() => undefined);
        await test?.stop();
        await server.stop();
      }
    },
  );
}
