// The host, the proof and CI all run a bundle under these flags. Checked on Node 26.13.1 and the v26 permissions docs.
// - The permission model denies the network, so `--allow-net`; `--allow-worker` is never given.
// - `node:sqlite` and `node:ffi` still load under `--permission` (sqlite opens files outside the allowed path), so both are switched off.
// - The bundle must be a real path: Node reads every folder on the way, so one reached through a link (macOS `/var`, `/tmp`) fails with `ERR_ACCESS_DENIED`.
// Caps the old generation; buffers and image decoders use memory outside it.
export const maxHeapMb = 512;

export function permissionFlags(bundle: string): string[] {
  return [
    "--permission",
    `--allow-fs-read=${bundle}`,
    "--allow-net",
    "--no-experimental-sqlite",
    "--no-experimental-ffi",
    `--max-old-space-size=${String(maxHeapMb)}`,
  ];
}
