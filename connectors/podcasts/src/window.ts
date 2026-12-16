// `key` names the episode that set the floor, so episodes that share its date are told apart.
export type Floor = { at: string; key?: string } | { count: number };

export const firstRead = 10;
export const maxBackCataloguePerFeed = 500;
export const maxBackCataloguePerRun = 2_000;

export interface Listed {
  readonly date: number | undefined;
  // A short hash of the episode's key.
  readonly key: string;
}

interface Selection {
  // Feed positions: those the floor admits, newest first, then the rest, newest first.
  readonly order: readonly number[];
  readonly effective: readonly number[];
  // How many of `order` this read writes.
  readonly take: number;
  // How many of those the floor admits.
  readonly window: number;
  readonly keys: readonly string[];
}

// An undated episode sits where the feed puts it: it takes the date of the
// dated one before it in the feed, and one before any dated is the newest of a
// feed that lists newest first, or the oldest of one that lists oldest first.
function placed(dates: readonly (number | undefined)[]): {
  effective: number[];
  order: number[];
} {
  let rising = 0;
  let previous: number | undefined;
  for (const date of dates) {
    if (date === undefined) continue;
    if (previous !== undefined) rising += Math.sign(date - previous);
    previous = date;
  }
  const oldestFirst = rising > 0;
  let last = oldestFirst ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  const effective = dates.map((date) => {
    if (date !== undefined) last = date;
    return date ?? last;
  });
  const order = dates
    .map((_, index) => index)
    .sort(
      (a, b) =>
        (effective[b] ?? 0) - (effective[a] ?? 0) ||
        (oldestFirst ? b - a : a - b),
    );
  return { effective, order };
}

// Positions dated exactly at the floor, which it admits only when written already.
export function tiesOf(
  listed: readonly Listed[],
  floor: Floor | undefined,
): number[] {
  if (floor === undefined || !("at" in floor)) return [];
  const at = Date.parse(floor.at);
  const { effective } = placed(listed.map(({ date }) => date));
  return effective.flatMap((date, position) => (date === at ? [position] : []));
}

// `admit` holds positions the floor admits whatever their date: episodes
// waiting from an earlier read, and those written already that share its date.
export function selection(
  listed: readonly Listed[],
  floor: Floor | undefined,
  {
    backCatalogue,
    room,
    admit = new Set(),
  }: { backCatalogue: boolean; room: number; admit?: ReadonlySet<number> },
): Selection {
  const { effective, order: dated } = placed(listed.map(({ date }) => date));
  const admitted = (position: number, rank: number): boolean => {
    if (admit.has(position)) return true;
    if (floor === undefined) return rank < firstRead;
    if ("count" in floor) return rank < dated.length - floor.count;
    const date = effective[position] ?? 0;
    const at = Date.parse(floor.at);
    return (
      date > at ||
      (date === at &&
        floor.key !== undefined &&
        listed[position]?.key === floor.key)
    );
  };
  const inWindow = dated.filter((position, rank) => admitted(position, rank));
  const window = new Set(inWindow);
  const rest = dated.filter((position) => !window.has(position));
  const extra = backCatalogue
    ? Math.max(0, Math.min(maxBackCataloguePerFeed, room, rest.length))
    : 0;
  return {
    order: [...inWindow, ...rest],
    effective,
    take: inWindow.length + extra,
    window: inWindow.length,
    keys: listed.map(({ key }) => key),
  };
}

function floorAt(chosen: Selection, rank: number): Floor {
  const position = chosen.order[rank] ?? 0;
  const date = chosen.effective[position] ?? 0;
  return Number.isFinite(date)
    ? {
        at: new Date(date).toISOString(),
        key: chosen.keys[position] ?? "",
      }
    : { count: chosen.order.length - rank - 1 };
}

// The floor moves down past every episode this read took, unless one it could
// not keep waiting is at rank `held`, which the floor stays above.
export function floorAfter(
  chosen: Selection,
  floor: Floor | undefined,
  held?: number,
): { floor: Floor | undefined; complete: boolean } {
  const passed = Math.min(chosen.take, held ?? chosen.take);
  let next = floor;
  if (floor === undefined ? passed >= firstRead : passed > chosen.window) {
    next = floorAt(chosen, passed - 1);
  }
  return { floor: next, complete: passed === chosen.order.length };
}
