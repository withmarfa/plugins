import assert from "node:assert/strict";
import { createClient, type MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  edit,
  hostMintedKey,
  registration,
  rowsOf,
  type Item,
} from "./connector.js";
import { appKey, GitHubStub } from "./github-stub.js";
import { installerKeyAt, installTypes } from "./install.js";

const ticket = "common.ticket.task";

export async function proveGitHubMapping(
  marfa: MarfaClient,
  url: string,
  manager: MarfaClient,
): Promise<void> {
  const github = await new GitHubStub().start();
  github.appPem = appKey();
  try {
    const tracker = github.addRepository("someone/tracker");
    const other = github.addRepository("someone/other");
    const parent = github.addIssue(tracker, { title: "Parent" });
    const child = github.addIssue(tracker, {
      title: "Child",
      parent: parent.node,
    });
    const away = github.addIssue(other, { title: "Away" });

    const key = await hostMintedKey(url, "github");
    await installTypes(url, "tickets");
    const owner = createClient({
      baseUrl: url,
      credential: installerKeyAt(url),
    });
    const { data, error } = await owner.PUT(
      "/plugins/{name}/connector/mapping",
      {
        params: { path: { name: "github" } },
        body: {
          version: 0,
          kinds: {
            issue: {
              enabled: true,
              target_type: ticket,
              tier: "library",
              fields: Object.fromEntries(
                ["title", "body", "status", "completed_at", "url"].map(
                  (field) => [field, { from: field }],
                ),
              ),
            },
          },
        },
      },
    );
    assert.ok(data, `the mapping was refused: ${JSON.stringify(error)}`);

    const runOnce = async (): Promise<void> => {
      const { code, output } = await new ConnectorUnderProof(
        "github",
        url,
        key.key,
        {
          github_app_id: "12345",
          github_private_key: github.appPem.trim(),
          github_webhook_secret: "github-mapping-proof-secret",
          github_api_url: github.url,
        },
      ).once();
      assert.equal(code, 0, output);
    };
    const tickets = (): Promise<Map<string, Item>> =>
      rowsOf(marfa, ticket, "github");
    const versions = async (): Promise<Record<string, number>> =>
      Object.fromEntries(
        [...(await tickets())].map(([link, row]) => [link, row.version]),
      );
    const ticketOf = async (node: string): Promise<Item> => {
      const row = (await tickets()).get(node);
      assert.ok(row, `no ticket holds ${node}`);
      return row;
    };

    await check(
      `github-mapping: issues mapped onto ${ticket} arrive, and two more runs change none of them`,
      async () => {
        await runOnce();
        assert.deepEqual(
          [...(await tickets()).values()]
            .map((row) => row.properties["title"])
            .sort(),
          ["Away", "Child", "Parent"],
        );
        assert.equal((await rowsOf(marfa, "github.issue", "github")).size, 0);
        assert.equal((await ticketOf(child.node)).tier, "library");
        const before = await versions();
        await runOnce();
        await runOnce();
        assert.deepEqual(await versions(), before);
        const conditions = Object.keys(
          (await registration(manager, key.id)).problems,
        );
        assert.ok(
          conditions.includes("mapping-connection:issue:github.in-repository"),
        );
        assert.ok(!conditions.includes("unplaced"), conditions.join());
        return "three tickets in the library, unchanged by two more runs that succeeded";
      },
    );

    await check(
      "github-mapping: a ticket edited in Marfa changes its issue on GitHub",
      async () => {
        const row = await ticketOf(child.node);
        await edit(marfa, row, {
          title: "Edited in Marfa",
          status: "completed",
        });
        await runOnce();
        assert.equal(child.title, "Edited in Marfa");
        assert.equal(child.state, "closed");
        return "the title and the closing reached the stand-in";
      },
    );

    await check(
      "github-mapping: an issue deleted on GitHub, and one whose repository is taken out, are archived, and no other ticket is",
      async () => {
        child.deleted = true;
        other.installation = 2;
        await runOnce();
        const states = Object.fromEntries(
          [...(await tickets())].map(([link, row]) => [link, row.state]),
        );
        assert.deepEqual(states, {
          [parent.node]: "active",
          [child.node]: "archived",
          [away.node]: "archived",
        });
        return "the two tickets are archived and the third is active";
      },
    );
  } finally {
    await github.stop();
  }
}
