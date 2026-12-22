export interface KnownFailure {
  readonly connector: string;
  readonly setup?: string;
  readonly kind: string;
  readonly target: "parent" | "plain";
  // Each is part of a fault that the runs give, and they give no other.
  readonly seen: readonly string[];
}

const undeclared = (type: string, connection: string): string =>
  `failed: ${type} declares no connection ${connection}`;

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

// The rows that a failed GitHub run never gets to.
const laterGithubRows = [
  "github.directory: 0 of 2 rows",
  "github.repository_file: 0 of 1 rows",
  "github.release: 0 of 1 rows",
];

// A fix takes the failures it ends out of this list, which the tests insist on.
export const knownFailures: readonly KnownFailure[] = [
  // A container that lands on a type with no contents fails the run.
  {
    connector: "podcasts",
    kind: "show",
    target: "plain",
    seen: [
      undeclared("podcast.episode", "in-collection"),
      "0 of 1 rows arrived",
      "podcast.episode: 0 of 21 rows",
      "podcast.transcript: 0 of 1 rows",
      "podcast.audio: 0 of 1 rows",
    ],
  },
  {
    connector: "youtube",
    kind: "channel",
    target: "plain",
    seen: [
      undeclared("youtube.video", "in-collection"),
      "0 of 1 rows arrived",
      "youtube.playlist: 0 of 2 rows",
      "youtube.video: 0 of 20 rows",
    ],
  },
  {
    connector: "youtube",
    kind: "playlist",
    target: "plain",
    seen: [
      undeclared("youtube.video", "in-collection"),
      "0 of 2 rows arrived",
      "youtube.channel: 0 of 1 rows",
      "youtube.video: 0 of 20 rows",
    ],
  },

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

  // The run asks for a connection that the mapping dropped.
  ...onEither({
    connector: "github",
    kind: "repository",
    seen: [
      undeclared("github.issue", "github.in-repository"),
      "github.comment: 1 of 2 rows",
      "github.discussion: 0 of 1 rows",
      ...laterGithubRows,
    ],
  }),
  ...onEither({
    connector: "github",
    kind: "issue",
    seen: [
      undeclared("github.issue", "github.relates-to"),
      "0 of 20 rows arrived",
      "github.pull_request: 0 of 1 rows",
      "github.comment: 0 of 2 rows",
      "github.discussion: 0 of 1 rows",
      ...laterGithubRows,
    ],
  }),
  ...onEither({
    connector: "github",
    kind: "comment",
    seen: [
      undeclared("github.comment", "github.in-repository"),
      "1 of 2 rows arrived",
      "github.discussion: 0 of 1 rows",
      ...laterGithubRows,
    ],
  }),
  ...onEither({
    connector: "github",
    kind: "discussion",
    seen: [
      undeclared("github.discussion", "github.in-repository"),
      "0 of 1 rows arrived",
      "github.comment: 1 of 2 rows",
      ...laterGithubRows,
    ],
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
