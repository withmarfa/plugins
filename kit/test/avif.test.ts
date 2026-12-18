import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  makeThumbnail,
  maxAvifPixels,
  type ThumbnailRefusal,
} from "../src/thumbnails.js";
import {
  assembled,
  avif,
  be,
  box,
  ispe,
  obuOf,
  paddingObu,
  payloadOf,
  propertyOf,
  rebuilt,
  sequenceHeaderObu,
  withoutProperty,
  type BuiltItem,
  type Transform,
} from "./avif-fixtures.js";
import { open, pixel } from "./picture-fixtures.js";

interface Decoder {
  decode(data: Uint8Array, bitDepth: number): unknown;
}

const events: string[] = [];
const decoders: WeakRef<Decoder>[] = [];
let lingering: number[] = [];

// Each decoder the kit starts is recorded, with how many of the ones before it
// are still in memory, and so is each picture it decodes.
vi.mock("@jsquash/avif/codec/dec/avif_dec.js", async (original) => {
  const real = (
    await original<{ default: (options: object) => Promise<Decoder> }>()
  ).default;
  return {
    default: async (options: object): Promise<Decoder> => {
      events.push("start");
      lingering.push(
        decoders.filter((one) => one.deref() !== undefined).length,
      );
      const decoder = await real(options);
      // A new WeakRef holds its target until the job ends, so it is made
      // before the wait, which ends the job.
      decoders.push(new WeakRef(decoder));
      // A turn of the event loop, so that a second picture started at the same
      // time would start its decoder here if nothing kept it waiting.
      await new Promise((done) => setTimeout(done, 5));
      const decode = decoder.decode.bind(decoder);
      decoder.decode = (data, bitDepth) => {
        events.push("decode");
        return decode(data, bitDepth);
      };
      return decoder;
    },
  };
});

beforeEach(() => {
  events.length = 0;
  decoders.length = 0;
  lingering = [];
});

async function made(bytes: Uint8Array): Promise<ReturnType<typeof open>> {
  const result = await makeThumbnail(bytes);
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return open(result.uri);
}

async function refusal(bytes: Uint8Array): Promise<ThumbnailRefusal | "made"> {
  const result = await makeThumbnail(bytes);
  return result.ok ? "made" : result.reason;
}

const near = (
  got: readonly number[],
  want: readonly number[],
  within = 40,
): void => {
  want.forEach((value, at) => {
    expect(
      Math.abs((got[at] ?? -999) - value),
      `${got.join()} vs ${want.join()}`,
    ).toBeLessThanOrEqual(within);
  });
};

const red = [255, 0, 0, 255];
const lime = [0, 255, 0, 255];
const blue = [0, 0, 255, 255];
const white = [255, 255, 255, 255];

// The color at the middle of each quarter, from the top left, clockwise.
function quarters(
  thumbnail: ReturnType<typeof open>,
): [number[], number[], number[], number[]] {
  const { width, height } = thumbnail;
  const x = [Math.floor(width / 4), Math.floor((width * 3) / 4)] as const;
  const y = [Math.floor(height / 4), Math.floor((height * 3) / 4)] as const;
  return [
    pixel(thumbnail, x[0], y[0]),
    pixel(thumbnail, x[1], y[0]),
    pixel(thumbnail, x[1], y[1]),
    pixel(thumbnail, x[0], y[1]),
  ];
}

function expectQuarters(
  thumbnail: ReturnType<typeof open>,
  want: readonly (readonly number[])[],
): void {
  quarters(thumbnail).forEach((got, at) => {
    near(got, want[at] ?? []);
  });
}

