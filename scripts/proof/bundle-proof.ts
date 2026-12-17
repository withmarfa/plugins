import { resolve } from "node:path";
import { build } from "esbuild";
import {
  codecWasm,
  minijinja,
  noAddOns,
  refusals,
} from "../bundle-connectors.ts";

const root = resolve(import.meta.dirname, "../../..");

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
    plugins: [minijinja(), codecWasm(), noAddOns()],
  });
  const problems = await refusals(result.metafile.inputs, root);
  if (problems.length > 0) {
    throw new Error(`${entry} cannot be bundled:\n${problems.join("\n")}`);
  }
}
