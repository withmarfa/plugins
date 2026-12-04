import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function isProgram(url: string): boolean {
  const run = process.argv[1];
  return run !== undefined && pathToFileURL(realpathSync(run)).href === url;
}
