# Readwise

Brings the sources and complete highlights of one Readwise account into Marfa, with their annotations, tags and favorites, and carries the changes you make to them in Marfa back to Readwise. With Readwise Reader turned on, it also brings Reader's documents and their content, and carries changes to those back too.

**The connector changes and deletes highlights in your Readwise account.** A highlight you put in the bin in Marfa is deleted in Readwise. The first run that can send changes sends none of those made before it, and a highlight already in the bin by then is never deleted in Readwise. To bring everything in and send nothing, turn on `readwise_reader_inbound_only` before you add the connector to a host.

## What it brings

| Kind        | Type                 | Carries changes back | Ships                 |
| ----------- | -------------------- | -------------------- | --------------------- |
| `source`    | `readwise.source`    | Yes                  | On                    |
| `highlight` | `readwise.highlight` | Yes                  | On                    |
| `file`      | `readwise.file`      | No                   | On                    |
| `picture`   | `readwise.picture`   | No                   | Off, until you enable |

## What it carries back

Readwise has two parts with their own APIs: Readwise Highlights, which holds every highlight, and Readwise Reader, which holds documents and passes the highlights made in them on to Readwise Highlights. The connector sends each change to the part the highlight came from, with Reader on or off, since Reader puts its own note and text back over a change made only in Readwise Highlights.

| In Marfa                                          | A highlight from Reader                                                       | Any other highlight                                           |
| ------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------- |
| You edit the note, or add or remove a tag         | Changed in Reader                                                             | Changed in Readwise Highlights                                |
| You change the color                              | Changed in Readwise Highlights, once Reader has passed the highlight on to it | Changed in Readwise Highlights                                |
| You edit the text                                 | Stays in Marfa, and the connector never puts Reader's text back over it       | Changed in Readwise Highlights                                |
| You put it in the bin                             | Deleted in Reader, which deletes it in Readwise Highlights                    | Deleted in Readwise Highlights                                |
| You restore it from the bin                       | Highlighted again in Reader, from the original passage                        | Made again in Readwise Highlights, in a source of Marfa's own |
| You archive it                                    | Nothing is sent                                                               | Nothing is sent                                               |
| You make a highlight and connect it to its source | Highlighted in the Reader document, if Reader finds the text there            | Made in Readwise Highlights, in a source of Marfa's own       |

### A highlight you make in Marfa

To make a highlight, add a `readwise.highlight` with its `text`, and connect it to its source by `excerpt-of`. Leave `account` empty, and the connector fills in its own. A highlight or a source that names another account stays in Marfa, with a condition that says so.

- **A source of Marfa's own.** Readwise picks the source of a new highlight by its title, author and address, and rewrites the details of the source it picks. So the connector never adds to a source it did not make: in Readwise, the highlight goes to a separate source with the same title and author, marked as `marfa`. In Marfa, the highlight stays under the source you chose, and the separate source does not appear.
- **A source you make in Marfa.** Readwise has no source without a highlight, so a source you make goes to Readwise with its first highlight. Its tags, and any edits you make before then, follow. Its description, notes, language, date, image and address stay in Marfa. Readwise keeps one source for two with the same title and author, so edits to the second stay in Marfa, with a condition that says so.
- **One copy of a text in each source.** Readwise keeps one highlight of the same text in each source. If it already has one that another row holds, or one with a different note, the connector doesn't change it: your highlight stays in Marfa, with a condition that says why.
- **An answer that was lost.** If the connection fails before Readwise answers, the connector finds what the first try made and continues from there, so nothing is made twice. If you put the highlight in the bin before then, the connector deletes what the first try made. If that might be a highlight you made yourself in Reader, the connector deletes nothing and a condition says so.

### A highlight its source sends again

An app can delete its highlights in Readwise and send them again, with new IDs, its own original words, and none of your notes or tags. The connector recognizes such a highlight by its address, or by its words, place and time. It can do this however often the app sends it, and also where Marfa already holds two of it from an earlier time. The setting `readwise_returned_highlights` ("When a source sends a highlight again") says what happens:

| In Marfa, the highlight is | Keep mine (default)                                                  | Take the source's copy                                                            |
| -------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Active                     | It stays as it is, with your text, note, color, tags and connections | It's archived as it is, with your words, and the copy comes in as a new highlight |
| Archived                   | It stays as it is, with your text, note, color, tags and connections | It stays as it is, and the copy comes in as a new highlight                       |
| In the bin                 | It stays there, and the copy does not come in                        | It stays there, and the copy comes in as a new highlight                          |
| Deleted for good           | The copy does not come in                                            | The copy comes in as a new highlight                                              |

