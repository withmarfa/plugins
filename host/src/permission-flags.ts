// The host, the proof and CI all run a bundle under these flags. Checked on Node 26.13.1 and the v26 permissions docs.
// - The permission model denies the network, so `--allow-net`, which prints an `ExperimentalWarning` and a `--trace-warnings` hint to stderr at every start (Node 26.15.1); only that class of warning is turned off.
// - `--allow-worker` is never given: a worker started with its own `execArgv`, even `[]`, does not keep the parent's flags and reads past the sandbox (Node 26.13.1; the docs call it intended: https://nodejs.org/docs/latest-v26.x/api/permissions.html#permission-model-constraints).
// - `node:sqlite` and `node:ffi` still load under `--permission` (sqlite opens files outside the allowed path), so both are switched off.
// - The bundle must be a real path: Node reads every folder on the way, so one reached through a link (macOS `/var`, `/tmp`) fails with `ERR_ACCESS_DENIED`.
// Caps the old generation; buffers and image decoders use memory outside it.
export const maxHeapMb = 512;

export function permissionFlags(bundle: string): string[] {
  return [
    "--permission",
    `--allow-fs-read=${bundle}`,
    "--allow-net",
    "--disable-warning=ExperimentalWarning",
    "--no-experimental-sqlite",
    "--no-experimental-ffi",
    `--max-old-space-size=${String(maxHeapMb)}`,
  ];
}
