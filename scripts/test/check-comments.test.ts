import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const script = resolve(import.meta.dirname, "../check-comments.ts");
const dir = mkdtempSync(join(tmpdir(), "check-comments-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

// A fixture writes "@" for "/", "%" for "#" and "{at}" for "@", so no line of this file is itself a comment.
const fixture = (text: string) =>
  text.replaceAll("@", "/").replaceAll("%", "#").replaceAll("{at}", "@");

let counter = 0;
const git = (repo: string, ...args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

function repository(): string {
  const repo = join(dir, `repo-${String(counter++)}`);
  mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "fixture@example.com");
  git(repo, "config", "user.name", "test");
  return repo;
}

function commit(repo: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), `${fixture(content)}\n`);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "change");
}

function run(
  repo: string,
  {
    env = {},
    args = [],
  }: { env?: Record<string, string>; args?: string[] } = {},
) {
  const result = spawnSync(
    "node",
    ["--experimental-strip-types", "--no-warnings", script, ...args],
    {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, BASE: "", HEAD: "", ...env },
    },
  );
  const flagged = [
    ...result.stdout.matchAll(/^::error file=([^,]*),line=(\d+)::/gm),
  ].map((match) => `${match[1] ?? ""}:${match[2] ?? ""}`);
  return { status: result.status, flagged, out: result.stdout + result.stderr };
}

// The lines the last commit added: a base commit with one code line, then the content.
function verdict(path: string, content: string) {
  const repo = repository();
  commit(repo, { [path]: "const base = 1" });
  const base = git(repo, "rev-parse", "HEAD");
  commit(repo, { [path]: content });
  const { flagged, status } = run(repo, {
    env: { BASE: base, HEAD: git(repo, "rev-parse", "HEAD") },
  });
  return { flagged, status };
}

const cases: [string, string, string, string[]][] = [
  [
    "an issue number in a line comment",
    "a.ts",
    "@@ fixes %123\nconst x = 1",
    ["a.ts:1"],
  ],
  [
    "an issue number in a block comment",
    "a.ts",
    "@* one\n * see %1234\n */",
    ["a.ts:2"],
  ],
  [
    "an organisation issue reference",
    "a.ts",
    "@@ see withmarfa/plugins%12",
    ["a.ts:1"],
  ],
  [
    "an issue link",
    "a.ts",
    "@@ https://github.com/withmarfa/plugins/issues/12",
    ["a.ts:1"],
  ],
  [
    "a pull request link in YAML",
    "a.yml",
    "% https://github.com/withmarfa/plugins/pull/9",
    ["a.yml:1"],
  ],
  [
    "a link to an outside tracker",
    "a.ts",
    "@@ https://github.com/nodejs/node/issues/123",
    [],
  ],
  ["an outside repository's number", "a.ts", "@@ see nodejs/node%123", []],
  ["a pinned action's tag", "a.yml", "% v4.2.0", []],
  ["a pin comment on a step", "a.yml", "- uses: x{at}abc % v4.2.0", []],
  [
    "a hex colour next to a colour word",
    "a.ts",
    "@@ the colour %000 on black",
    [],
  ],
  ["a hex colour after a colon", "a.ts", "@@ hex: %1234", []],
  ["a hex colour in a function", "a.ts", "@@ rgb(%123)", []],
  [
    "an issue number is not a colour for the text",
    "a.ts",
    "@@ see %123 for the text",
    ["a.ts:1"],
  ],
  [
    "a number next to hex but not after it",
    "a.ts",
    "@@ %123 is not a hex",
    ["a.ts:1"],
  ],
  [
    "a colour and then an issue in one line",
    "a.ts",
    "@@ colour %123, also %456",
    ["a.ts:1"],
  ],
  ["a prefixed pull request number", "a.ts", "@@ see PR%123", ["a.ts:1"]],
  ["a number in a string", "a.ts", "const id = '%123'", []],
  ["a TODO", "a.mjs", "@@ TODO later", ["a.mjs:1"]],
  ["a FIXME in shell", "a.sh", "% FIXME", ["a.sh:1"]],
  ["a TODO in Rust", "a.rs", "@@ TODO", ["a.rs:1"]],
  ["a lower-case todo word", "a.ts", "@@ a todo list", []],
  ["the word previously", "a.ts", "@@ Previously this did x", ["a.ts:1"]],
  ["used to be", "a.sh", "% used to be slower", ["a.sh:1"]],
  [
    "no longer, which also states a present fact",
    "a.ts",
    "@@ Google no longer accepts the grant",
    [],
  ],
  ["a shebang", "a.sh", "%!/usr/bin/env bash", []],
  ["a trailing comment", "a.ts", "const x = 1 @@ TODO", []],
  [
    "a five-line doc paragraph",
    "a.ts",
    "@**\n * one\n * two\n * three\n * four\n * five\n */",
    ["a.ts:2"],
  ],
  [
    "a four-line doc paragraph",
    "a.ts",
    "@**\n * one\n * two\n * three\n * four\n */",
    [],
  ],
  [
    "paragraphs split by a blank line",
    "a.ts",
    "@**\n * one\n * two\n * three\n *\n * four\n * five\n * six\n */",
    [],
  ],
  [
    "a list and tags are not paragraph lines",
    "a.ts",
    "@**\n * Summary.\n *\n * - a\n * - b\n * - c\n * - d\n * - e\n * {at}param x one\n *   two\n *   three\n *   four\n *   five\n * {at}returns six\n */",
    [],
  ],
  [
    "a code fence is not a paragraph",
    "a.ts",
    "@**\n * ```ts\n * a\n * b\n * c\n * d\n * e\n * ```\n */",
    [],
  ],
  [
    "a five-line plain block comment",
    "a.ts",
    "@*\n one\n two\n three\n four\n five\n */",
    [],
  ],
  [
    "a five-line Rust doc paragraph",
    "a.rs",
    "@@@ one\n@@@ two\n@@@ three\n@@@ four\n@@@ five\nfn f() {}",
    ["a.rs:1"],
  ],
  [
    "a long run of // lines",
    "a.ts",
    "@@ one\n@@ two\n@@ three\n@@ four\n@@ five\n@@ six",
    [],
  ],
  [
    "a star list line in a template string",
    "a.ts",
    "const s = `\n* see %123\n`",
    [],
  ],
  [
    "a TODO in a settings file with comments",
    "a.jsonc",
    "@@ TODO",
    ["a.jsonc:1"],
  ],
  ["a vendored file", "vendor/a.ts", "@@ TODO", []],
  ["a built file", "dist/a.js", "@@ TODO", []],
  ["Markdown", "a.md", "<!-- TODO -->\n@@ TODO", []],
  ["an agent file", ".claude/a.ts", "@@ TODO", []],
];

