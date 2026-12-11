// What the connector keeps between runs in its process. `main` builds the
// definition again at every run start, so this lives outside it.
export interface Memory {
  revision: string | undefined;
}

export function newMemory(): Memory {
  return { revision: undefined };
}
