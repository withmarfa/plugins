import { join } from "node:path";
import { expect, it } from "vitest";
import { createClient } from "@withmarfa/client";
import { Proxy } from "../../scripts/dist/proof/checkpoint.js";
import {
  ConnectorUnderProof,
  rowsOf,
} from "../../scripts/dist/proof/connector.js";
import { GitHubStub, appKey } from "../../scripts/dist/proof/github-stub.js";
import {
  connectorKey,
  type ConnectorKey,
} from "../../scripts/dist/proof/host.js";
import { ProofServer } from "../../scripts/dist/proof/server.js";

const root = join(import.meta.dirname, "../..");

/**
 * The host replaces the connector key after the archive is stored and before
 * the agreement is. The successor's first read restores that same issue.
 */
it("restores a GitHub issue archived across a connector key handover", async () => {
  process.env["MARFA_NO_KEYCHAIN"] = "1";
  process.env["MARFA_SERVER_BIN"] ??= join(
    root,
    "vendor/marfa-server/marfa-server",
  );
  process.env["MARFA_BIN"] ??= join(root, "vendor/marfa/marfa");
  const server = new ProofServer();
  const github = new GitHubStub();
  let proxy: Proxy | undefined;
  try {
    await github.start();
    github.appPem = appKey();
    const repository = github.addRepository("someone/handover");
    const issue = github.addIssue(repository);
    const { url, key: owner } = await server.boot();
    const inspect = createClient({ baseUrl: url, credential: owner });
    const settings = {
      github_app_id: "12345",
      github_webhook_secret: "review-fixture-secret-only",
      github_private_key: github.appPem.trim(),
      github_api_url: github.url,
      github_stars: false,
    };
    const run = (key: string, via = url) =>
      new ConnectorUnderProof(
        "github",
        via,
        key,
        settings,
        undefined,
        url,
      ).once();
    const first = await connectorKey(url, "github");
    const start = await run(first.key);
    expect(start.code, start.output).toBe(0);
    const created = await rowsOf(inspect, "github.issue", "github");
    const id = created.get(issue.node)?.id;
    if (id === undefined) throw new Error("the issue was not created");
    const item = async () => {
      const read = await inspect.GET("/items/{id}", {
        params: {
          path: { id },
          query: { include: "writer", state: "any" },
        },
      });
      if (read.data === undefined)
        throw new Error(`the item was refused: ${JSON.stringify(read.error)}`);
      return read.data.item;
    };
    const agreementOf = async (key: string) => {
      const connector = createClient({ baseUrl: url, credential: key });
      const listed = await connector.GET("/connectors");
      const registration = listed.data?.data[0];
      if (registration === undefined) throw new Error("no registration");
      const looked = await connector.POST(
        "/connectors/{id}/agreements/lookup",
        {
          params: { path: { id: registration.id } },
          body: { item_ids: [id] },
        },
      );
      const record = looked.data?.data[0]?.record;
      if (record === undefined) throw new Error("no agreement");
      return record;
    };

    proxy = new Proxy(url);
    await proxy.start();
    let successor: ConnectorKey | undefined;
    const archivePath = `/items/${id}/transition`;
    proxy.after = async (request, response) => {
      if (
        successor === undefined &&
        (request.path === archivePath ||
          request.path.startsWith(`${archivePath}?`)) &&
        request.input["state"] === "archived" &&
        response.ok
      ) {
        successor = await connectorKey(url, "github");
      }
      return false;
    };
    repository.installation = 2;
    await run(first.key, proxy.url);
    if (successor === undefined)
      throw new Error("the host did not replace the key");
    if (
      proxy.error !== undefined &&
      (proxy.error as Error).name !== "AbortError"
    )
      throw new Error("the proxy failed", { cause: proxy.error });
    const interrupted = await item();
    expect(interrupted.source_id).toBe(issue.node);
    expect(interrupted.state).toBe("archived");
    expect(interrupted.state_writer?.id).toBe(first.id);
    const next = createClient({ baseUrl: url, credential: successor.key });
    const registered = await next.POST("/connectors", {
      body: { name: "github" },
    });
    expect(registered.response.status).toBe(201);
    const inherited = await agreementOf(successor.key);
    expect(inherited["state"]).toBe("active");
    expect(inherited["stateBy"]).toBeUndefined();

    repository.installation = 1;
    const restored = await run(successor.key);
    expect(restored.code, restored.output).toBe(0);
    const row = await item();
    expect(row.id).toBe(id);
    expect(row.source_id).toBe(issue.node);
    expect(row.state).toBe("active");

    issue.title = "Changed at the fixture";
    issue.updated_at = github.now();
    const edited = await run(successor.key);
    expect(edited.code, edited.output).toBe(0);
    const after = await item();
    expect(after.id).toBe(id);
    expect(after.state).toBe("active");
    expect(after.properties["title"]).toBe(issue.title);
    expect(after.state_writer?.id).toBe(successor.id);
  } finally {
    await proxy?.stop();
    await github.stop();
    await server.stop();
  }
}, 180_000);
