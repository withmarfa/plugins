import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import {
  appKey,
  GitHubStub,
  type Issue,
} from "../../../scripts/proof/github-stub.js";
import { issueEntry } from "../src/entries.js";
const run = promisify(execFile);
let marfa: ScriptedServer;
let github: GitHubStub;
const key = appKey();
beforeEach(async () => {
  marfa = await new ScriptedServer("github", {
    types: [
      "github.repository",
      "github.issue",
      "github.comment",
      "github.file",
      "github.file.image",
      "github.pull_request",
      "github.discussion",
      "github.notification",
      "github.repository_file",
      "github.directory",
      "github.release",
    ],
    edges: [
      "github.in-repository",
      "github.sub-issue-of",
      "github.blocked-by",
      "github.relates-to",
      "github.duplicate-of",
      "github.closes",
      "github.closed-by",
      "parent-of",
      "about",
      "references",
      "comments-on",
      "in-thread",
      "in-collection",
      "attached-to",
    ],
  }).start();
  github = await new GitHubStub().start();
  github.appPem = key;
});
afterEach(async () => {
  await marfa.stop();
  await github.stop();
});
function started(env: Record<string, unknown> = {}) {
  return run(
    "node",
    [resolve(import.meta.dirname, "../dist/main.js"), "--once"],
    {
      env: marfa.processEnv({
        PATH: process.env["PATH"],
        MARFA_API_URL: marfa.url,
        MARFA_API_KEY: marfa.key,
        github_app_id: "12345",
        github_private_key: key,
        github_webhook_secret: "test-secret",
        ...github.settings,
        ...env,
      }),
    },
  );
}
async function once(env: Record<string, unknown> = {}) {
  return (await started(env)).stderr;
}
const queryOf = ({ body }: { readonly body?: unknown }): string =>
  (body as { query?: string } | undefined)?.query ?? "";
