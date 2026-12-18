class Malformed extends Error {
  override name = "Malformed";
}

class Oversized extends Error {
  override name = "Oversized";
}

export interface RebuiltAvif {
  readonly file: Uint8Array;
  // Exif orientations, applied in the order the primary item's `ipma` lists them.
  readonly orientations: readonly number[];
}

interface Box {
  readonly type: string;
  readonly body: number;
  readonly end: number;
}

interface Property {
  readonly box: Box;
  readonly essential: boolean;
}

// A picture's header holds a few dozen boxes.
const maxBoxes = 256;
const maxItems = 8;

class Reader {
  private boxCount = 0;
  readonly view: DataView;

  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  need(at: number, length: number, end: number): void {
    if (at < 0 || length < 0 || at + length > end) throw new Malformed();
  }

  u8(at: number, end: number): number {
    this.need(at, 1, end);
    return this.view.getUint8(at);
  }

  u16(at: number, end: number): number {
    this.need(at, 2, end);
    return this.view.getUint16(at);
  }

  u32(at: number, end: number): number {
    this.need(at, 4, end);
    return this.view.getUint32(at);
  }

  sized(at: number, size: number, end: number): number {
    if (size === 0) return 0;
    if (size === 2) return this.u16(at, end);
    if (size === 4) return this.u32(at, end);
    if (size === 8) {
      const value = this.u32(at, end) * 2 ** 32 + this.u32(at + 4, end);
      if (!Number.isSafeInteger(value)) throw new Malformed();
      return value;
    }
    throw new Malformed();
  }

  type(at: number, end: number): string {
    this.need(at, 4, end);
    return String.fromCharCode(...this.bytes.subarray(at, at + 4));
  }

  // Boxes that fill `from` to `to` exactly; anything left over is malformed.
  boxes(from: number, to: number): Box[] {
    const found: Box[] = [];
    for (let at = from; at < to;) {
      this.boxCount += 1;
      if (this.boxCount > maxBoxes) throw new Malformed();
      let size = this.u32(at, to);
      const type = this.type(at + 4, to);
      let body = at + 8;
      if (size === 1) {
        size = this.sized(at + 8, 8, to);
        body = at + 16;
      } else if (size === 0) {
        size = to - at;
      }
      if (size < body - at || at + size > to) throw new Malformed();
      found.push({ type, body, end: at + size });
      at += size;
    }
    return found;
  }
}

function only(boxes: readonly Box[], type: string): Box | undefined {
  const found = boxes.filter((one) => one.type === type);
  if (found.length > 1) throw new Malformed();
  return found[0];
}

function required(boxes: readonly Box[], type: string): Box {
  const found = only(boxes, type);
  if (found === undefined) throw new Malformed();
  return found;
}

// `null` for an item stored in any way but one extent of the file.
type Extent = { readonly offset: number; readonly length: number } | null;

const fieldSizes = new Set([0, 4, 8]);

function itemLocations(read: Reader, iloc: Box): Map<number, Extent> {
  const { body, end } = iloc;
  const version = read.u8(body, end);
  const sizes = read.u8(body + 4, end);
  const more = read.u8(body + 5, end);
  const offsetSize = sizes >> 4;
  const lengthSize = sizes & 15;
  const baseSize = more >> 4;
  if (version > 1) throw new Malformed();
  if (![offsetSize, lengthSize, baseSize].every((one) => fieldSizes.has(one))) {
    throw new Malformed();
  }
  // libavif 1.0.1 reads the low nibble as reserved in every version, so an
  // index in version 1 is read differently by it and by this reader.
  if (version === 1 && (baseSize !== 0 || (more & 15) !== 0)) {
    throw new Malformed();
  }
  let at = body + 6;
  const field = (size: number): number => {
    const value = read.sized(at, size, end);
    at += size;
    return value;
  };
  const count = field(2);
  if (count > maxItems) throw new Malformed();
  const items = new Map<number, Extent>();
  for (let item = 0; item < count; item += 1) {
    const id = field(2);
    const method = version === 1 ? field(2) & 15 : 0;
    const reference = field(2);
    const base = field(baseSize);
    const extents = field(2);
    if (extents * (offsetSize + lengthSize) > end - at) throw new Malformed();
    let extent: Extent = null;
    for (let index = 0; index < extents; index += 1) {
      const offset = base + field(offsetSize);
      const length = field(lengthSize);
      extent = { offset, length };
    }
    if (items.has(id)) throw new Malformed();
    const single = extents === 1 && method === 0 && reference === 0;
    items.set(id, single ? extent : null);
  }
  return items;
}

