import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

// The installer beside this copy: in an archive, `lib/host.mjs` is below it, and in the repository, `src/` and `dist/` are.
const installer = fileURLToPath(new URL("../install.sh", import.meta.url));

const cannotStart = 3;

// Why the release unpacked in `folder` does not start on this machine, or `undefined` when it does. Rejects when it could not be tried.
export function startRefusal(
  folder: string,
  signal: AbortSignal,
  seconds?: number,
): Promise<string | undefined> {
  const args = [installer, "--check-start", folder];
  if (seconds !== undefined) args.push(String(seconds));
  return new Promise((done, fail) => {
    execFile("/bin/sh", args, { signal }, (error, _, stderr) => {
      if (error === null) done(undefined);
      else if (error.code === cannotStart) done(stderr.trim());
      else fail(new Error(error.message));
    });
  });
}