describe("a thumbnail from an AVIF", () => {
  it.each(["8bit", "10bit", "12bit"])(
    "is a JPEG of the picture at %s",
    async (depth) => {
      const thumbnail = await made(avif(`quadrants-${depth}`));
      expect(thumbnail.mime_type).toBe("image/jpeg");
      expect([thumbnail.width, thumbnail.height]).toEqual([64, 48]);
      expectQuarters(thumbnail, [red, lime, white, blue]);
    },
  );

  it("is a PNG that keeps what is clear as clear", async () => {
    const thumbnail = await made(avif("half-clear"));
    expect(thumbnail.mime_type).toBe("image/png");
    near(pixel(thumbnail, 10, 24), red);
    expect(pixel(thumbnail, 50, 24)[3]).toBe(0);
  });

  it("is the picture of a grid of tiles", async () => {
    const thumbnail = await made(avif("grid-2x2"));
    expect([thumbnail.width, thumbnail.height]).toEqual([128, 128]);
    expectQuarters(thumbnail, [red, lime, white, blue]);
  });

  it("is the picture of a layered one, one frame a layer", async () => {
    const thumbnail = await made(avif("layered-progressive"));
    expect([thumbnail.width, thumbnail.height]).toEqual([64, 48]);
    expectQuarters(thumbnail, [red, lime, white, blue]);
  });

  it("leaves the bytes it was given as they were, a Buffer too", async () => {
    const file = Buffer.from(avif("animated"));
    const before = Buffer.from(file);
    await made(file);
    expect(file.equals(before)).toBe(true);
  });

  it("is the first frame of an animated one", async () => {
    const thumbnail = await made(avif("animated"));
    expect([thumbnail.width, thumbnail.height]).toEqual([64, 48]);
    near(pixel(thumbnail, 32, 24), red);
  });

  it("is made by a decoder of its own for each picture, and the one before is gone", async () => {
    await made(avif("quadrants-8bit"));
    await made(avif("quadrants-10bit"));
    expect(events).toEqual(["start", "decode", "start", "decode"]);
    expect(lingering).toEqual([0, 0]);
  });

  it("is made one at a time when several are asked for at once", async () => {
    const shapes = await Promise.all(
      ["quadrants-8bit", "half-clear", "quadrants-12bit"].map(async (name) => {
        const result = await makeThumbnail(avif(name));
        return result.ok ? result.mime_type : result.reason;
      }),
    );
    expect(shapes).toEqual(["image/jpeg", "image/png", "image/jpeg"]);
    // The witness is the mock's wait: without a turn each, the second and
    // third decoders would start before the first had decoded.
    expect(events).toEqual([
      "start",
      "decode",
      "start",
      "decode",
      "start",
      "decode",
    ]);
  });
});

describe("how an AVIF is turned", () => {
  const plain = avif("quadrants-8bit");
  const turned = (
    transforms: readonly Transform[],
  ): Promise<ReturnType<typeof open>> => made(rebuilt(plain, { transforms }));

  it("is upright when it is stored as it shows", async () => {
    const thumbnail = await turned([]);
    expect([thumbnail.width, thumbnail.height]).toEqual([64, 48]);
    expectQuarters(thumbnail, [red, lime, white, blue]);
  });

  it.each([
    [1, [lime, white, blue, red]],
    [2, [white, blue, red, lime]],
    [3, [blue, red, lime, white]],
  ])(
    "turns irot %i a quarter turn anticlockwise for each step",
    async (irot, want) => {
      const thumbnail = await turned([{ irot }]);
      expect([thumbnail.width, thumbnail.height]).toEqual(
        irot === 2 ? [64, 48] : [48, 64],
      );
      expectQuarters(thumbnail, want);
    },
  );

  it("exchanges the top and bottom for imir 0 and the left and right for imir 1", async () => {
    expectQuarters(await turned([{ imir: 0 }]), [blue, white, lime, red]);
    expectQuarters(await turned([{ imir: 1 }]), [lime, red, blue, white]);
  });

  it("applies irot and imir in the order the item lists them", async () => {
    const turnThenMirror = await turned([{ irot: 1 }, { imir: 0 }]);
    const mirrorThenTurn = await turned([{ imir: 0 }, { irot: 1 }]);
    expectQuarters(turnThenMirror, [red, blue, white, lime]);
    expectQuarters(mirrorThenTurn, [white, lime, red, blue]);
  });

  it("does not apply the Exif orientation", async () => {
    const file = avif("exif-orientation-6");
    // The witness: avifenc wrote irot from the Exif orientation, and it turns.
    const withIrot = await made(file);
    expect([withIrot.width, withIrot.height]).toEqual([48, 64]);
    const exifOnly = await made(withoutProperty(file, "irot"));
    expect([exifOnly.width, exifOnly.height]).toEqual([64, 48]);
    expectQuarters(exifOnly, [red, lime, white, blue]);
  });
});

