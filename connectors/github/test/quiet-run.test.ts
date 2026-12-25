import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { backdate, quietRun } from "../../../kit/test/quiet-run.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { appKey, GitHubStub } from "../../../scripts/proof/github-stub.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");

const notificationsToken = "ghp_quiet_run_test_token_0123456789";

quietRun({
  without: {
    file: "GitHub serves attachments from its own hosts alone",
    file_image: "GitHub serves attachments from its own hosts alone",
  },
  // The plain types hold nothing that says where an item is on GitHub.
  conditions: ["unplaced"],
  versions: { repository_file: "blob_sha" },
  undeleted: { pull_request: "GitHub deletes no pull request" },
  sizes: [20, 420],
  async hold(size) {
    const marfa = await new ScriptedServer("github", {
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
        "attached-to",
        "github.closes",
        "github.closed-by",
        "parent-of",
        "about",
        "references",
        "comments-on",
        "in-thread",
        "in-collection",
      ],
    }).start();
    const github = await new GitHubStub().start();
    github.appPem = appKey();
    const repository = github.addRepository("someone/tracker", {
      files: new Map([["docs/guide/start.md", "# Start\n"]]),
    });
    const issues = Array.from({ length: size }, (_, at) => {
      const issue = github.addIssue(repository);
      // The stub's clock moves with every write, and a comment minutes after a
      // new issue makes it one that may be mid-transfer, which waits.
      if (at % 10 === 0) github.addComment(issue, "A comment");
      return issue;
    });
    for (const [at, issue] of issues.entries()) {
      if (at % 10 !== 1) continue;
      const other = issues[at - 1];
      if (other === undefined) continue;
      issue.parent = other.node;
      issue.blocked_by = [other.node];
      issue.relates_to = [other.node];
    }
    const [first] = issues;
    if (first === undefined) throw new Error("no issue");
    github.addPullRequest(repository);
    const discussion = github.addDiscussion(repository, {
      created_at: "2026-01-05T09:00:00Z",
      updated_at: "2026-01-05T09:00:00Z",
    });
    github.addDiscussionComment(discussion, "A reply");
    github.notifications.token = notificationsToken;
    github.notifications.add(repository, {
      type: "Issue",
      title: first.title,
      number: first.number,
    });
    return {
      marfa,
      due() {
        backdate(marfa, "polled");
      },
      remove(kind, id) {
        for (const one of [
          ...github.issues,
          ...github.comments,
          ...github.discussions,
          ...github.discussionComments,
          ...github.releases,
        ])
          if (one.node === id) one.deleted = true;
        if (kind === "repository") github.repositories = [];
        if (kind === "repository_file" || kind === "directory")
          repository.files = new Map([["docs/other.txt", "Other"]]);
        for (const thread of github.notifications.threads)
          if (thread.id === id) github.notifications.remove(thread);
        backdate(marfa, "checked", "polled");
      },
      async run() {
        await run("node", [built, "--once"], {
          env: marfa.processEnv({
            PATH: process.env["PATH"],
            MARFA_API_URL: marfa.url,
            MARFA_API_KEY: marfa.key,
            github_app_id: "12345",
            github_private_key: github.appPem,
            github_webhook_secret: "github-test-webhook-secret",
            github_notifications_token: notificationsToken,
            github_files: "someone/tracker:docs",
            ...github.settings,
          }),
        });
        // A release published before the first read is never written.
        if (github.releases.length === 0) github.addRelease(repository);
      },
      async stop() {
        await marfa.stop();
        await github.stop();
      },
    };
  },
});
