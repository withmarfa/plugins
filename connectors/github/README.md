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

When GitHub fails to answer for one repository, the run reads the others, leaves that one's rows as they are and names it in a condition. The next run reads it again. A run that can read no repository fails.

## A change made in both places

When you change an issue in Marfa and GitHub changes the same field before the next run, the later change wins. Where GitHub's is later, the issue takes GitHub's value and your change is kept as a conflicted copy: a row tagged `conflicted-copy` beside the issue, holding the issue as you left it, with a condition that names it. Copy what you need into the issue on GitHub, then put the copy in the bin. The connector never makes a conflicted copy on GitHub, even if you remove its tag. A comment or discussion takes the later change and keeps no copy.

Where an issue's parent changed in both places, the one set in Marfa stands, whichever change is later, since GitHub leaves the issue's time as it was. A condition names the parent that GitHub had.

Before the connector sends a change, it looks the item up on GitHub. If somebody changed the same field there and no run has read that yet, such as while GitHub's hourly limit is low, the later change wins in the same way. If GitHub changes the field once more in that moment, your change waits for the next run, and a condition names the item.

Labels and assignees are merged instead, whichever change is later. The connector sends GitHub only the labels and assignees that you added or removed in Marfa, so those that other people add on GitHub stay, and those that they remove don't come back. The next run then writes GitHub's list to the issue in Marfa. When the connector doesn't know the list that both sides last had, it adds the ones that GitHub lacks and removes nothing, so one that somebody removed on GitHub can come back. GitHub ignores an assignee who may not be assigned: a condition names them, and the next run takes them out in Marfa.

If GitHub takes only part of an edit, such as the title but not the labels, or a run stops before Marfa records that GitHub took it, the next run sends all of it again. If somebody undid part of it on GitHub in between, that part is done again: a label that they removed comes back, one that they put back is removed, and an issue that they reopened is closed.

**A related link** (`github.relates-to`) means the same from both issues, and you can draw it from either. Marfa shows one link, in the direction that you drew it, or from the issue with the lower node ID where the link was made on GitHub. If you draw it from both issues, the first one stays.

## What a new row, the bin and a restore do on GitHub

- **An issue, discussion or comment you make in Marfa** is posted on GitHub under the App's name: an issue or a discussion in the repository that you connect it to with `github.in-repository`, and a comment in the thread that you connect it to with `comments-on`. Until you connect it, it isn't sent, and a condition says so.
- **An issue you put in the bin** is closed on GitHub as not planned if it was open, whoever opened it. When you restore it, the connector reopens it, whatever your mapping carries. An issue that was closed before stays closed, with its reason. So does one whose status you set to a closed one in Marfa, before the bin or in it, and one that somebody else has closed on GitHub since. When you restore an issue that was closed on GitHub, before the bin or in it, it takes that status in Marfa.
  - **Whose close it is.** The restore reads the issue's last two changes of state on GitHub. It reopens the issue only if the App closed it last, and closed it while it was open. If somebody closed it a moment before the App did, for any reason, it stays closed. While GitHub doesn't answer, the restore waits.
  - **When it can't tell.** If GitHub doesn't say who closed the issue, or the connector doesn't know whether it was open before, the issue stays closed.
  - **What says so.** The condition `restored-closed:<id>` says why the issue stays closed, also where somebody else has closed it as not planned. To open the issue, reopen it on GitHub or give it an open status in Marfa. The condition clears with the next run, though the issue is still closed.
- **An issue that somebody reopened** on GitHub before the connector knew whether its own close arrived stays open, and its row comes out of the bin. So does one that was already reopened once before the bin, if anything on it changed since the close was sent, because GitHub doesn't say when an issue was reopened. A condition names an issue whose row was purged.
- **A comment that somebody changed on GitHub** while it was in the bin with its issue shows the change once you restore the issue, or within a day where the connector only reads GitHub.
- **A comment you put in the bin** is deleted on GitHub if the App wrote it, and posted again when you restore it, with the text that it last had on GitHub. If Marfa doesn't have that text, because your mapping leaves it out or somebody edited the comment just before the bin, and the text is too long to keep, the comment stays on GitHub, with a condition. A comment that somebody else wrote stays on GitHub.
- **A discussion comment that somebody replied to** isn't removed when it's deleted. GitHub keeps an empty comment in its place, which holds the replies and can't be edited.
  - **When you restore it,** the connector posts your text as a new comment. On GitHub, the replies stay under the empty one. In Marfa, they stay on your comment, and so do new replies to either.
  - **When it's deleted on GitHub,** by its author for example, Marfa archives the comment, as it does one without replies. The replies stay. A comment that the App wrote is posted again when you put it, or its discussion, in the bin and restore it.
  - **What Marfa never had.** A comment that was already empty when the connector first read it doesn't come in, and its replies are on the discussion itself. If you clear the connector's saved state, new replies to an empty comment go there too.
