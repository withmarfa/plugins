import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { startVitest } from "vitest/node";

interface History {
  readonly seed: number;
  readonly steps: string[];
  readonly found: [string, string][];
}

const root = fileURLToPath(new URL("..", import.meta.url));
const test = "kit/test/random-sequences.test.ts";
const sides = ["base", "branch"] as const;
type Side = (typeof sides)[number];
const processesPerSide = 4;

const [ref = "origin/main", ...numbers] = process.argv.slice(2);
const [count = 200, first = 1] = numbers.map(Number);
if (!Number.isInteger(count) || count < 1 || !Number.isInteger(first))
  fail("Usage: pnpm kit:compare [base] [count] [first seed]");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function git(...args: string[]): Buffer {
  return execFileSync("git", ["-C", root, ...args], { maxBuffer: 1 << 28 });
}

const commit = git("rev-parse", "--verify", "--short", `${ref}^{commit}`)
  .toString()
  .trim();
const base = realpathSync(mkdtempSync(join(tmpdir(), "compare-kits-")));
process.on("exit", () => {
  rmSync(base, { recursive: true, force: true });
});
execFileSync("tar", ["-x", "-C", base], {
  input: git("archive", commit, "kit/src", "kit/package.json"),
});
// The base's sources find their packages where the branch's do.
symlinkSync(join(root, "kit/node_modules"), join(base, "kit/node_modules"));

// What the test and the files beside it import from `kit/src`, but for types.
function imported(): Map<string, string[]> {
  const names = new Map<string, string[]>();
  const files = [join(root, test)];
  for (const file of files) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
    );
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      const clause = statement.importClause;
      if (clause?.phaseModifier === ts.SyntaxKind.TypeKeyword) continue;
      const from = (statement.moduleSpecifier as ts.StringLiteral).text;
      const path = from.replace(/\.js$/, ".ts");
      if (from.startsWith("./")) {
        const beside = resolve(dirname(file), path);
        if (!files.includes(beside)) files.push(beside);
      }
      const bindings = clause?.namedBindings;
      if (!from.startsWith("../src/") || !bindings) continue;
      if (!ts.isNamedImports(bindings)) continue;
      const module = join(base, "kit/src", basename(path));
      names.set(module, [
        ...(names.get(module) ?? []),
        ...bindings.elements
          .filter((one) => !one.isTypeOnly)
          .map((one) => (one.propertyName ?? one.name).text),
      ]);
    }
  }
  return names;
}

function lacking(): string[] {
  const names = imported();
  const program = ts.createProgram([...names.keys()].filter(existsSync), {
    module: ts.ModuleKind.NodeNext,
    noEmit: true,
    types: [],
  });
  const checker = program.getTypeChecker();
  return [...names].flatMap(([module, wanted]) => {
    const source = program.getSourceFile(module);
    const symbol = source && checker.getSymbolAtLocation(source);
    const exported = new Set(
      symbol && checker.getExportsOfModule(symbol).map(({ name }) => name),
    );
    return [...new Set(wanted)]
      .filter((name) => !exported.has(name))
      .map((name) => `${name} from kit/src/${basename(module)}`);
  });
}

const missing = lacking();
if (missing.length > 0)
  fail(
    `The base ${ref} (${commit}) lacks what this branch's test imports: ${missing.join(", ")}. Choose a base that has it.`,
  );

const processes = Math.min(processesPerSide, count);
const shares = Array.from({ length: processes }, (_, at) => {
  const from = Math.floor((count * at) / processes);
  return {
    seed: first + from,
    size: Math.floor((count * (at + 1)) / processes) - from,
  };
});
const fileOf = (side: Side, at: number) =>
  join(base, `${side}-${String(at)}.jsonl`);

