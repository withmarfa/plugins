# RSS

Reads Atom, RSS and JSON feeds into Marfa, one item for each entry. It only reads: nothing goes back to a feed. It keeps the addresses of an entry's pictures and gives each entry a small thumbnail of its image. The `picture` kind, which saves the pictures as files attached to the entry, ships off: you turn it on in the mapping.

## What it brings

| Kind      | Type          | Carries changes back | Ships                 |
| --------- | ------------- | -------------------- | --------------------- |
| `entry`   | `rss.entry`   | No                   | On                    |
| `picture` | `rss.picture` | No                   | Off, until you enable |

## Add it

1. Install the plugin: `marfa plugins install rss`.
2. Assign it to a connector host: `marfa plugins assign rss --host <host>`. The host mints the connector's key.
3. Store the feeds to read, one address per line, with `marfa plugins secret rss rss_feeds`. It reads the value from standard input, because an address may hold a token.
4. Optionally map the kinds to your own types and tiers: `marfa plugins mapping show rss`, then `marfa plugins mapping set rss <file>`.
5. Optionally save pictures: the `picture` kind ships off, so turn it on as [Pictures](#pictures) says.

## Change a feed's address

A line of `rss_feeds` can name its feed, as `name=address`. A named feed is known by its name, so you can change its address and its entries stay as they are. A feed without a name is known by its address: changing it brings every entry in again, as a second item.

To change the address of a feed that has no name:

1. Add a name to its line, and keep the old address. Use a name that no other feed has had, even one you removed: its entries would mix with this feed's.
2. Let the connector run once.
3. Change the address.

Doing both in one edit doesn't work.

## Entries that share an ID

An entry is known by the ID its feed gives it (`guid`, Atom `id` or JSON Feed `id`), or by its link where it gives none. Atom, RSS and JSON Feed each take an ID to name one entry, so entries of one feed that share an ID are one item. The entry with the latest date is kept (`updated` or `date_modified` where the feed has one, else the publication date), or the last listed where the dates don't tell them apart. A condition says how many entries are left out. An entry that a feed lists twice with the same content isn't counted.

## Images

An entry's `image_url` is the first of these that the entry has:

1. A picture in an enclosure.
2. The first picture in the entry's own text.
3. A picture in `media:content`, or else in `media:thumbnail`. A `media:content` counts when its `medium` is `image`, when its `type` starts with `image/`, or when it has neither a `medium` nor a `type` and its address ends in `.jpg`, `.jpeg`, `.png`, `.gif`, `.webp` or `.avif`. A `type` that is not an `image/` type, such as `text/html`, keeps the extension from deciding. Video and audio never count, and neither does a picture from Gravatar or one 1 pixel wide or high. Of the pictures with a width, the widest up to 2,000 pixels is used, or the narrowest above that, and the first listed of equal widths. If that width is under 600 pixels and a picture has no width and no height under 600 pixels, the first such picture is used instead, because it is the original of which the others are small copies. A `media:thumbnail` is used only when there is no picture in `media:content`, or when both have widths and its own is larger.

## Thumbnails

Each entry's `thumbnail` is made from its `image_url`: the connector fetches the image and keeps a small copy. It is made again only when the image's address changes, and it is written only while the entry still holds the image it was made from. An entry whose image cannot be fetched or made has no thumbnail, and that is not an error. A refusal that comes again for the same address, such as an image that is not a picture the connector can decode, is remembered, so the address is not fetched again until it changes. A failure that may pass, such as a timeout or a busy host, is tried again after 30 minutes, so a few entries that keep failing do not hold back the rest. A run makes at most 50 thumbnails, so a feed read for the first time fills in over a few runs.

The thumbnail uses the same private-host rule as saved pictures: an address on a private host is fetched only when it is on the host of the entry's own feed and that host is listed in `rss_private_hosts`.

## Pictures

The `picture` kind saves the pictures an entry points to as `rss.picture` files, attached to the entry. It ships off. While it is off the connector saves and fetches no picture for the entry, apart from the one image its thumbnail is made from, and keeps the entry's text as it is. While the `entry` kind is off, it saves no pictures either, and the saved ones stay as they are.

To turn it on, read the mapping with `marfa plugins mapping show rss`, then save a file that enables the kind at the version the mapping shows:

```yaml
version: 1
kinds:
  picture:
    enabled: true
```

```bash
marfa plugins mapping set rss mapping.yaml
```

The pictures are saved whatever type you map `entry` onto. A picture that was refused, such as a missing one, isn't asked for again until the entry's text changes. The exception is an entry whose picture addresses come to more than about 7 KB, counting the one in `image_url` twice, on a type with no `rss_pictures` field: its refused pictures are asked for on every run, and if the type doesn't keep the entry's text either, only the picture in `image_url` is saved.

A kind you leave out of the file is stored as its default, so keep the choices you already made for `entry` in the file. Turn the kind off again with `enabled: false`: the pictures already saved stay where they are.

## Read more

- Marfa's docs: [RSS](https://docs.marfa.so/catalog/connectors/rss), and [Give a connector its settings and secrets](https://docs.marfa.so/use/connector-settings).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