function itemTypes(read: Reader, iinf: Box): Map<number, string> {
  const version = read.u8(iinf.body, iinf.end);
  const start = iinf.body + 4 + (version === 0 ? 2 : 4);
  read.need(start, 0, iinf.end);
  const entries = read.boxes(start, iinf.end);
  if (entries.length > maxItems) throw new Malformed();
  const types = new Map<number, string>();
  for (const infe of entries) {
    if (infe.type !== "infe") throw new Malformed();
    const entry = read.u8(infe.body, infe.end);
    if (entry !== 2 && entry !== 3) throw new Malformed();
    const id =
      entry === 2
        ? read.u16(infe.body + 4, infe.end)
        : read.u32(infe.body + 4, infe.end);
    const typeAt = infe.body + (entry === 2 ? 8 : 10);
    if (types.has(id)) throw new Malformed();
    types.set(id, read.type(typeAt, infe.end));
  }
  return types;
}

interface Reference {
  readonly type: string;
  readonly from: number;
  readonly to: readonly number[];
}

function itemReferences(read: Reader, iref: Box | undefined): Reference[] {
  if (iref === undefined) return [];
  const version = read.u8(iref.body, iref.end);
  if (version > 1) throw new Malformed();
  const idSize = version === 0 ? 2 : 4;
  const references = read.boxes(iref.body + 4, iref.end);
  if (references.length > maxItems) throw new Malformed();
  return references.map(({ type, body, end }) => {
    const from = read.sized(body, idSize, end);
    const count = read.u16(body + idSize, end);
    if (count === 0 || count > maxItems) throw new Malformed();
    const to = Array.from({ length: count }, (_, at) =>
      read.sized(body + idSize + 2 + at * idSize, idSize, end),
    );
    return { type, from, to };
  });
}

const named = (reference: Reference): number | undefined =>
  reference.to.length === 1 ? reference.to[0] : undefined;

function itemProperties(
  read: Reader,
  ipco: Box,
  ipmas: readonly Box[],
): Map<number, Property[]> {
  const properties = read.boxes(ipco.body, ipco.end);
  const items = new Map<number, Property[]>();
  for (const ipma of ipmas) {
    const version = read.u8(ipma.body, ipma.end);
    const wide = (read.u8(ipma.body + 3, ipma.end) & 1) === 1;
    let at = ipma.body + 8;
    for (let entry = read.u32(ipma.body + 4, ipma.end); entry > 0; entry -= 1) {
      if (items.size === maxItems) throw new Malformed();
      const id =
        version === 0 ? read.u16(at, ipma.end) : read.u32(at, ipma.end);
      at += version === 0 ? 2 : 4;
      const count = read.u8(at, ipma.end);
      at += 1;
      if (items.has(id)) throw new Malformed();
      const listed: Property[] = [];
      for (let association = 0; association < count; association += 1) {
        const value = wide ? read.u16(at, ipma.end) : read.u8(at, ipma.end);
        at += wide ? 2 : 1;
        const index = value & (wide ? 0x7fff : 0x7f);
        if (index === 0) continue;
        const box = properties[index - 1];
        if (box === undefined) throw new Malformed();
        listed.push({ box, essential: value >= (wide ? 0x8000 : 0x80) });
      }
      items.set(id, listed);
    }
  }
  return items;
}

