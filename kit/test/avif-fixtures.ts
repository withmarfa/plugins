import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * An AVIF from `pictures/`, each made with avifenc 1.4.2 (libaom 3.15.3) and
 * ImageMagick 7:
 *
 * - `quadrants-8bit`, `-10bit`, `-12bit`: 64 by 48, red, lime, blue and white
 *   quarters from the top left, from `magick -size 32x24 xc:red -size 32x24
 *   xc:lime +append ( -size 32x24 xc:blue -size 32x24 xc:white +append )
 *   -append`, by `avifenc -q 60 -s 6 -y 420` (8-bit) and `-d 10` and `-d 12`
 *   (4:4:4).
 * - `quadrants-grey`: the quadrants by `avifenc -q 60 -s 6 -y 400`, a grey
 *   picture of matrix coefficients 6.
 * - `half-clear`: 64 by 48, the left half red and the right half clear, from
 *   `magick -size 64x48 xc:none -fill red -draw "rectangle 0,0 31,47"`, by
 *   `avifenc -q 60 -s 6`.
 * - `animated`: three 64 by 48 frames, red, blue and lime, by `avifenc -q 60
 *   -s 6 --fps 10 red.png blue.png lime.png`.
 * - `flat-10000`: 10,000 by 10,000 of one blue, by `avifenc -s 10 -q 20 -y 420`.
 * - `exif-orientation-6`: the 8-bit quadrants with `--exif` naming orientation
 *   6, from which avifenc also writes `irot` 3.
 * - `layered-progressive`: the quadrants as two layers, one frame each, by
 *   `avifenc --progressive -q 60 -s 6`.
 * - `grid-2x2`: 128 by 128, red, lime, blue and white quarters of 64 by 64,
 *   each its own tile, by `avifenc -q 60 -s 6 -y 420 -g 2x2`.
 * - `flat-3000`: 3,000 by 3,000 of one blue, by `avifenc -s 10 -q 20 -y 420`.
 * - `tile-groups`: the quadrants at 128 by 96, by `avifenc -q 60 -s 6 -y 420
 *   --tilecolslog2 1 -a num-tile-groups=2`, which writes its frame as a frame
 *   header and two tile groups.
 * - `ictcp-sequence`: 64 by 48 from a 4:2:0 Y4M, by `avifenc -q 60 -s 6 --cicp
 *   1/13/14`, which writes matrix coefficients 14 in its `colr` and its
 *   sequence header.
 * - `gain-map`, `half-clear-gain-map`: the quadrants and `half-clear` with a
 *   gain map to themselves at `-evaluate multiply 0.7 -depth 16`, by
 *   avifgainmaputil 1.4.2 `combine base.png alternate.png out.avif
 *   --cicp-alternate 9/16/9 -q 60 -s 6`.
 */
export function avif(name: string): Uint8Array {
  return new Uint8Array(
    readFileSync(join(import.meta.dirname, "pictures", `${name}.avif`)),
  );
}

const u32 = (bytes: Uint8Array, at: number): number =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).readUInt32BE(
    at,
  );

interface Found {
  readonly type: string;
  readonly start: number;
  readonly body: number;
  readonly end: number;
}

function children(bytes: Uint8Array, from: number, to: number): Found[] {
  const found: Found[] = [];
  for (let at = from; at < to;) {
    const size = u32(bytes, at);
    found.push({
      type: Buffer.from(bytes.subarray(at + 4, at + 8)).toString("latin1"),
      start: at,
      body: at + 8,
      end: at + size,
    });
    at += size;
  }
  return found;
}

function child(
  bytes: Uint8Array,
  from: number,
  to: number,
  type: string,
): Found {
  const found = children(bytes, from, to).find((one) => one.type === type);
  if (found === undefined) throw new Error(`no ${type} box`);
  return found;
}

/** The type and body of each box at the top of a file. */
export const topBoxes = (
  bytes: Uint8Array,
): { readonly type: string; readonly body: Uint8Array }[] =>
  children(bytes, 0, bytes.length).map((one) => ({
    type: one.type,
    body: bytes.slice(one.body, one.end),
  }));

export const box = (type: string, ...parts: Uint8Array[]): Buffer => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};

export const be = (value: number, bytes: number): Buffer => {
  const out = Buffer.alloc(bytes);
  out.writeUIntBE(value, 0, bytes);
  return out;
};