- **A discussion or pull request you put in the bin** stays as it is on GitHub.
- **Large batches.** The connector counts what the trashes and purges of one run would close and delete in each repository. Where that is more than 20 issues and more than a quarter of the open ones, more than 20 comments and more than a quarter of those there, the same for the two together, or more than 100, it sends nothing and stops. The condition `deletes-held` gives the value to store in `github_confirm_deletes`, which lets that one batch through. A batch that grows or shrinks needs a new value, and so does what is left of a held batch, however little.
  - **What counts.** The connector asks GitHub for each item at that moment, and counts it in the repository that GitHub shows it in, whatever your mapping keeps. An issue that is already closed, a discussion, a comment that the App didn't write and an item in a repository that `github_repositories` leaves out don't count.
  - **When GitHub can't count some of them,** such as during an outage, those wait for a run that can, a condition says why, and everything else goes on. The value in `github_confirm_deletes` isn't used up meanwhile.

## When a repository is taken out of the App

The items of a repository that you take out of the App are archived, and come back once you add it again. A change that you make to such an item meanwhile waits: an edit, a trash or a restore of an issue or a comment, an edit or a restore of a discussion, a new issue or discussion in the repository, and a new comment on what is in it. The condition `unreachable-in:<repository node ID>` names the repository and says how many changes wait.

