// Bundles each connector into one file, `<plugin>-<version>.connector.mjs`, that the connector host runs on its pinned Node with nothing read from `node_modules` or the disk beside it.
//   node --experimental-strip-types scripts/bundle-connectors.ts --version 0.0.13 --out <folder> [--connector rss]
// Run `pnpm build` first: a bundle is made from each connector's `dist/`. A build is refused, naming what it found, when a dependency is a native add-on, calls `require` with an argument esbuild cannot resolve, or finds files by its own location unless listed in `reviewedReads`, and when the repository's own code imports a module the permission flags refuse, unless listed in `reviewedImports`.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build, type Metafile, type Plugin } from "esbuild";
import { nodeTarget, readPin, type Pin } from "./node-pin.ts";
import { bundleName } from "./bundle-files.ts";

const root = resolve(import.meta.dirname, "..");

export interface Bundled {
  plugin: string;
  file: string;
  bytes: number;
}

// What a dependency does by its own location and was reviewed: each is code
// the bundle never reaches.
export const reviewedReads: readonly { input: RegExp; why: string }[] = [
  {
    input: /\/minijinja-js\/dist\/wasm\/minijinja_js\.js$/,
    why: "its default loader fetches the WebAssembly beside it, and the bundle starts it from bytes it carries instead",
  },
  {
    input: /\/@jsquash\/webp\/codec\/dec\/webp_dec\.js$/,
    why: "it reads import.meta.url only to find a file to fetch when it is given no WebAssembly, and the kit gives it the bytes",
  },
  {
    input: /\/@jsquash\/jpeg\/codec\/dec\/mozjpeg_dec\.js$/,
    why: "it reads import.meta.url only to find a file to fetch when it is given no WebAssembly, and the kit gives it the bytes",
  },
  {
    input: /\/@jsquash\/jpeg\/codec\/enc\/mozjpeg_enc\.js$/,
    why: "it reads import.meta.url only to find a file to fetch when it is given no WebAssembly, and the kit gives it the bytes",
  },
  {
    input: /\/@jsquash\/avif\/codec\/dec\/avif_dec\.js$/,
    why: "it reads import.meta.url only to find a file to fetch when it is given no WebAssembly, and the kit starts it from the bytes",
  },
];

const besideItself =
  /__dirname|__filename|import\.meta\.(?:url|dirname|filename)/;

const refusedModules = new Set([
  "node:fs",
  "node:fs/promises",
  "node:os",
  "node:child_process",
  "node:worker_threads",
  "node:sqlite",
  "node:ffi",
]);

// Own code whose import of a refused module was reviewed.
export const reviewedImports: readonly {
  input: string;
  modules: readonly string[];
  why: string;
}[] = [
  {
    input: "shared/apple-bridge/dist/port.js",
    modules: ["node:fs", "node:os"],
    why: "it reads the Apple bridge's port when the connector's host tells it none, and uses the default port when the read is refused",
  },
];

const nativeAddOns =
  /\bprocess\.dlopen\b|\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(?:bindings|node-gyp-build|prebuild-install|node-pre-gyp)\//;

export function minijinja(): Plugin {
  return {
    name: "minijinja-wasm",
    setup(esbuild) {
      esbuild.onResolve({ filter: /^minijinja-js$/ }, (args) => ({
        path: "minijinja-js",
        namespace: "minijinja-wasm",
        pluginData: { resolveDir: args.resolveDir },
      }));
      esbuild.onLoad({ filter: /.*/, namespace: "minijinja-wasm" }, (args) => ({
        contents: [
          'import wasm from "minijinja-js/minijinja_js_bg.wasm";',
          'import { initSync } from "minijinja-js/init";',
          "initSync(wasm);",
          'export { Environment, SafeString, TemplateError, markSafe, passState } from "minijinja-js/init";',
        ].join("\n"),
        resolveDir: (args.pluginData as { resolveDir: string }).resolveDir,
        loader: "js",
      }));
    },
  };
}

export function codecWasm(): Plugin {
  const carried = [
    ["webpDecoderWasm", "@jsquash/webp/codec/dec/webp_dec.wasm"],
    ["jpegDecoderWasm", "@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm"],
    ["jpegEncoderWasm", "@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm"],
    ["avifDecoderWasm", "@jsquash/avif/codec/dec/avif_dec.wasm"],
  ] as const;
  return {
    name: "codec-wasm",
    setup(esbuild) {
      esbuild.onResolve({ filter: /^\.\/codec-wasm\.js$/ }, (args) =>
        args.importer.endsWith("/kit/dist/thumbnails.js")
          ? {
              path: "codec-wasm",
              namespace: "codec-wasm",
              pluginData: { resolveDir: args.resolveDir },
            }
          : undefined,
      );
      esbuild.onLoad({ filter: /.*/, namespace: "codec-wasm" }, (args) => ({
        contents: carried
          .flatMap(([name, path], at) => [
            `import wasm${String(at)} from "${path}";`,
            `export function ${name}() {`,
            `  return wasm${String(at)}.buffer.slice(wasm${String(at)}.byteOffset, wasm${String(at)}.byteOffset + wasm${String(at)}.byteLength);`,
            "}",
          ])
          .join("\n"),
        resolveDir: (args.pluginData as { resolveDir: string }).resolveDir,
        loader: "js",
      }));
    },
  };
}

