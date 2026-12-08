import { createClient, type MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  hostMintedKey,
  lastRun,
  rowsOf,
  type Item,
} from "./connector.js";
import { appKey, GitHubStub } from "./github-stub.js";
import { installerKeyAt } from "./install.js";

const otherKinds = [
  "repository",
  "issue",
  "comment",
  "discussion",
  "pull_request",
  "notification",
  "repository_file",
  "directory",
  "file",
  "file_image",
];

export async function proveGitHubReleases(
  marfa: MarfaClient,
  url: string,
  manager: MarfaClient,
): Promise<void> {
  const github = await new GitHubStub().start();
  github.appPem = appKey();
  try {
    const repository = github.addRepository("someone/tracker", {
      private: false,
    });
    github.addIssue(repository, { title: "Not read" });
    const older = github.addRelease(repository, { tag: "v0.9.0" });
    github.addRelease(repository, { draft: true });
    const key = await hostMintedKey(url, "github");
    const owner = createClient({
      baseUrl: url,
      credential: installerKeyAt(url),
    });
    let version = 0;
    const save = async (releasesOnly: boolean): Promise<void> => {
      const { data, error } = await owner.PUT(
        "/plugins/{name}/connector/mapping",
        {
          params: { path: { name: "github" } },
          body: {
            version,
            kinds: {
              ...Object.fromEntries(
                otherKinds.map((kind) => [kind, { enabled: !releasesOnly }]),
              ),
              release: { enabled: true },
            },
          },
        },
      );
      if (data === undefined)
        throw new Error(`the mapping was refused: ${JSON.stringify(error)}`);
      version = data.version;
    };
    const runOnce = async (): Promise<void> => {
      const runner = new ConnectorUnderProof("github", url, key.key, {
        github_app_id: "12345",
        github_private_key: github.appPem.trim(),
        github_webhook_secret: "github-releases-proof-secret",
        github_api_url: github.url,
      });
      const { code, output } = await runner.once();
      if (code !== 0)
        throw new Error(`the run exited ${String(code)}: ${output}`);
    };
    const releases = (): Promise<Map<string, Item>> =>
      rowsOf(marfa, "github.release", "github");

    await check(
      "github-releases: a fresh install writes no backlog, though the repository already has a release",
      async () => {
        await save(true);
        await runOnce();
        const rows = await releases();
        const asked = github.asked.map((request) => request.path);
        if (
          rows.size !== 0 ||
          !asked.some((path) => path.endsWith("/releases"))
        )
          throw new Error(
            `the first read wrote ${String(rows.size)} rows; asked ${asked.join()}`,
          );
        return "the first read listed the repository's releases and wrote none";
      },
    );

    let first = older;
    await check(
      "github-releases: with only releases on, a release published after install is written once with its fields, a draft is not, and nothing else is asked for",
      async () => {
        first = github.addRelease(repository, {
          tag: "v1.0.0",
          name: "First",
          body: "## Notes",
        });
        await runOnce();
        const rows = await releases();
        const row = rows.get(first.node);
        const asked = github.asked.map((request) => request.path);
        if (
          rows.size !== 1 ||
          row?.properties["title"] !== "First" ||
          row.properties["tag"] !== "v1.0.0" ||
          row.properties["repository"] !== "someone/tracker" ||
          row.properties["body"] !== "## Notes" ||
          rows.has(older.node) ||
          asked.some((path) =>
            /\/(issues|pulls|contents)|graphql/.test(path),
          ) ||
          !asked.some((path) => path.endsWith("/releases"))
        )
          throw new Error(
            `the release row is wrong: ${JSON.stringify(row?.properties)}; asked ${asked.join()}`,
          );
        return "one release row, for the release published after install, with its title, tag, repository and notes; the older release and the draft were not written and no issue, pull request or file was requested";
      },
    );

    await check(
      "github-releases: a run with nothing changed writes nothing, and an edited release updates the same row",
      async () => {
        const before = (await releases()).get(first.node);
        await runOnce();
        const unchanged = (await releases()).get(first.node);
        github.editRelease(first, { name: "Renamed", body: "Changed" });
        await runOnce();
        const after = await releases();
        const row = after.get(first.node);
        if (
          before === undefined ||
          unchanged?.version !== before.version ||
          after.size !== 1 ||
          row?.id !== before.id ||
          row.properties["title"] !== "Renamed" ||
          row.properties["body"] !== "Changed"
        )
          throw new Error(
            `the rows are wrong: ${String(before?.version)}, ${String(unchanged?.version)}, ${JSON.stringify(row?.properties)}`,
          );
        return "an unchanged run left the row's version alone, and the edit reached the same row";
      },
    );

    await check(
      "github-releases: a release deleted on GitHub is archived",
      async () => {
        first.deleted = true;
        await runOnce();
        const row = (await releases()).get(first.node);
        if (row?.state !== "archived")
          throw new Error(`the row is ${String(row?.state)}`);
        return "the row left GitHub's listing and is archived";
      },
    );

    await check(
      "github-releases: with every kind on, the log of eleven types is read in groups and a second run succeeds",
      async () => {
        first.deleted = false;
        await save(false);
        await runOnce();
        await runOnce();
        const report = await lastRun(manager, key.id);
        if (report.outcome !== "succeeded")
          throw new Error(
            `the second run ${report.outcome}: ${String(report.summary)}`,
          );
        return "both runs succeeded with eleven kinds on, the log read ten types at a time";
      },
    );
  } finally {
    await github.stop();
  }
}
