# Readwise

Brings the sources and complete highlights of one Readwise account into Marfa, with their annotations, tags and favorites. With Reader turned on, it also brings Reader documents, highlights and available content, and carries supported edits back to Reader. By default, Reader is off and the connector writes nothing to Readwise.

## What it brings

| Kind        | Type                 | Carries changes back | Ships                 |
| ----------- | -------------------- | -------------------- | --------------------- |
| `source`    | `readwise.source`    | Yes, with Reader on  | On                    |
| `highlight` | `readwise.highlight` | Yes, with Reader on  | On                    |
| `file`      | `readwise.file`      | No                   | On                    |
| `picture`   | `readwise.picture`   | No                   | Off, until you enable |

## Add it

1. Install the plugin: `marfa plugins install readwise`.
2. Assign it to a connector host: `marfa plugins assign readwise --host <host>`. The host mints the connector's key.
3. Set the account label, a stable name of your choice such as `primary`: `marfa plugins settings readwise --set readwise_account=primary`.
4. Store your Readwise access token: `marfa plugins secret readwise readwise_access_token`.
5. To bring Reader documents too, turn Reader on: `marfa plugins settings readwise --set readwise_reader=true`. Default: `false`, which writes nothing to Readwise. Nothing you did in Marfa before you turn on sending, by turning Reader on or by clearing `readwise_reader_inbound_only`, is sent to Reader.
6. Optionally map the kinds to your own types and tiers: `marfa plugins mapping show readwise`, then `marfa plugins mapping set readwise <file>`.
7. Optionally save the pictures that Reader documents draw from other websites: the `picture` kind ships off, so turn it on as [Pictures](#pictures) says.

## Tags and favorites

The tags of a source and of a highlight arrive as Marfa tags, and a favorite highlight arrives with the Marfa tag `favorite`. They are no longer properties of the item. The first run after an upgrade clears the old `tags` and `is_favorite` properties of every row it writes, whatever you choose for `tags` and `favorite` in the mapping. With the default, `tags: marfa`, and the favorite on, it writes the same tags as Marfa tags and the favorite as the `favorite` tag, so nothing is lost. If you map `tags` to `none`, or turn the favorite off, the old values are cleared and kept nowhere in Marfa: they stay in Readwise only. If you map `tags` to a field, the tags go to that field and the old `tags` property is still cleared.

Marfa follows Readwise tag by tag. A tag added in Readwise is added in Marfa, a tag removed in Readwise is removed in Marfa, and a tag you added in Marfa stays.

A tag you add or remove in Marfa goes back to Reader only for an item Reader manages, and only with Reader on and not inbound only. The connector sends the one tag that changed and leaves tags that only Reader holds. Readwise has no way to set a favorite, so a `favorite` tag you add or remove in Marfa stays in Marfa. Where the export gave the highlight's favorite, the connector also raises a condition that says so. A tag on an item that only the export holds cannot reach Readwise: it stays in Marfa, with a condition that says so.

## Thumbnails

Each source's `thumbnail` is made from its `image_url`: the connector fetches the image and keeps a small copy. It is made again only when the image's address changes, including a change made in Marfa, and it is written only while the source still holds the image it was made from. A source whose image cannot be fetched or made has no thumbnail, and that is not an error. A refusal that comes again for the same address, such as an image that is not a picture the connector can decode, is remembered, so the address is not fetched again until it changes. A failure that may pass, such as a timeout or a busy host, is tried again after 30 minutes, so a few sources that keep failing do not hold back the rest. A run makes at most 50 thumbnails, so an account read for the first time fills in over a few runs. Only public hosts are fetched.

## Pictures

The `picture` kind saves a picture that a Reader document draws from another website as a `readwise.picture` file, attached to the source. It ships off. While it is off the connector plans no picture, saves none and keeps no picture work.

To turn it on, read the mapping with `marfa plugins mapping show readwise`, then save a file that enables the kind at the version the mapping shows:

```yaml
version: 1
kinds:
  picture:
    enabled: true
```

```bash
marfa plugins mapping set readwise mapping.yaml
```

A kind you leave out of the file is stored as its default, so keep the choices you already made for the other kinds in the file. Turn the kind off again with `enabled: false`: the pictures already saved stay where they are.

Pictures saved by the earlier release stay as `readwise.file` items and are still counted as kept, so none is fetched again. New pictures are saved as `readwise.picture` items.

Content that Readwise hosts itself, such as a document's HTML and the images and original it keeps in Readwise's own storage, is saved as `readwise.file` items. That kind ships on, and this setting does not change it. Only a picture a document draws from another website is the `picture` kind.

## Read more

- Marfa's docs: [Readwise](https://docs.marfa.so/catalog/connectors/readwise), and [Give a connector its settings and secrets](https://docs.marfa.so/use/connector-settings).
- Every setting, with its default: [`plugin/plugin.json`](./plugin/plugin.json).
