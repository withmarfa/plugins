**Use for:** a comment on an issue or a discussion in a repository the GitHub connector syncs. Its body travels both ways when the connector runs as a GitHub App.

**On GitHub, through an App:** a new row connected to an issue, a discussion or a discussion's comment is posted there under the App's name. A row in the bin deletes its comment if the App wrote it, and restoring the row posts it again. Someone else's comment stays. A large batch waits for the owner to confirm it in `github_confirm_deletes`.

**Edges:** `comments-on` runs to the issue or discussion it is on, or to the comment a discussion reply answers. A reply has no second link to the discussion. `github.in-repository` runs to its repository.
