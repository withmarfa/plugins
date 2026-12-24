export interface KnownFailure {
  readonly connector: string;
  readonly setup?: string;
  readonly kind: string;
  readonly target: "parent" | "plain";
  // Each is part of a fault that the runs give, and they give no other.
  readonly seen: readonly string[];
}

// A fix takes the failures it ends out of this list, which the tests insist on.
export const knownFailures: readonly KnownFailure[] = [];
