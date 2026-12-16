**Use for:** a Readwise source, such as a book, an article, a tweet or a podcast, one row for each document of one Readwise account. Edits to the title, author, category (`books`, `articles`, `tweets`, `podcasts`) and tags go back to Readwise. For a document from Reader, edits go back only with Reader on, and also cover its summary, notes, location, language, date, image and reading progress.

**Making one:** set `account` to the connector's account name and connect a highlight to it, since Readwise has no source without one. With Reader on, `reader_create` and a `url` save a document to Reader instead.

**Body:** the source's notes and summary are `notes` and `description`. A blank title falls back to its readable title, then to `Readwise source` and its id.

**Edges:** each highlight is connected to its source by `excerpt-of`.