class Bits {
  private at = 0;

  constructor(private readonly bytes: Uint8Array) {}

  read(count: number): number {
    let value = 0;
    for (let bit = 0; bit < count; bit += 1, this.at += 1) {
      const byte = this.bytes[this.at >> 3];
      if (byte === undefined) throw new Malformed();
      value = value * 2 + ((byte >> (7 - (this.at & 7))) & 1);
    }
    return value;
  }

  uvlc(): void {
    let zeros = 0;
    while (this.read(1) === 0) {
      zeros += 1;
      if (zeros >= 32) return;
    }
    this.read(zeros);
  }
}

interface SequenceHeader {
  readonly largest: readonly [number, number];
  readonly matrix: number;
  readonly fullRange: boolean;
  readonly yuv444: boolean;
  readonly monochrome: boolean;
}

// AV1 sequence_header_obu() and color_config(), sections 5.5 and 5.5.2 of the
// AV1 Bitstream Specification.
function sequenceHeader(body: Uint8Array): SequenceHeader {
  const bits = new Bits(body);
  const profile = bits.read(3);
  if (profile > 2) throw new Malformed();
  bits.read(1);
  const reduced = bits.read(1) === 1;
  if (reduced) {
    bits.read(5);
  } else {
    let decoderModel = false;
    let delayLength = 0;
    if (bits.read(1) === 1) {
      bits.read(64);
      if (bits.read(1) === 1) bits.uvlc();
      decoderModel = bits.read(1) === 1;
      if (decoderModel) {
        delayLength = bits.read(5) + 1;
        bits.read(42);
      }
    }
    const displayDelay = bits.read(1) === 1;
    for (let point = bits.read(5); point >= 0; point -= 1) {
      bits.read(12);
      if (bits.read(5) > 7) bits.read(1);
      if (decoderModel && bits.read(1) === 1) bits.read(delayLength * 2 + 1);
      if (displayDelay && bits.read(1) === 1) bits.read(4);
    }
  }
  const widthBits = bits.read(4) + 1;
  const heightBits = bits.read(4) + 1;
  const largest = [
    bits.read(widthBits) + 1,
    bits.read(heightBits) + 1,
  ] as const;
  if (!reduced && bits.read(1) === 1) bits.read(7);
  bits.read(3);
  if (!reduced) {
    bits.read(4);
    const orderHint = bits.read(1) === 1;
    if (orderHint) bits.read(2);
    const screenContent = bits.read(1) === 1 ? 2 : bits.read(1);
    if (screenContent > 0 && bits.read(1) === 0) bits.read(1);
    if (orderHint) bits.read(3);
  }
  bits.read(3);
  const highBitDepth = bits.read(1) === 1;
  const twelveBit = profile === 2 && highBitDepth && bits.read(1) === 1;
  const monochrome = profile !== 1 && bits.read(1) === 1;
  let [primaries, transfer, matrix] = [2, 2, 2];
  if (bits.read(1) === 1) {
    [primaries, transfer, matrix] = [bits.read(8), bits.read(8), bits.read(8)];
  }
  if (monochrome) {
    const fullRange = bits.read(1) === 1;
    return { largest, matrix, fullRange, yuv444: false, monochrome };
  }
  if (primaries === 1 && transfer === 13 && matrix === 0) {
    return { largest, matrix, fullRange: true, yuv444: true, monochrome };
  }
  const fullRange = bits.read(1) === 1;
  let yuv444 = profile === 1;
  if (profile === 2 && twelveBit) yuv444 = bits.read(1) === 0;
  return { largest, matrix, fullRange, yuv444, monochrome };
}

function checkedArea(width: number, height: number, maxPixels: number): void {
  if (width === 0 || height === 0) throw new Malformed();
  if (width * height > maxPixels) throw new Oversized();
}

const obuSequenceHeader = 1;
const obuTemporalDelimiter = 2;
const obuFrameHeader = 3;
const obuTileGroup = 4;
const obuFrame = 6;