interface Parts {
  /** The primary item's AV1 data, as `iloc` names it (one extent, in the file). */
  readonly payload: Uint8Array;
  /** The item's properties other than `ispe`, as avifenc wrote them. */
  readonly properties: Uint8Array[];
}

// Reads only what avifenc writes for one opaque still picture.
function parts(bytes: Uint8Array): Parts {
  const meta = child(bytes, 0, bytes.length, "meta");
  const iloc = child(bytes, meta.body + 4, meta.end, "iloc");
  // Version 0, four-byte offsets and lengths, one item with one extent.
  const offset = u32(bytes, iloc.body + 14);
  const length = u32(bytes, iloc.body + 18);
  const iprp = child(bytes, meta.body + 4, meta.end, "iprp");
  const ipco = child(bytes, iprp.body, iprp.end, "ipco");
  return {
    payload: bytes.slice(offset, offset + length),
    properties: children(bytes, ipco.body, ipco.end)
      .filter((one) => one.type !== "ispe")
      .map((one) => bytes.slice(one.start, one.end)),
  };
}

/** Item `id`'s data in a picture avifenc made of several items, each one extent. */
export function itemPayload(bytes: Uint8Array, id: number): Uint8Array {
  const meta = child(bytes, 0, bytes.length, "meta");
  const iloc = child(bytes, meta.body + 4, meta.end, "iloc");
  // Version 0, four-byte offsets and lengths, no base offset.
  for (let at = iloc.body + 8; at < iloc.end; at += 14) {
    if (u32(bytes, at) >>> 16 !== id) continue;
    const offset = u32(bytes, at + 6);
    return bytes.slice(offset, offset + u32(bytes, at + 10));
  }
  throw new Error(`no item ${String(id)}`);
}

/** The primary item's AV1 data of a picture avifenc made. */
export const payloadOf = (bytes: Uint8Array): Uint8Array =>
  parts(bytes).payload;

export type Transform = { readonly irot: number } | { readonly imir: number };

/**
 * A still AVIF of one item made from `source`'s AV1 data and properties, with
 * `size` as its `ispe`, `configObus` in its `av1C`, and `transforms` and then
 * `more` listed in its `ipma` in the order given.
 */
export function rebuilt(
  source: Uint8Array,
  options: {
    readonly size?: readonly [number, number];
    readonly payload?: Uint8Array;
    readonly configObus?: Uint8Array;
    readonly transforms?: readonly Transform[];
    readonly more?: readonly Uint8Array[];
  } = {},
): Uint8Array {
  const from = parts(source);
  const payload = options.payload ?? from.payload;
  const [width, height] = options.size ?? sequenceSize(payload);
  const properties = [
    box("ispe", be(0, 4), be(width, 4), be(height, 4)),
    ...from.properties.map((property) =>
      options.configObus !== undefined &&
      Buffer.from(property.subarray(4, 8)).toString("latin1") === "av1C"
        ? box("av1C", property.subarray(8, 12), options.configObus)
        : Buffer.from(property),
    ),
    ...(options.transforms ?? []).map((one) =>
      "irot" in one
        ? box("irot", Uint8Array.of(one.irot))
        : box("imir", Uint8Array.of(one.imir)),
    ),
    ...(options.more ?? []),
  ];
  const essential = new Set(["av1C", "irot", "imir", "clap", "xxxx"]);
  const ipma = box(
    "ipma",
    be(0, 4),
    be(1, 4),
    be(1, 2),
    Uint8Array.of(properties.length),
    Uint8Array.from(properties, (property, at) =>
      essential.has(property.subarray(4, 8).toString("latin1"))
        ? 0x80 | (at + 1)
        : at + 1,
    ),
  );
  const ftyp = box("ftyp", Buffer.from("avif\0\0\0\0avifmif1miaf", "latin1"));
  const meta = (offset: number): Buffer =>
    box(
      "meta",
      be(0, 4),
      box("hdlr", Buffer.alloc(8), Buffer.from("pict"), Buffer.alloc(13)),
      box("pitm", be(0, 4), be(1, 2)),
      box(
        "iloc",
        be(0, 4),
        Uint8Array.of(0x44, 0),
        be(1, 2),
        be(1, 2),
        be(0, 2),
        be(1, 2),
        be(offset, 4),
        be(payload.length, 4),
      ),
      box(
        "iinf",
        be(0, 4),
        be(1, 2),
        box(
          "infe",
          Uint8Array.of(2, 0, 0, 0),
          be(1, 2),
          be(0, 2),
          Buffer.from("av01\0"),
        ),
      ),
      box("iprp", box("ipco", ...properties), ipma),
    );
  const length = meta(0).length;
  return new Uint8Array(
    Buffer.concat([ftyp, meta(ftyp.length + length + 8), box("mdat", payload)]),
  );
}

