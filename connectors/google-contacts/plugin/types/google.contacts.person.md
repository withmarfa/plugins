**Use for:** a saved contact in Google Contacts. Someone meant to stay in Marfa only is a `core.entity.person`.

**Fields:** `name` is required. Changing it alone has Google work out the name's parts again. `organization`, `job_title` and `department` are the first organization, and the rest are in `other_organizations`. A birthday with no year goes in `birthday_without_year`, as `--06-04`. Google keeps `pronouns` only beside a `gender`.

**Lists:** add to `emails`, `phones` and the like without repeating an entry. An entry taken out here is taken out of Google.

**Read only:** `image_url`, `thumbnail`, `contact_url`, `updated_in_google_at` and `original_values`, which keeps what Google holds and no field shows.

**Edges:** `in-collection` runs to each label the contact has. A favorite is a starred contact.

**Deleting:** moving it to the bin puts it in Google's Trash, and restoring it makes it again, without its photo.
