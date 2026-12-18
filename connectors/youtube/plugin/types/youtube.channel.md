**Use for:** a YouTube channel the person subscribes to, as the YouTube connector reads it: a series with the channel's ID, handle and the day the person subscribed. Read only: subscribing or unsubscribing happens at YouTube.

**Body:** the channel's description. **Medium:** `video`. **Status:** left empty, since YouTube does not say.

**Lifecycle:** a channel the person stops subscribing to is archived once YouTube confirms it. Its videos stay while they are liked or in a playlist. YouTube lists at most the first 1,000 subscriptions, so later ones are checked by channel, not read from the list.

**Edges:** the person's videos from the channel are `in-collection` to it.
