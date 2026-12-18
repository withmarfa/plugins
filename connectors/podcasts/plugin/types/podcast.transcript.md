**Use for:** an episode's transcript, saved as WebVTT with its speaker names where the feed gave them. Made from the one transcript address an episode's feed names (WebVTT, else SRT, else JSON; never HTML or plain text), and only when the episode has none yet or the feed names a different address. Search finds its text.

A transcript you put in the bin or delete is not made again for that episode. Putting its episode in the bin bins the transcript, restoring the episode restores it, and deleting the episode from the bin deletes it too. Putting the audio in the bin or deleting it leaves the transcript.

**Edges:** `attached-to` runs to its episode. `derived-from` runs to its episode, and to its recording once the audio is saved.
