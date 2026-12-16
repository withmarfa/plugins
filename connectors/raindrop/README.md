# Raindrop.io

Reads the bookmarks, collections and highlights of one Raindrop.io account into Marfa through Raindrop's REST API, and carries the changes you make to them in Marfa back to Raindrop.

## What it brings

| Kind         | Type                  | What it is                                                   |
| ------------ | --------------------- | ------------------------------------------------------------ |
| `bookmark`   | `raindrop.bookmark`   | A saved bookmark, from every collection, Unsorted and Trash. |
| `collection` | `raindrop.collection` | A collection, nested as Raindrop nests it.                   |
| `highlight`  | `raindrop.highlight`  | A highlighted passage of a bookmark, with its note.          |
| `copy`       | `raindrop.copy`       | A permanent copy of a bookmark's page, attached to it.       |
| `file`       | `raindrop.file`       | A file uploaded to Raindrop, attached to its bookmark.       |

A bookmark in Raindrop's Trash is archived and marked `in_trash`, and comes back when it leaves Trash, one trashed in Marfa included. Each run asks Raindrop's `/user/stats` first and reads nothing more when its counts and last change time are the same as at the last read. Otherwise it lists all bookmarks, and then Trash, sorted by their last change (`sort=-lastUpdate`), 50 to a page, from the newest back to the first page that ends with a bookmark changed more than 10 minutes before the last read started, or before Raindrop's last change at that time if that is earlier. Raindrop's listing shows a new bookmark, an edit and a move to Trash at once, where its search can leave one out for minutes, so the connector does not use search. A change during the read moves bookmarks between pages and can leave one out, so when `/user/stats` moved during the read, the connector reads the same range again, writing only what is new or changed since it was listed, up to three times. If Raindrop changed during all three, the next run reads from the same point again. A bookmark whose `lastUpdate` is already older than that cutoff when it first appears, such as one an import gives an old date, is not read by the next run but by the daily read of every bookmark. Once a day it reads every bookmark, so a bookmark deleted for good is archived with its highlights, and so are the highlights of a bookmark in Trash once Trash is emptied. A daily read that stops partway resumes where it stopped.

The connector archives a bookmark only when Raindrop answers its own request for that bookmark with `404`. It asks about each bookmark Marfa holds that a daily read passed without listing, and that answer proves the bookmark gone whatever else the read found. A daily read during which Raindrop's counts and its last change time stayed the same, and whose count of what it listed matches Raindrop's, adds up: the connector asks about every bookmark it passed and marks the daily read finished. A daily read taken up after a stop is measured from the run that took it up. If Raindrop changes during the read, the connector reads everything again, up to three times, and asks about at most 100 of the bookmarks those reads passed in the run, since pages that moved during a read can leave out bookmarks Raindrop still holds. If no read adds up, it raises the condition `sweep-unsettled`, and the next run reads everything again. An answer that lacks what Raindrop promises, such as a bookmark or a list, fails the run and is tried again. It is never taken to mean that something is gone.

A bookmark's tags land as Marfa tags, and a bookmark marked as a favorite in Raindrop gets the Marfa tag `favorite`. A tag Marfa refuses, one longer than 128 characters, stays in the bookmark's `original_values` and raises one condition naming the bookmark. The bookmark's `thumbnail` is a small picture made from its cover. The connector makes it once and makes it again only when the cover's address changes, in Raindrop or in Marfa. A thumbnail is written only while the bookmark still holds the cover it was made from, so a cover changed in Marfa while its picture is made gets the new cover's picture on a later run, never the old one's. It makes up to 500 thumbnails a run, after the bookmarks are read, and each run starts after the bookmark where the last one stopped, so every bookmark gets its turn. A cover that cannot give a picture (an SVG or HEIC, a missing page, a host that does not answer) leaves the bookmark without a thumbnail and raises no condition. A cover whose host answered, such as with a 404, is asked for again after a week, and one whose host failed is asked for again after 30 minutes. The connector forgets a cover it was refused once a daily read no longer finds the bookmark, and keeps at most 1,024 refusals.

