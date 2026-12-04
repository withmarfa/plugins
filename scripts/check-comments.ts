// Fails when a line a change adds carries a whole-line comment the repository's comment rule bans.
//
//   BASE=<commit> HEAD=<commit> node --experimental-strip-types scripts/check-comments.ts   in CI: the lines added from BASE to HEAD
//   node --experimental-strip-types scripts/check-comments.ts --all                          every line of the checked files counts as added
//
// Banned: our own issue or pull request numbers, the two markers for work left undone, the phrases that describe history,
// and a doc paragraph of more than four prose lines. The cases are in `scripts/test/check-comments.test.ts`.
// A `#` and three or four digits passes only as a hex colour, after a colour word. A trailing comment is not read.
// A pinned action's tag (`# v4.2.0`) and a link to an outside tracker are not ours, so they pass.
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const limit = 4;
const suffix =
  "Put the reason in the pull request or an issue, or delete the comment.";

const slashKinds = /\.(?:[cm]?[jt]sx?|rs|jsonc)$/;
const hashKinds = /\.(?:ya?ml|sh|bash)$/;
const docKinds = /\.(?:[cm]?[jt]sx?|rs)$/;

export function isChecked(path: string): boolean {
  if (!slashKinds.test(path) && !hashKinds.test(path)) return false;
  return !/(^|\/)(vendor|dist|node_modules|target|_tmp|_local|\.claude|\.codex|\.agents)\//.test(
    path,
  );
}

const issueNumber = /(^|[^A-Za-z0-9_./-])#([0-9]{1,5})(?=[^0-9A-Za-z_]|$)/g;
const prefixedNumber = /(?:^|[^A-Za-z0-9_])(?:PR|GH|issue|pull)#[0-9]{1,5}\b/i;
const colourBefore =
  /(?:colou?rs?|hex|rgba?|hsla?)(?:\s*[:=(]|\s+(?:is|of|as|to|was))?\s*[`'"]?$/i;

function namesOurIssue(text: string): boolean {
  if (
    /withmarfa\/[A-Za-z0-9._-]+#[0-9]/.test(text) ||
    /github\.com\/withmarfa\/[^ ]*\/(issues|pull)\/[0-9]/.test(text) ||
    prefixedNumber.test(text)
  )
    return true;
  for (const match of text.matchAll(issueNumber)) {
    const [, lead = "", digits = ""] = match;
    const start = match.index + lead.length;
    if (
      [3, 4].includes(digits.length) &&
      colourBefore.test(text.slice(0, start))
    )
      continue;
    return true;
  }
  return false;
}

const history = /(^|[^a-z])(previously|used to be|no longer)([^a-z]|$)/;

// Returns [line, reason] pairs for the lines in `added` (a Set, or null for every line).
export function check(
  path: string,
  content: string,
  added: ReadonlySet<number> | null,
): [number, string][] {
  const slash = slashKinds.test(path);
  const docs = docKinds.test(path);
  const found: [number, string][] = [];
  const isAdded = (n: number) => added === null || added.has(n);
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();

  let inBlock = false;
  let blockIsDoc = false;
  let paragraph = 0;
  let first = 0;
  let inList = false;
  let inTag = false;
  let fence = false;
  const endParagraph = () => {
    if (paragraph > limit && first > 0)
      found.push([
        first,
        `This doc paragraph is ${String(paragraph)} lines long, and the most it may be is ${String(limit)}.`,
      ]);
    paragraph = 0;
    first = 0;
  };
  const docLine = (n: number, body: string) => {
    const trimmed = body.trim();
    if (trimmed === "") {
      endParagraph();
      inList = false;
      inTag = false;
      return;
    }
    if (trimmed.startsWith("```")) {
      endParagraph();
      inList = false;
      fence = !fence;
      return;
    }
    if (fence) return;
    if (/^@\w/.test(trimmed) || /^(?:[-*+]|\d+[.)])(?:\s|$)/.test(trimmed)) {
      endParagraph();
      inTag = trimmed.startsWith("@");
      inList = !inTag;
      return;
    }
    if ((inList || inTag) && /^\s\s+/.test(body)) return;
    if (inTag) return;
    inList = false;
    paragraph++;
    if (first === 0 && isAdded(n)) first = n;
  };
  const leaveDoc = () => {
    endParagraph();
    inList = false;
    inTag = false;
    fence = false;
  };

  lines.forEach((line, index) => {
    const n = index + 1;
    const trimmed = line.trim();
    let text: string | null = null;
    let doc: string | null = null;

    if (slash) {
      if (inBlock) {
        text = trimmed;
        if (blockIsDoc)
          doc = trimmed.replace(/^\*(?!\/)/, "").replace(/\*\/\s*$/, "");
        if (trimmed.includes("*/")) inBlock = false;
      } else if (trimmed.startsWith("/*")) {
        text = trimmed;
        blockIsDoc =
          docs && trimmed.startsWith("/**") && !trimmed.startsWith("/**/");
        if (blockIsDoc)
          doc = trimmed.replace(/^\/\*\*/, "").replace(/\*\/\s*$/, "");
        inBlock = !trimmed.slice(2).includes("*/");
      } else if (trimmed.startsWith("//")) {
        text = trimmed;
        if (path.endsWith(".rs") && /^\/\/[/!]/.test(trimmed))
          doc = trimmed.slice(3);
      }
    } else if (
      trimmed.startsWith("#") &&
      !(n === 1 && trimmed.startsWith("#!"))
    ) {
      text = trimmed;
    }

    if (text === null) {
      leaveDoc();
      return;
    }
    if (isAdded(n)) {
      const body = text.replace(/^(\/+\*{0,2}|#+|\*+)/, "");
      if (namesOurIssue(body))
        found.push([
          n,
          "This comment names one of our issues or pull requests.",
        ]);
      else if (/(^|[^A-Za-z0-9_])(TODO|FIXME)([^A-Za-z0-9_]|$)/.test(body))
        found.push([n, "This comment holds a TODO or FIXME."]);
      else if (history.test(body.toLowerCase()))
        found.push([n, "This comment says what the code did before."]);
    }
    if (doc !== null) docLine(n, doc);
    else leaveDoc();
  });
  endParagraph();
  return found;
}

function git(args: string[]): string {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function tryGit(args: string[]): string | null {
  try {
    return git(args);
  } catch {
    return null;
  }
}

// Maps each path to the Set of new-file line numbers a unified diff with no context adds.
// A hunk's own lines are counted off, so an added line such as `++ x` after a removed `-- y` is not read as a file header.
export function addedLines(diff: string): Map<string, Set<number>> {
  const files = new Map<string, Set<number>>();
  let path: string | null;
  let previous = "";
  let lines: Set<number> | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("-")) oldLeft--;
      else if (line.startsWith("+")) newLeft--;
    } else if (line.startsWith("+++ ") && previous.startsWith("--- ")) {
      const target = line.slice(4).split("\t")[0] ?? "";
      path = target === "/dev/null" ? null : target.replace(/^b\//, "");
      lines = path === null ? null : (files.get(path) ?? new Set<number>());
      if (path !== null && lines !== null) files.set(path, lines);
    } else if (line.startsWith("@@ ")) {
      const match = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (match === null) continue;
      oldLeft = match[1] === undefined ? 1 : Number(match[1]);
      newLeft = match[3] === undefined ? 1 : Number(match[3]);
      if (lines !== null) {
        const start = Number(match[2]);
        for (let i = 0; i < newLeft; i++) lines.add(start + i);
      }
    }
    previous = line;
  }
  return files;
}

