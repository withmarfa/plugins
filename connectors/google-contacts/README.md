# Google Contacts

Keeps the saved contacts and labels of one Google account in step with Marfa both ways. It signs in to Google through Marfa, with a Web application client you create in your own Google Cloud project. It uses one API, the Google People API, and asks for one permission beyond your account's identity: `https://www.googleapis.com/auth/contacts`.

## What it brings

| Kind     | Type                     | What it is                                  |
| -------- | ------------------------ | ------------------------------------------- |
| `person` | `google.contacts.person` | A saved contact.                            |
| `group`  | `google.contacts.group`  | A label. A collection that its people join. |

| In Google Contacts                         | In Marfa                                                                                                                                                                                                                |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name                                       | `name`, with `given_name`, `middle_name`, `family_name`, `prefix`, `suffix` and the three `phonetic_` names. A contact with no name shows its nickname, organization, first email or first phone, or "Unnamed contact". |
| Nickname                                   | `nickname`.                                                                                                                                                                                                             |
| Company, job title and department          | `organization`, `job_title` and `department` for the first, and `other_organizations` for the rest.                                                                                                                     |
| Emails and phones                          | `emails` and `phones`, each a value with a label. A phone number stays as it was typed.                                                                                                                                 |
| Addresses                                  | `addresses`.                                                                                                                                                                                                            |
| Birthday                                   | `birthday`, or `birthday_without_year` as `--06-04`.                                                                                                                                                                    |
| Significant dates                          | `dates`, such as an anniversary.                                                                                                                                                                                        |
| Websites, related people and custom fields | `websites`, `relations` and `custom_fields`.                                                                                                                                                                            |
| Notes                                      | `notes`, as plain text.                                                                                                                                                                                                 |
| Gender and pronouns                        | `gender` and `pronouns`.                                                                                                                                                                                                |
| Photo                                      | `image_url`, with a `thumbnail`. The contact's own photo, or else the one of their Google account.                                                                                                                      |
| Label                                      | An `in-collection` connection to the label's row.                                                                                                                                                                       |
| Star                                       | Favorite.                                                                                                                                                                                                               |
| The contact's page                         | `contact_url`.                                                                                                                                                                                                          |

What Google holds of a contact and no field shows, such as chat addresses or an email that Marfa can't take, is kept in `original_values`, so nothing is lost when Marfa makes the contact again. An edit in Marfa never touches it in Google.

Friends, Family and Coworkers come in while someone has them. "Other contacts", which Google collects from your mail, and your organization's directory don't come in.

A contact or label deleted in Google is archived in Marfa, and only once Google itself says that it's gone. Merging contacts in Google deletes all but one. A contact recovered from Google's Trash brings its row back, from Marfa's bin too.

Google sends no notice of a change. Each run asks what changed since the last one, and between runs the connector asks the same, at most once a minute, and starts a run when someone changed something. Google can take a few minutes to tell of a change. Once a day the connector reads every contact.

## What goes back

A change you make in Marfa reaches Google Contacts at the next run, which starts within seconds of the change. A contact or label you make by hand in Marfa, with one of the types above, is made in Google Contacts. Someone meant to stay in Marfa belongs in a `core.entity.person` instead.

