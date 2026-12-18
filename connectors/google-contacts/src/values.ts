// What Marfa takes in a field. A value it would refuse, in any one field,
// keeps the whole row out, so these are at least as strict as its own checks.
const longestText = 100_000;

export function isText(value: string | undefined): value is string {
  return (
    value !== undefined &&
    value !== "" &&
    !value.includes("\0") &&
    (value.length <= longestText || Array.from(value).length <= longestText)
  );
}

export function isEmail(value: string): boolean {
  const at = value.indexOf("@");
  const local = value.slice(0, at);
  const labels = value.slice(at + 1).split(".");
  return (
    at > 0 &&
    !value.includes("..") &&
    /^[A-Za-z0-9_+'-][A-Za-z0-9_+'.-]*$/.test(local) &&
    /[A-Za-z0-9_+-]$/.test(local) &&
    labels.length > 1 &&
    /^[A-Za-z]{2,}$/.test(labels.at(-1) ?? "") &&
    labels.every((one) => /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(one))
  );
}

export interface GoogleDate {
  readonly year?: number;
  readonly month: number;
  readonly day: number;
}

function isDay({ year, month, day }: GoogleDate): boolean {
  // 2000 is a leap year, so February 29 stands where no year is known.
  const date = new Date(Date.UTC(2000, month - 1, day));
  date.setUTCFullYear(year ?? 2000, month - 1, day);
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

const two = (value: number): string => String(value).padStart(2, "0");

/** `YYYY-MM-DD`, or `--MM-DD` without a year; `undefined` for no such day. */
export function dateText(from: unknown): string | undefined {
  const { year, month, day } = (from ?? {}) as Partial<
    Record<"year" | "month" | "day", unknown>
  >;
  if (!Number.isInteger(month) || !Number.isInteger(day)) return undefined;
  const known = typeof year === "number" && year !== 0 ? year : undefined;
  if (known !== undefined && !(known >= 1 && known <= 9999)) return undefined;
  const date = {
    ...(known !== undefined && { year: known }),
    month: month as number,
    day: day as number,
  };
  if (!isDay(date)) return undefined;
  const rest = `${two(date.month)}-${two(date.day)}`;
  return known === undefined
    ? `--${rest}`
    : `${String(known).padStart(4, "0")}-${rest}`;
}

export function dateOf(value: string): GoogleDate | undefined {
  const [, year, month, day] = /^(\d{4}|-)-(\d{2})-(\d{2})$/.exec(value) ?? [];
  const date = {
    ...(year !== "-" && { year: Number(year) }),
    month: Number(month),
    day: Number(day),
  };
  return dateText(date) === value ? date : undefined;
}

/** A value of the row's that Google can't take, or would take at the cost of another. */
export class Unsendable extends Error {
  override name = "Unsendable";
}