// GitHub takes the relation, and the run ends there.
async function killedAt(mutation: string): Promise<void> {
  const stopped = started();
  github.onAsked = (asked) => {
    if (queryOf(asked).startsWith(`mutation ${mutation}`))
      stopped.child.kill("SIGKILL");
  };
  await expect(stopped).rejects.toThrow();
  github.onAsked = undefined;
  marfa.holder = undefined;
}
// GitHub doesn't answer what it holds after the relation.
function unheard(mutation: string): void {
  let made = false;
  github.onAsked = (asked) => {
    const query = queryOf(asked);
    if (made && query.startsWith("query Issues")) github.queriesFailing = 1;
    if (query.startsWith(`mutation ${mutation}`)) made = true;
  };
}
function row(node: string) {
  const found = marfa.rows.find((one) => one.properties["github_id"] === node);
  if (!found) throw new Error(`No row for ${node}`);
  return found;
}
function links(node: string, type: string) {
  return marfa
    .targetsOf(row(node).id, type)
    .map((id) => marfa.byId(id).properties["github_id"]);
}
describe("related and duplicate issues", () => {
  it("stores a symmetric pair once in stable node order, keeps external URLs, and restores duplicate edits", async () => {
    const repo = github.addRepository("someone/tracker");
    const a = github.addIssue(repo);
    const b = github.addIssue(repo);
    const outside = github.addRepository("stranger/public", {
      installation: 99,
      private: false,
    });
    const external = github.addIssue(outside);
    const c = github.addIssue(repo, { duplicate_of: external.node });
    a.relates_to = [b.node, external.node];
    b.relates_to = [a.node];
    b.duplicate_of = a.node;
    await once();
    const low = a.node < b.node ? a.node : b.node;
    const high = a.node < b.node ? b.node : a.node;
    expect(links(low, "github.relates-to")).toEqual([high]);
    expect(links(high, "github.relates-to")).toEqual([]);
    expect(row(a.node).properties["related_urls"]).toEqual([
      `https://github.com/stranger/public/issues/${String(external.number)}`,
    ]);
    expect(links(b.node, "github.duplicate-of")).toEqual([a.node]);
    const edge = marfa.edges.find(
      (one) => one.edge_type === "github.duplicate-of",
    );
    if (edge === undefined) throw new Error("No expected edge");
    marfa.removeEdge(edge.id);
    marfa.drawEdge(row(b.node).id, row(c.node).id, "github.duplicate-of");
    marfa.drawEdge(row(a.node).id, row(b.node).id, "github.duplicate-of");
    await once();
    expect(links(b.node, "github.duplicate-of")).toEqual([a.node]);
    expect(links(a.node, "github.duplicate-of")).toEqual([]);
    expect(row(c.node).properties["duplicate_of_url"]).toBe(
      `https://github.com/stranger/public/issues/${String(external.number)}`,
    );
    expect(github.writes()).toEqual([]);
  });
  it("notices related links changing while REST listings answer 304", async () => {
    const repo = github.addRepository("someone/tracker");
    const a = github.addIssue(repo);
    const b = github.addIssue(repo);
    const low = a.node < b.node ? a : b;
    const high = a.node < b.node ? b : a;
    await once();
    a.relates_to = [b.node];
    b.relates_to = [a.node];
    await once();
    expect(links(low.node, "github.relates-to")).toEqual([high.node]);
    a.relates_to = [];
    b.relates_to = [];
    await once();
    expect(links(low.node, "github.relates-to")).toEqual([]);
  });
  it("retains prior connections while relationship reads are rate limited", async () => {
    const repo = github.addRepository("someone/tracker");
    const a = github.addIssue(repo);
    const b = github.addIssue(repo);
    const low = a.node < b.node ? a : b;
    const high = a.node < b.node ? b : a;
    a.relates_to = [b.node];
    b.relates_to = [a.node];
    await once();
    a.relates_to = [];
    b.relates_to = [];
    github.budget("graphql").remaining = 100;
    await once();
    expect(links(low.node, "github.relates-to")).toEqual([high.node]);
    github.refill("graphql");
    await once();
    expect(links(low.node, "github.relates-to")).toEqual([]);
  });
  it("reads every page of related issues", async () => {
    const repo = github.addRepository("someone/tracker");
    const a = github.addIssue(repo);
    const b = github.addIssue(repo);
    const c = github.addIssue(repo);
    a.relates_to = [b.node, c.node];
    b.relates_to = [a.node];
    c.relates_to = [a.node];
    github.relatedPageSize = 1;
    await once();
    const expected = [b.node, c.node].filter((id) => a.node < id);
    expect(links(a.node, "github.relates-to")).toEqual(expected);
    expect(
      github.asked.some(
        (one) =>
          one.path === "/graphql" &&
          (one.body as { query: string }).query.includes("query RelatedIssues"),
      ),
    ).toBe(true);
  });
  it("restores issue relations selected read-only while carrying a comment edit", async () => {
    const repo = github.addRepository("someone/tracker");
    const a = github.addIssue(repo);
    const b = github.addIssue(repo);
    const c = github.addIssue(repo);
    a.relates_to = [b.node];
    b.relates_to = [a.node];
    const comment = github.addComment(a, "Before", "marfa[bot]");
    comment.app = true;
    await once();
    const canonical = marfa.edges.find(
      (one) => one.edge_type === "github.relates-to",
    );
    if (canonical === undefined) throw new Error("No canonical edge");
    marfa.removeEdge(canonical.id);
    marfa.drawEdge(row(a.node).id, row(c.node).id, "github.relates-to");
    marfa.edit(row(comment.node).id, { body: "After" });
    await once({ github_read_only: "issue" });
    expect(links(a.node, "github.relates-to")).toEqual([b.node]);
    expect(a.relates_to).toEqual([b.node]);
    expect(c.relates_to ?? []).toEqual([]);
    expect(comment.body).toBe("After");
    await once();
    const writes = github.writes().length;
    marfa.drawEdge(row(a.node).id, row(c.node).id, "github.relates-to");
    await once();
    expect(a.relates_to).toEqual([b.node, c.node]);
    expect(github.writes().length).toBe(writes + 1);
  });
  it("removes a redundant reverse drawing immediately without writing GitHub", async () => {
    const repo = github.addRepository("someone/tracker");
    const a = github.addIssue(repo);
    const b = github.addIssue(repo);
    const low = a.node < b.node ? a : b;
    const high = a.node < b.node ? b : a;
    a.relates_to = [b.node];
    b.relates_to = [a.node];
    await once();
    const canonical = marfa.edges.find(
      (one) => one.edge_type === "github.relates-to",
    );
    if (canonical === undefined) throw new Error("No canonical edge");
    const writes = github.writes().length;
    marfa.drawEdge(row(high.node).id, row(low.node).id, "github.relates-to");
    await once();
    expect(links(low.node, "github.relates-to")).toEqual([high.node]);
    expect(links(high.node, "github.relates-to")).toEqual([]);
    expect(
      marfa.edges
        .filter((one) => one.edge_type === "github.relates-to")
        .map((one) => one.id),
    ).toEqual([canonical.id]);
    expect(github.writes().length).toBe(writes);
    await once();
    expect(
      marfa.edges
        .filter((one) => one.edge_type === "github.relates-to")
        .map((one) => one.id),
    ).toEqual([canonical.id]);
    expect(github.writes().length).toBe(writes);
    marfa.removeEdge(canonical.id);
    await once();
    expect(a.relates_to).toEqual([]);
    expect(b.relates_to).toEqual([]);
    expect(github.writes().length).toBe(writes + 1);
  });
  it("keeps a reverse drawing and restores refused additions", async () => {
    const repo = github.addRepository("someone/tracker");
    const a = github.addIssue(repo);
    const b = github.addIssue(repo);
    const low = a.node < b.node ? a : b;
    const high = a.node < b.node ? b : a;
    await once();
    github.relationsRefused = true;
    marfa.drawEdge(row(low.node).id, row(high.node).id, "github.relates-to");
    expect(await once()).toContain("Relationship refused");
    expect(links(low.node, "github.relates-to")).toEqual([]);
    github.relationsRefused = false;
    marfa.drawEdge(row(high.node).id, row(low.node).id, "github.relates-to");
    await once();
    expect(links(high.node, "github.relates-to")).toEqual([low.node]);
    expect(a.relates_to).toEqual([b.node]);
    expect(b.relates_to).toEqual([a.node]);
    const writes = github.writes().length;
    // Every invocation starts a new connector process with its saved state.
    await once();
    expect(links(low.node, "github.relates-to")).toEqual([]);
    expect(links(high.node, "github.relates-to")).toEqual([low.node]);
    const edges = marfa.edges.map((one) => one.id);
    await once();
    expect(marfa.edges.map((one) => one.id)).toEqual(edges);
    expect(github.writes().length).toBe(writes);
  });
  it("carries a relation add and removal and writes nothing when unchanged", async () => {
    const repo = github.addRepository("someone/tracker");
    const a = github.addIssue(repo);
    const b = github.addIssue(repo);
    await once();
    const low = a.node < b.node ? a : b;
    const high = a.node < b.node ? b : a;
    marfa.drawEdge(row(low.node).id, row(high.node).id, "github.relates-to");
    await once();
    expect(a.relates_to).toEqual([b.node]);
    expect(b.relates_to).toEqual([a.node]);
    const edge = marfa.edges.find(
      (one) => one.edge_type === "github.relates-to",
    );
    if (edge === undefined) throw new Error("No expected edge");
    marfa.removeEdge(edge.id);
    await once();
    expect(a.relates_to).toEqual([]);
    expect(b.relates_to).toEqual([]);
    const versions = marfa.rows.map((one) => one.version);
    const edges = marfa.edges.map((one) => one.id);
    const before = marfa.requests.length;
    const writes = github.writes().length;
    await once();
    expect(github.writes().length).toBe(writes);
    expect(marfa.rows.map((one) => one.version)).toEqual(versions);
    expect(marfa.edges.map((one) => one.id)).toEqual(edges);
    expect(
      marfa.requests
        .slice(before)
        .filter(
          (one) =>
            ["PATCH", "DELETE"].includes(one.method) &&
            /^\/(items|edges)\//.test(one.path),
        ),
    ).toEqual([]);
  });
});

