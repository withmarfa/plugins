import { isDeepStrictEqual } from "node:util";

type Values = Readonly<Record<string, unknown>>;
type Fields = Readonly<Record<string, Values>>;

const text = (value: unknown): value is string => typeof value === "string";

const within = (field: Values, value: number): boolean =>
  !(value < Number(field["minimum"] ?? -Infinity)) &&
  !(value > Number(field["maximum"] ?? Infinity));

function date(value: string): boolean {
  const at = Date.parse(`${value}T00:00:00Z`);
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(at) &&
    new Date(at).toISOString().startsWith(value)
  );
}

function datetime(value: string): boolean {
  const time =
    /^(.{10})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;
  return date(time.exec(value)?.[1] ?? "");
}

function thumbnail(value: string): boolean {
  const [, kind, data = ""] =
    /^data:image\/(png|jpeg|webp);base64,(.*)$/.exec(value) ?? [];
  const bytes = Buffer.from(data, "base64");
  const head = bytes.toString("latin1", 0, 12);
  return (
    bytes.length <= 16 * 1024 &&
    bytes.toString("base64") === data &&
    ((kind === "png" && head.startsWith("\x89PNG\r\n\x1a\n")) ||
      (kind === "jpeg" && head.startsWith("\xff\xd8\xff")) ||
      (kind === "webp" && /^RIFF.{4}WEBP$/s.test(head)))
  );
}

function entry(members: Fields, value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const held = value as Values;
  return (
    Object.keys(held).length > 0 &&
    Object.keys(held).every((name) => Object.hasOwn(members, name)) &&
    Object.entries(members).every(([name, member]) =>
      Object.hasOwn(held, name)
        ? takes(member, held[name])
        : member["required"] !== true,
    )
  );
}

function takes(field: Values, value: unknown): boolean {
  const plain = (): boolean =>
    text(value) &&
    Array.from(value).length <= Number(field["max_length"] ?? 100_000) &&
    !value.includes("\u0000");
  switch (field["type"]) {
    case "string":
      return plain();
    case "status":
      return (field["status_values"] as Values[]).some(
        (word) => word["value"] === value,
      );
    case "enum":
      return (field["enum_values"] as unknown[]).includes(value);
    case "number":
      return typeof value === "number" && within(field, value);
    case "integer":
      return Number.isSafeInteger(value) && within(field, value as number);
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return (
        typeof value === "object" && value !== null && !Array.isArray(value)
      );
    case "url":
      return text(value) && URL.canParse(value.trim());
    case "email":
      return text(value) && /^[\w+'.-]+@([a-z\d-]+\.)+[a-z]{2,}$/i.test(value);
    case "date":
      return text(value) && date(value);
    case "datetime":
      return text(value) && (date(value) || datetime(value));
    case "thumbnail":
      return text(value) && thumbnail(value);
    case "array": {
      const members = field["items_fields"] as Fields | undefined;
      const { items_type: type, enum_values, max_items = 10_000 } = field;
      return (
        Array.isArray(value) &&
        value.length <= Number(max_items) &&
        (type === undefined ||
          value.every((one) =>
            type === "object" && members !== undefined
              ? entry(members, one)
              : takes({ type, enum_values }, one),
          ))
      );
    }
    default:
      throw new Error(`no field is of the type ${String(field["type"])}`);
  }
}

// A field can have the name of something every object answers.
const valueOf = (values: Values, name: string): unknown =>
  Object.hasOwn(values, name) ? (values[name] ?? undefined) : undefined;

/** The properties of `left` that Marfa refuses, judging a value only where it
 *  differs from the one in `held`. */
export function refusedProperties(
  fields: Fields,
  left: Values,
  held: Values = {},
): string[] {
  const loose = Object.entries(left).filter(
    ([name, value]) =>
      !Object.hasOwn(fields, name) && text(value) && value.includes("\u0000"),
  );
  const declared = Object.entries(fields).filter(([name, field]) => {
    const value = valueOf(left, name);
    if (value === undefined) return field["required"] === true;
    return (
      !isDeepStrictEqual(value, valueOf(held, name)) && !takes(field, value)
    );
  });
  return [...loose, ...declared].map(([name]) => name);
}