Neither choice writes over anything of yours. If you change the setting later, nothing that's already in Marfa changes: the new choice applies to what comes back from then on.

- **Later changes reach the new copy.** With "Keep mine", what you edit, put in the bin or restore in Marfa goes to the copy that is in Readwise now. Readwise itself keeps the app's words until you next edit that text, note or color.
- **The same highlight with its old words.** If Readwise gives a highlight back a text, note or color that you replaced in Marfa, "Keep mine" keeps yours. With "Take the source's copy", the later change wins, as for any other edit. Any other change in Readwise is a new edit, and comes into Marfa as usual.
- **What you see.** With "Keep mine", for a week, the condition `readwise:returned` says how many highlights came back. While a highlight like one you deleted isn't brought in because the first one is still in Readwise, the condition `readwise:returned-waiting` says so. Delete the first one in Readwise to settle it.
- **Another highlight on the same page.** A passage you mark later on a web page is new where its words and its place both differ from those of an earlier one, even after you delete the earlier one in Readwise.
- **A highlight you mark again.** A passage you mark after you deleted an earlier highlight of it is new, and comes in. For one deleted for good, the time that counts is when it left the bin.

"Keep mine" depends on recognizing the copy. In these cases, it can't keep a highlight as it was. Your words aren't lost: a highlight that the connector archives keeps them.

- **The copy has too little in common with the original.** It has a different address. Or it has no address of its own, and both its words and its time are new, or you changed the words in Readwise and it comes under another source. It then comes in as a new highlight, and the original is archived. One you deleted in Marfa comes back as a new highlight in the same cases.
- **The app leaves the original in Readwise.** The copy waits up to two days for the app to delete the original, and then comes in beside it. If the app deletes the original later, the original is archived.
- **Marfa holds two active highlights of the same passage, and one copy comes.** One of the two takes the copy and stays active. The other is archived.
- **You marked the highlight since the last full read of Readwise, and no older highlight returns with it.** The copy comes in as a new highlight, and the original is archived.

### Sources and documents

- **A source outside Reader.** The title, author, category and tags go back to Readwise. Clear the title or author to bring back the one the source came with. The category takes `books`, `articles`, `tweets` or `podcasts`. Readwise has no way to delete a source, so one you put in the bin stays there.
- **A Reader document.** With Reader on, edits to its title, author, summary (`description`), notes, tags, location, category, language, publication date, image and reading progress go back to Reader. With Reader off, nothing about a document is sent: a change you make stays in Marfa, and isn't sent when you turn Reader on later. A document you put in the bin stays in Reader. It's deleted there only when you delete it for good in Marfa and `readwise_reader_propagate_purge` is on.
- **Turning Reader on or off.** The next run leaves your sources and documents as they are in Marfa, and sends none of the changes made to them since the run before. Highlights aren't affected.
- **Reading progress.** `reader_reading_progress` is the fraction of the document read, from 0 to 1. `progress` follows it as `started` or, from 0.95, `finished`. Setting `progress` to `finished` marks the document as read to the end in Reader, and `planned` as not started. Other values, such as `abandoned`, stay in Marfa until you read on. Reader doesn't take reading progress for a PDF.

### Limits and safeguards

- **Deletes in large batches.** If the deletes of one run come to more than 20 and more than a quarter of the library, or to more than 100, the connector sends none of them. The condition `deletes-held` gives the value to store in `readwise_confirm_deletes` to let that batch through.
- **Highlights Readwise deletes.** A highlight or source deleted in Readwise is archived in Marfa, once the connector has finished the read that found it deleted and no new copy of it has come. If that comes to every active one, to more than 20 and more than a quarter of them, or to more than 100, nothing is archived. The condition `archives-held` gives the value to store in `readwise_confirm_archives` to let that batch through. A document in Reader's own archive isn't deleted: it's archived in Marfa at once, however many there are, and comes back when you move it out of the archive in Reader.
- **Very large returns.** The connector keeps note of up to 3,000 returned highlights that have no active row, and of up to 3,000 deletions at a time. Past that, it works the rest out again from Readwise on each full read, which takes more requests and brings back nothing you deleted.
- **Lengths.** Readwise takes a text or note of up to 8,191 characters and a tag of up to 127. The connector refuses a longer one, or an empty text, rather than cutting it. The change stays in Marfa, with a condition that says so.
- **Colors.** Readwise adds a tag with the name of the color to a highlight whose color is set to anything but yellow, and that tag then comes into Marfa.
- **Send nothing.** With `readwise_reader_inbound_only` on, nothing goes to Readwise Highlights or to Reader. A change you make in Marfa stays there.