describe.each(["lower", "higher"] as const)(
  "a related link drawn from the issue with the %s ID",
  (end) => {
    const type = "github.relates-to";
    let from: Issue;
    let to: Issue;
    beforeEach(async () => {
      const repo = github.addRepository("someone/tracker");
      const ends = [github.addIssue(repo), github.addIssue(repo)];
      ends.sort((one, other) => (one.node < other.node ? -1 : 1));
      if (end === "higher") ends.reverse();
      [from, to] = ends as [Issue, Issue];
      await once();
    });
    const draw = (one = from, other = to): void => {
      marfa.drawEdge(row(one.node).id, row(other.node).id, type);
    };
    const undraw = (): void => {
      for (const edge of marfa.edges.filter((one) => one.edge_type === type))
        marfa.removeEdge(edge.id);
    };
    const shown = () =>
      marfa.edges
        .filter((one) => one.edge_type === type)
        .map((one) =>
          [one.from_id, one.to_id].map(
            (id) => marfa.byId(id).properties["github_id"],
          ),
        );
    const asDrawn = (one = from, other = to): void => {
      expect(shown()).toEqual([[one.node, other.node]]);
      expect([from.relates_to, to.relates_to]).toEqual([
        [to.node],
        [from.node],
      ]);
    };
    const gone = (): void => {
      expect(shown()).toEqual([]);
      expect([from.relates_to ?? [], to.relates_to ?? []]).toEqual([[], []]);
    };
    const settled = async (): Promise<void> => {
      await once();
      const [writes, edges] = [github.writes().length, marfa.edges.length];
      const drawn = marfa.edges.map((one) => one.id);
      await once();
      expect(github.writes()).toHaveLength(writes);
      expect(marfa.edges).toHaveLength(edges);
      expect(marfa.edges.map((one) => one.id)).toEqual(drawn);
    };
    const drawn = async (): Promise<void> => {
      draw();
      await once();
      expect(from.relates_to).toEqual([to.node]);
    };

    it("stays as it was drawn", async () => {
      await drawn();
      await settled();
      asDrawn();
    });

    it("is gone from both once it's removed, though no run has read it", async () => {
      await drawn();
      undraw();
      await settled();
      gone();
    });

    it("is gone from both once it's removed after a run that GitHub didn't answer", async () => {
      draw();
      github.losesRelations = 1;
      unheard("AddRelatesTo");
      expect(await once()).toContain("waits");
      github.onAsked = undefined;
      expect(from.relates_to).toEqual([to.node]);
      undraw();
      await settled();
      gone();
    });

    it("is gone from both once it's removed after a run that ended with it", async () => {
      draw();
      await killedAt("AddRelatesTo");
      expect(from.relates_to).toEqual([to.node]);
      undraw();
      await settled();
      gone();
    });

    it("is gone from Marfa once it's removed on GitHub", async () => {
      await drawn();
      await once();
      from.relates_to = to.relates_to = [];
      await settled();
      gone();
    });

    it.each([
      ["with nothing sent", undefined],
      [
        "after a removal that GitHub refused to take yet",
        () => (github.mutationsFailing = 1),
      ],
      [
        "after a removal that GitHub limited",
        () => (github.mutationsLimited = 100),
      ],
      [
        "after a removal that GitHub took without an answer",
        () => {
          github.losesRelations = 1;
          unheard("RemoveRelatesTo");
        },
      ],
    ])(
      "stays on both once it's removed and drawn from the other one, %s",
      async (_, fail) => {
        await drawn();
        await once();
        undraw();
        if (fail !== undefined) {
          fail();
          expect(await once()).toContain("waits");
          github.mutationsLimited = 0;
          github.onAsked = undefined;
        }
        const before = github.writes().length;
        draw(to, from);
        await settled();
        asDrawn(to, from);
        if (fail === undefined) expect(github.writes()).toHaveLength(before);
      },
    );

    it("shows once where it's drawn from both in one interval, as it was first drawn", async () => {
      draw();
      marfa.advance(1000);
      draw(to, from);
      await settled();
      asDrawn();
    });

    it("shows once, as it was, where it's drawn from the other one too", async () => {
      await drawn();
      await once();
      draw(to, from);
      await settled();
      asDrawn();
    });

    it("shows once where somebody relates the two on GitHub as well", async () => {
      draw();
      from.relates_to = [to.node];
      to.relates_to = [from.node];
      await settled();
      asDrawn();
    });

    it.each(["from", "to"] as const)(
      "stays through the bin of the issue it runs %s",
      async (which) => {
        await drawn();
        const { id } = row((which === "from" ? from : to).node);
        marfa.trash(id);
        await once();
        await once();
        marfa.restore(id);
        await settled();
        asDrawn();
      },
    );

    it("stays as it was drawn where GitHub refuses its removal", async () => {
      await drawn();
      undraw();
      github.relationsRefused = true;
      expect(await once()).toContain("GitHub refused removing a related issue");
      github.relationsRefused = false;
      asDrawn();
      await settled();
      asDrawn();
    });

    it("is gone from both once it's removed while the other issue is in the bin", async () => {
      await drawn();
      const { id } = row(to.node);
      marfa.trash(id);
      await once();
      undraw();
      await once();
      marfa.restore(id);
      await settled();
      gone();
    });
  },
);

