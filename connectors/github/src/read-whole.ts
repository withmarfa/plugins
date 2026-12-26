import type {
  Item,
  RunContext,
  SettingsDeclaration,
} from "@withmarfa/connector";
import { commentType, discussionType, issueType } from "./entries.js";
import { whereOf } from "./placed.js";

type Named = Pick<Item, "properties">;

// What a run read, by the repositories it finished, so that whatever stops one counts its items as unread.
export class ReadWhole {
  private readonly issues = new Set<string>();
  private readonly discussions = new Set<string>();
  private readonly discussionComments = new Set<string>();

  constructor({ unread }: Pick<RunContext<SettingsDeclaration>, "unread">) {
    // A finished repository hands over each issue that it reads. A changed relation doesn't list an old closed one.
    unread(issueType);
    unread(discussionType, (row) => !isIn(this.discussions, row));
    unread(commentType, (row) => {
      const { url } = row.properties;
      const isOnIssue =
        typeof url !== "string" || !url.includes("/discussions/");
      const isOnDiscussion = typeof url !== "string" || !isOnIssue;
      return (
        (isOnIssue && !isIn(this.issues, row)) ||
        (isOnDiscussion && !isIn(this.discussionComments, row))
      );
    });
  }

  issuesOf(repository: string): void {
    this.issues.add(repository.toLowerCase());
  }

  // An edit of a comment doesn't list its discussion, so only a read of all of them finds each.
  discussionsOf(repository: string, all: boolean): void {
    const name = repository.toLowerCase();
    this.discussions.add(name);
    if (all) this.discussionComments.add(name);
  }
}

const isIn = (read: ReadonlySet<string>, row: Named): boolean =>
  read.has(whereOf(row).repository?.toLowerCase() ?? "");
