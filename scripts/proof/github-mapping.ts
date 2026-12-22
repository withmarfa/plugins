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
    let version = 0;
    const save = async (issue?: Record<string, unknown>): Promise<void> => {
      const { data, error } = await owner.PUT(
        "/plugins/{name}/connector/mapping",
        {
          params: { path: { name: "github" } },
          body: { version, kinds: issue === undefined ? {} : { issue } },
        },
      );
      assert.ok(data, `the mapping was refused: ${JSON.stringify(error)}`);
      version = data.version;
    };
    const onTickets = {
      enabled: true,
      target_type: ticket,
      tier: "library",
      fields: Object.fromEntries(
        ["title", "body", "status", "completed_at", "url"].map((field) => [
          field,
          { from: field },
        ]),
      ),
    };
    await save(onTickets);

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

    await check(
      "github-mapping: a closed ticket of a renamed repository stays when the repository that took its name is taken out",
      async () => {
        const closed = github.addIssue(tracker, {
          title: "Closed",
          state: "closed",
          state_reason: "completed",
          closed_at: github.ago(5),
          updated_at: github.ago(5),
        });
        await runOnce();
        closed.updated_at = github.ago(100);
        tracker.name = "tracker-old";
        const taker = github.addRepository("someone/tracker");
        const mine = github.addIssue(taker, { title: "Mine" });
        await runOnce();
        assert.match(
          String((await ticketOf(closed.node)).properties["url"]),
          /someone\/tracker\/issues/,
        );
        taker.installation = 2;
        await runOnce();
        assert.equal((await ticketOf(mine.node)).state, "archived");
        assert.equal((await ticketOf(closed.node)).state, "active");
        return "the new repository's ticket is archived and the renamed one's is active";
      },
    );

    await check(
      `github-mapping: an issue written before the mapping can't move onto ${ticket} with its connections, so it stays on github.issue and syncs there`,
      async () => {
        await save();
        const held = github.addIssue(tracker, { title: "Held" });
        await runOnce();
        const issueOf = async (): Promise<Item | undefined> =>
          (await rowsOf(marfa, "github.issue", "github")).get(held.node);
        const before = await issueOf();
        assert.ok(before, "the issue is not on github.issue");
        await save(onTickets);
        const { data, error } = await owner.POST(
          "/plugins/{name}/connector/mapping/rewrite",
          {
            params: { path: { name: "github" } },
            body: { kinds: ["issue"] },
          },
        );
        assert.ok(data, `the rewrite was refused: ${JSON.stringify(error)}`);
        await runOnce();
        github.edit(held, { title: "Edited on GitHub" });
        const added = github.addIssue(tracker, { title: "Added" });
        await runOnce();
        const after = await issueOf();
        assert.equal(after?.id, before.id);
        assert.equal(after.properties["title"], "Edited on GitHub");
        assert.equal((await tickets()).has(held.node), false);
        assert.equal((await ticketOf(added.node)).state, "active");
        const { problems } = await registration(manager, key.id);
        const said = Object.values(problems).join("\n");
        assert.match(said, new RegExp(`${before.id} was not moved`));
        assert.match(said, /edge_constraint_violation/);
        held.deleted = true;
        await runOnce();
        assert.equal((await issueOf())?.state, "archived");
        return "the issue kept its item and type, took GitHub's edit and was archived when deleted there, and a new one is a ticket";
      },
    );
  } finally {
    await github.stop();
  }
}