## What it carries back

A change you make in Marfa to a bookmark, collection or highlight reaches Raindrop on the next run. A row you make by hand in Marfa is made in Raindrop and linked to what Raindrop made. Uploaded files and copies come in only.

| In Marfa                                 | In Raindrop                                                                                                                                                                                               |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A bookmark made                          | Made in the collection it is in, or in Unsorted, with its tags and its favorite. If you omit the title, the connector asks Raindrop to fetch the page details.                                            |
| A title, description, note or cover edit | Sent as Raindrop's `title`, `excerpt`, `note` and `cover`. Text longer than Raindrop keeps (1,000 characters of title, 10,000 of excerpt or note) is refused, never cut.                                  |
| A reminder set or cleared                | Raindrop's `reminder` set or removed.                                                                                                                                                                     |
| A tag added or removed                   | Added to the tags Raindrop holds, or removed from them, keeping every other tag. The `favorite` tag sets Raindrop's favorite.                                                                             |
| A move to another collection             | The bookmark moves there. A Raindrop bookmark sits in one collection, so where you add a second, it moves to the one you added, the collection it was in is taken back in Marfa, and a condition says so. |
| A bookmark trashed                       | Moved to Raindrop's Trash. One already there is left alone. A trash never deletes a bookmark for good.                                                                                                    |
| A bookmark purged                        | Left in Raindrop's Trash, unless `raindrop_purge_deletes` is on: then moved to Trash and deleted from there for good.                                                                                     |
| A bookmark restored                      | Brought out of Trash into the collection it was in, or made again with its tags and favorite if Raindrop deleted it for good.                                                                             |
| A collection made, renamed or moved      | Made, renamed or moved under its new parent.                                                                                                                                                              |
| A collection trashed                     | Its bookmarks, and those of the collections nested in it, move to Unsorted first; then it is deleted with those nested in it. Nothing is deleted while a bookmark is left in it.                          |
| A collection restored                    | Made again under a new Raindrop id, under the parent it has in Marfa. The collections nested in it that went to Trash with it are made again under it. One Raindrop still holds is not made again.        |
| A highlight made on a bookmark           | Made on that bookmark with its text, note and color.                                                                                                                                                      |
| A highlight's note or color edited       | Sent with the highlight's id. The passage is Raindrop's and is never sent again.                                                                                                                          |
| A highlight trashed or restored          | Removed from its bookmark, or made again on the bookmark it has in Marfa, including one Raindrop made again. One Raindrop still holds is not made again.                                                  |

