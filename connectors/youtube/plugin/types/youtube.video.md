**Use for:** a video the person liked or keeps in one of their YouTube playlists, as the YouTube connector reads it. It is read only: nothing changes at YouTube. Something meant to stay in Marfa only is a `core.media.episode`.

**Body:** the description. **Author:** the channel's name. **Duration:** seconds. **Liked at:** when it was liked; empty for a like older than the 5,000 newest, which YouTube does not list.

**Unavailable:** true once YouTube no longer shows the video, deleted or made private. The row keeps its title, description and picture, and its places in playlists.

**Lifecycle:** a video in no playlist and no longer liked is archived once YouTube confirms the like is gone. It returns if liked again.

**Edges:** `in-collection` to each playlist it is in, and to its channel while the person subscribes.
