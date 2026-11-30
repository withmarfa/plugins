/**
 * Writes `host/dist/fallback-prelude.mjs` from `host/sandbox/prelude.ts`.
 * `pnpm build` runs this. The release packs that file as `lib/fallback-prelude.mjs`.
 */
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "../..");
const outfile = join(root, "host/dist/fallback-prelude.mjs");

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
