# Readwise

Brings the sources and complete highlights of one Readwise account into Marfa, with their annotations, tags and favorites, and carries the changes you make to them in Marfa back to Readwise. With Readwise Reader turned on, it also brings Reader's documents and their content, and carries changes to those back too. With Readwise Books turned on, it brings your books, lists and reading sessions, and carries your changes to the books and lists back.

**The connector changes and deletes highlights in your Readwise account.** A highlight you put in the bin by itself in Marfa is deleted in Readwise. One that goes to the bin with its source stays in Readwise. The first run that can send changes sends none of those made before it, and a highlight already in the bin by then is never deleted in Readwise. To bring everything in and send nothing, turn on `readwise_reader_inbound_only` before you add the connector to a host.

## What it brings

| Kind        | Type                 | Carries changes back | Ships                 |
| ----------- | -------------------- | -------------------- | --------------------- |
| `source`    | `readwise.source`    | Yes                  | On                    |
| `highlight` | `readwise.highlight` | Yes                  | On                    |
| `book`      | `readwise.book`      | Yes                  | On                    |
| `list`      | `readwise.list`      | Yes                  | On                    |
| `file`      | `readwise.file`      | No                   | On                    |
| `picture`   | `readwise.picture`   | No                   | Off, until you enable |

The `book` and `list` kinds stay empty until you turn on `readwise_books`. See [Readwise Books](#readwise-books).

## What it carries back

Highlights live in two parts of Readwise that have their own APIs: Readwise Highlights, which holds every highlight, and Readwise Reader, which holds documents and passes the highlights made in them on to Readwise Highlights. The connector sends each change to the part the highlight came from, with Reader on or off, since Reader puts its own note and text back over a change made only in Readwise Highlights.

| In Marfa                                          | A highlight from Reader                                                       | Any other highlight                                           |
| ------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------- |
| You edit the note, or add or remove a tag         | Changed in Reader                                                             | Changed in Readwise Highlights                                |
| You change the color                              | Changed in Readwise Highlights, once Reader has passed the highlight on to it | Changed in Readwise Highlights                                |
| You edit the text                                 | Stays in Marfa, and the connector never puts Reader's text back over it       | Changed in Readwise Highlights                                |
| You put it in the bin by itself                   | Deleted in Reader, which deletes it in Readwise Highlights                    | Deleted in Readwise Highlights                                |
| You restore it from the bin                       | Highlighted again in Reader, from the original passage                        | Made again in Readwise Highlights, in a source of Marfa's own |
| Its source goes to the bin, or comes back         | Nothing is sent                                                               | Nothing is sent                                               |
| You archive it                                    | Nothing is sent                                                               | Nothing is sent                                               |
| You make a highlight and connect it to its source | Highlighted in the Reader document, if Reader finds the text there            | Made in Readwise Highlights, in a source of Marfa's own       |

### A highlight you restore from the bin

Readwise has no bin, so a highlight you restore is made again, with a new ID. Just before it deletes a highlight, the connector reads it again. It keeps the text, note, color and tags that someone changed in Readwise or Reader since the last run, and what your mapping leaves out of Marfa: the text, note, color, tags, location, link and source. The restore uses the row, and what was kept, and the row shows the changes too. A field that you change or clear in Marfa after the bin goes to Readwise as you left it. If a field changed on both sides before the bin, the later change wins, as in any run, by the time that Readwise or Reader last changed the highlight, or Reader alone where the highlight has a new ID in Readwise.

- **What doesn't come back.** The favorite, which Readwise has no way to set, and the date the highlight was added. A highlight made again in Reader also has a new highlight date.
- **A highlight that stays in Readwise.** If your mapping leaves out details that are too long to keep, the connector doesn't delete the highlight, and a condition names those details. The same goes for a note or text that changed in Readwise just before the bin and is too long to keep, and for a Reader highlight whose text you edited in Marfa, if its original text isn't in Marfa and is too long to keep: Reader can mark the document again only by that text. The condition stands until you restore the highlight, which changes nothing in Readwise. If you delete the highlight for good in Marfa, or Marfa empties it from the bin, the connector deletes it in Readwise.
- **A highlight that went to the bin with its source.** The connector deletes nothing in Readwise for it, and it comes back when you restore the source. If you deleted it in Readwise or Reader meanwhile, by itself or with its source, it's archived in Marfa and isn't made again. If you restore the highlight by itself, it's made again.
- **A highlight already in the bin.** For a highlight that was deleted before the connector kept anything, the condition `restored-without` names the details that your mapping leaves out and that aren't known.

### A highlight you make in Marfa

To make a highlight, add a `readwise.highlight` with its `text`, and connect it to its source by `excerpt-of`. Leave `account` empty, and the connector fills in its own. A highlight or a source that names another account stays in Marfa, with a condition that says so.

- **A source of Marfa's own.** Readwise picks the source of a new highlight by its title, author and address, and rewrites the details of the source it picks. So the connector never adds to a source it did not make: in Readwise, the highlight goes to a separate source with the same title and author, marked as `marfa`. In Marfa, the highlight stays under the source you chose, and the separate source does not appear.
- **A source you make in Marfa.** Readwise has no source without a highlight, so a source you make goes to Readwise with its first highlight. Its tags, and any edits you make before then, follow. Its description, notes, language, date, image and address stay in Marfa. Readwise keeps one source for two with the same title and author, so edits to the second stay in Marfa, with a condition that says so.
- **One copy of a text in each source.** Readwise keeps one highlight of the same text in each source. If it already has one that another row holds, or one with a different note, the connector doesn't change it: your highlight stays in Marfa, with a condition that says why. If you then change its text to another passage, the connector makes that one. If you put yours in the bin, the one in Readwise stays. If no other row holds the one in Readwise, the connector links your highlight to it. Because you might have made it there, it stays in Readwise when you put yours in the bin or delete it for good, and the condition `declined:<id>` names it once.
- **An answer that was lost.** If the connection fails before Readwise answers, the connector finds what the first try made and continues from there, so nothing is made twice. If you put the highlight in the bin before then, the connector deletes nothing, because a highlight of the same text might be yours. If there is one that no other item has, the condition `highlight-left:<id>` says so. If it comes into Marfa as an item you don't want, put that in the bin to delete it. If you map your highlights from one type of your own onto another before the answer comes, nothing new comes in until you ask for the rewrite that the condition `mapping-former:highlight` names. The condition `readwise:create-unconfirmed` says so. If you deleted the highlight for good in the meantime, the rewrite can't settle it: the wait ends 30 days after it was sent, and if Readwise made it, it then comes in as a new highlight.

### A highlight its source sends again

An app can delete its highlights in Readwise and send them again, with new IDs, its own original words, and none of your notes or tags. The connector recognizes such a highlight by its address, or by its words, place and time. It can do this however often the app sends it, and also where Marfa already holds two of it from an earlier time. The setting `readwise_returned_highlights` ("When a source sends a highlight again") says what happens:

| In Marfa, the highlight is | Keep mine (default)                                                  | Take the source's copy                                                            |
| -------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Active                     | It stays as it is, with your text, note, color, tags and connections | It's archived as it is, with your words, and the copy comes in as a new highlight |
| Archived                   | It stays as it is, with your text, note, color, tags and connections | It stays as it is, and the copy comes in as a new highlight                       |
| In the bin                 | It stays there, and the copy does not come in                        | It stays there, and the copy comes in as a new highlight                          |
| Deleted for good           | The copy does not come in                                            | The copy comes in as a new highlight                                              |

A highlight from Reader keeps its ID in Reader when Readwise gives it a new one, so with either choice it stays the item you have, and one you deleted for good doesn't come back. Neither choice writes over your version of a highlight that an app sends again. If you change the setting later, nothing that's already in Marfa changes: the new choice applies to what comes back from then on.

- **Later changes reach the new copy.** With "Keep mine", what you edit, put in the bin or restore in Marfa goes to the copy that is in Readwise now. Readwise itself keeps the app's words until you next edit that text, note or color.
- **The same highlight with its old words.** If Readwise gives a highlight back a text, note or color that you replaced in Marfa, "Keep mine" keeps yours. With "Take the source's copy", the later change wins, as for any other edit. Any other change in Readwise is a new edit, and comes into Marfa as usual.
- **A highlight from Reader with a new ID in Readwise.** With either choice, what you changed in Reader comes into Marfa. If you changed the same field in Marfa and it isn't sent yet, the later change wins, by the time that Reader last changed the highlight. If Reader doesn't say, yours stays. If Readwise gives the highlight its new ID before it has your last note or tags from Reader, Marfa shows the older ones until Readwise catches up. With "Keep mine", Marfa doesn't go back to a note or color that you replaced there. That holds for an edit sent since the update that added this.
- **What an earlier version of the connector skipped.** With "Keep mine", an earlier version left out what you had changed in Reader before the highlight's new ID. That change stays out of Marfa until the highlight changes again in Reader or Readwise.
- **A note or tags that you cleared in Reader.** They're cleared in Marfa too, with one exception: with "Keep mine", if Reader is off, or turned on since the last run, and the highlight has a new ID without a note or without any tags, Marfa keeps yours.
- **A color that Readwise leaves out.** With "Keep mine", if a highlight from Reader has no color under its new ID, or the yellow that Readwise gives by itself, Marfa keeps the color you have and doesn't send it. With "Take the source's copy", if a highlight from Reader has no color under its new ID, nothing says whether someone cleared the color or Readwise left it out. With Reader off, or turned on since the last run, Marfa keeps the color you have and doesn't send it, so Readwise shows none until you change the color in Marfa. With Reader on, the color is cleared in Marfa too.
- **What you see.** With "Keep mine", for a week, the condition `readwise:returned` says how many highlights came back. It doesn't count a highlight from Reader with a new ID. While a highlight like one you deleted isn't brought in because the first one is still in Readwise, the condition `readwise:returned-waiting` says so. Delete the first one in Readwise to settle it.
- **Another highlight on the same page.** A passage you mark later on a web page is new where its words and its place both differ from those of an earlier one, even after you delete the earlier one in Readwise.
- **A highlight you mark again.** A passage you mark after you deleted an earlier highlight of it is new, and comes in. For one deleted for good, the time that counts is when it left the bin.

"Keep mine" depends on recognizing the copy. In these cases, it can't keep a highlight as it was. Your words aren't lost: a highlight that the connector archives keeps them.

- **The copy has too little in common with the original.** It has a different address. Or it has no address of its own, and both its words and its time are new, or you changed the words in Readwise and it comes under another source. It then comes in as a new highlight, and the original is archived. One you deleted in Marfa comes back as a new highlight in the same cases.
- **The app leaves the original in Readwise.** The copy waits up to two days for the app to delete the original, and then comes in beside it. If the app deletes the original later, the original is archived.
- **Marfa holds two active highlights of the same passage, and one copy comes.** One of the two takes the copy and stays active. The other is archived.
- **You mapped your highlights onto another type before the connector noted how each one looked.** "Keep mine" works on any type, from what the connector notes beside each item: the address, source, place and time. For an item from before it did, the note is made when Readwise next sends the highlight, in the full read that follows the update. If Readwise deleted the highlight before then, and says nothing more of it, a copy comes in as a new highlight. The condition `readwise:returned-unknown` says so first, and the original is archived from the next run on. A copy of one in the bin comes in too.
- **You moved your highlights from another type to a third one, or back to `readwise.highlight`.** Marfa closes the type they were on to the connector. A copy of one left in the bin there, or deleted for good while it was there, comes in as a new highlight. So does a copy of every other highlight there, until you ask for the rewrite that the condition `mapping-former:highlight` names. A highlight from Reader waits for that rewrite instead, and so does a new one that you marked before the last read of Readwise ended, such as one marked offline. The condition `mapping-former-new:highlight` names them.
- **You marked the highlight since the last full read of Readwise, and no older highlight returns with it.** The copy comes in as a new highlight, and the original is archived.

### Sources and documents

- **A source outside Reader.** The title, author, category and tags go back to Readwise. Clear the title or author to bring back the one the source came with. The category takes `books`, `articles`, `tweets` or `podcasts`. Readwise has no way to delete a source, so one you put in the bin stays there, with its highlights. They go to Marfa's bin with it, and leave Marfa with it if you delete it for good.
- **A Reader document.** With Reader on, edits to its title, author, summary (`description`), notes, tags, location, category, language, publication date, image and reading progress go back to Reader. With Reader off, nothing about a document is sent: a change you make stays in Marfa, and isn't sent when you turn Reader on later. A document you put in the bin stays in Reader, with its highlights, which go to Marfa's bin with it. It's deleted there only when you delete it for good in Marfa and `readwise_reader_propagate_purge` is on. A document that the connector never read, such as one that you linked to an item by hand, is never deleted. Nor is one that the connector found by its address when you made its item in Marfa, because you might have saved it yourself: the condition `declined:<id>` names it once.
- **Reader's feed.** What is in Reader's feed comes in only with `readwise_reader_include_feed` on. With it off, a document already in Marfa that you move to the feed goes on following Reader, and so do its highlights. Each is archived once you delete it there. What came in from the feed while the setting was on follows Reader too, but stays active when Reader deletes it. On a type without `reader_location`, the connector can't tell what came in from the feed, so it archives that too.
- **Turning Reader on or off.** The next run leaves your sources and documents as they are in Marfa, and sends none of the changes made to them since the run before. Highlights aren't affected.
- **Reading progress.** `reader_reading_progress` is the fraction of the document read, from 0 to 1. `progress` follows it as `started` or, from 0.95, `finished`. Setting `progress` to `finished` marks the document as read to the end in Reader, and `planned` as not started. Other values, such as `abandoned`, stay in Marfa until you read on. The same goes for sources on another type whose `progress` has the same words. Where its words differ, `progress` still follows Reader as you start and finish a document, but it isn't cleared when Reader goes back to the beginning, and a value you set isn't sent to Reader. On any other type, there is one more exception: a document whose title, author, summary, notes and tags come to more than about 7 KB together. Its `progress` is filled once, and after that it doesn't follow Reader, and a value you set stays in Marfa. Reader doesn't take reading progress for a PDF.

### Limits and safeguards

- **Deletes in large batches.** If the deletes of one run come to more than 20 and more than a quarter of the library, or to more than 100, the connector sends none of them. The condition `deletes-held` gives the value to store in `readwise_confirm_deletes` to let that batch through. To keep the items instead, restore them all in Marfa. If you restore only some, the rest still wait, however few, and the condition gives a new value for them.
- **Highlights Readwise deletes.** A highlight or source deleted in Readwise is archived in Marfa, once the connector has finished the read that found it deleted and no new copy of it has come. If that comes to every active one, to more than 20 and more than a quarter of them, or to more than 100, nothing is archived. The condition `archives-held` gives the value to store in `readwise_confirm_archives` to let that batch through. The batch stays held until you store the value or Readwise has all of it again. A document in Reader's own archive isn't deleted: it's archived in Marfa at once, however many there are, and comes back when you move it out of the archive in Reader.
- **Documents and highlights deleted in Reader.** The connector finds them on its daily read of everything, and asks Reader about each one before it archives any, at Reader's limit of 20 a minute. A large batch is held as above, until `readwise_confirm_archives` names it. While it's held, runs ask Reader only for what changed, and a daily read asks only about what it newly misses. A document that Reader has again leaves the batch, or comes back if it was already archived. That includes a document that's now in the feed, even when the connector leaves the feed out. The rest of the batch stays held, however few are left, and the condition gives a new value for it.
- **Very large returns.** The connector keeps note of up to 3,000 returned highlights that have no active row, and of up to 3,000 deletions at a time. Past that, it works the rest out again from Readwise on each full read, which takes more requests and brings back nothing you deleted.
- **What waits for the next run.** If a run can't settle a source or a Reader document, for example because Marfa holds two items for it, an edit to it is still on its way to Readwise or Readwise gives a source a Reader ID that isn't valid, the connector brings everything else and leaves that one for the next scheduled run. The condition `readwise:sources-waiting` or `readwise:reader-waiting` says how many wait and names the first three. A document that Reader lists under an ID that isn't valid can't be brought in or asked for: the connector leaves it out, with the notes under it, and the condition `readwise:reader-invalid-id` says at least how many there are. It clears once a daily read of everything finds none.
- **When a read stops early.** If Marfa refuses more rows than can wait at once, or refuses one for a reason other than its values, the connector stops that part of the read and keeps its place. The condition `readwise:progress-held` says why, and the next scheduled run goes on from there.
- **Large Reader libraries.** A run reads up to 1,500 documents and highlights of Reader's listing, so the first import of 50,000 highlights takes about 40 runs or more. You can go on using Reader meanwhile. Once a day the connector reads the whole listing again to find what Reader deleted, and asks Reader by ID for each row that the listing left out, up to 3,000 a day, before it archives it. In a library of more than about 30,000, it can miss a few of those on one day, at most one in 60 at 60,000, and finds them on the next.
- **When a run reads only part.** A run stops after 50 pages of the export or 15 pages of Reader's listing, at a rate limit, or when it can't save its place, and a later run goes on from there. Such a run sends no change to a source, highlight or document it didn't read. It asks Readwise by ID for the rows you changed in Marfa, at most 100 highlights and sources from the export and 20 rows from Reader, in turn. An edit that nothing in Readwise changed since is then sent in the same run. Where Readwise changed the same field of a highlight or document later, that change comes into Marfa, the condition `conflict-lost` says so, and your text stays in the item's versions. For the color of a highlight in Reader, later means by the time Reader gives for its own last change to the highlight. Where Readwise deleted the row or no longer returns it, the condition `readwise:missing:<link>` says so and the edit waits. A change made in Readwise between that request and the edit is still replaced.
- **A title changed in both places.** Between its daily reads of everything, the connector asks the export only for what changed, and Readwise documents that filter for highlights alone. So the connector asks for each source you edited by ID, at most 100 a run, before it sends the edit. The export gives a source no time of change, so your title replaces one changed in Readwise, and the condition `conflict-kept` says so.
- **Lengths.** Readwise takes a text or note of up to 8,191 characters and a tag of up to 127. The connector refuses a longer one, or an empty text, rather than cutting it. The change stays in Marfa, with a condition that says so.
- **Colors.** Readwise adds a tag with the name of the color to a highlight whose color is set to anything but yellow, and that tag then comes into Marfa.
- **Send nothing.** With `readwise_reader_inbound_only` on, nothing goes to Readwise Highlights, Reader or Readwise Books. A change you make in Marfa stays there.

## Readwise Books

Readwise Books is the part of Readwise that keeps your shelves, ratings, reviews and reading sessions. Its API is marked experimental. If it doesn't answer, or answers in a way the connector can't read, the condition `readwise:books` says so, your books stay as they are, an edit to a book or list waits, and highlights and Reader documents still come in. The connector reads a library of more than one page at most once an hour. In between, it reads the books you changed in Marfa, up to 100 a run, before it sends the changes. If you turn the `book` kind off and leave `list` on, the connector reads nothing of Books until you edit a list. It then reads the lists before it sends the edit, and if Readwise no longer has the list, the condition `readwise:books-list-missing:<link>` says so and the edit waits.

### Turn it on

Run `marfa plugins settings readwise --set readwise_books=true`. The default is `false`: the connector then asks Readwise Books for nothing, and leaves the books and lists already in Marfa as they are. Nothing that you did in Marfa while it was off is sent when you turn it on. A book or list that you made while it was off goes to Readwise when you next edit it.

### What comes in

- **Books.** Each book on a shelf, with its details, shelf, dates, rating, review, private note and progress. A book that you delete in Readwise is archived in Marfa, and comes back when you put it on a shelf again.
- **Reading sessions.** Each session is a row in the `reading_sessions` table of its book.
- **Lists.** Each list, with its books connected to it by `in-collection`. If you delete a list in Readwise, it's archived in Marfa and keeps its books.
- **The highlights of a book.** A book is connected to the source that holds its highlights by `readwise.highlights-in`. The connector makes the connection where the two have the same ASIN. For a book you uploaded, it also makes it where the title and author are the same and no other book or source has both. It never goes by the title alone. If you remove the connection, it isn't made again.

### What goes back

| In Marfa                                                  | In Readwise                                                                                                                              |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| You change the shelf, dates, rating or review             | Changed                                                                                                                                  |
| You change `manual_total_pages` or `manual_total_seconds` | Changed. Readwise can't clear them                                                                                                       |
| You edit the private note (`notes`)                       | Stays in Marfa. From then on, `readwise_note` holds Readwise's note where the two differ                                                 |
| You put a book in the bin, or delete it for good          | Moved to the deleted shelf                                                                                                               |
| You restore a book from the bin                           | Put back on the shelf it was last on, with its rating, dates and lists. If that isn't known, it goes to `want_to_read`, with a condition |
| You make a book                                           | Added, or connected to the one already there, which [can stay when you delete yours](#a-book-or-list-that-was-already-there)             |
| You make, rename or describe a list                       | The same                                                                                                                                 |
| You connect a book to a list, or remove it                | Put on the list, or taken off it                                                                                                         |
| You put a list in the bin, or delete it for good          | Deleted for good. Its books stay                                                                                                         |
| You restore a list from the bin                           | Made again as a new list, with its last name and description, and the books connected to it in Marfa                                     |
| You archive a book or a list                              | Nothing is sent                                                                                                                          |

To make a book, add a `readwise.book` with an `isbn`, an `asin`, or a `title` and an `author`. To make a list, add a `readwise.list` with a `title`. Leave `account` empty, and the connector fills in its own. If Readwise has several books like the one you make, the book stays in Marfa, with a condition that asks for the `isbn` or the `asin`.

Readwise looks a new book up and can take a few minutes to fill in its details. Until then, the book keeps the details you gave it in Marfa. After that, it has Readwise's, and keeps yours only where Readwise has none. If Readwise then matches another edition, the book takes that edition's details, and one that the edition lacks is cleared, even if you typed it. A detail that Readwise only removes stays in Marfa until then. The `isbn` becomes that of the edition Readwise matched, which might not be the one you gave.

If Readwise never answers whether it moved a book to the deleted shelf, the connector moves it again only if the book hasn't changed shelf since just before the move. If you put it back on a shelf or moved it to another by then, it stays, and its row comes out of the bin. A condition names a book whose row was purged.

**Some changes reach further than Readwise Books:**

- **Reader.** When a book you uploaded moves to Finished or Did Not Finish, Readwise archives its document in Reader.
- **Goodreads.** If **Cross-post deletes** is on in Readwise, a book that you put in the bin in Marfa is also removed from Goodreads, for good.
- **Your public page.** A review can be public on the book's page in Readwise. Keep private words in `notes`.

### A book or list that was already there

If the connector connects a book you make to one on a shelf in your library, that one might be yours, so it stays there when you put the item in the bin or delete it for good. Two kinds of book are deleted as usual: one that the connector took off the deleted shelf, and one that was added through Readwise's API while Readwise hadn't answered whether it made yours. The second can be from another app. A list of the same name that appeared while Readwise hadn't answered also stays. The condition `declined:<id>` names each book or list that stays once, and you can delete it in Readwise. If you put a new list in the bin before Readwise answers, nothing is deleted either, and `readwise:books-left:<id>` says so.

### Two pairs of fields

A shelf and a rating each have two fields in Marfa: an exact one that's the same as in Readwise, and a common one that other apps understand.

| `shelf`                       | `progress`  |
| ----------------------------- | ----------- |
| `unsorted`, `interested`      | Empty       |
| `want_to_read`                | `planned`   |
| `currently_reading`, `paused` | `started`   |
| `finished`                    | `finished`  |
| `did_not_finish`              | `abandoned` |

- **Shelf.** You can change either field. A change to `progress` moves the book only if its shelf doesn't already mean the same, so a paused book that you set to `started` stays paused.
- **Rating.** `readwise_rating` goes from 0.25 to 5 in steps of 0.25, and `rating` is the same in whole stars. A change to `rating` is sent only if it differs from the rating as shown, so a 4.5 that shows as 5 stays 4.5 when you set 5.
- **Both at once.** The exact field wins.

### Limits of Readwise Books

- **Refused fields.** If Readwise refuses one field of a change, the connector sends the rest, and a condition says which field and why. A book can't be finished before it was started. Readwise takes `interested` and `paused` only if you turned that shelf on in its app, and never takes `unsorted`.
- **Lengths.** A review takes up to 10,000 characters, a list's title 60, and its description 300.
- **Books that disappear.** Merging two books, or disconnecting Kindle, Audible or Goodreads, removes books from Readwise without a record. The connector archives a book or list only when it's still missing six hours or more after the first read without it, and an empty answer archives nothing. `readwise_confirm_archives` and `readwise_confirm_deletes` hold large batches as they do for highlights.
- **A book in the bin.** If you put a book in the bin while its changes weren't being sent, it stays on its shelf in Readwise. It comes back to Marfa only when you move it to another shelf there, whatever else changes. A book that you moved to another shelf in Readwise before you restored it stays on that shelf.
- **A list in the bin.** While a list is in Marfa's bin, a change in Readwise to which lists its books are on doesn't come in. It does once you restore the list or delete it for good. Everything else about those books still comes in.
- **Lists mapped onto a type that isn't a collection.** Marfa then doesn't keep which books are on a list. A list you restore is made again without its books, a book you restore goes back on its shelf and on none of its lists, and a condition says so each time.
- **Large libraries.** A library of more than 1,000 books is read at most once an hour. If the first read of several thousand books meets Marfa's own request limit, the run stops with an error and the next one goes on from there.
- **What isn't brought in.** The files you uploaded, your statistics and goals, and your public profile. Reading sessions aren't sent.

## Add it

1. Install the plugin: `marfa plugins install readwise`.
2. Assign it to a connector host: `marfa plugins assign readwise --host <host>`. The host mints the connector's key.
3. Set the account label, a stable name of your choice such as `primary`: `marfa plugins settings readwise --set readwise_account=primary`.
4. Store your Readwise access token: `marfa plugins secret readwise readwise_access_token`.
5. To bring Reader documents too, turn Reader on: `marfa plugins settings readwise --set readwise_reader=true`. Default: `false`, which brings highlights and their sources only. Nothing you did in Marfa before you turn on sending, by turning Reader on for its documents or by clearing `readwise_reader_inbound_only`, is sent.
6. To bring your books, lists and reading sessions too, turn on [Readwise Books](#turn-it-on).
7. Optionally map the kinds to your own types and tiers: `marfa plugins mapping show readwise`, then `marfa plugins mapping set readwise <file>`.
8. Optionally save the pictures that Reader documents draw from other websites: the `picture` kind ships off, so turn it on as [Pictures](#pictures) says.

## Tags and favorites

The tags of a source and of a highlight arrive as Marfa tags, and a favorite highlight arrives with the Marfa tag `favorite`. They are no longer properties of the item. The first run after an upgrade clears the old `tags` and `is_favorite` properties of every row it writes on the connector's own types, unless the mapping keeps the tags in the `tags` field. An item on a type of your own keeps what its fields of those names hold. With the default, `tags: marfa`, and the favorite on, it writes the same tags as Marfa tags and the favorite as the `favorite` tag, so nothing is lost. If you map `tags` to `none`, or turn the favorite off, the old values are cleared and kept nowhere in Marfa: they stay in Readwise only. If you map `tags` to a field, the tags go to that field. The old `tags` property is still cleared, unless it's the field you chose.

Marfa follows Readwise tag by tag. A tag added in Readwise is added in Marfa, a tag removed in Readwise is removed in Marfa, and a tag you added in Marfa stays.

A tag you add or remove in Marfa goes back to Readwise, except for a Reader document while Reader is off. The connector changes only that tag and leaves the others. Readwise has no way to set a favorite, so a `favorite` tag you add or remove in Marfa stays in Marfa. Where the export gave the highlight's favorite, the connector also raises a condition that says so.

## Thumbnails

Readwise sends the address of a stock picture as the cover of a source that has none: `article0` to `article4`, with a hash, such as `article2.74d541386bbf.png`, on its static host. The connector saves no `image_url` and makes no `thumbnail` for these, and keeps the address Readwise sent in `cover_image_url`. A real cover on the same host is kept. A source saved with a stock cover loses it when the whole read that follows the update reaches it, which on a large account takes more than one run.

The `thumbnail` of each source and book is made from its `image_url`: the connector fetches the image and keeps a small copy. It is made again only when the image's address changes, including a change made in Marfa, and it is written only while the source or book still holds the image it was made from. One whose image cannot be fetched or made has no thumbnail, and that is not an error. A refusal that comes again for the same address, such as an image that is not a picture the connector can decode, is remembered, so the address is not fetched again until it changes. A failure that may pass, such as a timeout or a busy host, is tried again after 30 minutes, so a few that keep failing do not hold back the rest. A run makes at most 50 thumbnails for sources and 50 for books, so an account read for the first time fills in over a few runs. Only public hosts are fetched.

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
