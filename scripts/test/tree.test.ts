import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { basename, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "../..");

function tree(): { path: string; text: string }[] {
  return execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8" },
  )
    .split("\n")
    .filter((path) => path !== "")
    .flatMap((path) => {
      const full = resolve(root, path);
      let link: boolean;
      try {
        link = lstatSync(full).isSymbolicLink();
      } catch {
        return [];
      }
      return [
        { path, text: link ? readlinkSync(full) : readFileSync(full, "utf8") },
      ];
    });
}

function declaresVersion(manifest: string): boolean {
  return Object.hasOwn(JSON.parse(manifest) as object, "version");
}

function versionFile(path: string): boolean {
  const name = basename(path).toLowerCase();
  return (
    /^version(\.txt)?$/.test(name) || /^package\.(ya?ml|json5)$/.test(name)
  );
}

const machineDetails = [
  /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^/\\\s"'`]+/,
  /\/var\/folders\/[^\s"'`]+/,
  /\b[a-z0-9-]+\.local\b/i,
  /\b[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\b/i,
];
const address = /\b[a-z0-9][\w.+-]*@([\w-]+\.)+[a-z]{2,}/gi;

function personalDetail(text: string): string | undefined {
  for (const pattern of machineDetails) {
    const found = pattern.exec(text);
    if (found !== null) return found[0];
  }
  for (const match of text.matchAll(address)) {
    const found = match[0];
    if (found === "git@github.com") continue;
    if (!/@(?:[\w-]+\.)*example\.(?:com|org|net)$/i.test(found)) {
      return found;
    }
  }
  return undefined;
}

function buildOutput(path: string): boolean {
  return path.split("/").includes("dist") || path.endsWith(".tsbuildinfo");
}

function secretsBinding(path: string): boolean {
  return basename(path) === ".infisical.json";
}

function trackedPaths(): string[] {
  return execFileSync("git", ["ls-files", "-z", "--cached"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter((path) => path !== "");
}

// Assembled, so this file does not hold the names it looks for.
const vendorName = ["post", "hog"].join("");
const vendorKey = ["phc", ""].join("_");
const vendorPattern = new RegExp(`${vendorName}|${vendorKey}`, "i");

function shippedCode(path: string): boolean {
  return !/\.md$|^LICENSE$|^\.(claude|agents|codex|githooks)\//.test(path);
}

// A path that does not exist fails the check, so the list cannot go stale.
const vendorAllowlist: Readonly<Record<string, string>> = {};

function vendorHits(
  files: readonly { path: string; text: string }[],
): string[] {
  return files
    .filter(
      (file) =>
        shippedCode(file.path) &&
        !Object.hasOwn(vendorAllowlist, file.path) &&
        (vendorPattern.test(file.path) || vendorPattern.test(file.text)),
    )
    .map((file) => file.path);
}

function unpinnedActions(workflow: string): string[] {
  return [...workflow.matchAll(/^\s*-?\s*uses:\s*(\S+)(.*)$/gm)].flatMap(
    ([, reference = "", rest = ""]) =>
      /@[0-9a-f]{40}$/.test(reference) && /^\s+#\s*v\S+/.test(rest)
        ? []
        : [reference],
  );
}

function strayTest(path: string): boolean {
  return (
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(path) &&
    !/(^|\/)test\/(.*\/)?[^/]+\.test\.ts$/.test(path)
  );
}

// Codex reads at most 32 KiB (`project_doc_max_bytes`) of project instructions and drops the rest.
const instructionLimit = 32_768;

function overInstructionLimit(text: string): boolean {
  return Buffer.byteLength(text) >= instructionLimit;
}

function offHosted(workflow: string): string[] {
  const document = parse(workflow) as {
    jobs?: Record<string, Record<string, unknown>>;
  };
  return Object.entries(document.jobs ?? {}).flatMap(([name, job]) => {
    if ("uses" in job) return [`${name}: uses ${String(job["uses"])}`];
    const runsOn = job["runs-on"];
    return runsOn === "ubuntu-latest" || runsOn === "macos-latest"
      ? []
      : [`${name}: ${JSON.stringify(runsOn)}`];
  });
}

// Assembled, so this file does not hold the details it looks for.
const someHome = ["", "Users", "someone"].join("/");
const someTemp = ["", "var", "folders", "xy", "T"].join("/");
const someHost = ["laptop", "local"].join(".");
const someTailnetHost = ["laptop", "tail1234", "ts", "net"].join(".");
const someAddress = ["someone", "mail.test.org"].join("@");

describe("the tree", () => {
  it("carries no version in any manifest, and no file that holds one", () => {
    expect(declaresVersion('{ "name": "x", "version": "0.0.1" }')).toBe(true);
    expect(
      ["VERSION", "kit/version.txt", "kit/package.yaml"].filter(versionFile),
    ).toHaveLength(3);
    const files = tree();
    const manifests = files.filter(
      (file) => basename(file.path) === "package.json",
    );
    expect(manifests.length).toBeGreaterThan(0);
    expect(
      manifests
        .filter((file) => declaresVersion(file.text))
        .map((file) => file.path),
    ).toEqual([]);
    expect(files.map((file) => file.path).filter(versionFile)).toEqual([]);
  });

  it("carries no home directory, machine name or personal address", () => {
    expect(personalDetail(`cd ${someHome}/code`)).toBe(someHome);
    expect(personalDetail(`TMPDIR=${someTemp}/`)).toBe(`${someTemp}/`);
    expect(personalDetail(`ssh ${someHost}`)).toBe(someHost);
    expect(personalDetail(`https://${someTailnetHost}/`)).toBe(someTailnetHost);
    expect(personalDetail(`mail ${someAddress}`)).toBe(someAddress);
    expect(
      personalDetail(
        "me@example.com, git@github.com, localhost and /usr/local/bin",
      ),
    ).toBeUndefined();
    const files = tree();
    expect(files.length).toBeGreaterThan(0);
    const found = files
      .map((file) => ({ path: file.path, detail: personalDetail(file.text) }))
      .filter((entry) => entry.detail !== undefined);
    expect(found).toEqual([]);
  });

  it("tracks no build output", () => {
    expect(
      ["kit/dist/index.js", "kit/tsconfig.tsbuildinfo", "kit/src/a.ts"].filter(
        buildOutput,
      ),
    ).toEqual(["kit/dist/index.js", "kit/tsconfig.tsbuildinfo"]);
    expect(
      tree()
        .map((file) => file.path)
        .filter(buildOutput),
    ).toEqual([]);
  });

  it("builds every package, a new connector included", () => {
    const unbuilt = (packages: string[], tsconfig: string): string[] => {
      const references = (
        JSON.parse(tsconfig) as { references: { path: string }[] }
      ).references.map((reference) => reference.path);
      return packages.filter((dir) => !references.includes(dir));
    };
    expect(
      unbuilt(
        ["kit", "connectors/new"],
        JSON.stringify({ references: [{ path: "kit" }] }),
      ),
    ).toEqual(["connectors/new"]);
    const packages = tree()
      .map((file) => file.path)
      .filter((path) => /^.+\/package\.json$/.test(path))
      .map((path) => path.slice(0, -"/package.json".length));
    expect(packages).toContain("template/connector");
    expect(
      unbuilt(packages, readFileSync(resolve(root, "tsconfig.json"), "utf8")),
    ).toEqual([]);
  });

  it("gives every connector, a new one included, the quiet-run test", () => {
    const files = tree();
    const connectors = files
      .map((file) => file.path)
      .filter((path) =>
        /^(connectors\/[^/]+|template\/connector)\/package\.json$/.test(path),
      )
      .map((path) => path.slice(0, -"/package.json".length));
    expect(connectors).toContain("template/connector");
    expect(connectors).toContain("connectors/github");
    const quiet = (dir: string): boolean =>
      files.some(
        (file) =>
          file.path === `${dir}/test/quiet-run.test.ts` &&
          /\bquietRun\(/.test(file.text),
      );
    expect(connectors.filter((dir) => !quiet(dir))).toEqual([]);
  });

  it("runs every workflow job on a standard GitHub-hosted runner", () => {
    expect(
      offHosted(
        [
          "jobs:",
          "  a: { runs-on: ubuntu-latest }",
          '  b: { "runs-on": macos-latest }',
          "  c:",
          "    uses: someone/else/.github/workflows/ci.yml@main",
          "  d:",
          "    runs-on: [self-hosted, linux]",
          "  e:",
          "    runs-on: self-hosted",
          "  f:",
          "    runs-on: windows-latest",
        ].join("\n"),
      ),
    ).toEqual([
      "c: uses someone/else/.github/workflows/ci.yml@main",
      'd: ["self-hosted","linux"]',
      'e: "self-hosted"',
      'f: "windows-latest"',
    ]);
    const workflows = tree().filter((file) =>
      /^\.github\/workflows\/.+\.ya?ml$/.test(file.path),
    );
    expect(workflows.length).toBeGreaterThan(0);
    expect(
      workflows.flatMap((file) =>
        offHosted(file.text).map((job) => `${file.path} ${job}`),
      ),
    ).toEqual([]);
  });

  it("names no analytics vendor in shipped code and carries no vendor dependency", () => {
    const manifest = JSON.stringify({
      dependencies: { [`${vendorName}-node`]: "5.0.0" },
    });
    const key = `const key = "${vendorKey}abc";`;
    expect(
      vendorHits([
        { path: "kit/src/a.ts", text: "export const a = 1;" },
        { path: "kit/src/b.ts", text: `import "${vendorName.toUpperCase()}"` },
        { path: "kit/src/c.ts", text: key },
        { path: `kit/src/${vendorName}.ts`, text: "" },
        { path: "kit/package.json", text: manifest },
        { path: "pnpm-lock.yaml", text: `'${vendorName}-js@1.0.0':` },
        { path: "AGENTS.md", text: `no ${vendorName}` },
        { path: ".claude/settings.json", text: vendorName },
      ]),
    ).toEqual([
      "kit/src/b.ts",
      "kit/src/c.ts",
      `kit/src/${vendorName}.ts`,
      "kit/package.json",
      "pnpm-lock.yaml",
    ]);
    const files = tree();
    expect(files.length).toBeGreaterThan(0);
    expect(vendorHits(files)).toEqual([]);
    const present = new Set(files.map((file) => file.path));
    expect(Object.keys(vendorAllowlist).filter((p) => !present.has(p))).toEqual(
      [],
    );
  });

  it("tracks no secrets workspace binding", () => {
    expect(
      [".infisical.json", "connectors/x/.infisical.json", "README.md"].filter(
        secretsBinding,
      ),
    ).toEqual([".infisical.json", "connectors/x/.infisical.json"]);
    expect(trackedPaths().filter(secretsBinding)).toEqual([]);
  });

  it("pins every action by commit, with its tag beside it", () => {
    const sha = "a".repeat(40);
    expect(
      unpinnedActions(
        [
          `      - uses: someone/tag@v4`,
          `      - uses: someone/bare@${sha}`,
          `      - uses: someone/ok@${sha} # v4.1.0`,
        ].join("\n"),
      ),
    ).toEqual(["someone/tag@v4", `someone/bare@${sha}`]);
    const workflows = tree().filter((file) =>
      /^\.github\/workflows\/.+\.ya?ml$/.test(file.path),
    );
    expect(workflows.length).toBeGreaterThan(0);
    expect(workflows.flatMap((file) => unpinnedActions(file.text))).toEqual([]);
  });

  it("releases only a commit whose CI run on main passed", () => {
    const { jobs } = parse(
      readFileSync(resolve(root, ".github/workflows/release.yml"), "utf8"),
    ) as {
      jobs: Record<
        string,
        { needs?: string | string[]; steps: { if?: string; run?: string }[] }
      >;
    };
    const waitsForCi = (job: string): boolean =>
      job === "require-green-ci" ||
      [jobs[job]?.needs ?? []].flat().some(waitsForCi);
    expect(Object.keys(jobs).filter((job) => !waitsForCi(job))).toEqual([]);
    const [gate] = jobs["require-green-ci"]?.steps ?? [];
    expect(gate?.if).toBe("${{ github.event_name == 'push' }}");
    expect(gate?.run).toContain("actions/workflows/ci.yml/runs?head_sha=");
  });

  it("keeps every test file where the test runner looks", () => {
    expect(
      [
        "kit/src/a.test.ts",
        "kit/test/a.test.ts",
        "kit/test/deep/a.test.ts",
        "b.spec.mjs",
        "kit/test/a.spec.ts",
        "kit/test/a.test.tsx",
        "kit/test/a.test.mts",
      ].filter(strayTest),
    ).toEqual([
      "kit/src/a.test.ts",
      "b.spec.mjs",
      "kit/test/a.spec.ts",
      "kit/test/a.test.tsx",
      "kit/test/a.test.mts",
    ]);
    expect(
      trackedPaths().filter((path) => path.endsWith(".ts")).length,
    ).toBeGreaterThan(0);
    expect(trackedPaths().filter(strayTest)).toEqual([]);
  });

  it("keeps AGENTS.md under 32 KiB, so Codex reads every rule, and CLAUDE.md a link to it", () => {
    expect(
      [
        "a".repeat(instructionLimit - 1),
        "a".repeat(instructionLimit),
        "é".repeat(instructionLimit / 2),
      ].map(overInstructionLimit),
    ).toEqual([false, true, true]);
    const files = new Map(tree().map((file) => [file.path, file.text]));
    const instructions = files.get("AGENTS.md");
    expect(instructions).toBeDefined();
    expect(overInstructionLimit(instructions ?? "")).toBe(false);
    expect(files.get("CLAUDE.md")).toBe("AGENTS.md");
  });
});