describe.each([
  ["lower", "github.relates-to"],
  ["higher", "github.relates-to"],
  ["lower", "github.blocked-by"],
  ["lower", "github.sub-issue-of"],
])(
  "a link from the issue with the %s ID into another private repository, %s",
  (end, type) => {
    let from: Issue;
    let to: Issue;
    beforeEach(async () => {
      const ends = ["someone/tracker", "someone/other"].map((name) =>
        github.addIssue(github.addRepository(name, { private: true })),
      );
      ends.sort((one, other) => (one.node < other.node ? -1 : 1));
      if (end === "higher") ends.reverse();
      [from, to] = ends as [Issue, Issue];
      await once();
      marfa.drawEdge(row(from.node).id, row(to.node).id, type);
      await once();
      expect(onGitHub()).toEqual([to.node]);
    });
    const onGitHub = (): readonly string[] =>
      type === "github.relates-to"
        ? (from.relates_to ?? [])
        : type === "github.blocked-by"
          ? from.blocked_by
          : from.parent === null
            ? []
            : [from.parent];
    const undraw = (): void => {
      for (const edge of marfa.edges.filter((one) => one.edge_type === type))
        marfa.removeEdge(edge.id);
    };

    it("is gone from both once it's removed in Marfa", async () => {
      undraw();
      await once();
      expect(onGitHub()).toEqual([]);
      await once();
      expect(links(from.node, type)).toEqual([]);
      expect(links(to.node, type)).toEqual([]);
    });

    it("is gone from both once it's removed after GitHub didn't answer the removal", async () => {
      undraw();
      github.mutationsFailing = 1;
      expect(await once()).toContain("waits");
      await once();
      await once();
      expect(onGitHub()).toEqual([]);
      expect(links(from.node, type)).toEqual([]);
    });

    it("stays as it is through an edit of either issue", async () => {
      const edges = marfa.edges.map((one) => one.id);
      for (const { node } of [from, to]) {
        marfa.advance(Math.max(1000, Date.now() - marfa.time));
        marfa.edit(row(node).id, { title: `Edited ${node}` });
        await once();
        expect(links(from.node, type)).toEqual([to.node]);
        expect(marfa.edges.map((one) => one.id)).toEqual(edges);
      }
      expect([from.title, to.title]).toEqual(
        [from, to].map(({ node }) => `Edited ${node}`),
      );
    });

    it("stays as it was drawn where it's removed while github_repositories leaves the other repository out", async () => {
      undraw();
      const named = { github_repositories: "someone/tracker, someone/other" };
      const [name = ""] = github.repositories
        .filter((one) => one.node === from.repository)
        .map((one) => `${one.owner}/${one.name}`);
      expect(await once({ ...named, github_repositories: name })).toContain(
        "is left out by github_repositories",
      );
      expect(links(from.node, type)).toEqual([to.node]);
      await once(named);
      expect(links(from.node, type)).toEqual([to.node]);
      expect(links(to.node, type)).toEqual([]);
      expect(onGitHub()).toEqual([to.node]);
    });
  },
);