const vitest = await startVitest(
  [],
  { config: false, root, watch: false, reporters: "dot" },
  {
    test: {
      projects: sides.flatMap((side) =>
        shares.map(({ seed, size }, at) => ({
          test: {
            name: `${side} ${String(at)}`,
            include: [test],
            env: {
              MARFA_CONNECTOR_STAND_INS: "1",
              RANDOM_SEQUENCES: String(size),
              RANDOM_SEED: String(seed),
              RANDOM_HISTORIES: fileOf(side, at),
            },
          },
          ...(side === "base" && {
            resolve: {
              alias: [
                { find: /^\.\.\/src\//, replacement: `${base}/kit/src/` },
              ],
            },
          }),
        })),
      ),
    },
  },
);
await vitest.close();

// Takes out what differs by chance: the real clock, the port, and the random
// IDs, named by the order they appear in. A journal token is a digest of a
// record beside it, which can hold the real time. The scripted server numbers
// its own IDs, which stay.
function normalized(steps: readonly string[]): string[] {
  const names = new Map<string, string>();
  return steps.map((step) =>
    step
      .replace(
        /(?!0190a000-)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|(?<="token":")[0-9a-f]{64}/g,
        (random) => {
          const name =
            names.get(random) ?? `<random ${String(names.size + 1)}>`;
          names.set(random, name);
          return name;
        },
      )
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, (time) =>
        Math.abs(Date.parse(time) - Date.now()) < 86_400_000 ? "<now>" : time,
      )
      .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>"),
  );
}

function histories(side: Side): History[] {
  const all = shares.flatMap((_, at) =>
    existsSync(fileOf(side, at))
      ? readFileSync(fileOf(side, at), "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as History)
      : [],
  );
  if (all.length !== count)
    fail(
      `The ${side} played ${String(all.length)} of ${String(count)} sequences. See above.`,
    );
  return all.map((one) => ({ ...one, steps: normalized(one.steps) }));
}

// What a line says it is, then where it parts from the other.
function excerpt(line: string | undefined, other: string | undefined): string {
  if (line === undefined) return "(nothing more)";
  let at = 0;
  while (at < line.length && line[at] === other?.[at]) at += 1;
  const what = /^[^{[]*/.exec(line)?.[0] ?? "";
  const from = Math.max(what.length, at - 100);
  const to = at + 200;
  return `${what}${from > what.length ? "..." : ""}${line.slice(from, to)}${to < line.length ? "..." : ""}`.trim();
}

// The first line that differs, under the step of the sequence it belongs to:
// a line that isn't indented.
function parting(one: History, other: History): string | undefined {
  const length = Math.max(one.steps.length, other.steps.length);
  let at = 0;
  while (at < length && one.steps[at] === other.steps[at]) at += 1;
  if (at === length) return undefined;
  const steps = one.steps.slice(0, at).filter((line) => !line.startsWith(" "));
  return [
    `seed ${String(one.seed)} parts at line ${String(at + 1)}, after step ${String(steps.length)}: ${steps.at(-1) ?? ""}`,
    `  base:   ${excerpt(one.steps[at], other.steps[at])}`,
    `  branch: ${excerpt(other.steps[at], one.steps[at])}`,
  ].join("\n");
}

const [before, after] = [histories("base"), histories("branch")];
if (count === 1)
  for (const [side, [one]] of [
    ["base", before],
    ["branch", after],
  ] as const)
    console.log(`\n${side}:\n${one?.steps.join("\n") ?? ""}`);

const partings = before.flatMap((one, at) => {
  const other = after[at];
  return (other && parting(one, other)) ?? [];
});
const tally = (all: readonly History[], fault: string) =>
  all.flatMap(({ found }) => found).filter(([name]) => name === fault).length;
const faults = new Set(
  [...before, ...after].flatMap(({ found }) => found.map(([name]) => name)),
);

console.log(
  [
    `\n${String(count - partings.length)} of ${String(count)} histories from seed ${String(first)} are the same in ${ref} (${commit}) and in the working tree.`,
    ...partings,
    faults.size === 0
      ? "No faults on either side."
      : [
          "base\tbranch\tfault",
          ...[...faults].map(
            (fault) =>
              `${String(tally(before, fault))}\t${String(tally(after, fault))}\t${fault}`,
          ),
        ].join("\n"),
  ].join("\n\n"),
);
