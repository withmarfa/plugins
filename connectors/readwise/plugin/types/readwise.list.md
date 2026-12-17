**Use for:** one of the owner's lists in Readwise Books, such as books to take on a trip. Needs `readwise_books` on; edits then go back to Readwise.

**Change:** `title` (up to 60 characters) and `description` (up to 300).

**Making one:** set `title`. Leave `account` out: the connector fills it in. Readwise deletes a list for good, so one put in the bin is deleted there, and a restore makes a new one with the same books. The books themselves are never deleted with it.

**Edges:** each book on the list runs to it by `in-collection`; connect a `readwise.book` to add it, and remove the connection to take it off.