describe("a change of which GitHub took some relations", () => {
  let issue: Issue;
  let first: Issue;
  let second: Issue;
  beforeEach(() => {
    const repo = github.addRepository("someone/tracker");
    issue = github.addIssue(repo);
    first = github.addIssue(repo);
    second = github.addIssue(repo);
  });

  const draw = (other: Issue, type = "github.blocked-by"): void => {
    marfa.drawEdge(row(issue.node).id, row(other.node).id, type);
  };
  const undraw = (other: Issue): void => {
    const [from, to] = [row(issue.node).id, row(other.node).id];
    const edge = marfa.edges.find(
      (one) => one.from_id === from && one.to_id === to,
    );
    marfa.removeEdge(edge?.id ?? "");
  };
  // Fails GitHub's answer to the second relation change it is sent.
  const failSecond = (fail: () => void): void => {
    let sent = 0;
    github.onAsked = ({ body }) => {
      const { query } = (body ?? {}) as { query?: string };
      if (!/^mutation (Add|Remove)/.test(query ?? "")) return;
      sent += 1;
      if (sent === 2) fail();
    };
  };
  const mended = (): void => {
    github.onAsked = undefined;
    github.mutationsLimited = 0;
  };
  const failures: [string, () => void][] = [
    [
      "did not answer",
      () => {
        github.mutationsFailing = 1;
      },
    ],
    [
      "limited",
      () => {
        github.mutationsLimited = 100;
      },
    ],
  ];

  it.each(failures)(
    "removes a blocker it made, removed in Marfa while the next one GitHub %s waits",
    async (_, fail) => {
      await once();
      draw(first);
      draw(second);
      failSecond(fail);
      expect(await once()).toContain("waits");
      expect(issue.blocked_by).toEqual([first.node]);
      mended();
      undraw(first);
      await once();
      expect(issue.blocked_by).toEqual([second.node]);
      expect(links(issue.node, "github.blocked-by")).toEqual([second.node]);
    },
  );

  it.each(failures)(
    "makes a blocker it removed, drawn again in Marfa while the next removal GitHub %s waits",
    async (_, fail) => {
      issue.blocked_by = [first.node, second.node];
      await once();
      undraw(first);
      undraw(second);
      failSecond(fail);
      expect(await once()).toContain("waits");
      expect(issue.blocked_by).toEqual([second.node]);
      mended();
      draw(first);
      await once();
      expect(issue.blocked_by).toEqual([first.node]);
      expect(links(issue.node, "github.blocked-by")).toEqual([first.node]);
    },
  );

  it("removes a blocker whose answer was lost, removed in Marfa since", async () => {
    await once();
    draw(first);
    github.losesRelations = 1;
    expect(await once()).toContain("waits");
    expect(issue.blocked_by).toEqual([first.node]);
    undraw(first);
    await once();
    expect(issue.blocked_by).toEqual([]);
    expect(links(issue.node, "github.blocked-by")).toEqual([]);
  });

  it("removes a blocker of an issue closed long ago whose answer was lost, removed in Marfa before a run read the issue", async () => {
    const old = { state: "closed", state_reason: "completed" } as const;
    for (const one of [issue, first])
      Object.assign(one, { ...old, closed_at: github.ago(100) });
    await once();
    for (const one of [issue, first]) one.updated_at = github.ago(100);
    await once();
    draw(first);
    github.losesRelations = 1;
    unheard("AddBlockedBy");
    expect(await once()).toContain("waits");
    expect(issue.blocked_by).toEqual([first.node]);
    mended();
    undraw(first);
    await once();
    github.edit(issue, { title: "Read again" });
    await once();
    await once();
    expect(issue.blocked_by).toEqual([]);
    expect(links(issue.node, "github.blocked-by")).toEqual([]);
  });

  describe("on an issue made in Marfa", () => {
    let id: string;
    beforeEach(async () => {
      await once();
      id = marfa.insert(
        undefined,
        { title: "New" },
        "github.issue",
        "person",
      ).id;
      const [repo] = marfa.targetsOf(
        row(first.node).id,
        "github.in-repository",
      );
      marfa.drawEdge(id, repo ?? "", "github.in-repository");
      for (const { node } of [first, second])
        marfa.drawEdge(id, row(node).id, "github.blocked-by");
    });
    const made = () => {
      const node = marfa.byId(id).properties["github_id"];
      const found = [...github.issues.values()].find(
        (one) => one.node === node,
      );
      if (found === undefined) throw new Error("not made");
      return found;
    };
    const blockers = () =>
      marfa
        .targetsOf(id, "github.blocked-by")
        .map((to) => marfa.byId(to).properties["github_id"]);

    it.each(failures)(
      "keeps the blocker GitHub %s, and makes it on the next run",
      async (_, fail) => {
        failSecond(fail);
        expect(await once()).toContain("waits");
        expect(made().blocked_by).toEqual([first.node]);
        expect(blockers()).toEqual([first.node, second.node]);
        mended();
        await once();
        expect(made().blocked_by).toEqual([first.node, second.node]);
        expect(blockers()).toEqual([first.node, second.node]);
      },
    );

    it.each(failures)(
      "removes the one it made, removed in Marfa while the one GitHub %s waits",
      async (_, fail) => {
        failSecond(fail);
        await once();
        mended();
        const edge = marfa.edges.find(
          (one) => one.from_id === id && one.to_id === row(first.node).id,
        );
        marfa.removeEdge(edge?.id ?? "");
        await once();
        await once();
        expect(made().blocked_by).toEqual([second.node]);
        expect(blockers()).toEqual([second.node]);
      },
    );
  });

  describe("moves an issue from one parent to another", () => {
    const parents = () => [
      [issue.parent],
      links(issue.node, "github.sub-issue-of"),
    ];
    const move = (to: Issue): void => {
      const { parent } = issue;
      const from = [first, second].find(({ node }) => node === parent);
      if (from !== undefined) undraw(from);
      draw(to, "github.sub-issue-of");
    };
    const asked = () =>
      github
        .writes()
        .map(({ body }) =>
          /^mutation (\w+)/.exec((body as { query?: string }).query ?? ""),
        )
        .map((found) => found?.[1]);
    beforeEach(async () => {
      issue.parent = first.node;
      await once();
      expect(parents()).toEqual([[first.node], [first.node]]);
    });

    it("in one request, so none leaves it with no parent", async () => {
      move(second);
      await once();
      expect(asked()).toEqual(["AddSubIssue"]);
      expect(parents()).toEqual([[second.node], [second.node]]);
      await once();
      expect(asked()).toHaveLength(1);
    });

    it.each([
      ["took without an answer", () => (github.losesRelations = 1)],
      ["limited", () => (github.mutationsLimited = 100)],
    ])("and back where GitHub %s", async (_, fail) => {
      move(second);
      fail();
      expect(await once()).toContain("waits");
      mended();
      undraw(second);
      draw(first, "github.sub-issue-of");
      await once();
      await once();
      expect(parents()).toEqual([[first.node], [first.node]]);
    });

    it("and keeps Marfa's where GitHub's user moved it too and then commented on it, and names the other", async () => {
      const third = github.addIssue(github.repositories[0] ?? expect.fail());
      await once();
      move(second);
      issue.parent = third.node;
      github.addComment(issue, "Moved");
      const { updated_at: movedAt = "" } =
        marfa.edges.find(
          ({ to_id: to, edge_type: type }) =>
            to === row(second.node).id && type === "github.sub-issue-of",
        ) ?? {};
      expect(Date.parse(issue.updated_at)).toBeGreaterThan(Date.parse(movedAt));
      expect(await once()).toContain(
        `the vendor moved ${row(issue.node).id} too, to ${row(third.node).id}`,
      );
      await once();
      expect(asked()).toEqual(["AddSubIssue"]);
      expect(parents()).toEqual([[second.node], [second.node]]);
    });

    it("and leaves it under the first where GitHub refuses the other", async () => {
      const elsewhere = github.addIssue(github.addRepository("other/tracker"));
      await once();
      undraw(first);
      draw(elsewhere, "github.sub-issue-of");
      expect(await once()).toContain("GitHub refused its parent");
      await once();
      expect(parents()).toEqual([[first.node], [first.node]]);
    });
  });

  it("removes a parent it made while GitHub's answer to what it holds is lost", async () => {
    await once();
    draw(first, "github.sub-issue-of");
    unheard("AddSubIssue");
    expect(await once()).toContain("waits");
    expect(issue.parent).toBe(first.node);
    mended();
    undraw(first);
    await once();
    expect(issue.parent).toBeNull();
    expect(links(issue.node, "github.sub-issue-of")).toEqual([]);
  });

  it("removes a blocker it made beside a field GitHub refused, and still says what was refused", async () => {
    await once();
    marfa.edit(row(issue.node).id, { labels: ["x".repeat(60)] });
    draw(first);
    expect(await once()).toContain("GitHub refused the change");
    expect(issue.blocked_by).toEqual([first.node]);
    undraw(first);
    expect(await once()).toContain("GitHub refused the change");
    expect(issue.blocked_by).toEqual([]);
    expect(links(issue.node, "github.blocked-by")).toEqual([]);
    expect(await once()).toContain("GitHub refused the change");
    const { length } = github.writes();
    expect(await once()).toContain("GitHub refused the change");
    expect(github.writes()).toHaveLength(length);
  });
});

