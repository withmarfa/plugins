# Google Calendar

Reads the calendars and events of one Google account into Marfa, and carries changes made to events in Marfa back to Google Calendar. It never invites anyone and never has Google email anyone. It signs in to Google through Marfa, with a Web application client you create in your own Google Cloud project.

## What it brings

| Kind       | Type                       | Carries changes back |
| ---------- | -------------------------- | -------------------- |
| `calendar` | `google.calendar.calendar` | No                   |
| `event`    | `google.calendar.event`    | Yes                  |

Marfa marks an event read only, with the reason, when Google or the event's guests keep Marfa from changing it: an event on a calendar the account can only view, a kind of event Google reserves, a locked event, an event someone else organizes, or an event with a guest other than the account. The connector declines an edit to it and puts the edit back.

Just before the connector changes an event, it asks Google for the event. If the event changed there since Marfa last read it, your change waits for the next read, which settles the two field by field, and a condition names the event. Where your mapping leaves out `etag`, only a field that you also changed matters, and the later change of it wins at once. The connector then can't tell whether the `recurrence` of a series changed.

Google takes the start and end of an event together, so a change of one is sent with the other as Google has it at that moment. If the event would then end before it starts, nothing is sent, and the condition `change-refused:<id>` says which of the two to change as well.

An event is on one calendar. To move it, connect it to another calendar in Marfa. Where someone moved it in Google too, the later move stands, with a condition that names the other. An event that you take off its calendar and put on no other stays where it is, with a condition.

## Deleting and restoring

An event you move to Marfa's bin is deleted in Google Calendar, and a purge after that sends nothing. Restore the row in Marfa, and the same event comes back in Google.