// A tile group holds a tile or more, and a frame at most MAX_TILE_COLS by
// MAX_TILE_ROWS tiles (AV1 spec, section 3).
const maxTileGroups = 64 * 64;

interface StillPicture {
  readonly data: Uint8Array;
  readonly sequence: SequenceHeader;
}

// The OBUs of one still picture, each carrying its size, written anew: an empty
// temporal delimiter if one comes first, one sequence header, which allows no
// frame larger than the item claims, and one frame, as an OBU_FRAME or an
// OBU_FRAME_HEADER with its tile groups after it. Every other OBU is left out.
function stillPicture(
  data: Uint8Array,
  [width, height]: readonly [number, number],
  maxPixels: number,
): StillPicture {
  const kept: Uint8Array[] = [];
  let sequence: { body: Uint8Array; header: SequenceHeader } | undefined;
  let frame: number | undefined;
  let tileGroups = 0;
  for (let at = 0; at < data.length;) {
    const start = at;
    const header = data[at] ?? 0;
    // The forbidden and reserved bits clear, and obu_has_size_field set.
    if ((header & 0x83) !== 0x02) throw new Malformed();
    at += (header & 0b100) === 0 ? 1 : 2;
    let size = 0;
    for (let byte = 0; ; byte += 1) {
      const next = data[at];
      if (next === undefined || byte === 8) throw new Malformed();
      at += 1;
      size += (next & 0x7f) * 2 ** (7 * byte);
      if ((next & 0x80) === 0) break;
    }
    if (at + size > data.length) throw new Malformed();
    const obu = data.subarray(start, at + size);
    const body = data.subarray(at, at + size);
    at += size;
    switch (header >> 3) {
      case obuTemporalDelimiter:
        if (start !== 0) throw new Malformed();
        kept.push(Uint8Array.of(0x12, 0x00));
        break;
      case obuSequenceHeader:
        if (sequence === undefined) {
          const parsed = sequenceHeader(body);
          const [frameWidth, frameHeight] = parsed.largest;
          if (frameWidth > width || frameHeight > height) {
            checkedArea(frameWidth, frameHeight, maxPixels);
            throw new Malformed();
          }
          sequence = { body, header: parsed };
          kept.push(obu);
        } else if (!sameBytes(body, sequence.body)) {
          throw new Malformed();
        }
        break;
      case obuFrameHeader:
      case obuFrame:
        if (sequence === undefined || frame !== undefined) {
          throw new Malformed();
        }
        frame = header >> 3;
        kept.push(obu);
        break;
      case obuTileGroup:
        tileGroups += 1;
        if (frame !== obuFrameHeader || tileGroups > maxTileGroups) {
          throw new Malformed();
        }
        kept.push(obu);
        break;
    }
  }
  if (sequence === undefined || frame === undefined) throw new Malformed();
  return {
    data: joined(kept),
    sequence: sequence.header,
  };
}

function sameBytes(one: Uint8Array, other: Uint8Array): boolean {
  return (
    one.length === other.length && one.every((byte, at) => byte === other[at])
  );
}

// libavif 1.0.1 converts these to RGB (`avifPrepareReformatState`);
// `@jsquash/avif` 2.1.1 ignores a failed conversion and returns uninitialized
// memory as the picture.
const convertibleMatrices = new Set([1, 2, 4, 5, 6, 7, 9, 12]);

// libavif 1.0.1 takes the matrix coefficients and range from the nclx `colr`,
// or from the sequence header without one, and the subsampling from the frame.
function checkConvertible(
  sequence: SequenceHeader,
  colr: Uint8Array | undefined,
): void {
  const matrix =
    colr === undefined
      ? sequence.matrix
      : (colr[8] ?? 0) * 256 + (colr[9] ?? 0);
  const fullRange =
    colr === undefined ? sequence.fullRange : ((colr[10] ?? 0) & 0x80) !== 0;
  if (convertibleMatrices.has(matrix)) return;
  if (matrix === 0 && (sequence.yuv444 || sequence.monochrome)) return;
  if (matrix === 8 && fullRange) return;
  throw new Malformed();
}