function envOr(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}

function main(): number {
  const head = envOr("HEAD", "HEAD");
  let targets: [string, Set<number> | null][];

  if (process.argv.includes("--all")) {
    const listing = tryGit(["ls-tree", "-r", "--name-only", head]);
    if (listing === null) {
      console.error(`check-comments: cannot list the files at ${head}.`);
      return 2;
    }
    targets = listing
      .split("\n")
      .filter(Boolean)
      .map((path) => [path, null]);
  } else {
    const base = envOr("BASE", "");
    if (base === "" || /^0+$/.test(base)) {
      console.log(
        "check-comments: no base commit, so no added line was checked.",
      );
      return 0;
    }
    const has = () => tryGit(["cat-file", "-e", `${base}^{commit}`]) !== null;
    if (!has())
      spawnSync(
        "git",
        ["fetch", "--quiet", "--no-tags", "--depth=1", "origin", base],
        { stdio: "ignore" },
      );
    if (!has()) {
      console.log(
        `check-comments: the base commit ${base} is not available, so no added line was checked.`,
      );
      return 0;
    }
    const diff =
      tryGit(["diff", "-U0", "--no-color", `${base}...${head}`, "--"]) ??
      tryGit(["diff", "-U0", "--no-color", base, head, "--"]);
    if (diff === null) {
      console.error(
        `check-comments: cannot read the diff from ${base} to ${head}, so no added line was checked.`,
      );
      return 2;
    }
    targets = [...addedLines(diff)];
  }

  let status = 0;
  for (const [path, added] of targets) {
    if (!isChecked(path)) continue;
    const content = tryGit(["show", `${head}:${path}`]);
    if (content === null) continue;
    for (const [line, reason] of check(path, content, added)) {
      console.log(
        `::error file=${path},line=${String(line)}::${reason} ${suffix}`,
      );
      status = 1;
    }
  }
  return status;
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exitCode = main();
