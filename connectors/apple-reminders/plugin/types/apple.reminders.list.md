**Use for:** a list in Apple Reminders on the owner's Mac. Its reminders join it with `in-collection`. Groups of lists and smart lists are not items: a list's group is its `group` field.

**Fields:** `title` is the list's name, and renaming it in Marfa renames it in Reminders. `sections` names its sections in order. `shared` and `editable` say whether Marfa may change it: a shared list is never written.

**Deleting:** moving a list to the bin deletes it in Reminders only while it holds no reminders, since Reminders deletes a list's reminders with it. Otherwise the list stays in Reminders and a condition says why.
