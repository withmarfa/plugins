**Use for:** a recording in Apple Voice Memos on the owner's Mac. It is read only: Marfa never changes Voice Memos, so an edit to a field is put back at the next run. Its folder joins it with `in-collection`. A favorite recording carries the `favorite` tag, and unfavoriting it removes the tag. A `favorite` tag you add stays; one you remove comes back while it is a favorite.

**Fields:** `title` is the recording's name, and `body` is Apple's transcript. `transcript_state` says whether Marfa has the transcript: `present`; `none`, the audio holds none; `unknown`, the audio is not on this Mac or not settled; or `unreadable`. For `unknown` and `unreadable` the body Marfa holds stays. A transcript made later fills the body at the next run. `recorded_at`, `duration_seconds` (seconds), `folder` and `transcript_language` come from Voice Memos.

**Gone:** a recording deleted in Voice Memos, which moves to Recently Deleted, is archived and comes back active if Voice Memos serves it again.
