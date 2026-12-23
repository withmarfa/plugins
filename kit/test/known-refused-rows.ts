export interface KnownRefused {
  readonly connector: string;
  readonly setup?: string;
  readonly kind: string;
  // The types with rows that wait for the refused row, and still wait for a
  // time after it lands.
  readonly holds: readonly string[];
  // The start of each condition that says so.
  readonly conditions?: readonly string[];
  readonly why: string;
}

export const knownRefused: readonly KnownRefused[] = [
  {
    connector: "podcasts",
    kind: "show",
    holds: ["podcast.audio", "podcast.transcript"],
    why: "A show's files are fetched by an hourly or daily pass over the shows Marfa holds.",
  },
  {
    connector: "readwise",
    setup: "Reader on",
    kind: "source",
    holds: ["readwise.file"],
    conditions: ["readwise:content"],
    why: "A document's content is kept beside its row, and each failed try waits longer for the next.",
  },
];
