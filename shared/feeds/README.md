# @withmarfa/feeds

How a connector fetches and reads a feed: RSS, Atom, RSS 1.0 and JSON Feed. This package is private to the workspace and is never published.

This page is reference. The RSS connector builds its `rss.entry` rows on it; what a connector does with a feed is in that connector's README.

## Fetching

`getFeed` makes a guarded GET and returns the status, headers, final address and the whole body. Every hop of a redirect, the first included, is checked against the private hosts the owner set: an address on this machine or a private network is refused unless its host is listed there, however it is written and whoever gave it, whether the owner, a feed or a lookup. A listed host is allowed only for a feed at it and redirects that stay on it. A listed address's credentials go to its own origin alone, but the headers a caller gives go to every hop, so none of them may carry a credential. A permanent move at the first hop is reported as `moved`. The body is held to `maxBytes` on the wire and again once decompressed (gzip, deflate or Brotli), and the whole request to 60 seconds.

`fetchFeed` adds conditional requests: it sends the validators it was given and returns the ones the server answers with, none longer than 1,024 characters.

`streamFrom` is the same guard for a large download, such as an address a feed names. It returns the body as a stream that fails with the kit's `BodyTooLarge` past `maxBytes`, and refuses at once a body whose declared length is past it. `firstByteMs` limits the wait for the final response's headers, redirects included, and not the body. The request asks for no compression and the body is not decompressed unless `decode` is set. Only a `200` answer has a body, so a `206` to a `Range` request has none.

The limits, the number of redirects `streamFrom` follows (`maxRedirects`, 5 by default) and the `User-Agent` are parameters. The defaults are the RSS connector's.

## Reading

`parseFeedDocument` refuses a document before parsing it when it holds more entries, elements or attributes than `maxEntries`, `maxElements` and `maxAttributes` allow, then parses it as JSON Feed when it starts with a brace and otherwise with feedsmith. `decodeFeed` reads the bytes in the charset the byte order mark, the `Content-Type` or the XML declaration names, in that order.

The other exports resolve links against the document's and each entry's base (a link relative to the fetch address is dropped, because that address may carry a token), read text and pictures out of markup, convert markup to Markdown within a time budget for the feed, and make a feed's key (`feedKey`).