A series comes back with its changed occurrences and without the dates that were cancelled. Google would bring back every date, so the request that restores the series also holds an `EXDATE` for each cancelled one. If you moved the series while it was in the bin, the dates [move with it](#moving-a-series-to-another-time).

An occurrence that was cancelled before its series was deleted stays cancelled, even if it has a row of its own. Google can't bring it back by itself, so when its row comes out of the bin, the connector declines the restore, the condition `declined:<id>` names it, and the row is archived. To have its date again, take the `EXDATE` out of the series.

Restore the event in Google Calendar instead, and the next run brings its row out of Marfa's bin, with a condition that says so.

- **A series** comes back with its changed occurrences. Google also brings back each date that was cancelled, so cancel those again.
- **A row purged before a run saw the restore** isn't made again, and the connector leaves the event in Google Calendar, with a condition that names it.
- **A delete that Google never answered** is sent again only if the event is still as it was just before the delete. If someone restored or changed it in Google by then, it stays, and its row comes out of the bin the same way.
- **An event that you restore in Marfa and put in the bin again** before a run stays in Google if someone restores it there after that, and its row comes out of the bin. One that was already back in Google when you put it in the bin is deleted, but it can stay if Google never answered the first delete. An edit made in Google after that counts as a restore, because Google doesn't tell the two apart.
- **An event the connector may not delete,** such as one with guests, stays in Google, and its row stays in the bin whatever changes there.

## Changing a repeating event

A series is one row whose `recurrence` holds its rule and an `EXDATE` for each date it skips, however the date was cancelled.

- **Add an `EXDATE`** and that occurrence is cancelled in Google. **Take one out** and the occurrence comes back, if Marfa and Google both had it cancelled when they last agreed.
- **A date that someone cancelled or brought back in Google** since the last run stays as they left it, even if you edit the series in Marfa before the next run. The row takes the date after your edit is sent.
- **A rule changed on both sides** since the last run goes to Marfa's change, whichever was later, and Google's rule is gone from Google Calendar. The condition `repeat-overruled:<id>` holds Google's rule, because nothing else in Marfa keeps it: no conflicted copy is made. To use Google's rule instead, copy it into the event before the next run clears the condition. If you changed only dates in Marfa, Google's rule stays. An extra date (`RDATE`) is part of the rule.
- **Where the connector can't tell** which of the two happened, such as when Marfa no longer keeps the version you both agreed on, when you put back a date after a run in which Google never answered, or when you edit the series and put it in the bin before the next run, the date stays cancelled. Take it out again to bring it back. Marfa's rule goes to Google, with the same condition if Google's differs.

- **A new title, place, or description** goes on every occurrence, as it does in Google Calendar, and replaces what an occurrence had of its own there. A new title replaces an occurrence's own description too. The condition `occurrences-replaced:<id>` names the occurrences that had text of their own, or five of them if there are more, and says that Google replaced it. If Google hasn't said whether it took the change, the condition says that first. Where an occurrence has an item in Marfa, an earlier version of that item holds what Marfa last read there, except for a field that your mapping leaves out.

### Moving a series to another time

When the start of a series moves to another time, date, or time zone, Google drops each date that was cancelled and each occurrence that was changed on its own. The connector keeps the cancelled dates: the request that moves the series also holds an `EXDATE` for each of them.

- **Where the dates go.** They all move the same way. When the start keeps its day, each date keeps its day too, at the new time. Otherwise the dates all stay on their days or all move with the start, whichever fits the days that the series now repeats on. `EXDATE` lines that an app moved along with the start stay as they are.
- **A cancelled date with no place in the moved series,** such as when first Mondays become third Fridays. The condition `dates-unmatched:<id>` names it. Check the series in Google Calendar, and cancel any date that shouldn't go ahead.
- **The end of the series.** An `UNTIL` moves along where it would otherwise cut off the last date or let in one more.
- **A changed occurrence** that Google drops isn't made again. The run that archives its row names it in the condition `occurrences-dropped:<id>`. If the series repeats on its date again before that run, such as when you move it back, the occurrence comes back as a plain one, and the run that sends the change names it if its title, time, place, description, or guests were its own. Nothing names it if you move the series back while the series is in the bin, or if you undo a change of both its calendar and its time in one go.
- **An occurrence that Marfa may not change,** such as one with a guest of its own. The connector declines a move that would make Google delete one that is still to come. One that is over is dropped and named.
- **An occurrence that you put in the bin on its own** can't come back by itself after the move. See [Deleting and restoring](#deleting-and-restoring).
- **A series with some 250 cancelled dates or more** can't be moved or restored, because Google refuses that many in one series.

The next scheduled run clears `dates-unmatched:<id>`, `occurrences-dropped:<id>`, and `occurrences-replaced:<id>`, whether or not you've acted on them.

## Add it

1. Install the plugin: `marfa plugins install google-calendar`.
2. Assign it to a connector host: `marfa plugins assign google-calendar --host <host>`. The host mints the connector's key.
3. In your Google Cloud project, turn on the Google Calendar API, configure the OAuth consent screen, and create an OAuth client of the type **Web application**.
   - While the consent screen is in Testing, add your Google account as a test user. Google ends the sign-in after 7 days for an External app, so publish the app for a lasting one.
   - Add `<sign-in address>/connect/oauth/callback` as an authorized redirect URI. Google accepts only an HTTPS address on a domain name, not an IP address. `localhost` is the one exception.
4. Store the client: `marfa plugins settings google-calendar --set google_client_id=<client ID>`, then `marfa plugins secret google-calendar google_client_secret`.
5. Sign in, open the address it prints in a browser, and choose the account: `marfa plugins sign-in google-calendar --wait`.
6. Optionally map the kinds to your own types and tiers: `marfa plugins mapping show google-calendar`, then `marfa plugins mapping set google-calendar <file>`.

Until you sign in, the connector stops with the condition `google:sign-in`.

## Read more

- Marfa's docs: [Google Calendar](https://docs.marfa.so/catalog/connectors/google-calendar) and [Give a plugin's connector access to your Google account](https://docs.marfa.so/use/connector-google-access).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