describe("an AVIF that is refused before it is decoded", () => {
  const flat = avif("flat-10000");
  const small = avif("quadrants-8bit");

  it("is one whose container claims more than 12.5 million pixels", async () => {
    expect(await refusal(flat)).toBe("too_large_dimensions");
    expect(await refusal(rebuilt(small, { size: [5000, 2501] }))).toBe(
      "too_large_dimensions",
    );
    expect(events).toEqual([]);
    // The witness: claiming exactly the limit reaches the decoder, which then
    // refuses a picture smaller than its boxes say.
    expect(maxAvifPixels).toBe(5000 * 2500);
    expect(await refusal(rebuilt(small, { size: [5000, 2500] }))).toBe(
      "undecodable",
    );
    expect(events).toEqual(["start", "decode"]);
  });

  it("is one that claims 300 by 300 and holds 10,000 by 10,000 in its AV1 data", async () => {
    const hidden = rebuilt(flat, { size: [300, 300] });
    expect(await refusal(hidden)).toBe("too_large_dimensions");
    const claimsSmallInAv1c = rebuilt(flat, {
      size: [300, 300],
      configObus: sequenceHeaderObu(payloadOf(small)),
    });
    expect(await refusal(claimsSmallInAv1c)).toBe("too_large_dimensions");
    expect(events).toEqual([]);
  });

  it("is one whose av1C holds a sequence header larger than its container", async () => {
    const lies = rebuilt(small, {
      configObus: sequenceHeaderObu(payloadOf(flat)),
    });
    expect(await refusal(lies)).toBe("too_large_dimensions");
    expect(events).toEqual([]);
  });

  it("is one whose AV1 data is a little larger than its container, as undecodable", async () => {
    expect(await refusal(rebuilt(small, { size: [32, 24] }))).toBe(
      "undecodable",
    );
    expect(events).toEqual([]);
  });

  it("is one cut short anywhere", async () => {
    for (let length = 0; length < small.length; length += 1) {
      const reason = await refusal(small.slice(0, length));
      expect(["not_a_picture", "undecodable"], String(length)).toContain(
        reason,
      );
    }
    expect(events).toEqual([]);
  });

  it("is HEIC, which the kit does not decode", async () => {
    const heic = small.slice();
    heic.set(Buffer.from("heic"), 8);
    expect(await refusal(heic)).toBe("unsupported_type");
  });
});

describe("an AVIF its decoder cannot read", () => {
  it("is refused, and the pictures beside it are made", async () => {
    const small = avif("quadrants-8bit");
    const noFrame = rebuilt(small, {
      payload: sequenceHeaderObu(payloadOf(small)),
    });
    const results = await Promise.all(
      [rebuilt(small), noFrame, small].map(refusal),
    );
    expect(results).toEqual(["made", "undecodable", "made"]);
    expect(events.filter((event) => event === "decode")).toHaveLength(3);
  });
});

