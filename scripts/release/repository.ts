// A fork releases to itself and its host updates from itself. `GH_REPO` overrides it where `gh` has no checkout, and must be `owner/name`.
const ownerAndName = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const defaultRepository = "withmarfa/plugins";

export function repository(env: NodeJS.ProcessEnv = process.env): string {
  const chosen = env["GH_REPO"];
  if (chosen === undefined || chosen === "") return defaultRepository;
  if (!ownerAndName.test(chosen)) {
    throw new Error(`GH_REPO must be owner/name, and it is ${chosen}`);
  }
  return chosen;
}

export function downloadUrl(
  repo: string,
  version: string,
  file: string,
): string {
  return `https://github.com/${repo}/releases/download/v${version}/${file}`;
}