- **Colors.** Marfa's `color` holds six colors and `raindrop_color` all twelve of Raindrop's. Where both changed, `raindrop_color` wins.
- **Collections you do not own.** Marfa marks a collection you do not own read only, with the reason, and marks each bookmark and highlight in a collection you can only view the same way. A change to a collection shared with you, or to a bookmark in a collection you can only view, is declined with a condition and sends Raindrop nothing. A bookmark moved into or out of a collection you can only view is declined the same way. In the same run, the connector puts back in Marfa what the declined change carried, as last read from Raindrop: the fields you edited, and the bookmark's collection or the collection's parent, removing the connection you drew and drawing again the one you removed. A bookmark you make in Marfa in a collection you can only view is declined too, stays in that collection in Marfa, and is not made in Raindrop, in Unsorted or elsewhere, until you change it. A declined trash is not put back: the row stays in Marfa's bin, and Raindrop keeps it.
- **Tags.** Tags you only add go with Raindrop's "update many raindrops", which appends them, so a tag added in Raindrop meanwhile stays. A removal reads Raindrop's tags just before it writes them back without the removed ones, then reads them again to check; a tag added in Raindrop in that moment can be lost. A Raindrop tag literally named `favorite` or `conflicted-copy` is never removed, since Marfa keeps those names for itself.
- **A collection trashed.** The connector reads the collections nested in it from Raindrop at that moment, moves the bookmarks of each to Unsorted, and checks them all empty, listed or not, just before the delete. If one still holds a bookmark, it empties them again, and after three tries it leaves the collection for a later run with a condition. A bookmark moved into one in the moment between that check and the delete goes to Raindrop's Trash, from where nothing is lost.
- **A create whose answer was lost.** Raindrop takes no idempotency key, so just before it sends a create, the connector notes what Raindrop already holds that the create could be taken for: the bookmarks at its address, the collections of its title under its parent, or the highlights of its bookmark. Before a create is sent again, it looks for what the first try made, matched to the request as it was sent: a bookmark by its address and title, a collection by its title and parent, and a highlight by its text, note and color. Only a match that was not there before counts, so neither clock is compared. It links the row to one such match. With no match, it sends the create again. With more than one, or one another row already holds, it changes and links none of them and raises a condition that names them, until you remove the one you do not want in Raindrop. A trash made in Marfa before then moves what the create made to Raindrop's Trash, or empties and deletes the collection it made, by the same match.
- **A bookmark made with no title.** Such a create is matched by its address alone. If its `POST` never reached Raindrop and you save the same address in Raindrop before the next run, the connector takes your bookmark for what the create made and links the row to it, and a trash of that row in Marfa moves your bookmark to Raindrop's Trash, from where nothing is lost.
- **Large batches of deletes.** When the trashes and purges of one run would delete more than 20 items and more than a quarter of the library, or more than 20 bookmarks and more than a quarter of one collection, or more than 100 items whatever their share, the connector sends nothing and stops. It counts what Raindrop holds at that moment, so a bookmark already in Raindrop's Trash counts only for a purge that deletes it for good, and a collection counts with the collections nested in it, which Raindrop deletes with it. A bookmark Raindrop answers `403` for counts toward the library, since its collection cannot be read. The condition `deletes-held` counts the deletes by what each does in Raindrop (`trash`, a move to Trash; `purge`, a delete for good of a bookmark in Trash; `collection delete`; `highlight removal`) and gives the value to store in `raindrop_confirm_deletes` to let that one batch through. The value covers those operations only, so a value given for trashes never lets purges through.
- **Read only.** Turn on `raindrop_read_only` to stop writes to Raindrop. An inbound read can put a local edit back to the value Raindrop holds. When you turn it off again, nothing you did in Marfa before that is sent to Raindrop.
- **Another account.** Before it sends any change, a create included, the connector checks the token's account against the one it keeps. A token for another account, or a change to a row read from another account, stops the run with exit code `4` and changes nothing, as a read with that token does.
- **Refusals.** If Raindrop answers `403` to one bookmark, collection or highlight, that change is refused and the run sends the rest. Only a `401`, or a `403` to the account itself, stops the connector with exit code `4`.

## A change made in both places

When you change a bookmark in Marfa and Raindrop changes the same field before the next run, the later change wins. Where Raindrop's is later, the bookmark takes Raindrop's value and your change is kept as a conflicted copy: a row tagged `conflicted-copy` beside the bookmark, holding the bookmark as you left it, with a condition that names it. Copy what you need into the bookmark in Raindrop, then put the copy in the bin. The connector never makes a conflicted copy in Raindrop, even if you remove its tag.

## Copies and files

Raindrop keeps a permanent copy of a page for **Pro** accounts only, and an uploaded file for any account. Each is a row attached to its bookmark, with the bytes held in Marfa.

