// Which CI jobs a change can affect, from its changed paths matched against `RULES`: the first match names the jobs, and a path no rule matches affects every job.
// A pull request is classified by its diff against its base. A push to `main` is classified by its diff against the commit it follows, but only when that commit had a green push run of `ci.yml`: otherwise a commit that touches nothing a job reads would show green on top of one never checked or red.
// An empty or unreadable diff, a push that does not descend from the commit before it, a schedule and a manual run answer `true` for every job and `all` for the scope.
// A skipped job satisfies a required check, where a workflow filtered out by `paths` would leave it pending.
// A draft runs only the quick checks (`full` is `false`); marking it ready starts a full run.
// A path inside one connector, and not its fixtures, names it; when every path that runs the tests names one, `scope` lists that connector's folder, the check of every connector's addresses and the repository scan.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const JOBS = [
  "code",
  "tests",
  "proof",
  "plugins",
  "bundles",
  "macos",
] as const;

export type Job = (typeof JOBS)[number];

const ALL: readonly Job[] = JOBS;

const ALL_BUT_MACOS: readonly Job[] = JOBS.filter((job) => job !== "macos");

type Connector = (match: RegExpExecArray) => string | undefined;

const connectorOf: Connector = (match) => match[1];

export const proofFilesTestsReach = [
  "apple-bridge-stub",
  "apple-music-stub",
  "apple-notes-stub",
  "check",
  "checkpoint",
  "checkpoint-connector",
  "connector",
  "github-notifications-stub",
  "github-stub",
  "google-calendar-stub",
  "google-contacts-stub",
  "google-tasks-stub",
  "host",
  "inbound-wait",
  "install",
  "podcasts-stub",
  "program",
  "raindrop-pictures",
  "raindrop-stub",
  "readwise-vendor",
  "resetting-server",
  "server",
  "shards",
  "todoist-stub",
  "youtube-stub",
];

