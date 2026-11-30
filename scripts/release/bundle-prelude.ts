/**
 * Writes `host/dist/fallback-prelude.mjs` from `host/sandbox/prelude.ts`.
 * `pnpm build` runs this. The release packs that file as `lib/fallback-prelude.mjs`.
 */
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { build } from "esbuild";

import { pathToFileURL } from "node:url";
import { root } from "./plugins.ts";

export async function bundlePrelude(outfile: string): Promise<void> {
  await mkdir(dirname(outfile), { recursive: true });
  await build({
    entryPoints: [join(root, "host/sandbox/prelude.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile,
    logLevel: "silent",
    legalComments: "none",
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await bundlePrelude(join(root, "host/dist/fallback-prelude.mjs"));
}
