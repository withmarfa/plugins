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
  // Every one that a row can be in, once they are known.
  private repositories: readonly string[] | undefined;

  constructor({ unread }: Pick<RunContext<SettingsDeclaration>, "unread">) {
    unread(issueType, (row) => this.isLeft(this.issues, row));
    unread(discussionType, (row) => this.isLeft(this.discussions, row));
    unread(commentType, (row) => {
      const { url } = row.properties;
      const isOnIssue =
        typeof url !== "string" || !url.includes("/discussions/");
      const isOnDiscussion = typeof url !== "string" || !isOnIssue;
      return (
        (isOnIssue && this.isLeft(this.issues, row)) ||
        (isOnDiscussion && this.isLeft(this.discussionComments, row))
      );
    });
  }

  outOf(repositories: readonly string[]): void {
    this.repositories = repositories.map((name) => name.toLowerCase());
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

  // A row that names none may be in any that wasn't finished.
  private isLeft(read: ReadonlySet<string>, row: Named): boolean {
    const named = whereOf(row).repository?.toLowerCase();
    return (
      this.repositories === undefined ||
      this.repositories.some(
        (one) => !read.has(one) && (named === undefined || named === one),
      )
    );
  }
}
