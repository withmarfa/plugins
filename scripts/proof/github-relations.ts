import { createClient } from "@withmarfa/client";
import { check } from "./check.js";
import { freshConnectorKey } from "./host.js";
import { ConnectorUnderProof, item, rowsOf, type Item } from "./connector.js";
import { appKey, GitHubStub } from "./github-stub.js";

export async function proveGitHubRelations(url: string): Promise<void> {
  const github = await new GitHubStub().start();
  github.appPem = appKey();
  try {
    const repo = github.addRepository("someone/relation-proof", {
      node: "R_relation_proof",
    });
    const a = github.addIssue(repo, { node: "I_relation_a" });
    const b = github.addIssue(repo, {
      node: "I_relation_b",
      state: "closed",
      state_reason: "duplicate",
      closed_at: github.now(),
      duplicate_of: a.node,
    });
    const c = github.addIssue(repo, { node: "I_relation_c" });
    a.relates_to = [b.node];
    b.relates_to = [a.node];
    const key = await freshConnectorKey(url, "github");
    const marfa = createClient({ baseUrl: url, credential: key.key });
    const run = async () => {
      const runner = new ConnectorUnderProof("github", url, key.key, {
        github_app_id: "12345",
        github_private_key: github.appPem.trim(),
        github_webhook_secret: "github-relation-proof-secret",
        github_api_url: github.url,
      });
      const result = await runner.once();
      if (result.code !== 0)
        throw new Error(
          `The connector exited ${String(result.code)}: ${result.output}`,
        );
    };
    const row = async (id: string): Promise<Item> => {
      const found = (await rowsOf(marfa, "github.issue", "github")).get(id);
      if (found === undefined) throw new Error(`No issue for ${id}`);
      return found;
    };
    const edges = async (from: Item, type: string) => {
      const result = await marfa.GET("/items/{id}/edges", {
        params: { path: { id: from.id }, query: { edge_type: type } },
      });
      if (result.data === undefined) throw new Error("Edges were refused");
      return result.data.data;
    };
    const connect = async (from: Item, to: Item, type: string) => {
      const result = await marfa.POST("/edges", {
        body: { from_id: from.id, to_id: to.id, edge_type: type },
      });
      if (!result.response.ok)
        throw new Error("A proof connection was refused");
    };
    const remove = async (id: string) => {
      const result = await marfa.DELETE("/edges/{id}", {
        params: { path: { id } },
      });
      if (!result.response.ok)
        throw new Error("A proof connection removal was refused");
    };
    await check(
      "github: related pairs have one edge, duplicates are restored, and unchanged reruns preserve versions",
      async () => {
        await run();
        const low = await row(a.node);
        const high = await row(b.node);
        const other = await row(c.node);
        const canonical = (await edges(low, "github.relates-to"))[0];
        const duplicate = (await edges(high, "github.duplicate-of"))[0];
        if (
          canonical?.to_id !== high.id ||
          (await edges(high, "github.relates-to")).length !== 0 ||
          duplicate?.to_id !== low.id
        )
          throw new Error("Related or duplicate edges were not imported");
        await remove(duplicate.id);
        await connect(high, low, "github.relates-to");
        await run();
        if (
          (await edges(high, "github.duplicate-of"))[0]?.to_id !== low.id ||
          (await edges(high, "github.relates-to")).length !== 0 ||
          (await edges(low, "github.relates-to"))[0]?.id !== canonical.id ||
          github.writes().length !== 0
        )
          throw new Error(
            "Duplicate restoration or redundant reverse-edge cleanup failed",
          );
        await connect(low, other, "github.relates-to");
        await run();
        if (
          !(a.relates_to ?? []).includes(c.node) ||
          github.writes().length !== 1
        )
          throw new Error("A new related link was not carried once");
        const added = (await edges(low, "github.relates-to")).find(
          (edge) => edge.to_id === other.id,
        );
        if (added === undefined) throw new Error("The new relation is missing");
        await remove(added.id);
        await run();
        if (
          (a.relates_to ?? []).includes(c.node) ||
          github.writes().length !== 2
        )
          throw new Error("A relation removal was not carried once");
        await connect(other, low, "github.relates-to");
        await run();
        const reversed = (await edges(other, "github.relates-to"))[0];
        if (
          reversed?.to_id !== low.id ||
          !(a.relates_to ?? []).includes(c.node) ||
          github.writes().length !== 3
        )
          throw new Error("A related link lost the direction it was drawn in");
        await remove(reversed.id);
        await run();
        if (
          (a.relates_to ?? []).includes(c.node) ||
          (await edges(low, "github.relates-to")).some(
            (edge) => edge.to_id === other.id,
          ) ||
          github.writes().length !== 4
        )
          throw new Error("A related link came back from its other end");
        const before = await item(marfa, low.id);
        const ids = (await edges(low, "github.relates-to")).map(
          (edge) => edge.id,
        );
        await run();
        if (
          (await item(marfa, low.id)).version !== before.version ||
          JSON.stringify(
            (await edges(low, "github.relates-to")).map((edge) => edge.id),
          ) !== JSON.stringify(ids) ||
          github.writes().length !== 4
        )
          throw new Error("An unchanged relation caused writes");
        return "one edge a pair, read-only duplicate restoration, redundant reverse cleanup, two-way related links from either end and exact no-op versions held on the real server";
      },
    );
    await check(
      "github: a blocker GitHub took before the next one failed is removed there once a person removes it, and the next one is sent",
      async () => {
        const from = await row(a.node);
        const blockers = [await row(b.node), await row(c.node)];
        for (const one of blockers)
          await connect(from, one, "github.blocked-by");
        let sent = 0;
        github.onAsked = ({ body }) => {
          const { query } = (body ?? {}) as { query?: string };
          if (query?.startsWith("mutation AddBlockedBy") !== true) return;
          sent += 1;
          if (sent === 2) github.mutationsFailing = 1;
        };
        await run();
        github.onAsked = undefined;
        const isTaken = (one: Item) =>
          a.blocked_by.includes(String(one.properties["github_id"]));
        const taken = blockers.find(isTaken);
        const next = blockers.find((one) => !isTaken(one));
        const edge = (await edges(from, "github.blocked-by")).find(
          (one) => one.to_id === taken?.id,
        );
        if (next === undefined || edge === undefined)
          throw new Error("GitHub did not take exactly one blocker");
        await remove(edge.id);
        await run();
        const left = await edges(from, "github.blocked-by");
        if (
          a.blocked_by.join() !== next.properties["github_id"] ||
          left.map((one) => one.to_id).join() !== next.id
        )
          throw new Error(
            `GitHub holds the blockers ${a.blocked_by.join(", ")} and Marfa ${left.map((one) => one.to_id).join(", ")}`,
          );
        return "the removed blocker left GitHub, and both sides hold the next one alone";
      },
    );
  } finally {
    await github.stop();
  }
}