export const RULES: readonly (readonly [RegExp, readonly Job[], Connector?])[] =
  [
    // What decides what runs is proven on everything it decides, and a change
    // to any workflow runs everything.
    [/^scripts\/ci-changes\.ts$/, ALL],
    [/^\.github\/workflows\//, ALL],
    [/^\.github\//, []],

    // The Node the host carries is read by the tests, which run on it too,
    // by the bundles, which are built for it and run on it, by the proof's
    // connector-host group, which runs the host on it, and by the tests that
    // start it in the macOS sandbox.
    [/^host\/node\.json$/, ["tests", "proof", "bundles", "macos"]],

    // A fixture is test input, and the proof reads the RSS connector's.
    [
      /^(connectors|kit|shared|template)\/(.*\/)?(fixtures|__fixtures__|testdata)\//,
      ALL_BUT_MACOS,
    ],
    [/(^|\/)(fixtures|__fixtures__|testdata)\//, ALL],
    // Everything under a plugin's folder is plugin code, Markdown included: a
    // type's guidance is a file of the plugin, and a change to only that file
    // is checked and installed like any other. `types/README.md` is
    // documentation; any other file in `types/` fails the plugin check. A
    // connector's folder is also read by the script that generates it, which
    // `Checks` runs to see that every type has its guidance.
    [/^types\/(?!README\.md$)/, ["plugins", "proof"]],
    [/^connectors\/[^/]+\/plugin\/.*\.md$/i, ["code", "plugins", "proof"]],
    // Markdown, the licence, settings and the instructions for agents are read
    // only by Prettier and the personal-detail scan, which `Checks` runs for
    // every change.
    [/\.md$/i, []],
    [
      /^(LICENSE|\.(claude|agents|codex|githooks)\/.*|\.gitignore|\.prettierignore)$/,
      [],
    ],

    // The script that fetches and keeps the pinned Node: the bundles are made
    // for its pin, the sandbox tests run the Node it keeps, and the proof's
    // connector-host group packs that Node into the host it runs.
    [/^scripts\/node-pin\.ts$/, ["code", "tests", "proof", "bundles", "macos"]],
    // The scripts that make a bundle and find it, and the one that runs each
    // bundle's `--help`. The unit tests import them, and so does the proof,
    // which starts a connector from its bundle only when asked to.
    [
      /^scripts\/(bundle-connectors|bundle-files|check-bundles)\.ts$/,
      ["code", "tests", "bundles"],
    ],
    // The proof runs every connector from what `pnpm build` makes, and the
    // build leaves tests out. A test of one connector runs that connector's.
    [/^connectors\/([a-z0-9-]+)\/test\//, ["code", "tests"], connectorOf],
    // The tests that start the macOS sandbox, the Node they start in it, and
    // the settings that leave them out on another system.
    [
      /^(host\/test\/(macos-profile|sandbox-os)\.test|scripts\/test\/pinned-node|vitest\.config)\.ts$/,
      ["code", "tests", "macos"],
    ],
    [/^(kit|shared\/[^/]+|host)\/test\//, ["code", "tests"]],
    // The connector host: its own tests, and the proof's connector-host
    // group, which runs it from what `pnpm build` makes. No connector, image
    // or plugin reads it.
    // The flags every bundle runs under and the sandbox it starts in, with
    // the Linux launcher and the scripts that compile it, which the host, the
    // proof and the `Bundles` job share. That job also runs the launcher's
    // tests.
    [
      /^host\/src\/(permission-flags|launch|probe|sandbox-plan|sandbox-paths|macos-profile|this-machine)\.ts$/,
      ["code", "tests", "proof", "bundles", "macos"],
    ],
    [
      /^(host\/sandbox\/|scripts\/release\/(compile-native-launcher|rust-toolchain)\.sh$)/,
      ["code", "tests", "proof", "bundles"],
    ],
    // What else the host starts a connector, or its own service, with.
    [
      /^host\/src\/(child|inputs|log|sandbox|service)\.ts$/,
      ["code", "tests", "proof", "macos"],
    ],
    [/^host\//, ["code", "tests", "proof"]],
    [
      /^scripts\/(test\/|no-skipped-tests\.ts$|retried-tests\.ts$|check-pr-description\.ts$|check-comments\.ts$|connector-plugins\.ts$)/,
      ["code", "tests"],
    ],
    // The check reads the plugins, and the proof builds and installs them,
    // through the files they share. The release workflow runs these too, and
    // the proof's plugins group is the gate it publishes behind.
    [
      /^scripts\/(check-plugins\.ts|release\/plugins\.ts)$/,
      ["code", "tests", "plugins", "proof"],
    ],
    [/^scripts\/release\//, ["code", "tests", "proof"]],
    // The proof is built and linted like the rest of the code. Its stubs and
    // helpers are also what the unit tests import; its scenarios are not. The
    // `Bundles` job runs the RSS group through the same helpers.
    [
      new RegExp(`^scripts/proof/(${proofFilesTestsReach.join("|")})\\.ts$`),
      ["code", "tests", "proof", "bundles"],
    ],
    [/^scripts\/proof\/(rss|main)\.ts$/, ["code", "proof", "bundles"]],
    [/^scripts\/proof\//, ["code", "proof"]],
    [/^(eslint\.config\.js|tsconfig\.check\.json)$/, ["code", "tests"]],
    // Anything else in one connector. A connector depends on the kit and on
    // `shared/`, and nothing depends on a connector, which
    // `scripts/test/ci-changes.test.ts` checks. The tests that start the macOS
    // sandbox start no connector of the repository.
    [/^connectors\/([a-z0-9-]+)\//, ALL_BUT_MACOS, connectorOf],
    [/^(kit|shared|template)\//, ALL_BUT_MACOS],
  ];

export function affected(path: string): {
  jobs: Set<Job>;
  connector: string | undefined;
} {
  for (const [pattern, jobs, connector] of RULES) {
    const match = pattern.exec(path);
    if (match) return { jobs: new Set(jobs), connector: connector?.(match) };
  }
  return { jobs: new Set<Job>(ALL), connector: undefined };
}

export type Answer = Record<Job, boolean> & { scope: string };

export function classify(paths: readonly string[]): Answer {
  const jobs = new Set<Job>(paths.length === 0 ? ALL : []);
  const connectors = new Set<string>();
  let everything = paths.length === 0;
  for (const path of paths) {
    const found = affected(path);
    for (const job of found.jobs) jobs.add(job);
    if (found.jobs.has("tests")) {
      if (found.connector === undefined) everything = true;
      else connectors.add(found.connector);
    }
  }
  const scope =
    everything || connectors.size === 0
      ? "all"
      : [...connectors]
          .sort()
          .map((name) => `connectors/${name}/`)
          .concat(
            "scripts/test/provider-address.test.ts",
            "scripts/test/tree.test.ts",
          )
          .join(" ");
  return {
    ...(Object.fromEntries(JOBS.map((job) => [job, jobs.has(job)])) as Record<
      Job,
      boolean
    >),
    scope,
  };
}

export function forDraft(answer: Answer): Answer {
  return {
    ...answer,
    tests: false,
    proof: false,
    plugins: false,
    bundles: false,
    macos: false,
  };
}

interface Change {
  base: string;
  head: string;
  draft: boolean;
  push: boolean;
}

interface PullRequestEvent {
  pull_request: {
    draft?: boolean;
    base: { sha: string };
    head: { sha: string };
  };
}

interface PushEvent {
  before: string;
  after: string;
}

function readChange(): Change | undefined {
  const name = process.env["GITHUB_EVENT_NAME"];
  if (name !== "pull_request" && name !== "push") return undefined;
  const event = JSON.parse(
    readFileSync(process.env["GITHUB_EVENT_PATH"] ?? "", "utf8"),
  ) as PullRequestEvent & PushEvent;
  if (name === "push") {
    return { base: event.before, head: event.after, draft: false, push: true };
  }
  return {
    base: event.pull_request.base.sha,
    head: event.pull_request.head.sha,
    draft: event.pull_request.draft === true,
    push: false,
  };
}

function assertPreviousGreen(base: string, head: string): void {
  execFileSync("git", ["merge-base", "--is-ancestor", base, head], {
    stdio: "ignore",
  });
  const runs = execFileSync(
    "gh",
    [
      "api",
      `repos/${process.env["GITHUB_REPOSITORY"] ?? ""}/actions/workflows/ci.yml/runs?head_sha=${base}&event=push&branch=main&status=success&per_page=1`,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  const count = (JSON.parse(runs) as { total_count?: unknown }).total_count;
  if (typeof count !== "number" || count < 1) {
    throw new Error("The commit before the push has no green run");
  }
}

function changedPaths({ base, head, push }: Change): string[] {
  if (!/^[a-f0-9]{40}$/.test(base) || !/^[a-f0-9]{40}$/.test(head)) {
    throw new Error("Missing commit IDs");
  }
  if (push) assertPreviousGreen(base, head);
  // No rename detection, so moving code into a documentation path still
  // counts the deletion of its original path. NULs keep unusual names whole.
  return execFileSync(
    "git",
    ["diff", "--name-only", "--no-renames", "-z", `${base}...${head}`, "--"],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  )
    .split("\0")
    .filter(Boolean);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let answer: Answer = classify([]);
  let draft = false;
  try {
    const change = readChange();
    if (change !== undefined) {
      draft = change.draft;
      answer = classify(changedPaths(change));
    }
  } catch {
    // An unreadable diff must never turn a code change into a skipped job.
    console.log("Could not classify the change; running every job.");
  }
  if (draft) answer = forDraft(answer);
  const lines =
    JOBS.map((job) => `${job}=${String(answer[job])}\n`).join("") +
    `full=${String(!draft)}\nscope=${answer.scope}\n`;
  appendFileSync(process.env["GITHUB_OUTPUT"] ?? "", lines);
  process.stdout.write(lines);
}
