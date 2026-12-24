**Use for:** an issue in a repository the GitHub connector syncs: a task whose title, body, status, labels and assignees travel both ways when the connector runs as a GitHub App. With a personal token it is read only.

**Status:** open until GitHub closes it as completed, canceled (not planned) or duplicate.

**On GitHub, through an App:** a new row connected to a repository is opened there as a new issue. A row in the bin closes its issue as not planned, whoever opened it, and restoring the row reopens an issue that the bin closed. Each notifies the issue's subscribers. A large batch waits for the owner to confirm it in `github_confirm_deletes`.

**Not for:** a pull request, which is `github.pull_request`.

**Edges:** `github.in-repository` runs to its repository. `github.sub-issue-of`, `github.blocked-by`, `github.relates-to` and `github.duplicate-of` run between issues, and `github.closed-by` runs to the pull request that closed it.
