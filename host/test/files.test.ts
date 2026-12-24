import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { scratch } from "./helpers.js";

it.each([
  ["files.js", "writeWhole"],
  ["lock.js", "takeLock"],
])("leaves no part of a file that could not be written (%s)", (file, name) => {
  const folder = scratch();
  const module = new URL(`../dist/${file}`, import.meta.url).href;
  const tried = `const { ${name}: write } = await import(${JSON.stringify(module)});
try { write(${JSON.stringify(join(folder, "kept"))}, ${name === "writeWhole" ? '"text"' : "Date.now"}); } catch (error) { console.log(error.code); }`;
  // A process allowed to write no byte is refused as on a full disk, after the file is there.
  const said = execFileSync(
    "/bin/sh",
    [
      "-c",
      'ulimit -f 0; exec "$0" --input-type=module -e "$1"',
      process.execPath,
      tried,
    ],
    { encoding: "utf8" },
  );
  expect(said).toBe("EFBIG\n");
  expect(readdirSync(folder)).toEqual([]);
});