// Sized OBUs, as avifenc writes them, read up to the first sequence header.
function sequenceHeader(payload: Uint8Array): {
  obu: Uint8Array;
  body: Uint8Array;
} {
  for (let start = 0; start < payload.length;) {
    const header = payload[start] ?? 0;
    if ((header & 0b110) !== 0b010) throw new Error("an OBU without a size");
    let size = 0;
    let at = start + 1;
    for (let shift = 0; ; shift += 7) {
      const byte = payload[at] ?? 0;
      at += 1;
      size += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) break;
    }
    if (header >> 3 === 1) {
      return {
        obu: payload.slice(start, at + size),
        body: payload.slice(at, at + size),
      };
    }
    start = at + size;
  }
  throw new Error("no sequence header");
}

/** The first whole sequence header OBU in AV1 data. */
export const sequenceHeaderObu = (payload: Uint8Array): Uint8Array =>
  sequenceHeader(payload).obu;

// Reads the reduced still picture header avifenc writes for one picture.
function sequenceSize(payload: Uint8Array): [number, number] {
  const { body } = sequenceHeader(payload);
  let bit = 0;
  const read = (count: number): number => {
    let value = 0;
    for (let at = 0; at < count; at += 1, bit += 1) {
      value = value * 2 + (((body[bit >> 3] ?? 0) >> (7 - (bit & 7))) & 1);
    }
    return value;
  };
  read(4);
  if (read(1) !== 1) throw new Error("not a reduced still picture header");
  read(5);
  const widthBits = read(4) + 1;
  const heightBits = read(4) + 1;
  return [read(widthBits) + 1, read(heightBits) + 1];
}

/**
 * `bytes` with the property `type` made a `free` box that is not essential, so
 * a reader passes over it; the length of the file is unchanged.
 */
export function withoutProperty(bytes: Uint8Array, type: string): Uint8Array {
  const out = bytes.slice();
  const meta = child(out, 0, out.length, "meta");
  const iprp = child(out, meta.body + 4, meta.end, "iprp");
  const ipco = child(out, iprp.body, iprp.end, "ipco");
  const index =
    children(out, ipco.body, ipco.end).findIndex((one) => one.type === type) +
    1;
  const property = child(out, ipco.body, ipco.end, type);
  out.set(Buffer.from("free"), property.start + 4);
  const ipma = child(out, iprp.body, iprp.end, "ipma");
  // Version 0 and one-byte indexes, as avifenc writes them.
  let at = ipma.body + 8;
  for (let entries = u32(out, ipma.body + 4); entries > 0; entries -= 1) {
    const count = out[at + 2] ?? 0;
    at += 3;
    for (const end = at + count; at < end; at += 1) {
      if (((out[at] ?? 0) & 0x7f) === index) out[at] = index;
    }
  }
  return out;
}

// Each whole OBU in AV1 data whose OBUs all carry their size.
function obus(payload: Uint8Array): Uint8Array[] {
  const found: Uint8Array[] = [];
  for (let start = 0; start < payload.length;) {
    let at = start + 1;
    let size = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = payload[at] ?? 0;
      at += 1;
      size += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) break;
    }
    found.push(payload.slice(start, at + size));
    start = at + size;
  }
  return found;
}

/** The first OBU of `type` in AV1 data. */
export function obuOf(payload: Uint8Array, type: number): Uint8Array {
  const found = obus(payload).find((one) => (one[0] ?? 0) >> 3 === type);
  if (found === undefined) throw new Error(`no OBU of type ${String(type)}`);
  return found;
}

/** A padding OBU (type 15) of `length` bytes in all, from 3 to 16,386. */
export function paddingObu(length: number): Uint8Array {
  const body = length - 3;
  if (body < 0 || body >= 2 ** 14) throw new Error("no such padding");
  const obu = new Uint8Array(length);
  obu.set([(15 << 3) | 0b010, 0x80 | (body & 0x7f), body >> 7]);
  // A padding payload ends in trailing bits (AV1 spec 5.3.1); libaom 3.15 refuses one that does not.
  if (body > 0) obu[length - 1] = 0x80;
  return obu;
}