describe("check-comments", () => {
  for (const [name, path, content, expected] of cases)
    it(name, () => {
      const { flagged, status } = verdict(path, content);
      expect(flagged).toEqual(expected);
      expect(status).toBe(expected.length > 0 ? 1 : 0);
    });

  it("checks only added lines", () => {
    const repo = repository();
    commit(repo, { "a.ts": "@@ TODO old\nconst x = 1" });
    const base = git(repo, "rev-parse", "HEAD");
    commit(repo, { "a.ts": "@@ TODO old\nconst x = 2\n@@ TODO new" });
    const { flagged } = run(repo, {
      env: { BASE: base, HEAD: git(repo, "rev-parse", "HEAD") },
    });
    expect(flagged).toEqual(["a.ts:3"]);
  });

  it("checks every line with --all", () => {
    const repo = repository();
    commit(repo, { "a.ts": "@@ TODO old\nconst x = 1" });
    expect(run(repo, { args: ["--all"] }).flagged).toEqual(["a.ts:1"]);
  });

  it("reports a renamed file's own added lines", () => {
    const repo = repository();
    commit(repo, {
      "a.ts": "const x = 1\nconst y = 2\nconst z = 3\nconst w = 4",
    });
    const base = git(repo, "rev-parse", "HEAD");
    git(repo, "mv", "a.ts", "b.ts");
    commit(repo, {
      "b.ts": "const x = 1\nconst y = 2\n@@ TODO\nconst z = 3\nconst w = 4",
    });
    const { flagged } = run(repo, {
      env: { BASE: base, HEAD: git(repo, "rev-parse", "HEAD") },
    });
    expect(flagged).toEqual(["b.ts:3"]);
  });

  it("keeps the file when an added line looks like a file header", () => {
    const repo = repository();
    commit(repo, { "a.ts": "-- old\nconst x = 1\nconst y = 2" });
    const base = git(repo, "rev-parse", "HEAD");
    commit(repo, { "a.ts": "++ new\nconst x = 1\nconst y = 2\n@@ TODO" });
    const { flagged } = run(repo, {
      env: { BASE: base, HEAD: git(repo, "rev-parse", "HEAD") },
    });
    expect(flagged).toEqual(["a.ts:4"]);
  });

  it("passes and says so with no base", () => {
    const repo = repository();
    commit(repo, { "a.ts": "@@ TODO" });
    for (const base of ["", "0000000000000000000000000000000000000000"]) {
      const { status, out } = run(repo, { env: { BASE: base } });
      expect(status).toBe(0);
      expect(out).toMatch(/no base commit/);
    }
  });

  it("passes and says so with a base it cannot fetch", () => {
    const repo = repository();
    commit(repo, { "a.ts": "@@ TODO" });
    const { status, out } = run(repo, { env: { BASE: "f".repeat(40) } });
    expect(status).toBe(0);
    expect(out).toMatch(/is not available/);
  });

  it("fails on an unreadable diff", () => {
    const repo = repository();
    commit(repo, { "a.ts": "const x = 1" });
    const base = git(repo, "rev-parse", "HEAD");
    const { status, out } = run(repo, {
      env: { BASE: base, HEAD: "no-such-ref" },
    });
    expect(status).toBe(2);
    expect(out).toMatch(/cannot read the diff/);
  });
});