const alphaUrns = new Set([
  "urn:mpeg:mpegB:cicp:systems:auxiliary:alpha",
  "urn:mpeg:hevc:2015:auxid:1",
]);
const longestAlphaUrn = Math.max(...[...alphaUrns].map((one) => one.length));

// Read here and written anew, or applied here.
const understood = new Set(["ispe", "av1C", "pixi", "colr", "auxC"]);
const orientation = new Set(["irot", "imir"]);
// A crop, which is not applied.
const dropped = new Set(["clap"]);
const layered = new Set(["a1lx", "lsel", "a1op"]);

interface Av1Item {
  // The OBUs the decoder is given, and the length of the extent they came from.
  readonly data: Uint8Array;
  readonly stored: number;
  readonly sequence: SequenceHeader;
  readonly size: readonly [number, number];
  readonly av1C: Uint8Array;
  readonly pixi: Uint8Array | undefined;
  readonly colr: Uint8Array | undefined;
  readonly auxC: string | undefined;
  readonly properties: readonly Property[];
}

function av1Item(
  read: Reader,
  extent: Extent | undefined,
  type: string | undefined,
  properties: readonly Property[],
  maxPixels: number,
): Av1Item {
  if (type !== "av01" || extent === undefined || extent === null) {
    throw new Malformed();
  }
  for (const { box, essential } of properties) {
    if (layered.has(box.type)) throw new Malformed();
    const known =
      understood.has(box.type) ||
      orientation.has(box.type) ||
      dropped.has(box.type);
    if (essential && !known) throw new Malformed();
  }
  const boxes = properties.map((one) => one.box);
  const ispe = required(boxes, "ispe");
  const size = [
    read.u32(ispe.body + 4, ispe.end),
    read.u32(ispe.body + 8, ispe.end),
  ] as const;
  checkedArea(...size, maxPixels);
  const av1C = required(boxes, "av1C");
  read.need(av1C.body, 4, av1C.end);
  if (read.u8(av1C.body, av1C.end) !== 0x81) throw new Malformed();
  const pixi = only(boxes, "pixi");
  let channels: Uint8Array | undefined;
  if (pixi !== undefined) {
    if (read.u8(pixi.body, pixi.end) !== 0) throw new Malformed();
    const count = read.u8(pixi.body + 4, pixi.end);
    if (count === 0 || count > 3) throw new Malformed();
    read.need(pixi.body + 5, count, pixi.end);
    channels = read.bytes.slice(pixi.body + 4, pixi.body + 5 + count);
  }
  const nclx = boxes.filter(
    (one) => one.type === "colr" && read.type(one.body, one.end) === "nclx",
  );
  if (nclx.length > 1) throw new Malformed();
  let colr: Uint8Array | undefined;
  if (nclx[0] !== undefined) {
    read.need(nclx[0].body, 11, nclx[0].end);
    colr = read.bytes.slice(nclx[0].body, nclx[0].body + 11);
    colr[10] = (colr[10] ?? 0) & 0x80;
  }
  const auxC = only(boxes, "auxC");
  let urn: string | undefined;
  if (auxC !== undefined) {
    const text = read.bytes.subarray(auxC.body + 4, auxC.end);
    if (text.length > longestAlphaUrn + 1) throw new Malformed();
    const length = text.indexOf(0);
    if (length < 0) throw new Malformed();
    urn = new TextDecoder().decode(text.subarray(0, length));
  }
  const { offset, length } = extent;
  read.need(offset, length, read.bytes.length);
  const { data, sequence } = stillPicture(
    read.bytes.subarray(offset, offset + length),
    size,
    maxPixels,
  );
  return {
    data,
    stored: length,
    sequence,
    size,
    av1C: read.bytes.slice(av1C.body, av1C.body + 4),
    pixi: channels,
    colr,
    auxC: urn,
    properties,
  };
}

