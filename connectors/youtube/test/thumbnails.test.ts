import {
  rowThumbnail,
  thumbnailKey,
  type ThumbnailFromAddress,
  type ThumbnailRefusals,
} from "@withmarfa/connector/thumbnails";
import { expect, test } from "vitest";
import { thumbnailFrom } from "../../../kit/test/picture-fixtures.js";
import {
  makeThumbnails,
  maxThumbnailsPerRun,
  type Picture,
} from "../src/thumbnails.js";

const picture = (key: string): Picture => ({
  type: "video",
  key,
  image: `https://i.ytimg.com/vi/${key}/hq.jpg`,
  thumbnail: undefined,
  held: undefined,
});

const refuse = (): Promise<ThumbnailFromAddress> =>
  Promise.resolve({ ok: false, reason: "svg" });

async function run(held: number, needing: number) {
  const pictures = [
    ...Array.from({ length: held }, (_, i) => picture(`held${String(i)}`)),
    ...Array.from({ length: needing }, (_, i) => picture(`need${String(i)}`)),
  ];
  const refusals: ThumbnailRefusals = {};
  for (const one of pictures.slice(0, held)) {
    await rowThumbnail(one.key, one.image, { refusals, make: refuse });
  }
  const fetched: string[] = [];
  const tally = await makeThumbnails(
    { signal: new AbortController().signal, derive: () => Promise.resolve() },
    pictures,
    { refusals, cursor: undefined },
    {
      make: async (address) => {
        fetched.push(address);
        return {
          ok: true,
          changed: true,
          key: thumbnailKey(address),
          url: address,
          uri: await thumbnailFrom(address),
          mime_type: "image/jpeg",
          byte_length: 1,
          width: 64,
          height: 48,
        };
      },
    },
  );
  return { fetched, tally };
}

test("a held refusal uses none of the run's turns and is counted as refused", async () => {
  const held = maxThumbnailsPerRun + 10;
  const { fetched, tally } = await run(held, 5);
  expect(fetched.sort()).toEqual(
    Array.from(
      { length: 5 },
      (_, i) => picture(`need${String(i)}`).image,
    ).sort(),
  );
  expect(tally).toMatchObject({ made: 5, refused: held, left: 0 });
});

test("rows with no refusal use the turns, and the rest wait", async () => {
  const { fetched, tally } = await run(0, maxThumbnailsPerRun + 10);
  expect(fetched).toHaveLength(maxThumbnailsPerRun);
  expect(tally).toMatchObject({
    made: maxThumbnailsPerRun,
    refused: 0,
    left: 10,
  });
});