describe("an AVIF made to exhaust the reader", () => {
  const small = avif("quadrants-8bit");
  const payload = payloadOf(small);
  // libavif 1.0.1 refuses an item without pixi.
  const properties = [
    ispe(64, 48),
    propertyOf(small, "av1C"),
    propertyOf(small, "pixi"),
  ];
  const still = (
    items: readonly BuiltItem[],
    mdat: Uint8Array,
    more: Partial<Parameters<typeof assembled>[0]> = {},
  ): Uint8Array =>
    assembled({
      primary: 1,
      items,
      properties,
      mdat,
      ...more,
    });

  it("is refused when iloc gives extents no length, before it lists them", async () => {
    const ilocOf = (sizes: number, items: number, extents: number): Buffer =>
      box(
        "iloc",
        be(1, 1),
        be(0, 3),
        Uint8Array.of(sizes, 0),
        be(items, 2),
        ...Array.from({ length: items }, (_, at) =>
          Buffer.concat([be(at + 1, 2), be(0, 2), be(0, 2), be(extents, 2)]),
        ),
      );
    const file = (iloc: Buffer): Uint8Array =>
      still(
        [
          {
            id: 1,
            type: "av01",
            extents: [[0, payload.length]],
            properties: [1, 2, 3],
          },
        ],
        payload,
        { iloc },
      );
    // No length, offset or index: 65,535 extents of nothing for each of 4,000
    // items, which would take more memory than the test has to list.
    expect(await refusal(file(ilocOf(0x00, 4000, 0xffff)))).toBe("undecodable");
    // Four-byte lengths, but more extents than the box has room for.
    expect(await refusal(file(ilocOf(0x44, 1, 0xffff)))).toBe("undecodable");
    expect(events).toEqual([]);
  });

  it("is refused when an extent has no length", async () => {
    const empty = still(
      [
        {
          id: 1,
          type: "av01",
          extents: [
            [0, payload.length],
            [0, 0],
          ],
          properties: [1, 2, 3],
        },
      ],
      payload,
    );
    expect(await refusal(empty)).toBe("undecodable");
    expect(events).toEqual([]);
  });

  it("is refused when its extents read more than the file holds", async () => {
    const padded = Buffer.concat([payload, paddingObu(1000)]);
    const once = still(
      [
        {
          id: 1,
          type: "av01",
          extents: [[0, padded.length]],
          properties: [1, 2, 3],
        },
      ],
      padded,
    );
    const paddingTwice = still(
      [
        {
          id: 1,
          type: "av01",
          extents: [
            [0, padded.length],
            [payload.length, 1000],
          ],
          properties: [1, 2, 3],
        },
      ],
      padded,
    );
    // The witness: the padding is no harm to the decoder, once or twice.
    expect(await refusal(once)).toBe("made");
    events.length = 0;
    expect(await refusal(paddingTwice)).toBe("undecodable");
    expect(events).toEqual([]);
  });

  it("counts what it reads across items, and refuses a color and alpha that read the same bytes", async () => {
    const padded = Buffer.concat([payload, paddingObu(1000)]);
    const withAlpha = (alphaAt: number, mdat: Uint8Array): Uint8Array =>
      assembled({
        primary: 1,
        items: [
          {
            id: 1,
            type: "av01",
            extents: [[0, padded.length]],
            properties: [1, 2, 3],
          },
          {
            id: 2,
            type: "av01",
            extents: [[alphaAt, padded.length]],
            properties: [1, 2, 3, 4],
          },
        ],
        properties: [...properties, propertyOf(avif("half-clear"), "auxC")],
        references: [{ type: "auxl", from: 2, to: [1] }],
        mdat,
      });
    // The witness: the alpha with bytes of its own is read and decoded.
    expect(
      await refusal(withAlpha(padded.length, Buffer.concat([padded, padded]))),
    ).toBe("made");
    events.length = 0;
    expect(await refusal(withAlpha(0, padded))).toBe("undecodable");
    expect(events).toEqual([]);
  });

  it("reads only the items its decoder reads", async () => {
    const junk = new Uint8Array(64).fill(0xff);
    const items = (primary: number): Parameters<typeof assembled>[0] => ({
      primary,
      items: [
        {
          id: 1,
          type: "av01",
          extents: [[0, payload.length]],
          properties: [1, 2, 3],
        },
        ...Array.from({ length: 50 }, (_, at) => ({
          id: at + 2,
          type: "av01",
          extents: [[payload.length, junk.length]] as const,
          properties: [1, 2, 3],
        })),
      ],
      properties,
      mdat: Buffer.concat([payload, junk]),
    });
    expect(await refusal(assembled(items(1)))).toBe("made");
    // The witness: an item of junk that is decoded is read, and refused.
    events.length = 0;
    expect(await refusal(assembled(items(2)))).toBe("undecodable");
    expect(events).toEqual([]);
  });

  it("reads each tile of a grid", async () => {
    const grid = avif("grid-2x2");
    const tileSize = Buffer.from(ispe(64, 64));
    const at = Buffer.from(grid).indexOf(tileSize);
    expect(at).toBeGreaterThan(0);
    const smallTiles = grid.slice();
    smallTiles.set(ispe(32, 32), at);
    expect(await refusal(smallTiles)).toBe("undecodable");
    expect(events).toEqual([]);
  });

  it("is refused when its item holds more frames than four layers", async () => {
    const frame = obuOf(payload, 6);
    const frames = (count: number): Uint8Array =>
      rebuilt(small, {
        payload: Buffer.concat([
          payload,
          ...Array.from({ length: count - 1 }, () => frame),
        ]),
      });
    expect(await refusal(frames(5))).toBe("undecodable");
    expect(await refusal(frames(3000))).toBe("undecodable");
    expect(events).toEqual([]);
    // The witness: four frames, one a layer at most, reach the decoder.
    await refusal(frames(4));
    expect(events).toEqual(["start", "decode"]);
  });
});