const exifOrientation: Record<string, Record<number, number>> = {
  irot: { 0: 1, 1: 8, 2: 3, 3: 6 },
  imir: { 0: 4, 1: 2 },
};

export function rebuiltAvif(
  bytes: Uint8Array,
  maxPixels: number,
): RebuiltAvif | "undecodable" | "too_large_dimensions" {
  try {
    return rebuilt(new Reader(bytes), maxPixels);
  } catch (error) {
    if (error instanceof Oversized) return "too_large_dimensions";
    if (error instanceof Malformed) return "undecodable";
    throw error;
  }
}

const topLevel = new Set(["ftyp", "meta", "mdat", "free", "skip", "moov"]);

function rebuilt(read: Reader, maxPixels: number): RebuiltAvif {
  const end = read.bytes.length;
  const top = read.boxes(0, end);
  if (top[0]?.type !== "ftyp") throw new Malformed();
  if (top.some((one) => !topLevel.has(one.type))) throw new Malformed();
  const meta = required(top, "meta");
  only(top, "ftyp");
  only(top, "moov");
  if (read.u8(meta.body, meta.end) !== 0) throw new Malformed();
  const inMeta = read.boxes(meta.body + 4, meta.end);
  const hdlr = required(inMeta, "hdlr");
  if (read.type(hdlr.body + 8, hdlr.end) !== "pict") throw new Malformed();
  const pitm = required(inMeta, "pitm");
  const primary =
    read.u8(pitm.body, pitm.end) === 0
      ? read.u16(pitm.body + 4, pitm.end)
      : read.u32(pitm.body + 4, pitm.end);
  const locations = itemLocations(read, required(inMeta, "iloc"));
  const types = itemTypes(read, required(inMeta, "iinf"));
  const references = itemReferences(read, only(inMeta, "iref"));
  const iprp = required(inMeta, "iprp");
  const inIprp = read.boxes(iprp.body, iprp.end);
  const properties = itemProperties(
    read,
    required(inIprp, "ipco"),
    inIprp.filter((one) => one.type === "ipma"),
  );
  const item = (id: number): Av1Item =>
    av1Item(
      read,
      locations.get(id),
      types.get(id),
      properties.get(id) ?? [],
      maxPixels,
    );
  const color = item(primary);
  if (color.auxC !== undefined) throw new Malformed();
  checkConvertible(color.sequence, color.colr);
  const auxl = references.filter((one) => one.type === "auxl");
  if (auxl.length > 1) throw new Malformed();
  let alpha: Av1Item | undefined;
  if (auxl[0] !== undefined) {
    const { from } = auxl[0];
    if (named(auxl[0]) !== primary || from === primary) throw new Malformed();
    alpha = item(from);
    if (!alphaUrns.has(alpha.auxC ?? "")) throw new Malformed();
    if (alpha.size.join() !== color.size.join()) throw new Malformed();
    if (color.stored + alpha.stored > end) throw new Malformed();
  }
  const premultiplied =
    alpha !== undefined &&
    references.some(
      (one) =>
        one.type === "prem" &&
        one.from === primary &&
        named(one) === auxl[0]?.from,
    );
  return {
    file: written(color, alpha, premultiplied),
    orientations: color.properties.flatMap(({ box }) => {
      const table = exifOrientation[box.type];
      if (table === undefined) return [];
      const value = read.u8(box.body, box.end);
      return [table[box.type === "irot" ? value & 3 : value & 1] ?? 1];
    }),
  };
}

class Writer {
  private readonly parts: Uint8Array[] = [];

  bytes(...values: readonly (Uint8Array | string)[]): this {
    for (const value of values) {
      this.parts.push(
        typeof value === "string"
          ? Uint8Array.from(value, (one) => one.charCodeAt(0))
          : value,
      );
    }
    return this;
  }