| In Marfa                                   | In Google Contacts                                                                                            |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| A contact made                             | Made once, with its labels and star.                                                                          |
| A field edit                               | Sent. Only what you changed is written, beside everything else that Google holds.                             |
| A company, job title or department cleared | Cleared. The organization goes too, unless Google holds something else of it, such as a location.             |
| A new `name` alone                         | Google works out the name's parts again.                                                                      |
| A birthday with or without its year        | The one you changed replaces the other.                                                                       |
| A list edit, such as `emails`              | Merged with Google's list: what you added, changed or took out is done, and what changed there since stays.   |
| Another organization, beside no main one   | Added. Google takes it as the main one, and the next run shows it as that in Marfa.                           |
| A label or favorite added or removed       | Added or removed. A contact taken out of its last label stays in your contacts.                               |
| A label made or renamed                    | Made or renamed. Google takes each name once, so a second label of the same name is refused with a condition. |
| A contact or label trashed or purged       | Deleted. See [Deleting](#deleting).                                                                           |
| A contact or label restored                | Made again where Google no longer has it.                                                                     |
| A change to Friends, Family or Coworkers   | Nothing, with a condition. They're Google's own, so only Google Contacts can change them or who has them.     |
| A photo                                    | Nothing. The photo is read only.                                                                              |
| Anything archived                          | Nothing.                                                                                                      |

### Deleting

**A contact** you move to the bin goes to Google's Trash, which keeps it for 30 days. Restore it in Marfa, and the connector makes it again from its row, with its labels and star. It's a new contact to Google, with a new ID.

- Before it deletes, the connector reads the contact again, and deletes it only if the row is enough to make it again. Otherwise the contact stays in Google, and a condition says what to do:
  - **Google holds something that the row doesn't,** such as a phone number or label added there since, or an entry that you took out of a list just before the delete. Restore the row, let the next run bring the two together, and delete it again.
  - **Your mapping leaves out something that Google holds.** Marfa never deletes that contact. Delete it in Google Contacts. The same goes for a contact with a label when you turn labels off or map them onto a type that isn't a collection, because Marfa then doesn't keep who has them.
- A single value that you replace just before the delete, such as the job title, doesn't stop it. A restore brings back your value.
- A star added in Google just before the delete doesn't stop it either, and a restore brings it back. A label taken off in Google just before the delete stays off.
- A contact you purge in Marfa is checked in the same way, and it also has to be unchanged in Google since Marfa last read it. Where your mapping leaves out `updated_in_google_at`, only the details are compared. The connector remembers the last 1,000 contacts that it didn't delete when they went to the bin, and each of those stays in Google after you or Marfa purge it too. A condition links to each contact that stays.
- If Google never answers whether it deleted a contact, the connector deletes it again only if the contact is still as it was just before the delete. If someone recovered or changed it in Google by then, it stays, and its row comes out of the bin. A condition links to a contact whose row was purged. Until Google has answered, a label that the contact has isn't deleted, because losing the label changes the contact.
- A contact you make in Marfa and delete before Google has said it made it is deleted in Google too, unless it changed there meanwhile. One that did comes back to Marfa as a new row, with a condition. Delete that row if you don't want the contact. If you also restore the old row, Google has the contact twice.

**A label** you move to the bin is deleted in Google, and the people who have it stay. Google deletes every contact that's left without a label or a place in your contacts, even when it's told to keep them, so the connector first makes sure that each of them is in your contacts. One gap is left, which Google gives no way to close: a contact that gets this label, and is nowhere else in Google, in the moment between the connector's last check and the delete. Restore the label, and it's made again, under the name it last had, with everyone who still has it in Marfa, archived people too. If your mapping puts labels on a type that isn't a collection, it's made again with nobody in it, and a condition says so.

### What can't come back

- **The photo.** Google's API shows it, but the connector doesn't send it back.
- **What the API never shows,** such as "File as".
- **Anything your mapping leaves out.** A restore has only the row to work from. If you map contacts to a type of your own, keep `original_values` and every field you would want back.

Google's Trash has the contact whole for 30 days. Recover it there, and its row comes back by itself.

### When something goes wrong

- **A write whose answer is lost.** Everything the connector makes carries a mark that only apps can see, so it finds what it made and never makes it twice. Until it has looked, nothing is read in. An edit or a delete is checked against Google and sent again only where it didn't land.
- **A conflict.** When a contact changes in Google after the run read it, nothing is written, and the next run reads it again. When both sides changed a list, the two are merged. When both changed the same single field, the later change wins. Where Google's is later, your change is kept as a conflicted copy in Marfa, with a condition that names it. The copy is never made in Google Contacts. Where yours is later and changes the organization, job title or department, the organization that Google held stays too, in `other_organizations`.
- **Large batches.** A run that would archive more than 20 contacts and more than a quarter of them, or more than 100, or every one, holds the batch until you set `google_contacts_confirm_archives` to the value its condition names. Trashes and purges that would delete more than 20 contacts and more than a quarter of them, or more than 100, hold until you set `google_contacts_confirm_deletes` the same way.
- **Google turns requests away.** Nothing is lost. What Google turned away is tried again in a later run, and a read that was cut off starts again. The connector stays under Google's limits for each minute, with room for your other apps, so it sends about 25 edits and 25 deletes or label changes a minute.
- **Google refuses a value.** The condition says why, and the change waits in Marfa until you correct it. A contact holds about 128 KB, and most single values about 1 KB.
- **Access ended, or another account.** The connector reads and writes nothing and stops with exit code `4` until you sign in again with the account it started with. What you changed meanwhile then goes. Where Google ends the access early, such as when you remove it in your Google Account, each run fails for up to an hour before that, and what you change waits in the same way.
- **Read only.** Turn on `google_contacts_read_only` to send Google nothing. When you turn it off again, nothing you did in Marfa before that is sent.

## Known limits

- **Pronouns need a gender.** Google keeps pronouns only beside one. Pronouns that you set without a gender stay in Marfa, and the condition `google-contacts-pronouns:<id>` says so until Google has them too. Set the gender in Marfa, and both go. If you clear the gender in Marfa, Google drops both, and the pronouns stay in Marfa. If someone removes both in Google, both go from Marfa.
- **A birthday or date needs a day and a month.** Google's API takes none with only a year.
- **A related person is a name.** Google doesn't say which contact it means, so it isn't a connection.
- **A value that Marfa can't show stays as it is.** A single value, such as a birthday written in words, can be replaced only in Google Contacts, and the condition says so. Only when Marfa makes a contact again does your value take its place.
- **An exact copy of the main organization can be kept once.** An organization you add with the same name, job title, department and label as the main one can look like Google's echo of an earlier change. Then it isn't sent, and it leaves `other_organizations` at the next run. One that differs in any of those, such as a `previous` label, is added.
- **No date a contact was made.** Google doesn't give one.

## Add it

1. Install the plugin: `marfa plugins install google-contacts`.
2. Assign it to a connector host: `marfa plugins assign google-contacts --host <host>`. The host mints the connector's key.
3. In your Google Cloud project, turn on the Google People API, configure the OAuth consent screen, and create an OAuth client of the type **Web application**.
   - While the consent screen is in Testing, add your Google account as a test user. Google ends the sign-in after 7 days for an External app, so publish the app for a lasting one.
   - Add `<sign-in address>/connect/oauth/callback` as an authorized redirect URI. Google accepts only an HTTPS address on a domain name, not an IP address. `localhost` is the one exception.
4. Store the client: `marfa plugins settings google-contacts --set google_client_id=<client ID>`, then `marfa plugins secret google-contacts google_client_secret`.
5. Optionally, read everything first with writes off: `marfa plugins settings google-contacts --set google_contacts_read_only=true`.
6. Sign in, open the address it prints in a browser, and choose the account: `marfa plugins sign-in google-contacts --wait`.

Until you sign in, the connector stops with the condition `google:sign-in`.

## Read more

- Marfa's docs: [Give a plugin's connector access to your Google account](https://docs.marfa.so/use/connector-google-access).
- Google's reference: [People API](https://developers.google.com/people/api/rest).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