/** The whole property box `type` of a picture avifenc made. */
export function propertyOf(bytes: Uint8Array, type: string): Uint8Array {
  const meta = child(bytes, 0, bytes.length, "meta");
  const iprp = child(bytes, meta.body + 4, meta.end, "iprp");
  const ipco = child(bytes, iprp.body, iprp.end, "ipco");
  const found = child(bytes, ipco.body, ipco.end, type);
  return bytes.slice(found.start, found.end);
}

export const ispe = (width: number, height: number): Buffer =>
  box("ispe", be(0, 4), be(width, 4), be(height, 4));

export interface BuiltItem {
  readonly id: number;
  readonly type: string;
  /** Each extent's offset into the body of `mdat`, and its length. */
  readonly extents: readonly (readonly [number, number])[];
  /** Indexes into `properties`, from 1. */
  readonly properties?: readonly number[];
}

/**
 * An AVIF of the items given, with their data in one `mdat`. `iloc` and
 * `iref`, when given, are the whole box in place of the one made; with
 * `ipmaEach`, each item's properties are listed in an `ipma` of its own.
 */
export function assembled(options: {
  readonly primary: number;
  readonly items: readonly BuiltItem[];
  readonly properties: readonly Uint8Array[];
  readonly references?: readonly {
    readonly type: string;
    readonly from: number;
    readonly to: readonly number[];
  }[];
  readonly mdat: Uint8Array;
  readonly iloc?: Uint8Array;
  readonly iref?: Uint8Array;
  readonly ipmaEach?: boolean;
}): Uint8Array {
  const { items } = options;
  const iloc = (mdat: number): Uint8Array =>
    options.iloc ??
    box(
      "iloc",
      be(0, 4),
      Uint8Array.of(0x44, 0),
      be(items.length, 2),
      ...items.flatMap((item) => [
        be(item.id, 2),
        be(0, 2),
        be(item.extents.length, 2),
        ...item.extents.flatMap(([offset, length]) => [
          be(mdat + offset, 4),
          be(length, 4),
        ]),
      ]),
    );
  const listed = items.filter((item) => item.properties !== undefined);
  const ipma = (entries: readonly BuiltItem[]): Buffer =>
    box(
      "ipma",
      be(0, 4),
      be(entries.length, 4),
      ...entries.map((item) => {
        const indexes = item.properties ?? [];
        return Buffer.concat([
          be(item.id, 2),
          Uint8Array.of(indexes.length, ...indexes),
        ]);
      }),
    );
  const meta = (mdat: number): Buffer =>
    box(
      "meta",
      be(0, 4),
      box("hdlr", Buffer.alloc(8), Buffer.from("pict"), Buffer.alloc(13)),
      box("pitm", be(0, 4), be(options.primary, 2)),
      iloc(mdat),
      box(
        "iinf",
        be(0, 4),
        be(items.length, 2),
        ...items.map((item) =>
          box(
            "infe",
            Uint8Array.of(2, 0, 0, 0),
            be(item.id, 2),
            be(0, 2),
            Buffer.from(`${item.type}\0`, "latin1"),
          ),
        ),
      ),
      ...(options.iref !== undefined
        ? [options.iref]
        : options.references === undefined
          ? []
          : [
              box(
                "iref",
                be(0, 4),
                ...options.references.map((one) =>
                  box(
                    one.type,
                    be(one.from, 2),
                    be(one.to.length, 2),
                    ...one.to.map((to) => be(to, 2)),
                  ),
                ),
              ),
            ]),
      box(
        "iprp",
        box("ipco", ...options.properties),
        ...(options.ipmaEach === true
          ? listed.map((item) => ipma([item]))
          : [ipma(listed)]),
      ),
    );
  const ftyp = box("ftyp", Buffer.from("avif\0\0\0\0avifmif1miaf", "latin1"));
  const at = ftyp.length + meta(0).length + 8;
  return new Uint8Array(
    Buffer.concat([ftyp, meta(at), box("mdat", options.mdat)]),
  );
}

/**
 * `bytes` with the matrix coefficients and range of its `colr` of type `nclx`
 * set; the length of the file is unchanged.
 */
export function withMatrix(
  bytes: Uint8Array,
  matrix: number,
  fullRange: boolean,
): Uint8Array {
  const out = Buffer.from(bytes);
  const at = out.indexOf("nclx");
  if (at < 0) throw new Error("no nclx colr");
  out.writeUInt16BE(matrix, at + 8);
  out[at + 10] = fullRange ? 0x80 : 0;
  return new Uint8Array(out);
}
