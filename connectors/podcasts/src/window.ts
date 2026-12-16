export type Floor = { at: string } | { count: number };

export const firstRead = 10;
export const maxBackCataloguePerFeed = 500;
export const maxBackCataloguePerRun = 2_000;

export interface Selection {
  /** Feed positions, newest first. */
  readonly order: readonly number[];
  readonly effective: readonly number[];
  /** How many of `order` this read writes. */
  readonly take: number;
  /** How many of those are at or above the floor. */
  readonly window: number;
}

// An undated episode sits where the feed puts it: it takes the date of the
// dated one before it, or comes first when none is.
function effectiveDates(dates: readonly (number | undefined)[]): number[] {
  let last = Number.POSITIVE_INFINITY;
  return dates.map((date) => {
    if (date !== undefined) last = date;
    return date ?? last;
  });
}

function windowSize(
  effective: readonly number[],
  order: readonly number[],
  floor: Floor | undefined,
): number {
  if (floor === undefined) return Math.min(firstRead, order.length);
  if ("count" in floor) return Math.max(0, order.length - floor.count);
  const at = Date.parse(floor.at);
  let size = 0;
  while (size < order.length && (effective[order[size] ?? 0] ?? 0) >= at) {
    size += 1;
  }
  return size;
}

export function selection(
  dates: readonly (number | undefined)[],
  floor: Floor | undefined,
  { backCatalogue, room }: { backCatalogue: boolean; room: number },
): Selection {
  const effective = effectiveDates(dates);
  const order = dates
    .map((_, index) => index)
    .sort((a, b) => (effective[b] ?? 0) - (effective[a] ?? 0) || a - b);
  const window = windowSize(effective, order, floor);
  const extra = backCatalogue
    ? Math.max(
        0,
        Math.min(maxBackCataloguePerFeed, room, order.length - window),
      )
    : 0;
  return { order, effective, take: window + extra, window };
}

function floorAt(chosen: Selection, position: number): Floor {
  const date = chosen.effective[chosen.order[position] ?? 0] ?? 0;
  return Number.isFinite(date)
    ? { at: new Date(date).toISOString() }
    : { count: chosen.order.length - position - 1 };
}

// The floor moves down only past episodes written, and never past one left late.
export function floorAfter(
  chosen: Selection,
  floor: Floor | undefined,
  late: ReadonlySet<number>,
): { floor: Floor | undefined; complete: boolean } {
  let written = 0;
  while (
    written < chosen.take &&
    !late.has(chosen.order[written] ?? 0)
  ) {
    written += 1;
  }
  let next = floor;
  if (floor === undefined ? written >= firstRead : written > chosen.window) {
    next = floorAt(chosen, written - 1);
  }
  const complete =
    windowSize(chosen.effective, chosen.order, next) >= chosen.order.length;
  return { floor: next, complete: complete && late.size === 0 };
}
