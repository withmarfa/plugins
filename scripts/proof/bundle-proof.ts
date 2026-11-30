/**
 * Bundles one proof connector into the single file a host runs, and refuses
 * it the same way the release bundler does. The release bundler's MiniJinja
 * plugin is private, so this copies that plugin.
 */
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build, type Plugin } from "esbuild";
import { refusals } from "../bundle-connectors.ts";

const root = resolve(import.meta.dirname, "../../..");

function minijinja(): Plugin {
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

function noAddOns(): Plugin {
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

/** Writes `entry` and everything it reaches into `out`, one file. */
export async function bundleProof(entry: string, out: string): Promise<void> {
  const result = await build({
    entryPoints: [entry],
    absWorkingDir: root,
    bundle: true,
    platform: "node",
    format: "esm",
    target: `node${process.versions.node.split(".")[0] ?? ""}`,
    outfile: out,
    metafile: true,
    logLevel: "silent",
    loader: { ".wasm": "binary" },
    plugins: [minijinja(), noAddOns()],
  });
  const problems = await refusals(result.metafile.inputs, root);
  if (problems.length > 0) {
    throw new Error(`${entry} cannot be bundled:\n${problems.join("\n")}`);
  }
  if (result.outputFiles !== undefined && result.outputFiles.length > 0) {
    const code = result.outputFiles[0]?.text;
    if (code === undefined) throw new Error(`${entry} bundled to nothing`);
    await writeFile(out, code);
  }
}
