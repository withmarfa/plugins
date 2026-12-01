import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient, type MarfaClient } from "@withmarfa/client";
import { hostApi } from "@withmarfa/connector-host/marfa";
import { check } from "./check.js";
import { runMarfa } from "../release/plugins.ts";
import {
  connectorKey,
  hostKeyAt,
  managerKeyAt,
  reportedSandboxWarning,
} from "./host.js";

const plugin = "rss";
const pluginPath = { path: { name: plugin } };
const fallback = { mode: "off", warning: reportedSandboxWarning };
const sandboxed = { mode: "on", warning: null };

export async function proveSandbox(
  url: string,
  manager: MarfaClient,
): Promise<void> {
  const key = await connectorKey(url, plugin);
  const host = hostApi(url, await hostKeyAt(url));
  const own = createClient({ baseUrl: url, credential: key.key });
  const inspect = async () => {
    const result = await manager.GET("/plugins/{name}/connector", {
      params: pluginPath,
    });
    assert.ok(result.data, JSON.stringify(result.error));
    return result.data;
  };

  await check(
    "sandbox: an owner can see the host's warning on an assigned plugin before registration",
    async () => {
      const self = await host.self();
      assert.ok(self.kind === "ok");
      assert.equal(
        self.self.connectors.find((row) => row.plugin === plugin)?.key_id,
        key.id,
      );
      assert.equal((await inspect()).host_sandbox, null);
      await host.reportSandbox(plugin, key.id, "off", 1);
      const detail = await inspect();
      assert.equal(detail.registration, null);
      assert.deepEqual(detail.host_sandbox, fallback);
      const cli = await runMarfa(["plugins", "status", plugin], {
        env: { MARFA_API_URL: url, MARFA_API_KEY: managerKeyAt(url) },
      });
      assert.equal(cli.code, 0, cli.stderr);
      assert.ok(
        cli.stdout.includes(reportedSandboxWarning),
        "plugin status must print the warning before registration",
      );
      return "the owner sees the warning and the connector still has no registration";
    },
  );

  const registered = await own.POST("/connectors", { body: { name: plugin } });
  assert.ok(registered.data, JSON.stringify(registered.error));
  const params = { path: { id: registered.data.id } };
  const detail = async () => {
    const result = await manager.GET("/connectors/{id}", { params });
    assert.ok(result.data, JSON.stringify(result.error));
    return result.data;
  };
  const read = async () => {
    const result = await own.GET("/connectors/{id}/state", {
      params,
      parseAs: "text",
    });
    assert.ok(result.data, JSON.stringify(result.error));
    return result.data;
  };
  const process = randomUUID();
  const held = await own.POST("/connectors/{id}/hold", {
    params,
    body: { process },
  });
  assert.ok(held.data, JSON.stringify(held.error));
  try {
    await check(
      "sandbox: reporting either mode preserves a held checkpoint and a full map of connector problems",
      async () => {
        const problems = Object.fromEntries(
          Array.from({ length: 200 }, (_, i) => [
            `condition-${String(i)}`,
            "fixture",
          ]),
        );
        // Serialize this fixture directly so JavaScript never rounds the integer.
        const cursor = "9007199254740993";
        const body = { process, state: { cursor: "exact-integer" }, problems };
        const saved = await own.PUT("/connectors/{id}/state", {
          params,
          body,
          bodySerializer: () =>
            JSON.stringify(body).replace('"exact-integer"', cursor),
        });
        assert.ok(saved.data, JSON.stringify(saved.error));
        const before = await read();
        assert.ok(before.includes(cursor));
        assert.deepEqual((await detail()).host_sandbox, fallback);
        for (const mode of ["on", "off"] as const) {
          await host.reportSandbox(plugin, key.id, mode, mode === "on" ? 2 : 3);
          assert.equal(await read(), before);
          assert.deepEqual(
            (await detail()).host_sandbox,
            mode === "on" ? sandboxed : fallback,
          );
        }
        return "the warning survives registration and the connector's save; both mode reports preserve the exact state response";
      },
    );

    await check(
      "sandbox: an owner reset and a host report can finish in either order",
      async () => {
        const [cleared] = await Promise.all([
          manager.DELETE("/connectors/{id}/state", { params }),
          host.reportSandbox(plugin, key.id, "on", 4),
        ]);
        assert.ok(cleared.data, JSON.stringify(cleared.error));
        const state = JSON.parse(await read()) as {
          state: unknown;
          problems: unknown;
        };
        assert.deepEqual(state.state, {});
        assert.deepEqual(state.problems, {});
        assert.equal(
          await host.reportSandbox(plugin, key.id, "off", 1),
          "conflict",
        );
        assert.equal(
          await host.reportSandbox(plugin, key.id, "off", 4),
          "conflict",
        );
        assert.equal(
          await host.reportSandbox(plugin, key.id, "on", 4),
          "accepted",
        );
        assert.deepEqual((await detail()).host_sandbox, sandboxed);
        return "the cursor and problems stay cleared; the owner sees the new mode";
      },
    );
  } finally {
    const released = await own.DELETE("/connectors/{id}/hold", {
      params: { ...params, query: { process } },
    });
    assert.ok(released.data, JSON.stringify(released.error));
  }
  await check(
    "sandbox: replacing the connector key clears its previous report and rejects late reports for that key",
    async () => {
      const fresh = await host.mint(plugin);
      assert.ok(fresh.kind === "ok");
      assert.notEqual(fresh.keyId, key.id);
      const signal = AbortSignal.timeout(5000);
      await assert.rejects(host.connectorKeyId(key.key, signal), /401/);
      assert.equal(await host.connectorKeyId(fresh.key, signal), fresh.keyId);
      assert.equal((await inspect()).host_sandbox, null);
      await assert.rejects(host.reportSandbox(plugin, key.id, "off", 5));
      assert.equal((await inspect()).host_sandbox, null);
      await host.reportSandbox(plugin, fresh.keyId, "on", 1);
      assert.deepEqual((await inspect()).host_sandbox, sandboxed);
      return "only the report carrying the replacement key ID is visible";
    },
  );
}
