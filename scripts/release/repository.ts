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

export interface ReleaseIdentity {
  repository: string;
  repositoryId?: string;
  ownerId?: string;
}

// GitHub gives the numbers only to a run of the repository itself, so a build anywhere else carries none and its host cannot update.
export function releaseIdentity(
  env: NodeJS.ProcessEnv = process.env,
): ReleaseIdentity {
  const repo = repository(env);
  const repositoryId = env["GITHUB_REPOSITORY_ID"];
  const ownerId = env["GITHUB_REPOSITORY_OWNER_ID"];
  if (
    env["GITHUB_REPOSITORY"] !== repo ||
    repositoryId === undefined ||
    repositoryId === "" ||
    ownerId === undefined ||
    ownerId === ""
  )
    return { repository: repo };
  for (const [name, value] of [
    ["GITHUB_REPOSITORY_ID", repositoryId],
    ["GITHUB_REPOSITORY_OWNER_ID", ownerId],
  ] as const) {
    if (!/^\d+$/.test(value))
      throw new Error(`${name} must be a number, and it is ${value}`);
  }
  return { repository: repo, repositoryId, ownerId };
}

export function downloadUrl(
  repo: string,
  version: string,
  file: string,
): string {
  return `https://github.com/${repo}/releases/download/v${version}/${file}`;
}
