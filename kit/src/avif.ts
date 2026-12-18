class Malformed extends Error {
  override name = "Malformed";
}

class Oversized extends Error {
  override name = "Oversized";
}

export interface AvifLayout {
  /**
   * The Exif orientations that turn the decoded picture upright, applied in
   * order: the primary item's `irot` and `imir`, as its `ipma` lists them.
   */
  readonly orientations: readonly number[];
}

interface Box {
  readonly type: string;
  readonly body: number;
  readonly end: number;
}

interface Extent {
  readonly method: number;
  readonly offset: number;
  readonly length: number;
}

const maxBoxes = 4096;

class Reader {
  private boxCount = 0;
  readonly view: DataView;

  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  need(at: number, length: number, end = this.bytes.length): void {
    if (at < 0 || length < 0 || at + length > end) throw new Malformed();
  }

  u8(at: number, end?: number): number {
    this.need(at, 1, end);
    return this.view.getUint8(at);
  }

  u16(at: number, end?: number): number {
    this.need(at, 2, end);
    return this.view.getUint16(at);
  }

  u32(at: number, end?: number): number {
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

  type(at: number): string {
    this.need(at, 4);
    return String.fromCharCode(...this.bytes.subarray(at, at + 4));
  }

  // Boxes that fill `from` to `to` exactly; anything left over is malformed.
  boxes(from: number, to: number): Box[] {
    const found: Box[] = [];
    for (let at = from; at < to;) {
      this.boxCount += 1;
      if (this.boxCount > maxBoxes) throw new Malformed();
      let size = this.u32(at, to);
      const type = this.type(at + 4);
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

function itemLocations(read: Reader, iloc: Box): Map<number, Extent[]> {
  const version = read.u8(iloc.body, iloc.end);
  if (version > 2) throw new Malformed();
  const sizes = read.u8(iloc.body + 4, iloc.end);
  const more = read.u8(iloc.body + 5, iloc.end);
  const offsetSize = sizes >> 4;
  const lengthSize = sizes & 15;
  const baseSize = more >> 4;
  const indexSize = version === 0 ? 0 : more & 15;
  let at = iloc.body + 6;
  const field = (size: number): number => {
    const value = read.sized(at, size, iloc.end);
    at += size;
    return value;
  };
  const count = field(version === 2 ? 4 : 2);
  const items = new Map<number, Extent[]>();
  for (let item = 0; item < count; item += 1) {
    const id = field(version === 2 ? 4 : 2);
    const method = version === 0 ? 0 : field(2) & 15;
    if (field(2) !== 0) throw new Malformed();
    const base = field(baseSize);
    const extents: Extent[] = [];
    for (let extent = field(2); extent > 0; extent -= 1) {
      field(indexSize);
      const offset = base + field(offsetSize);
      const length = field(lengthSize);
      extents.push({ method, offset, length });
    }
    if (items.has(id)) throw new Malformed();
    items.set(id, extents);
  }
  return items;
}

function itemTypes(read: Reader, iinf: Box): Map<number, string> {
  const version = read.u8(iinf.body, iinf.end);
  const start = iinf.body + 4 + (version === 0 ? 2 : 4);
  read.need(start, 0, iinf.end);
  const types = new Map<number, string>();
  for (const infe of read.boxes(start, iinf.end)) {
    if (infe.type !== "infe") continue;
    const entry = read.u8(infe.body, infe.end);
    if (entry !== 2 && entry !== 3) throw new Malformed();
    const id =
      entry === 2
        ? read.u16(infe.body + 4, infe.end)
        : read.u32(infe.body + 4, infe.end);
    const typeAt = infe.body + (entry === 2 ? 8 : 10);
    read.need(typeAt, 4, infe.end);
    if (types.has(id)) throw new Malformed();
    types.set(id, read.type(typeAt));
  }
  return types;
}

function itemProperties(
  read: Reader,
  ipco: Box,
  ipmas: readonly Box[],
): Map<number, Box[]> {
  const properties = read.boxes(ipco.body, ipco.end);
  const items = new Map<number, Box[]>();
  for (const ipma of ipmas) {
    const version = read.u8(ipma.body, ipma.end);
    const wide = (read.u8(ipma.body + 3, ipma.end) & 1) === 1;
    let at = ipma.body + 8;
    for (let entry = read.u32(ipma.body + 4, ipma.end); entry > 0; entry -= 1) {
      const id =
        version === 0 ? read.u16(at, ipma.end) : read.u32(at, ipma.end);
      at += version === 0 ? 2 : 4;
      const count = read.u8(at, ipma.end);
      at += 1;
      if (items.has(id)) throw new Malformed();
      const listed: Box[] = [];
      for (let association = 0; association < count; association += 1) {
        const index = wide
          ? read.u16(at, ipma.end) & 0x7fff
          : read.u8(at, ipma.end) & 0x7f;
        at += wide ? 2 : 1;
        if (index === 0) continue;
        const property = properties[index - 1];
        if (property === undefined) throw new Malformed();
        listed.push(property);
      }
      items.set(id, listed);
    }
  }
  return items;
}

function itemData(
  read: Reader,
  extents: readonly Extent[] | undefined,
  idat: Box | undefined,
): Uint8Array {
  if (extents === undefined || extents.length === 0) throw new Malformed();
  const parts = extents.map(({ method, offset, length }) => {
    if (length === 0 || (method !== 0 && method !== 1)) throw new Malformed();
    const [start, end] =
      method === 0 ? [0, read.bytes.length] : [idat?.body ?? 0, idat?.end ?? 0];
    if (method === 1 && idat === undefined) throw new Malformed();
    read.need(start + offset, length, end);
    return read.bytes.subarray(start + offset, start + offset + length);
  });
  if (parts.length === 1) return parts[0] ?? new Uint8Array();
  const joined = new Uint8Array(
    parts.reduce((sum, one) => sum + one.length, 0),
  );
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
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

// AV1 sequence_header_obu(), section 5.5 of the AV1 Bitstream Specification,
// read as far as the largest frame it allows.
function largestFrame(body: Uint8Array): [number, number] {
  const bits = new Bits(body);
  bits.read(4);
  if (bits.read(1) === 1) {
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
  return [bits.read(widthBits) + 1, bits.read(heightBits) + 1];
}

// The largest frame each sequence header in `data` allows; the OBUs must fill
// `data` exactly.
function sequenceHeaders(data: Uint8Array): [number, number][] {
  const found: [number, number][] = [];
  for (let at = 0; at < data.length;) {
    const header = data[at] ?? 0;
    if ((header & 0x81) !== 0) throw new Malformed();
    at += (header & 0b100) === 0 ? 1 : 2;
    let size = data.length - at;
    if ((header & 0b10) !== 0) {
      size = 0;
      for (let byte = 0; ; byte += 1) {
        const next = data[at];
        if (next === undefined || byte === 8) throw new Malformed();
        at += 1;
        size += (next & 0x7f) * 2 ** (7 * byte);
        if ((next & 0x80) === 0) break;
      }
    }
    if (at + size > data.length) throw new Malformed();
    if (header >> 3 === 1) {
      found.push(largestFrame(data.subarray(at, at + size)));
    }
    at += size;
  }
  return found;
}

function checkedArea(width: number, height: number, maxPixels: number): void {
  if (width === 0 || height === 0) throw new Malformed();
  if (width * height > maxPixels) throw new Oversized();
}

function checkAv1Item(
  read: Reader,
  properties: readonly Box[],
  data: Uint8Array,
  maxPixels: number,
): void {
  const ispe = required(properties, "ispe");
  const av1C = required(properties, "av1C");
  const width = read.u32(ispe.body + 4, ispe.end);
  const height = read.u32(ispe.body + 8, ispe.end);
  checkedArea(width, height, maxPixels);
  read.need(av1C.body, 4, av1C.end);
  const inData = sequenceHeaders(data);
  if (inData.length === 0) throw new Malformed();
  const configured = sequenceHeaders(
    read.bytes.subarray(av1C.body + 4, av1C.end),
  );
  for (const [frameWidth, frameHeight] of [...configured, ...inData]) {
    if (frameWidth > width || frameHeight > height) {
      checkedArea(frameWidth, frameHeight, maxPixels);
      throw new Malformed();
    }
  }
}

function checkGrid(
  read: Reader,
  properties: readonly Box[],
  data: Uint8Array,
  maxPixels: number,
): void {
  const ispe = only(properties, "ispe");
  if (ispe !== undefined) {
    checkedArea(
      read.u32(ispe.body + 4, ispe.end),
      read.u32(ispe.body + 8, ispe.end),
      maxPixels,
    );
  }
  const grid = new Reader(data);
  if (grid.u8(0) !== 0) throw new Malformed();
  const wide = (grid.u8(1) & 1) === 1;
  const field = wide ? 4 : 2;
  checkedArea(
    grid.sized(4, field, data.length),
    grid.sized(4 + field, field, data.length),
    maxPixels,
  );
}

const exifOrientation: Record<string, Record<number, number>> = {
  irot: { 0: 1, 1: 8, 2: 3, 3: 6 },
  imir: { 0: 4, 1: 2 },
};

/**
 * Reads an AVIF's boxes and the sequence headers of its AV1 data, without
 * decoding a frame. Every AV1 item, and the grid it may make up, must claim at
 * most `maxPixels`, and no sequence header may allow a frame larger than its
 * item's `ispe`.
 */
export function avifLayout(
  bytes: Uint8Array,
  maxPixels: number,
): AvifLayout | "undecodable" | "too_large_dimensions" {
  try {
    return layout(new Reader(bytes), maxPixels);
  } catch (error) {
    if (error instanceof Oversized) return "too_large_dimensions";
    if (error instanceof Malformed) return "undecodable";
    throw error;
  }
}

function layout(read: Reader, maxPixels: number): AvifLayout {
  const top = read.boxes(0, read.bytes.length);
  if (top[0]?.type !== "ftyp" || top[0].end - top[0].body < 8) {
    throw new Malformed();
  }
  const meta = required(top, "meta");
  const inMeta = read.boxes(meta.body + 4, meta.end);
  const hdlr = required(inMeta, "hdlr");
  read.need(hdlr.body + 8, 4, hdlr.end);
  if (read.type(hdlr.body + 8) !== "pict") throw new Malformed();
  const pitm = required(inMeta, "pitm");
  const primary =
    read.u8(pitm.body, pitm.end) === 0
      ? read.u16(pitm.body + 4, pitm.end)
      : read.u32(pitm.body + 4, pitm.end);
  const locations = itemLocations(read, required(inMeta, "iloc"));
  const types = itemTypes(read, required(inMeta, "iinf"));
  const idat = only(inMeta, "idat");
  const iprp = required(inMeta, "iprp");
  const inIprp = read.boxes(iprp.body, iprp.end);
  const properties = itemProperties(
    read,
    required(inIprp, "ipco"),
    inIprp.filter((one) => one.type === "ipma"),
  );
  const primaryType = types.get(primary);
  if (primaryType !== "av01" && primaryType !== "grid") throw new Malformed();
  for (const [id, type] of types) {
    if (type !== "av01" && type !== "grid") continue;
    const data = itemData(read, locations.get(id), idat);
    const listed = properties.get(id) ?? [];
    if (type === "av01") checkAv1Item(read, listed, data, maxPixels);
    else checkGrid(read, listed, data, maxPixels);
  }
  return {
    orientations: (properties.get(primary) ?? []).flatMap((property) => {
      const table = exifOrientation[property.type];
      if (table === undefined) return [];
      const value = read.u8(property.body, property.end);
      return [table[property.type === "irot" ? value & 3 : value & 1] ?? 1];
    }),
  };
}