- **Copy.** Raindrop gives a short-lived, signed address for the copy. The connector fetches the bytes from that address and sends no token to it. It fetches a copy again only when Raindrop's `created` time or `size` for it changes, which the row keeps in `copied_at` and `raindrop_size`. If the address has expired, it asks for a new one once. A copy Raindrop no longer offers stays in Marfa.
- **File.** The connector fetches the bytes from Raindrop's API with the token, and from any storage address Raindrop redirects to without it. It fetches the file again only when its name or size changes, which the row keeps in `file_name` and `raindrop_size`. A tag edit or a rename of the bookmark does not fetch it again, though it moves the bookmark's `lastUpdate`.
- **Trash.** The copy or file of an archived bookmark is archived with it and comes back with it, without being fetched again.
- **Storage hosts.** The connector connects to a storage address, and to each address it redirects to, only over https and only where the host's name resolves to a public address.
- **Free accounts.** While the `copy` kind is on, the connector keeps no copies and raises one condition, `copies-need-pro`. Uploaded files are kept.
- **Large files.** A copy or file larger than `raindrop_file_max_bytes` is not kept, by the size Raindrop declares or by the bytes that arrive. Each raises one condition that names the bookmark.
- **Pace.** A copy or file that Marfa already holds as Raindrop describes it costs no request. A run fetches at most 40 copies and files and about 1 GiB, after the bookmarks are written. The rest wait in a saved queue for the next run, a copy and the file of one bookmark each on its own. The queue keeps up to 5,000 of each, and the next daily read finds any beyond that. One that fails (a cut-off transfer, a host that does not answer) is tried again after 30 minutes, doubling up to a day. One Raindrop has no bytes for is dropped, and a bookmark whose copy or file cannot be fetched never holds back another.

Turn the `copy` and `file` kinds off in the mapping and the connector asks Raindrop for none of their bytes. Turn one on later and the next run picks up its work.

## Add it

1. In Raindrop.io, open **Settings**, then **Integrations**, and under **For Developers** create an app. Open the app and copy its **test token**. The token reads and changes everything in your account, so keep it private.
2. Install the plugin: `marfa plugins install raindrop`.
3. Assign it to a connector host: `marfa plugins assign raindrop --host <host>`. The host mints the connector's key.
4. Store the token: `marfa plugins secret raindrop raindrop_token`.
5. Optionally map the kinds to your own types and tier: `marfa plugins mapping show raindrop`, then `marfa plugins mapping set raindrop <file>`.

The connector keeps the account it first read. A token for another Raindrop account stops it with exit code `4`, writing nothing, until you store the first account's token again.

## Settings

| Setting                        | Default                            | What it does                                                   |
| ------------------------------ | ---------------------------------- | -------------------------------------------------------------- |
| `raindrop_token`               | None                               | The app's test token. Required.                                |
| `raindrop_api_url`             | `https://api.raindrop.io/rest/v1/` | The API address. Change it only to point at a stand-in.        |
| `raindrop_requests_per_minute` | `60`                               | The maximum number of requests to the Raindrop API per minute. |
| `raindrop_file_max_bytes`      | `314572800`                        | The largest copy or uploaded file to keep, in bytes.           |
| `raindrop_confirm_archives`    | None                               | Confirms one large batch of archives, for one run.             |
| `raindrop_read_only`           | Off                                | Sends Raindrop nothing.                                        |
| `raindrop_purge_deletes`       | Off                                | Deletes for good in Raindrop a bookmark purged in Marfa.       |
| `raindrop_confirm_deletes`     | None                               | Confirms one large batch of deletes, for one run.              |

The connector keeps to `raindrop_requests_per_minute`, reads Raindrop's `x-ratelimit-remaining` and `x-ratelimit-reset` headers to spread what is left over the time to the reset, and waits as long as Raindrop says when it answers that the connector has asked too often.

A collection or highlight that Raindrop stops listing is archived in Marfa. When one run would archive every active collection (or every active highlight), more than 20 of them and more than a quarter of those that are active, or more than 100 of them, the connector holds the batch, archives nothing, and raises the condition `archives-held`, which gives the value to store in `raindrop_confirm_archives` to let that one batch through. A bookmark reported in Trash or confirmed missing can be archived independently of this hold.

## Read more

- Marfa's docs: [Give a connector its settings and secrets](https://docs.marfa.so/use/connector-settings).
- Raindrop's API: [developer.raindrop.io](https://developer.raindrop.io).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
