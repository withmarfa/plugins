**Use for:** a published release in a repository the GitHub connector syncs. Read only: GitHub is the source, and a change made in Marfa is put back on the next run.

**Title:** the release's name, or its tag where it has none. **Body:** the release notes, in Markdown. `tag` is the Git tag, `url` the release's page, `published_at` when it went out, and `author` who published it. `prerelease` is true for a pre-release.

**Not for:** a draft, which is never read, a tag with no release, or a release published before the connector first read the repository, since only releases from then on are written. A release deleted on GitHub is archived here.

**Kind:** `release` ships off. To get a notice for each new release, turn it on and map it onto an update notice. Only releases published after the connector first reads a repository are written, so no backlog arrives.