- **Once the repository is back,** the next runs send what waited. If GitHub changed the same field meanwhile, the later change wins, [as for any other edit](#a-change-made-in-both-places). A trash waits one more run, which counts it for [a large batch](#what-a-new-row-the-bin-and-a-restore-do-on-github).
- **If the repository never comes back,** the change waits for good and the condition stands. Marfa keeps the item as you left it. To end the wait of an edit, set the field back to what it was. To end the wait of a trash, a restore or a new item, delete the item for good in Marfa. Nothing is then sent to GitHub. The exception is a restored comment that [GitHub may have posted without an answer](#a-comment-that-github-may-have-posted): deleting it for good waits too, until the repository is back.
- **What doesn't wait.** The connector doesn't close or delete anything on GitHub for an item that you delete for good meanwhile, whether or not its trash waited, except a restored comment that [GitHub may have posted without an answer](#a-comment-that-github-may-have-posted). It also doesn't send a change to an item whose mapping [leaves out the connection to its repository](#map-a-kind-onto-another-type), or a new comment on such an item, because only that connection says which repository the item is in. The condition `target-gone:<id>` names each one.

An issue, a discussion or a comment that was deleted on GitHub, in a repository that the App still reads, doesn't wait either. The change isn't sent, and `target-gone:<id>` names it.

## A comment that GitHub may have posted

When GitHub gives no answer to a new or restored comment, the comment may be there all the same. The connector ends each comment that it posts with a mark that GitHub's pages don't show, and looks for that mark on the issue or discussion before it posts the comment again.

- **While it can't look,** such as while the App is uninstalled, the comment waits, and a condition names it. At most the repository of the issue or discussion isn't read meanwhile, and `unsettled:<repository node ID>` says so. Every other repository is read as usual.
- **If you put a restored comment in the bin, or delete it for good, before a run finds it,** the connector looks for the mark and deletes the comment from GitHub. Where it can't look, the delete waits.
  - **If somebody changed the comment on GitHub since,** the bin still deletes it, and a restore posts the changed text. If you deleted it for good, the comment stays on GitHub, because Marfa would keep nothing of the change. The condition `declined:<id>` says so, and the comment comes into Marfa as an item of its own within a day.
  - **While the connector can't settle it,** because comments are read-only or off, or because the comment went to the bin with its issue or discussion, the comment isn't in Marfa as an item of its own. The condition `outbound-pending:<id>` names it and says why.
- **If you do so with a new comment,** the one on GitHub comes into Marfa as an item of its own. The condition `unanswered-create-trashed:<id>` says so. To delete it from GitHub, put that item in the bin.
- **While GitHub hasn't answered for many changes,** the connector posts no more restored comments. The condition `unreachable:<id>` names each one that waits.

## Add it

1. Install the plugin: `marfa plugins install github`.
2. Assign it to a connector host: `marfa plugins assign github --host <host>`. The host mints the connector's key.
3. Create a fine-grained personal access token with read access to Issues, Discussions, Pull requests, Commit statuses, Contents and Starring, then store it: `marfa plugins secret github github_personal_token`. This is the only setting a read-only connector needs. To carry changes back, use a GitHub App instead: set `github_app_id`, and the secrets `github_private_key` and `github_webhook_secret`. Nothing you did in Marfa before you turn on sending, by setting the App or by clearing `github_read_only`, is sent to GitHub. Set the private key from its file, which spans several lines: `marfa plugins secret github github_private_key < key.pem`. Marfa drops the one line ending the file ends with, and refuses a key padded with anything more.
4. Optionally narrow what it reads: `marfa plugins settings github --set github_repositories="owner/repo owner/*"`.
5. Optionally map the kinds to your own types and tiers: `marfa plugins mapping show github`, then `marfa plugins mapping set github <file>`.

## Read releases

The `release` kind brings each published release of a repository as one item, with its title (the release name, or the tag when it has none), tag, repository, Markdown notes, link, pre-release flag, author and publish time. It is read only and ships off. Drafts are never read. A release that GitHub deletes or turns back into a draft is archived once GitHub answers a request for that release with not found, or shows it as a draft; any other answer leaves it as it is. A run asks about at most 25 such releases, and the next run asks about the rest. A release's item follows its repository: it is marked private when the repository turns private, and archived when the repository is taken out of the App's installation or the personal token no longer lists it.

Releases are news, so the connector writes only releases published from when it first reads a repository, never a backlog. The first read of a repository sets its cutoff to GitHub's time at that read, taken from the `Date` header of its first listing, and writes no release published before it (this machine's clock stands in only for an answer with none). Every later read writes any release published at or after that cutoff, judged by its publish time, so a draft published later counts however long ago it was created. A release published in the same second as the cutoff that the first page of that read listed is never written; one that only a later page showed is written on the next read. An owner already running v0.0.27 keeps the cutoff it holds (90 days back), so nothing it holds is written again or dropped. The cutoff stays when the kind is turned off and on again, so a release published meanwhile is written once the kind is on, and a repository newly included in `github_repositories` or newly installed for the App gets its own cutoff at its first read. A release written is read on every later read, however old it becomes. A release published before the cutoff is never written, unless Marfa already has its item: when the connector has lost its saved state, the first read takes back each release that has an item, so the item keeps following its repository.

A run reads at most 20 pages, or 2,000 releases, of a repository's release listing. A repository with more releases gets the condition `releases-incomplete:<repository node ID>`, and none of its releases is archived while its listing is incomplete.

With only `release` on, the connector asks GitHub for releases and nothing else. A GitHub App needs read access to Contents, and the `release` webhook event makes a new release arrive within moments.

Setup subscribes the App that it creates to the `release` event. An App that you made another way, or that isn't subscribed yet, gets new releases on the connector's schedule. To add the event, change the App on GitHub:

1. Open the settings of the account or organization that owns the App, then **Developer settings** > **GitHub Apps**, and click **Edit** beside the App.
2. Check that **Active** is selected under **Webhook**, and open **Permissions & events**.
3. Under **Repository permissions**, set **Contents** to **Read-only** if it has no access. Each account that the App is installed on then approves the new permission.
4. Under **Subscribe to events**, select **Release**, and click **Save changes**.

The App may subscribe to more events than the kinds you have on read. A delivery that only kinds that are off read, such as `check_run` or `status` while only `release` is on, is declined when it arrives: the instance checks its signature, answers `202` and stores and counts nothing. A delivery whose event no kind reads, such as `workflow_run`, `push` or `deployment_status`, is declined the same way, whatever kinds are on. A delivery of an event the connector does not name, such as `ping`, is stored and then marked processed without starting a run, so no run is recorded in Marfa for it. `installation`, `installation_repositories` and `repository` deliveries still start a run while any kind is on, since they change what the connector reads.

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

## Map a kind onto another type

You can map any kind onto a type of your own, such as issues onto `common.ticket.task`. The connections that only GitHub's own types take, such as `github.in-repository` and `github.sub-issue-of`, are then not written, and a condition names each one. Edits still go back to GitHub, and what GitHub deletes is still archived, because the connector finds an item's repository in other ways:

- **Issues:** from the `url` field, or from `repository` and `number` together, so map one or the other. Without them, an issue stays in Marfa when GitHub deletes it, and the condition `unplaced` says so. An issue that was transferred then comes in as a new item, and the old one and its comments stay.
- **Discussions and pull requests:** from `url` or `repository`.
- **Comments:** from the issue or discussion they are on, or from the same fields.
- **Repository files and directories:** always known.

The connector also finds repositories this way when you turn the `repository` kind off.

An item whose repository isn't known stays in Marfa when its repository is taken out of the installation. The condition `unplaced` and the connector's log say so.

Before the connector archives an item with its repository, or changes its `private` field, it asks GitHub where the item is if only a name places it, because another repository can take a name that a renamed one gave up. An item that GitHub shows in another repository is left alone. One that GitHub no longer shows at all counts as in the repository that it names. While an installation that Marfa holds items from is suspended or can't be read, such an item stays, because it may be in that installation. An item that Marfa still connects to the repository counts as in it when GitHub can't say where it is, so a rename doesn't keep its rows after the repository is taken out.

Some cases need more than that:

- A closed issue that the connector no longer lists is checked for deletion only where the mapping keeps `github_updated_at` or `completed_at`.
- After a repository is renamed, an item that GitHub no longer lists keeps the old name, so it isn't checked for deletion or marked private until it changes on GitHub.
- A new issue or discussion made in Marfa can't be connected to its repository. Name the repository in the `repository` field where the item's type has it, or make the item on GitHub.
- **Issues that Marfa already holds don't move** when you map issues onto a type that their connections don't take. Marfa refuses to change the type of an item that holds such a connection. These issues stay on `github.issue` and keep syncing there, and new issues come in on your type.

## Read more

- Marfa's docs: [GitHub](https://docs.marfa.so/catalog/connectors/github), and [Give a connector its settings and secrets](https://docs.marfa.so/use/connector-settings).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
