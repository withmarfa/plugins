import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { createClient, type MarfaClient } from "@withmarfa/client";
import type { Entry } from "@withmarfa/connector";
import type { RetryConfig } from "./inbound-retry-connector.js";
import {
  ConnectorUnderProof,
  registration,
  revisionOf,
  rowsOf,
} from "./connector.js";
import { Proxy } from "./checkpoint.js";
import { check } from "./check.js";
import { connectorKey } from "./host.js";
function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}
interface WaitingRow {
  sourceId: string;
  code: string;
  entry?: Entry;
}
class Source {
  config: RetryConfig = { page: 1, entries: [] };
  url = "";
  readonly server = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(this.config));
  });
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
class Fixture {
  readonly source = `retry-${randomUUID()}`;
  readonly type = `proof.${this.source}.item`;
  readonly related = `proof.${this.source}.related`;
  readonly control = new Source();
  readonly proxy: Proxy;
  own!: MarfaClient;
  child!: ConnectorUnderProof;
  id = "";
  keyId = "";
  good: Entry;
  bad: Entry;
  constructor(
    private readonly url: string,
    private readonly admin: MarfaClient,
  ) {
    this.proxy = new Proxy(url);
    this.good = {
      source_id: "good",
      properties: { title: "Good", vendor_id: `${this.source}:good` },
    };
    this.bad = {
      source_id: "bad",
      properties: {
        title: "Bad",
        size: 99,
        note: "Exact note",
        vendor_id: `${this.source}:bad`,
      },
      occurred_at: "2020-01-01T00:00:00.000Z",
      changed_at: "2020-01-02T00:00:00.000Z",
      movedFrom: ["old-link"],
      connections: {
        [this.related]: [{ type: this.type, id: `${this.source}:good` }],
      },
    };
    this.control.config.entries = [this.good, this.bad];
  }
  async start() {
    await this.control.start();
    await this.proxy.start();
    const entry = resolve(import.meta.dirname, "inbound-retry-connector.js");
    const key = await connectorKey(this.url, this.source, entry, {
      env: {
        PROOF_SOURCE: this.source,
      },
    });
    this.keyId = key.id;
    this.own = createClient({ baseUrl: this.url, credential: key.key });
    this.child = new ConnectorUnderProof(
      this.source,
      this.proxy.url,
      key.key,
      { PROOF_SOURCE: this.source, PROOF_CONTROL_URL: this.control.url },
      entry,
      false,
    );
  }
  async run() {
    const result = await this.child.once();
    if (
      this.proxy.error !== undefined &&
      !(
        this.proxy.error instanceof Error &&
        this.proxy.error.name === "AbortError"
      )
    )
      throw new Error("owned retry proxy failed", { cause: this.proxy.error });
    return result;
  }
  async snapshot() {
    this.id = (await registration(this.own, this.keyId)).id;
    const state = required(
      (
        await this.own.GET("/connectors/{id}/state", {
          params: { path: { id: this.id } },
        })
      ).data,
    ).state as {
      state?: { page?: number };
      waitingRows?: WaitingRow[];
    };
    const rows = [...(await rowsOf(this.own, this.type, this.source)).values()];
    const pages = Array.from(
      { length: Math.ceil(rows.length / 500) },
      (_, index) => rows.slice(index * 500, (index + 1) * 500),
    );
    const answers = await Promise.all(
      pages.map((page) =>
        this.own.POST("/connectors/{id}/agreements/lookup", {
          params: { path: { id: this.id } },
          body: { item_ids: page.map((row) => row.id) },
        }),
      ),
    );
    const agreements = answers.flatMap((answer) => required(answer.data).data);
    return { state, rows, agreements };
  }
  // As the owner changes the type, whatever the connector declares.
  async limitSizes(maximum: number) {
    const result = await this.admin.PUT("/types/{id}", {
      params: { path: { id: this.type } },
      body: {
        revision: await revisionOf(this.admin, this.type),
        label: "Retry item",
        link_field: "vendor_id",
        fields: {
          title: { type: "string", required: true },
          size: { type: "number", maximum },
          vendor_id: { type: "string" },
          note: { type: "string" },
        },
      },
    });
    assert.ok(result.data, JSON.stringify(result.error));
  }
  async problems(): Promise<Record<string, string>> {
    const { data } = await this.own.GET("/connectors/{id}/state", {
      params: { path: { id: this.id } },
    });
    return required(data).problems;
  }
  async stop() {
    await this.proxy.stop();
    await this.control.stop();
  }
}
export async function proveInboundRetry(
  url: string,
  admin: MarfaClient,
): Promise<void> {
  await check(
    "kit inbound retries: a new row and a change that a type the owner tightened refuses wait while the progress moves, and land once it takes them",
    async () => {
      const fixture = new Fixture(url, admin);
      const { config } = fixture.control;
      try {
        await fixture.start();
        config.entries = [fixture.good];
        const before = await fixture.run();
        assert.equal(before.code, 0, before.output);
        await fixture.limitSizes(10);
        const changed: Entry = {
          ...fixture.good,
          properties: {
            ...fixture.good.properties,
            title: "A change past the limit",
            size: 50,
          },
        };
        const other: Entry = {
          source_id: "other",
          properties: { title: "Other", vendor_id: `${fixture.source}:other` },
        };
        config.entries = [changed, fixture.bad, other];
        config.page = 2;
        const refused = await fixture.run();
        assert.equal(refused.code, 0, refused.output);
        const waits = await fixture.snapshot();
        assert.equal(waits.state.state?.page, 2);
        assert.deepEqual(
          waits.state.waitingRows?.map(({ sourceId, code, entry }) => ({
            sourceId,
            code,
            entry,
          })),
          [changed, fixture.bad].map((entry) => ({
            sourceId: entry.source_id,
            code: "invalid_properties",
            entry,
          })),
        );
        assert.deepEqual(waits.rows.map((row) => row.source_id).sort(), [
          "good",
          "other",
        ]);
        assert.deepEqual(Object.keys(await fixture.problems()).sort(), [
          "refused:bad",
          "refused:good",
        ]);

        // The vendor names neither again.
        config.entries = [];
        config.page = 3;
        const again = await fixture.run();
        assert.equal(again.code, 0, again.output);
        const still = await fixture.snapshot();
        assert.equal(still.state.state?.page, 3);
        assert.deepEqual(still.state.waitingRows, waits.state.waitingRows);

        await fixture.limitSizes(100);
        const taken = await fixture.run();
        assert.equal(taken.code, 0, taken.output);
        const settled = await fixture.snapshot();
        assert.equal(settled.state.waitingRows, undefined);
        assert.deepEqual(await fixture.problems(), {});
        assert.equal(settled.agreements.length, 3);
        const row = (id: string) =>
          required(settled.rows.find((one) => one.source_id === id));
        assert.equal(
          row("good").properties["title"],
          "A change past the limit",
        );
        assert.deepEqual(row("bad").properties, fixture.bad.properties);
        assert.equal(row("bad").occurred_at, fixture.bad.occurred_at);
        const edges = required(
          (
            await fixture.own.GET("/items/{id}/edges", {
              params: { path: { id: row("bad").id } },
            })
          ).data,
        );
        assert.ok(JSON.stringify(edges).includes(row("good").id));
        return "both waited through two pages under a condition each, then landed whole, with the connection, in a run whose vendor named neither";
      } finally {
        await fixture.stop();
      }
    },
  );
  await check(
    "kit inbound retries: an incomplete entry holds the progress, a whole page of refusals does not, and a later entry takes the place of the one that waits",
    async () => {
      for (const kind of [
        "undeclared",
        "unlinked",
        "all-refused",
        "root-state",
        "later-entry",
      ]) {
        const fixture = new Fixture(url, admin);
        const { config } = fixture.control;
        try {
          await fixture.start();
          await fixture.limitSizes(10);
          if (kind === "undeclared")
            config.entries = [
              fixture.good,
              {
                ...fixture.good,
                source_id: "bad",
                properties: { ...fixture.good.properties, extra: true },
              },
            ];
          if (kind === "unlinked")
            config.entries = [
              fixture.good,
              { source_id: "bad", properties: { title: "Bad" } },
            ];
          if (kind === "all-refused")
            config.entries = [
              fixture.bad,
              {
                ...fixture.bad,
                source_id: "bad-two",
                properties: {
                  ...fixture.bad.properties,
                  vendor_id: `${fixture.source}:bad-two`,
                },
              },
            ];
          if (kind === "root-state") config.rootState = true;
          const first = await fixture.run();
          const saved = await fixture.snapshot();
          if (kind === "undeclared" || kind === "unlinked") {
            assert.equal(first.code, 1, first.output);
            assert.equal(saved.state.state?.page, undefined);
            assert.equal(saved.state.waitingRows, undefined);
            continue;
          }
          assert.equal(first.code, 0, first.output);
          assert.equal(saved.state.state?.page, 1);
          assert.deepEqual(
            saved.state.waitingRows?.map((row) => row.sourceId),
            kind === "all-refused" ? ["bad", "bad-two"] : ["bad"],
          );
          if (kind !== "later-entry") continue;
          config.page = 2;
          config.entries = [
            {
              ...fixture.bad,
              properties: {
                ...fixture.bad.properties,
                title: "Current",
                size: 5,
              },
            },
          ];
          const later = await fixture.run();
          assert.equal(later.code, 0, later.output);
          const after = await fixture.snapshot();
          assert.equal(after.state.state?.page, 2);
          assert.equal(after.state.waitingRows, undefined);
          assert.equal(
            after.rows.find((row) => row.source_id === "bad")?.properties[
              "title"
            ],
            "Current",
          );
        } finally {
          await fixture.stop();
        }
      }
      return "an undeclared field and a missing link hold the page and keep nothing; two refusals of two, and one outside a scope, wait with the page saved; the later entry lands alone";
    },
  );
  await check(
    "kit inbound retries: lost or refused state answers retain authoritative journal and fence later saves",
    async () => {
      for (const cut of ["refused", "lost"]) {
        const fixture = new Fixture(url, admin);
        try {
          await fixture.start();
          await fixture.limitSizes(10);
          let saves = 0;
          fixture.proxy.before = (request) => {
            if (request.method === "PUT" && request.path.endsWith("/state")) {
              saves++;
              if (cut === "refused") return 400;
            }
            return undefined;
          };
          fixture.proxy.after = (request, response) =>
            request.method === "PUT" &&
            request.path.endsWith("/state") &&
            response.ok &&
            cut === "lost";
          const result = await fixture.run();
          assert.equal(result.code, 1, result.output);
          const snapshot = await fixture.snapshot();
          if (cut === "lost") {
            assert.equal(saves, 1);
            assert.equal(snapshot.state.state?.page, 1);
            assert.equal(snapshot.state.waitingRows?.length, 1);
          } else {
            assert.equal(snapshot.state.state?.page, undefined);
            assert.equal(snapshot.state.waitingRows, undefined);
          }
          fixture.proxy.before = () => undefined;
          fixture.proxy.after = () => false;
          const recovery = await fixture.run();
          assert.equal(recovery.code, 0, recovery.output);
          assert.equal((await fixture.snapshot()).state.waitingRows?.length, 1);
        } finally {
          await fixture.stop();
        }
      }
      return "applied/lost pair recovered from real server; definite refusal retains old pair; no ambiguous final overwrite";
    },
  );
  await check(
    "kit inbound retries: a real partial 500+1 agreement ACK moves no progress, and the refused row waits all the same",
    async () => {
      const fixture = new Fixture(url, admin);
      try {
        await fixture.start();
        await fixture.limitSizes(10);
        const valid = Array.from({ length: 501 }, (_, index): Entry => ({
          source_id: `good-${String(index)}`,
          properties: {
            title: "Good",
            vendor_id: `${fixture.source}:good-${String(index)}`,
          },
        }));
        fixture.control.config.entries = [
          ...valid,
          { ...fixture.bad, connections: undefined },
        ];
        let batches = 0;
        let first: { item_id: string; record: unknown; waiting: boolean }[] =
          [];
        fixture.proxy.before = async (request) => {
          if (
            request.method !== "POST" ||
            !request.path.endsWith("/agreements")
          )
            return undefined;
          const set = request.input["set"] as typeof first;
          batches++;
          if (batches === 1) {
            assert.equal(set.length, 500);
            first = structuredClone(set);
            return undefined;
          }
          assert.equal(set.length, 1);
          const saved = await fixture.snapshot();
          for (const entry of first) {
            const actual = required(
              saved.agreements.find(
                (record) => record.item_id === entry.item_id,
              ),
            );
            assert.deepEqual(actual.record, entry.record);
            assert.equal(actual.waiting, entry.waiting);
          }
          assert.equal(saved.state.state?.page, undefined);
          assert.equal(saved.state.waitingRows, undefined);
          return 503;
        };
        const failed = await fixture.run();
        assert.equal(failed.code, 1, failed.output);
        assert.ok(batches >= 2);
        const partial = await fixture.snapshot();
        assert.equal(partial.agreements.length, 500);
        assert.equal(partial.state.waitingRows?.length, 1);
        assert.equal(partial.state.state?.page, undefined);
        fixture.proxy.before = () => undefined;
        const recovery = await fixture.run();
        assert.equal(recovery.code, 0, recovery.output);
        const recovered = await fixture.snapshot();
        assert.equal(recovered.agreements.length, 501);
        assert.equal(recovered.state.waitingRows?.length, 1);
        assert.equal(recovered.state.state?.page, 1);
        return "every first500 exact ID/record/waiting durable, secondbatch1 refused, position stays old with the refused row kept; restart ACKs complete pair";
      } finally {
        await fixture.stop();
      }
    },
  );
  await check(
    "kit inbound retries: a row too large for a request is named, and lands once the vendor sends it again",
    async () => {
      const fixture = new Fixture(url, admin);
      const { config } = fixture.control;
      try {
        await fixture.start();
        const large: Entry = {
          ...fixture.bad,
          properties: {
            ...fixture.bad.properties,
            note: "é".repeat(40000),
          },
        };
        config.entries = [fixture.good, large];
        let gatewayLimit = 32000;
        const rejected: number[] = [];
        fixture.proxy.before = (request) => {
          if (request.method !== "POST" || request.path !== "/items/bulk")
            return undefined;
          const bytes = Buffer.byteLength(
            JSON.stringify(request.input),
            "utf8",
          );
          if (bytes <= gatewayLimit) return undefined;
          rejected.push((request.input["items"] as unknown[]).length);
          return {
            status: 413,
            value: {
              error: {
                code: "request_too_large",
                message: "owned gateway request-body limit",
              },
            },
          };
        };
        const first = await fixture.run();
        assert.equal(first.code, 0, first.output);
        const initial = await fixture.snapshot();
        assert.deepEqual(rejected, [2, 1]);
        assert.deepEqual(
          initial.rows.map((row) => row.source_id),
          ["good"],
        );
        assert.equal(initial.state.state?.page, 1);
        const waits = required(initial.state.waitingRows?.[0]);
        assert.equal(waits.code, "request_too_large");
        assert.equal(Object.hasOwn(waits, "entry"), false);

        gatewayLimit = 1000000;
        config.page = 2;
        config.entries = [];
        const unsent = await fixture.run();
        assert.equal(unsent.code, 0, unsent.output);
        assert.equal((await fixture.snapshot()).state.waitingRows?.length, 1);
        config.entries = [large];
        const sent = await fixture.run();
        assert.equal(sent.code, 0, sent.output);
        const settled = await fixture.snapshot();
        assert.equal(settled.state.waitingRows, undefined);
        const row = required(
          settled.rows.find((one) => one.source_id === "bad"),
        );
        assert.deepEqual(row.properties, large.properties);
        assert.equal(settled.agreements.length, 2);
        return "a page of two was split to the one row past the gateway's limit; the page advanced with the row's name alone, and the row landed whole when it was sent again";
      } finally {
        await fixture.stop();
      }
    },
  );
}
