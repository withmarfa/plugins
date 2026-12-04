**Use for:** a Raindrop.io collection, the folders bookmarks are saved in. Unsorted and Trash are not collections: a bookmark in Unsorted has no collection, and one in Trash is archived.

**Fields:** `title` is the collection's name; one Raindrop holds as empty is written "Untitled collection", with the empty value in `original_values.title`. `position` is its place among its siblings, and `group` the sidebar group of a top-level collection. `public`, `shared` and `access_level` say who else can see it; `access_level` 4 is the owner's.

**Edges:** `child-of` runs to the collection it is nested in. A top-level collection has none, as has one whose parent Raindrop no longer lists, which the run reports. A collection Raindrop deleted is archived, with those nested in it.