  u8(...values: readonly number[]): this {
    return this.bytes(Uint8Array.from(values));
  }

  u16(value: number): this {
    return this.u8(value >> 8, value & 0xff);
  }

  u32(value: number): this {
    return this.u16(value >>> 16).u16(value & 0xffff);
  }

  done(): Uint8Array {
    return joined(this.parts);
  }
}

function joined(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function box(type: string, ...parts: readonly Uint8Array[]): Uint8Array {
  const body = joined(parts);
  return new Writer()
    .u32(8 + body.length)
    .bytes(type, body)
    .done();
}

const full = (
  type: string,
  version: number,
  ...parts: readonly Uint8Array[]
): Uint8Array => box(type, Uint8Array.of(version, 0, 0, 0), ...parts);

const be = (value: number, size: 2 | 4): Uint8Array =>
  size === 2 ? new Writer().u16(value).done() : new Writer().u32(value).done();

function itemPropertyBoxes(item: Av1Item, alpha: boolean): Uint8Array[] {
  const [width, height] = item.size;
  return [
    full("ispe", 0, be(width, 4), be(height, 4)),
    box("av1C", item.av1C),
    ...(item.pixi === undefined ? [] : [full("pixi", 0, item.pixi)]),
    ...(item.colr === undefined ? [] : [box("colr", item.colr)]),
    ...(alpha
      ? [
          full(
            "auxC",
            0,
            new Writer()
              .bytes("urn:mpeg:mpegB:cicp:systems:auxiliary:alpha")
              .u8(0)
              .done(),
          ),
        ]
      : []),
  ];
}

function written(
  color: Av1Item,
  alpha: Av1Item | undefined,
  premultiplied: boolean,
): Uint8Array {
  const items = alpha === undefined ? [color] : [color, alpha];
  const properties = items.map((one, at) => itemPropertyBoxes(one, at === 1));
  let index = 0;
  const ipma = full(
    "ipma",
    0,
    be(items.length, 4),
    ...properties.map((listed, at) =>
      new Writer()
        .u16(at + 1)
        .u8(listed.length)
        .u8(
          ...listed.map(() => {
            index += 1;
            return index;
          }),
        )
        .done(),
    ),
  );
  const references = [
    ...(alpha === undefined ? [] : [box("auxl", be(2, 2), be(1, 2), be(1, 2))]),
    ...(premultiplied ? [box("prem", be(1, 2), be(1, 2), be(2, 2))] : []),
  ];
  const meta = (mdat: number): Uint8Array => {
    let offset = mdat;
    return full(
      "meta",
      0,
      full(
        "hdlr",
        0,
        be(0, 4),
        new Writer().bytes("pict").done(),
        new Uint8Array(13),
      ),
      full("pitm", 0, be(1, 2)),
      full(
        "iloc",
        0,
        Uint8Array.of(0x44, 0),
        be(items.length, 2),
        ...items.map((one, at) => {
          const entry = new Writer()
            .u16(at + 1)
            .u16(0)
            .u16(1)
            .u32(offset)
            .u32(one.data.length)
            .done();
          offset += one.data.length;
          return entry;
        }),
      ),
      full(
        "iinf",
        0,
        be(items.length, 2),
        ...items.map((_, at) =>
          full(
            "infe",
            2,
            be(at + 1, 2),
            be(0, 2),
            new Writer().bytes("av01").u8(0).done(),
          ),
        ),
      ),
      ...(references.length === 0 ? [] : [full("iref", 0, ...references)]),
      box("iprp", box("ipco", ...properties.flat()), ipma),
    );
  };
  const ftyp = box(
    "ftyp",
    new Writer().bytes("avif").u32(0).bytes("avifmif1miaf").done(),
  );
  const header = ftyp.length + meta(0).length + 8;
  return new Writer()
    .bytes(ftyp, meta(header), box("mdat", ...items.map((one) => one.data)))
    .done();
}
