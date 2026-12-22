export interface KnownFailure {
  readonly connector: string;
  readonly setup?: string;
  readonly kind: string;
  readonly target: "parent" | "plain";
  // Each is part of a fault that the runs give, and they give no other.
  readonly seen: readonly string[];
}

const keepsNoContent = [
  "Reader preservation is incomplete",
  "documents still have pending content work",
];

function onEither(
  failure: Omit<KnownFailure, "target">,
): readonly KnownFailure[] {
  return (["parent", "plain"] as const).map((target) => ({
    ...failure,
    target,
  }));
}

// A fix takes the failures it ends out of this list, which the tests insist on.
export const knownFailures: readonly KnownFailure[] = [
  // What the connector saves beside a row, from what it reads back off that
  // row, is lost where the target holds no such field.
  ...onEither({
    connector: "podcasts",
    kind: "episode",
    seen: ["podcast.transcript: 0 of 1 rows", "podcast.audio: 0 of 1 rows"],
  }),
  ...onEither({
    connector: "rss",
    kind: "entry",
    seen: ["rss.picture: 0 of 1 rows"],
  }),

  // Reader's own fields tell its rows apart, and the target has none of them.
  ...onEither({
    connector: "readwise",
    setup: "Reader on",
    kind: "source",
    seen: [
      "failed: Readwise export progress was not saved: row-refused",
      "held-key:primary:source:1: ",
      "readwise:reader-adoption:reader-only: ",
      ...keepsNoContent,
      "readwise.file: 1 of 2 rows",
    ],
  }),
  {
    connector: "readwise",
    setup: "Reader on",
    kind: "file",
    target: "parent",
    seen: [...keepsNoContent, "0 of 2 rows arrived"],
  },
];