## Add it

1. Install the plugin: `marfa plugins install readwise`.
2. Assign it to a connector host: `marfa plugins assign readwise --host <host>`. The host mints the connector's key.
3. Set the account label, a stable name of your choice such as `primary`: `marfa plugins settings readwise --set readwise_account=primary`.
4. Store your Readwise access token: `marfa plugins secret readwise readwise_access_token`.
5. To bring Reader documents too, turn Reader on: `marfa plugins settings readwise --set readwise_reader=true`. Default: `false`, which brings highlights and their sources only. Nothing you did in Marfa before you turn on sending, by turning Reader on for its documents or by clearing `readwise_reader_inbound_only`, is sent.
6. Optionally map the kinds to your own types and tiers: `marfa plugins mapping show readwise`, then `marfa plugins mapping set readwise <file>`.
7. Optionally save the pictures that Reader documents draw from other websites: the `picture` kind ships off, so turn it on as [Pictures](#pictures) says.

## Tags and favorites

The tags of a source and of a highlight arrive as Marfa tags, and a favorite highlight arrives with the Marfa tag `favorite`. They are no longer properties of the item. The first run after an upgrade clears the old `tags` and `is_favorite` properties of every row it writes, whatever you choose for `tags` and `favorite` in the mapping. With the default, `tags: marfa`, and the favorite on, it writes the same tags as Marfa tags and the favorite as the `favorite` tag, so nothing is lost. If you map `tags` to `none`, or turn the favorite off, the old values are cleared and kept nowhere in Marfa: they stay in Readwise only. If you map `tags` to a field, the tags go to that field and the old `tags` property is still cleared.

Marfa follows Readwise tag by tag. A tag added in Readwise is added in Marfa, a tag removed in Readwise is removed in Marfa, and a tag you added in Marfa stays.

A tag you add or remove in Marfa goes back to Readwise, except for a Reader document while Reader is off. The connector changes only that tag and leaves the others. Readwise has no way to set a favorite, so a `favorite` tag you add or remove in Marfa stays in Marfa. Where the export gave the highlight's favorite, the connector also raises a condition that says so.

## Thumbnails

Each source's `thumbnail` is made from its `image_url`: the connector fetches the image and keeps a small copy. It is made again only when the image's address changes, including a change made in Marfa, and it is written only while the source still holds the image it was made from. A source whose image cannot be fetched or made has no thumbnail, and that is not an error. A refusal that comes again for the same address, such as an image that is not a picture the connector can decode, is remembered, so the address is not fetched again until it changes. A failure that may pass, such as a timeout or a busy host, is tried again after 30 minutes, so a few sources that keep failing do not hold back the rest. A run makes at most 50 thumbnails, so an account read for the first time fills in over a few runs. Only public hosts are fetched.

## Pictures

The `picture` kind saves a picture that a Reader document draws from another website as a `readwise.picture` file, attached to the source. It ships off. While it is off the connector plans no picture, saves none and keeps no picture work.

To turn it on, read the mapping with `marfa plugins mapping show readwise`, then save a file that enables the kind at the version the mapping shows:

```yaml
version: 1
kinds:
  picture:
    enabled: true
```

```bash
marfa plugins mapping set readwise mapping.yaml
```

A kind you leave out of the file is stored as its default, so keep the choices you already made for the other kinds in the file. Turn the kind off again with `enabled: false`: the pictures already saved stay where they are.

Pictures saved by the earlier release stay as `readwise.file` items and are still counted as kept, so none is fetched again. New pictures are saved as `readwise.picture` items.

Content that Readwise hosts itself, such as a document's HTML and the images and original it keeps in Readwise's own storage, is saved as `readwise.file` items. That kind ships on, and this setting does not change it. Only a picture a document draws from another website is the `picture` kind.

## Read more

- Marfa's docs: [Readwise](https://docs.marfa.so/catalog/connectors/readwise), and [Give a connector its settings and secrets](https://docs.marfa.so/use/connector-settings).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
