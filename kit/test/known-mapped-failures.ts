export interface KnownFailure {
  readonly connector: string;
  readonly setup?: string;
  readonly kind: string;
  readonly target: "parent" | "plain";
  /** Each is part of a fault that the runs give, and they give no other. */
  readonly seen: readonly string[];
}

const dropped = (from: string): string =>
  `mapping-connection:${from}:in-collection: `;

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

// A fix takes the failures it ends out of this list, which the tests insist on.
export const knownFailures: readonly KnownFailure[] = [
  // A container that lands on another container loses what is in it.
  ...(
    [
      ["apple-music", "album", "song"],
      ["apple-music", "playlist", "song"],
      ["apple-notes", "folder", "note"],
      ["apple-reminders", "list", "reminder"],
      ["apple-voice-memos", "folder", "recording"],
      ["github", "directory", "repository_file"],
      ["google-contacts", "group", "person"],
      ["google-tasks", "list", "task"],
      ["raindrop", "collection", "bookmark"],
    ] as const
  ).map(([connector, kind, item]) => ({
    connector,
    kind,
    target: "parent" as const,
    seen: [dropped(item)],
  })),
  ...[{}, { setup: "Books on" }, { setup: "Reader on" }].map((setup) => ({
    connector: "readwise",
    ...setup,
    kind: "list",
    target: "parent" as const,
    seen: [dropped("book")],
  })),
  ...(
    [
      ["podcasts", "show", "episode", "podcast.episode", "0 of 1"],
      ["youtube", "channel", "video", "youtube.video", "0 of 1"],
      ["youtube", "playlist", "video", "youtube.video", "0 of 2"],
    ] as const
  ).flatMap(([connector, kind, item, type, arrived]) => {
    const seen = [undeclared(type, "in-collection"), `${arrived} rows arrived`];
    return [
      { connector, kind, target: "plain" as const, seen },
      {
        connector,
        kind,
        target: "parent" as const,
        seen: [...seen, dropped(item)],
      },
    ];
  }),

  // The run asks for a connection that the mapping dropped.
  ...onEither({
    connector: "github",
    kind: "repository",
    seen: [undeclared("github.issue", "github.in-repository")],
  }),
  ...onEither({
    connector: "github",
    kind: "issue",
    seen: [
      undeclared("github.issue", "github.relates-to"),
      "0 of 20 rows arrived",
    ],
  }),
  ...onEither({
    connector: "github",
    kind: "comment",
    seen: [
      undeclared("github.comment", "github.in-repository"),
      "1 of 2 rows arrived",
    ],
  }),
  ...onEither({
    connector: "github",
    kind: "discussion",
    seen: [
      undeclared("github.discussion", "github.in-repository"),
      "0 of 1 rows arrived",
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
