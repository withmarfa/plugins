# GitHub

Brings the repositories a token can reach into Marfa: their issues, discussions, comments and pull requests, with the relations between them, and optionally Markdown files from paths you choose, your notifications and each repository's releases. With a GitHub App it also carries edits to issues, discussions and comments back to GitHub. With a personal access token it only reads.

## What it brings

| Kind              | Type                     | Carries changes back |
| ----------------- | ------------------------ | -------------------- |
| `repository`      | `github.repository`      | No                   |
| `issue`           | `github.issue`           | Yes, with an App     |
| `comment`         | `github.comment`         | Yes, with an App     |
| `discussion`      | `github.discussion`      | Yes, with an App     |
| `pull_request`    | `github.pull_request`    | No                   |
| `notification`    | `github.notification`    | No                   |
| `file`            | `github.file`            | No                   |
| `file_image`      | `github.file.image`      | No                   |
| `repository_file` | `github.repository_file` | No                   |
| `release`         | `github.release`         | No                   |
| `directory`       | `github.directory`       | No                   |

## Add it

1. Install the plugin: `marfa plugins install github`.
2. Assign it to a connector host: `marfa plugins assign github --host <host>`. The host mints the connector's key.
3. Create a fine-grained personal access token with read access to Issues, Discussions, Pull requests, Commit statuses, Contents and Starring, then store it: `marfa plugins secret github github_personal_token`. This is the only setting a read-only connector needs. To carry changes back, use a GitHub App instead: set `github_app_id`, and the secrets `github_private_key` and `github_webhook_secret`. Set the private key from its file, which spans several lines: `marfa plugins secret github github_private_key < key.pem`. Marfa drops the one line ending the file ends with, and refuses a key padded with anything more.
4. Optionally narrow what it reads: `marfa plugins settings github --set github_repositories="owner/repo owner/*"`.
5. Optionally map the kinds to your own types and tiers: `marfa plugins mapping show github`, then `marfa plugins mapping set github <file>`.

## Read releases

The `release` kind brings each published release of a repository as one item, with its title (the release name, or the tag when it has none), tag, repository, Markdown notes, link, pre-release flag, author and publish time. It is read only and ships off. Drafts are never read. A release that GitHub deletes or turns back into a draft is archived once GitHub answers a request for that release with not found, or shows it as a draft; any other answer leaves it as it is. A run asks about at most 25 such releases, and the next run asks about the rest. A release's item follows its repository: it is marked private when the repository turns private, and archived when the repository is taken out of the App's installation or the personal token no longer lists it.

The first read of a repository sets its cutoff to the start of the day 90 days earlier, in UTC. Every later read writes any release published after that cutoff, and keeps reading every release it has written, however old that release becomes. A release published before the cutoff is never written, unless Marfa already has its item, which the first read takes back so that the item keeps following its repository.

A run reads at most 20 pages, or 2,000 releases, of a repository's release listing. A repository with more releases gets the condition `releases-incomplete:<repository node ID>`, and none of its releases is archived while its listing is incomplete.

With only `release` on, the connector asks GitHub for releases and nothing else. A GitHub App needs read access to Contents, and the `release` webhook event makes a new release arrive within moments.

The App may subscribe to more events than the kinds you have on read. A delivery whose event no kind that is on reads, such as `check_run`, `workflow_run` or `push` while only `release` is on, is marked processed without starting a run, so no run is recorded in Marfa for it. `installation`, `installation_repositories` and `repository` deliveries still start a run while any kind is on, since they change what the connector reads.

To show each release as an update notice, turn the other kinds off and map `release` onto `common.notice.update`. The mapping leaves `status` alone, so a notice its reader marked handled stays handled when the release is edited later:

```yaml
kinds:
  repository: { enabled: false }
  issue: { enabled: false }
  comment: { enabled: false }
  discussion: { enabled: false }
  pull_request: { enabled: false }
  notification: { enabled: false }
  repository_file: { enabled: false }
  directory: { enabled: false }
  file: { enabled: false }
  file_image: { enabled: false }
  release:
    enabled: true
    target_type: common.notice.update
    tier: feed
    fields:
      title: { template: "{{ repository }} {{ title }}" }
      body: { from: body }
      url: { from: url }
      origin: { fixed: GitHub }
```

## Read more

- Marfa's docs: [GitHub](https://docs.marfa.so/catalog/connectors/github), and [Give a connector its settings and secrets](https://docs.marfa.so/use/connector-settings).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