it.each([
  ["read first", 1],
  ["read last", 2],
])(
  "keeps a public issue's links into a private repository of its own account while an edit waits, in an account %s",
  async (_, own) => {
    github.installations = [
      { id: 1, login: "one" },
      { id: 2, login: "two" },
    ];
    const near = github.addRepository("near/public", {
      installation: own,
      private: false,
    });
    const hidden = github.addRepository("near/private", { installation: own });
    github.addIssue(
      github.addRepository("far/tracker", { installation: 3 - own }),
    );
    const issue = github.addIssue(near);
    const [related, blocker] = [
      github.addIssue(hidden),
      github.addIssue(hidden),
    ];
    issue.relates_to = [related.node];
    related.relates_to = [issue.node];
    issue.blocked_by = [blocker.node];
    await once();
    await once();
    const drawn = () => [
      ...links(issue.node, "github.relates-to"),
      ...links(related.node, "github.relates-to"),
      ...links(issue.node, "github.blocked-by"),
    ];
    const before = drawn();
    expect(before).toHaveLength(2);

    marfa.edit(row(issue.node).id, { title: "Edited" });
    github.writesLimited = { left: 99, status: 403 };
    for (let runs = 0; runs < 2; runs += 1) {
      await once();
      expect(drawn()).toEqual(before);
      marfa.advance(1000);
    }
    github.writesLimited = undefined;
    marfa.advance(3_600_000);
    await once();
    expect(issue.title).toBe("Edited");
    expect(drawn()).toEqual(before);
  },
);

it("maps symmetric links and duplicates onto declared issue connections", () => {
  const entry = issueEntry(
    {
      node: "I_a",
      number: 1,
      title: "Issue",
      body: null,
      open: true,
      reason: null,
      url: "https://github.com/someone/tracker/issues/1",
      closedAt: null,
      createdAt: "2026-10-01T00:00:00Z",
      updatedAt: "2026-10-01T00:00:00Z",
      author: "someone",
      labels: [],
      assignees: [],
      repository: { node: "R_1", name: "someone/tracker" },
      transfer: null,
    },
    {
      parent: null,
      blockedBy: [],
      relatesTo: [
        {
          id: "I_b",
          url: "https://github.com/someone/tracker/issues/2",
          repository: { id: "R_1" },
        },
      ],
      duplicateOf: null,
    },
    new Set(["R_1"]),
  );
  expect(entry.connections?.["github.relates-to"]).toEqual([
    { type: "github.issue", id: "I_b" },
  ]);
});
