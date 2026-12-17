**Use for:** a book on the owner's shelves in Readwise Books, with their rating, review and reading sessions. Needs `readwise_books` on; edits then go back to Readwise.

**Change:** `shelf` to move it, `readwise_rating` for 0.25 to 5 (`rating` is whole stars), the reading dates, or the manual totals. `review` can be public on Readwise: write it only when the owner asks for a review. `notes` is private: an edit stays in Marfa, and `readwise_note` then holds Readwise's. Everything else is overwritten by Readwise.

**Making one:** set `isbn`, `asin`, or `title` and `author`. Leave `account` out: the connector fills it in. The bin moves it to Readwise's deleted shelf, and a restore puts it back.

**Edges:** `in-collection` runs to each `readwise.list` it is on. `readwise.highlights-in` runs to the source that holds its highlights; the connector finds it, and one you remove stays removed.
