class Malformed extends Error {
  override name = "Malformed";
}

class Oversized extends Error {
  override name = "Oversized";
}

interface AvifLayout {
  // Exif orientations, applied in the order the primary item's `ipma` lists them.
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
  private unread: number;
  private unwalked: number;
  readonly view: DataView;

  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.unread = bytes.length;
    this.unwalked = bytes.length;
  }

  // Items' data, all told, may be no more than the file: extents that read the
  // same bytes again are refused before anything is joined or walked.
  claim(length: number): void {
    this.unread -= length;
    if (this.unread < 0) throw new Malformed();
  }

  // The decoder walks the OBUs of every item it reads, however many share
  // them: no more, all told, than the file has bytes.
  walk(obus: number): void {
    this.unwalked -= obus;
    if (this.unwalked < 0) throw new Malformed();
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
  if (lengthSize === 0) throw new Malformed();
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
    const extentCount = field(2);
    if (extentCount * (indexSize + offsetSize + lengthSize) > iloc.end - at) {
      throw new Malformed();
    }
    const extents: Extent[] = [];
    for (let extent = 0; extent < extentCount; extent += 1) {
      field(indexSize);
      const offset = base + field(offsetSize);
      const length = field(lengthSize);
      if (length === 0) throw new Malformed();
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

// The items a reference names are read only when they are needed.
interface Reference {
  readonly type: string;
  readonly from: number;
  readonly count: number;
  readonly at: number;
  readonly idSize: number;
}

function itemReferences(read: Reader, iref: Box | undefined): Reference[] {
  if (iref === undefined) return [];
  const version = read.u8(iref.body, iref.end);
  if (version > 1) throw new Malformed();
  const idSize = version === 0 ? 2 : 4;
  return read.boxes(iref.body + 4, iref.end).map((reference) => {
    const from = read.sized(reference.body, idSize, reference.end);
    const count = read.u16(reference.body + idSize, reference.end);
    const at = reference.body + idSize + 2;
    read.need(at, count * idSize, reference.end);
    return { type: reference.type, from, count, at, idSize };
  });
}

function referenced(read: Reader, reference: Reference, index: number): number {
  return read.sized(
    reference.at + index * reference.idSize,
    reference.idSize,
    read.bytes.length,
  );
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
  extents: readonly Extent[],
  idat: Box | undefined,
): Uint8Array {
  if (extents.length === 0) throw new Malformed();
  const parts = extents.map(({ method, offset, length }) => {
    if (method !== 0 && method !== 1) throw new Malformed();
    const [start, end] =
      method === 0 ? [0, read.bytes.length] : [idat?.body ?? 0, idat?.end ?? 0];
    if (method === 1 && idat === undefined) throw new Malformed();
    read.need(start + offset, length, end);
    read.claim(length);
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

interface Obus {
  // The largest frame each sequence header allows.
  readonly sequences: [number, number][];
  readonly frames: number;
  readonly count: number;
}

// The OBUs must fill `data` exactly.
function walkObus(data: Uint8Array): Obus {
  const sequences: [number, number][] = [];
  let frames = 0;
  let count = 0;
  for (let at = 0; at < data.length; count += 1) {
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
    const type = header >> 3;
    if (type === 1) sequences.push(largestFrame(data.subarray(at, at + size)));
    // OBU_FRAME_HEADER and OBU_FRAME each start a frame; a redundant frame
    // header (7) repeats the current frame's and starts none.
    if (type === 3 || type === 6) frames += 1;
    at += size;
  }
  return { sequences, frames, count };
}

// One frame a layer, and at most four layers: AVIF 1.2.0 §2.3.2 selects
// spatial layers 0 to 3 (lsel) and sizes all but the last, in three (a1lx).
const maxFrames = 4;

function checkedArea(width: number, height: number, maxPixels: number): void {
  if (width === 0 || height === 0) throw new Malformed();
  if (width * height > maxPixels) throw new Oversized();
}

function checkAv1Item(
  read: Reader,
  properties: readonly Box[],
  inData: Obus,
  configured: (av1C: Box) => readonly [number, number][],
  maxPixels: number,
): void {
  const ispe = required(properties, "ispe");
  const av1C = required(properties, "av1C");
  const width = read.u32(ispe.body + 4, ispe.end);
  const height = read.u32(ispe.body + 8, ispe.end);
  checkedArea(width, height, maxPixels);
  if (inData.sequences.length === 0 || inData.frames > maxFrames) {
    throw new Malformed();
  }
  for (const [frameWidth, frameHeight] of [
    ...configured(av1C),
    ...inData.sequences,
  ]) {
    if (frameWidth > width || frameHeight > height) {
      checkedArea(frameWidth, frameHeight, maxPixels);
      throw new Malformed();
    }
  }
}

// How many tiles the grid is made of.
function checkGrid(
  read: Reader,
  properties: readonly Box[],
  data: Uint8Array,
  maxPixels: number,
): number {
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
  return (grid.u8(2) + 1) * (grid.u8(3) + 1);
}

const exifOrientation: Record<string, Record<number, number>> = {
  irot: { 0: 1, 1: 8, 2: 3, 3: 6 },
  imir: { 0: 4, 1: 2 },
};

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
  const references = itemReferences(read, only(inMeta, "iref"));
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
  const names = (reference: Reference, id: number): boolean => {
    for (let index = 0; index < reference.count; index += 1) {
      if (referenced(read, reference, index) === id) return true;
    }
    return false;
  };
  const toPrimary = (type: string): number[] =>
    references
      .filter((one) => one.type === type && names(one, primary))
      .map((one) => one.from);
  const known = new Map<string, Uint8Array>();
  const dataOf = (id: number): Uint8Array => {
    const extents = locations.get(id);
    if (extents === undefined) throw new Malformed();
    const key = extents
      .map(({ method, offset, length }) => [method, offset, length].join(" "))
      .join();
    const data = known.get(key);
    if (data === undefined) {
      const joined = itemData(read, extents, idat);
      known.set(key, joined);
      return joined;
    }
    // libavif 1.0.1 joins an item of several extents into a copy of its own.
    if (extents.length > 1) read.claim(data.length);
    return data;
  };
  const walks = new Map<Uint8Array, Obus>();
  const walkOf = (data: Uint8Array): Obus => {
    let walked = walks.get(data);
    if (walked === undefined) {
      walked = walkObus(data);
      walks.set(data, walked);
    }
    read.walk(walked.count);
    return walked;
  };
  // What libavif 1.0.1 reads: the primary item, its alpha (auxl), each grid's
  // tiles (dimg), and its Exif and XMP (cdsc). Other auxl and cdsc items it
  // skips are read here too, against the same budget.
  const images = new Set([primary, ...toPrimary("auxl")]);
  for (const id of toPrimary("cdsc")) dataOf(id);
  const room = new Map<number, number>();
  for (const id of images) {
    if (types.get(id) !== "grid") continue;
    room.set(
      id,
      checkGrid(read, properties.get(id) ?? [], dataOf(id), maxPixels),
    );
  }
  const tiles = new Set<number>();
  for (const reference of references) {
    const left =
      reference.type === "dimg" ? room.get(reference.from) : undefined;
    if (left === undefined) continue;
    if (reference.count > left) throw new Malformed();
    room.set(reference.from, left - reference.count);
    for (let index = 0; index < reference.count; index += 1) {
      const id = referenced(read, reference, index);
      if (types.get(id) !== "av01") throw new Malformed();
      tiles.add(id);
    }
  }
  const configs = new Map<number, readonly [number, number][]>();
  const configured = (av1C: Box): readonly [number, number][] => {
    read.need(av1C.body, 4, av1C.end);
    const found = configs.get(av1C.body);
    if (found !== undefined) return found;
    const { sequences } = walkObus(
      read.bytes.subarray(av1C.body + 4, av1C.end),
    );
    configs.set(av1C.body, sequences);
    return sequences;
  };
  for (const id of new Set([...images, ...tiles])) {
    if (types.get(id) !== "av01") continue;
    checkAv1Item(
      read,
      properties.get(id) ?? [],
      walkOf(dataOf(id)),
      configured,
      maxPixels,
    );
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