export function noAddOns(): Plugin {
  return {
    name: "no-native-add-ons",
    setup(esbuild) {
      esbuild.onLoad({ filter: /\.node$/ }, (args) => {
        throw new Error(
          `${args.path} is a native add-on, which a connector bundle cannot carry`,
        );
      });
    },
  };
}

interface Built {
  code: string;
  inputs: Metafile["inputs"];
}

async function bundle(
  entry: string,
  target: string,
  base: string,
): Promise<Built> {
  const result = await build({
    entryPoints: [entry],
    absWorkingDir: base,
    bundle: true,
    platform: "node",
    format: "esm",
    target,
    write: false,
    metafile: true,
    logLevel: "silent",
    loader: { ".wasm": "binary" },
    plugins: [minijinja(), codecWasm(), noAddOns()],
  });
  if (result.warnings.length > 0) {
    throw new Error(
      `bundling ${entry} gave warnings, which a bundle that must run without a disk to read refuses:\n${result.warnings
        .map(
          (warning) =>
            `${warning.location?.file ?? ""}:${String(warning.location?.line ?? 0)} ${warning.text}`,
        )
        .join("\n")}`,
    );
  }
  const code = result.outputFiles[0]?.text;
  if (code === undefined || result.outputFiles.length !== 1) {
    throw new Error(
      `bundling ${entry} made ${String(result.outputFiles.length)} files, not one`,
    );
  }
  if (/\bvar __require\s*=/.test(code)) {
    throw new Error(
      `${entry} reaches a dependency that calls require where esbuild cannot resolve it, and an ES module bundle has no require`,
    );
  }
  return { code, inputs: result.metafile.inputs };
}

export async function refusals(
  inputs: Metafile["inputs"],
  base = root,
): Promise<string[]> {
  const found: string[] = [];
  for (const [input, { imports }] of Object.entries(inputs)) {
    if (!input.includes("node_modules/")) {
      for (const { path } of imports) {
        if (
          refusedModules.has(path) &&
          !reviewedImports.some(
            (reviewed) =>
              reviewed.input === input && reviewed.modules.includes(path),
          )
        ) {
          found.push(
            `${input} imports ${path}, which a connector is given no use of under the permission flags`,
          );
        }
      }
      continue;
    }
    const text = await readFile(join(base, input), "utf8");
    const path = `/${input}`;
    if (nativeAddOns.test(path) || nativeAddOns.test(text)) {
      found.push(`${input} is, or loads, a native add-on`);
    } else if (
      besideItself.test(text) &&
      !reviewedReads.some((reviewed) => reviewed.input.test(path))
    ) {
      found.push(
        `${input} finds files by its own location (__dirname, __filename or import.meta); review it, and list it in reviewedReads if it never does at run time`,
      );
    }
  }
  return found;
}

export async function connectorsOf(base = root): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(join(base, "connectors"), {
    withFileTypes: true,
  })) {
    if (!entry.isDirectory()) continue;
    const manifest = await readFile(
      join(base, "connectors", entry.name, "plugin", "plugin.json"),
      "utf8",
    ).catch(() => undefined);
    if (manifest !== undefined) {
      found.push((JSON.parse(manifest) as { name: string }).name);
    }
  }
  return found.sort();
}

export async function bundleConnector(
  plugin: string,
  version: string,
  out: string,
  pin: Pin,
  base = root,
): Promise<Bundled> {
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`${version} is not a version such as 1.2.3`);
  }
  const entry = join("connectors", plugin, "dist", "main.js");
  const built = await bundle(entry, nodeTarget(pin), base).catch(
    (error: unknown) => {
      throw new Error(
        `${plugin}: ${error instanceof Error ? error.message : String(error)}`,
        {
          cause: error,
        },
      );
    },
  );
  const problems = await refusals(built.inputs, base);
  if (problems.length > 0) {
    throw new Error(`${plugin} cannot be bundled:\n${problems.join("\n")}`);
  }
  await mkdir(out, { recursive: true });
  const file = join(out, bundleName(plugin, version));
  await writeFile(file, built.code);
  return { plugin, file, bytes: Buffer.byteLength(built.code) };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const value = (name: string): string | undefined => {
    const at = args.indexOf(name);
    return at === -1 ? undefined : args[at + 1];
  };
  const version = value("--version");
  const out = value("--out");
  if (version === undefined || out === undefined) {
    throw new Error(
      "usage: bundle-connectors.ts --version <version> --out <folder> [--connector <name>]",
    );
  }
  const pin = await readPin();
  const only = value("--connector");
  const names = only === undefined ? await connectorsOf() : [only];
  for (const name of names) {
    const made = await bundleConnector(name, version, resolve(out), pin);
    console.log(`${made.file} ${String(made.bytes)} bytes`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
