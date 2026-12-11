**Use for:** a reminder in Apple Reminders on the owner's Mac. Something meant to stay in Marfa only is a `core.task`.

**Fields:** `due_at` is a calendar date for an all-day reminder, and an instant for a timed one, with its zone in `timezone`; a time that floats with the Mac is stated in the Mac's zone and stays floating in Reminders. `section` is the section's name. Completing a repeating reminder completes the occurrence it showed, and the row comes back with its next date. `canceled` closes it in Reminders; `in_progress` leaves it open.

**Tags:** the reminder's tags are Marfa tags, and its flag is the `favorite` tag. A tag with a space or # is refused.

**Edges:** `in-collection` runs to its one list, and `child-of` to its parent. A reminder in a shared or read-only list is marked read only: a change to it is put back.
