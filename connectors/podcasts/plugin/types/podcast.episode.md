**Use for:** one episode of a podcast show, as the Podcasts connector reads it from the show's RSS feed. A new show brings its newest 10 episodes, then every new one; the back catalogue setting brings every older episode the feed still lists, which for many feeds is only the recent ones.

**Body:** the episode's notes as Markdown. **Description:** its subtitle, else its notes as plain text. **Media URL:** the audio or video file exactly as the feed gives it, so an app can play it; a private feed's address may carry its token, and it stays after the show is unfollowed. **Chapters:** from the feed or the chapters file it names.

An episode that leaves the feed stays as it is. With audio on, mapping episodes to the library saves audio for each one written there from then on; remapping moves none already written. Moving one back to the feed stops its audio and keeps any saved file.

**Edges:** `in-collection` to its show. Its transcript, and its audio when saved, point back to it.
