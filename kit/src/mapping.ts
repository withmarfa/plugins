import type { components } from "@withmarfa/client";
import { unreadKey, unwrittenKey } from "./agreement.js";
import { statusLiteralKey, statusTypeKey, statusVendorKey } from "./status.js";
import type {
  ConnectionDefinition,
  Connector,
  Entry,
  Item,
  Kind,
  SettingsDeclaration,
  TypeDefinition,
} from "./define.js";
import type { EdgeType } from "./marfa.js";
import type { Narrowed } from "./own-types.js";
import { wireOf } from "./shipped.js";
import { loadTemplates, render, templateNames } from "./template.js";
import { cleaned, fingerprint } from "./values.js";

export type Mapping = components["schemas"]["ConnectorMapping"];
export type Rewrite = components["schemas"]["ConnectorRewritePending"];
export type KindMapping = components["schemas"]["ConnectorMappingKind"];
export type FieldSource = components["schemas"]["ConnectorMappingField"];
export type PreviewResult = components["schemas"]["ConnectorPreviewResult"];
type StatusWord = components["schemas"]["StatusValue"];

export interface StatusField {
  readonly field: string;
  readonly words: readonly Pick<StatusWord, "value" | "group">[];
}

// An enum's words are in no group, so they pair with no status of another type.
interface OwnWords extends StatusField {
  readonly isEnum?: true;
}

function ownWordsOf(
  { type }: Kind,
  resolved: ResolvedType | undefined,
): OwnWords | undefined {
  const { status } = type.fields;
  return (
    resolved?.status ??
    (status?.type === "enum"
      ? {
          field: "status",
          isEnum: true,
          words: (status.enum_values ?? []).map((value) => ({
            value,
            group: "not_started",
          })),
        }
      : undefined)
  );
}

export interface ResolvedType {
  readonly id: string;
  readonly fields: ReadonlySet<string>;
  readonly tables: ReadonlySet<string>;
  readonly link: string | undefined;
  readonly above: readonly string[];
  readonly roles: ReadonlySet<string>;
  readonly status?: StatusField | undefined;
  readonly titleField?: string | undefined;
}

export interface KindPlan {
  readonly name: string | undefined;
  readonly own: string;
  readonly target: string;
  readonly off: string | undefined;
  readonly omitted: readonly string[];
  readonly omittedTables: readonly string[];
  // Where the target's link field is not the kind's, the kind's link field is
  // still held as a property: the server finds no row by it, so the kit finds
  // rows by their natural key.
  readonly heldLink: string | undefined;
  readonly unfit: ReadonlySet<string>;
  readonly fields?: FieldMap | undefined;
  readonly ownStatus?: StatusField | undefined;
  // The words of the kind's status, whether its field is a status or an enum.
  readonly ownWords?: StatusField | undefined;
  readonly mapped?: KindMapping | undefined;
}

export interface Plan {
  readonly version: number;
  readonly kinds: ReadonlyMap<string, KindPlan>;
  readonly map: TypeMap;
  readonly conditions: ReadonlyMap<string, string>;
  // What the owner's mapping leaves out, which the run says once per mapping
  // version and never keeps as a condition, since the owner chose it.
  readonly notes: ReadonlyMap<string, string>;
}

export function defaultMapping(): Mapping {
  return { version: 0, kinds: {}, rewrites: [] };
}

export function isMapping(value: unknown): value is Mapping {
  if (typeof value !== "object" || value === null) return false;
  const held = value as Record<string, unknown>;
  return (
    Number.isInteger(held["version"]) &&
    typeof held["kinds"] === "object" &&
    held["kinds"] !== null &&
    !Array.isArray(held["kinds"]) &&
    Array.isArray(held["rewrites"])
  );
}

// Holds a target field no field of the kind's own type stands for: a fixed or
// templated value, or one the owner or another app wrote. The kit never sends
// it as named; it writes the field back as it was read.
export const targetPrefix = "@target.";

export function namedField(field: string): string {
  return field.startsWith(targetPrefix)
    ? field.slice(targetPrefix.length)
    : field;
}

type MadeValue = Exclude<FieldSource, { from: string }>;

export type FieldFaults = Map<string, string>;

interface FieldMapInput {
  readonly label: string;
  readonly own: string;
  readonly target: string;
  readonly kindFields: readonly string[];
  readonly fields: Readonly<Record<string, FieldSource>>;
  readonly overrides: Readonly<Record<string, string>>;
  readonly ownStatus: OwnWords | undefined;
  readonly targetStatus: StatusField | undefined;
  readonly heldLink: string | undefined;
}

// Translates a kind's fields to its target type's by the owner's mapping, and
// back; the kit names a row's fields by the kind's own type throughout. A
// `{fixed}` or `{template}` field is written from the mapping alone, never
// carried back: the view holds it under `targetPrefix`, so a change in Marfa is
// put back.
export class FieldMap {
  readonly label: string;
  readonly own: string;
  readonly target: string;
  readonly carried: readonly string[];
  readonly omitted: readonly string[];
  readonly made: readonly string[];
  private readonly kindFields: readonly string[];
  private readonly from: ReadonlyMap<string, string>;
  private readonly back: ReadonlyMap<string, string>;
  private readonly values: ReadonlyMap<string, MadeValue>;
  private readonly overrides: ReadonlyMap<string, string>;
  private readonly ownStatus: StatusField | undefined;
  private readonly targetStatus: StatusField | undefined;
  private readonly heldLink: string | undefined;
  readonly templated: boolean;
  // The status is kept in a field that isn't the target's status: each of the
  // kind's words stands there as it is, among any other text.
  readonly plainStatus: boolean;
  readonly mark: string;
  private readonly landings = new Map<string, string>();
  private readonly readings = new Map<string, string>();
  readonly exactWords = new Set<string>();
  private readonly ownWords = new Set<string>();
  private readonly targetWords = new Set<string>();
  private readonly identity: boolean;

  constructor(input: FieldMapInput) {
    this.mark = `@mapping:${fingerprint([input.target, input.fields, input.overrides]).slice(0, 16)}`;
    this.label = input.label;
    this.own = input.own;
    this.target = input.target;
    this.kindFields = input.kindFields;
    this.overrides = new Map(Object.entries(input.overrides));
    this.heldLink = input.heldLink;
    const from = new Map<string, string>();
    const values = new Map<string, MadeValue>();
    for (const [field, source] of Object.entries(input.fields)) {
      if ("from" in source) from.set(field, source.from);
      else values.set(field, source);
    }
    this.from = from;
    this.values = values;
    const back = new Map<string, string>();
    for (const [field, own] of from) if (!back.has(own)) back.set(own, field);
    this.back = back;
    this.carried = input.kindFields.filter((field) => back.has(field));
    this.omitted = input.kindFields.filter(
      (field) => !back.has(field) && field !== input.heldLink,
    );
    this.made = [...values.keys()].map((field) => `${targetPrefix}${field}`);
    this.templated = [...values.values()].some((one) => "template" in one);
    // Words map through their group only where both fields are status
    // fields; otherwise the value is written as it is.
    const { ownStatus, targetStatus } = input;
    const paired =
      ownStatus !== undefined &&
      ownStatus.isEnum !== true &&
      targetStatus !== undefined &&
      from.get(targetStatus.field) === ownStatus.field;
    const place =
      paired || ownStatus === undefined ? undefined : back.get(ownStatus.field);
    this.plainStatus = place !== undefined;
    this.ownStatus = paired || place !== undefined ? ownStatus : undefined;
    this.targetStatus = paired
      ? targetStatus
      : place === undefined || ownStatus === undefined
        ? undefined
        : { field: place, words: ownStatus.words };
    const own = this.ownStatus?.words ?? [];
    const target = this.targetStatus?.words ?? [];
    const ownGroups = new Map(own.map(({ value, group }) => [value, group]));
    const targetGroups = new Map(
      target.map(({ value, group }) => [value, group]),
    );
    const firstOwn = new Map<string, string>();
    const firstTarget = new Map<string, string>();
    for (const [value, group] of targetGroups) {
      this.targetWords.add(value);
      if (!firstTarget.has(group)) firstTarget.set(group, value);
    }
    for (const [value, group] of ownGroups) {
      this.ownWords.add(value);
      if (!firstOwn.has(group)) firstOwn.set(group, value);
      const landing = this.plainStatus
        ? value
        : (this.overrides.get(value) ??
          (targetGroups.get(value) === group ? value : firstTarget.get(group)));
      if (landing === undefined || !targetGroups.has(landing)) continue;
      this.landings.set(value, landing);
      if (landing === value && targetGroups.get(value) === group) {
        this.exactWords.add(value);
        this.readings.set(value, value);
      } else if (!this.readings.has(landing)) this.readings.set(landing, value);
    }
    for (const [value, group] of targetGroups) {
      const reading = this.readings.get(value) ?? firstOwn.get(group);
      if (reading !== undefined) this.readings.set(value, reading);
    }
    this.identity =
      this.ownStatus !== undefined &&
      this.exactWords.size === ownGroups.size &&
      ownGroups.size === targetGroups.size;
  }

  get fields(): string[] {
    return [
      ...this.carried,
      ...(this.heldLink !== undefined && !this.carried.includes(this.heldLink)
        ? [this.heldLink]
        : []),
      ...this.made,
    ];
  }

  // The view's name for a field of the target, or none where the mapping fills
  // it from elsewhere.
  unfilled(field: string): string | undefined {
    if (!this.from.has(field) && !this.values.has(field))
      return `${targetPrefix}${field}`;
    return this.back.get(field) === field ? field : undefined;
  }

  placeOf(field: string): string {
    if (this.isStatus(field) && this.targetStatus !== undefined)
      return this.targetStatus.field;
    return this.back.get(field) ?? namedField(field);
  }

  // The one the field is read from first.
  placesOf(field: string): string[] {
    const filled = [...this.from].filter(([, own]) => own === field);
    return [
      ...new Set([
        this.placeOf(field),
        ...filled.map(([place]) => place),
        ...(field === this.heldLink ? [field] : []),
      ]),
    ];
  }

  private isStatus(own: string): boolean {
    return this.ownStatus?.field === own;
  }

  word(own: string): string | undefined {
    if (this.plainStatus) return own;
    const override = this.overrides.get(own);
    return override !== undefined && this.targetWords.has(override)
      ? override
      : this.landings.get(own);
  }

  wordBack(target: string): string | undefined {
    return this.plainStatus ? target : this.readings.get(target);
  }

  statusField(): string | undefined {
    return this.ownStatus?.field;
  }

  targetStatusField(): string | undefined {
    return this.targetStatus?.field;
  }

  statusThere(): StatusField | undefined {
    return this.targetStatus;
  }

  declaresOwn(word: string): boolean {
    return this.ownWords.has(word);
  }

  declaresTarget(word: string): boolean {
    return this.targetWords.has(word);
  }

  exactPair(kindWord: string, targetWord: string): boolean {
    if (kindWord !== targetWord) return false;
    return this.exactWords.has(kindWord);
  }

  exactLiteral(literal: string): boolean {
    return this.exactWords.has(literal);
  }

  statusIdentity(): boolean {
    return this.identity;
  }

  // An empty field that isn't a status says nothing of one.
  sendsClear(): boolean {
    return this.identity && !this.plainStatus;
  }

  // A value that cannot be written, such as a template that fails or a word
  // whose group the target lacks, is named in `unwrittenKey`, so the row keeps
  // what it holds there, and raises a condition. The answer to a trash writes
  // nothing, so there a template that fails only states no value.
  entry(
    entry: Entry,
    id?: string,
    isTrashed = false,
  ): { entry: Entry; faults: FieldFaults } {
    const given = cleaned(entry.properties);
    const raw = entry.properties;
    const properties: Record<string, unknown> = {};
    const unwritten: string[] = [];
    const faults: FieldFaults = new Map();
    const where = id ?? entry.source_id;
    // A journal already shaped by this map carries `@` keys. One that holds
    // no original vendor word is a landing, not an observation.
    const shaped = Object.keys(raw).some((key) => key.startsWith("@"));
    for (const field of this.carried) {
      if (!this.isStatus(field)) {
        if (!Object.hasOwn(given, field)) continue;
        properties[field] = given[field];
        continue;
      }
      const original = Object.hasOwn(raw, statusVendorKey);
      if (shaped && !original) {
        unwritten.push(field);
        continue;
      }
      const key = original ? statusVendorKey : field;
      if (!Object.hasOwn(raw, key)) continue;
      const rawValue = raw[key];
      if (rawValue === null || typeof rawValue === "string")
        properties[statusVendorKey] = rawValue;
      if (rawValue === null) continue;
      if (typeof rawValue !== "string") {
        properties[field] = rawValue;
        continue;
      }
      const word = this.word(rawValue);
      if (word === undefined) {
        unwritten.push(field);
        faults.set(
          `mapping-status:${this.label}:${rawValue}`,
          `the status word ${rawValue} of ${where} is not written, since ${this.target} holds no word in its group`,
        );
        continue;
      }
      properties[statusLiteralKey] = word;
      properties[field] = this.wordBack(word) ?? rawValue;
    }
    if (this.heldLink !== undefined && Object.hasOwn(given, this.heldLink))
      properties[this.heldLink] = given[this.heldLink];
    let context: Record<string, unknown> | undefined;
    for (const [field, source] of this.values) {
      const key = `${targetPrefix}${field}`;
      if ("fixed" in source) {
        if (source.fixed !== null && source.fixed !== undefined)
          properties[key] = source.fixed;
        continue;
      }
      context ??= Object.fromEntries(
        this.kindFields.map((one) => [one, given[one] ?? null]),
      );
      const rendered = render(source.template, context);
      if (rendered.fault === undefined || isTrashed) {
        // Still rendered, since a new row has nothing to keep.
        if (rendered.text !== undefined && rendered.text !== "")
          properties[key] = rendered.text;
        const reads = (name: string) =>
          templateNames(source.template).includes(name);
        if (entry.keep?.some(reads) === true) unwritten.push(key);
        continue;
      }
      unwritten.push(key);
      faults.set(
        `mapping-template:${this.label}:${field}`,
        `the template for ${field} of ${this.label} did not render for ${where}, so ${field} is not written: ${rendered.fault}`,
      );
    }
    if (unwritten.length > 0) properties[unwrittenKey] = unwritten;
    return { entry: { ...entry, properties }, faults };
  }

  read(properties: Readonly<Record<string, unknown>>): Record<string, unknown> {
    const view: Record<string, unknown> = {};
    const unread: string[] = [];
    const used = new Set<string>();
    for (const [own, field] of this.back) {
      // Status is read from the target's status field, not from whichever
      // other field was filled from it first.
      if (this.isStatus(own)) continue;
      if (!Object.hasOwn(properties, field)) continue;
      view[own] = properties[field];
      used.add(field);
    }
    const ownStatus = this.ownStatus?.field;
    const statusField = this.targetStatus?.field;
    if (
      ownStatus !== undefined &&
      statusField !== undefined &&
      Object.hasOwn(properties, statusField)
    ) {
      const value = properties[statusField];
      used.add(statusField);
      if (typeof value === "string" && value !== "") {
        view[statusLiteralKey] = value;
        const word = this.wordBack(value);
        if (word === undefined) unread.push(ownStatus);
        else view[ownStatus] = word;
      } else view[ownStatus] = null;
    }
    if (
      this.heldLink !== undefined &&
      Object.hasOwn(properties, this.heldLink)
    ) {
      view[this.heldLink] = properties[this.heldLink];
      used.add(this.heldLink);
    }
    for (const [field, value] of Object.entries(properties))
      if (!used.has(field)) view[`${targetPrefix}${field}`] = value;
    if (unread.length > 0) view[unreadKey] = unread;
    return view;
  }

  readUnmoved(
    properties: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> {
    return this.made.length === 0
      ? { ...properties }
      : { ...properties, [unreadKey]: [...this.made] };
  }

  write(view: Readonly<Record<string, unknown>>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(view))
      if (key.startsWith(targetPrefix))
        out[key.slice(targetPrefix.length)] = value;
    const unread = new Set(
      Array.isArray(view[unreadKey]) ? (view[unreadKey] as string[]) : [],
    );
    const stashed = Object.hasOwn(view, statusLiteralKey)
      ? view[statusLiteralKey]
      : undefined;
    for (const [field, own] of this.from) {
      // The physical literal, never the lossy round trip. A null stash is
      // not a delete: an empty row still takes the landing of its view word.
      if (
        this.isStatus(own) &&
        field === this.targetStatus?.field &&
        typeof stashed === "string"
      ) {
        out[field] = stashed;
        continue;
      }
      const value = view[own];
      if (value === undefined || value === null) {
        if (!unread.has(own)) Reflect.deleteProperty(out, field);
        continue;
      }
      if (this.isStatus(own) && typeof value === "string") {
        const word = this.word(value);
        if (word !== undefined) out[field] = word;
        continue;
      }
      out[field] = value;
    }
    if (this.heldLink !== undefined) {
      const value = view[this.heldLink];
      if (value !== undefined && value !== null) out[this.heldLink] = value;
    }
    return out;
  }
}

// A version's physical `@status` wins over a lossy view word. A partial write
// that never calls this leaves both as they are.
export function stampStatus(
  map: FieldMap | undefined,
  properties: Record<string, unknown>,
  field: string,
  value: unknown,
  physical?: unknown,
): void {
  if (map?.statusField() !== field) {
    if (value === undefined || value === null)
      Reflect.deleteProperty(properties, field);
    else properties[field] = value;
    return;
  }
  if (typeof value !== "string") {
    Reflect.deleteProperty(properties, field);
    properties[statusLiteralKey] = null;
    return;
  }
  const resolved =
    typeof physical === "string" ? physical : (map.word(value) ?? value);
  properties[statusLiteralKey] = resolved;
  properties[field] = map.declaresOwn(resolved)
    ? resolved
    : (map.wordBack(resolved) ?? value);
}

export function unviewed(
  properties: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(properties).filter(([key]) => !key.startsWith("@")),
  );
}

export class TypeMap {
  private readonly toTarget = new Map<string, string>();
  private readonly toOwn = new Map<string, string>();
  private readonly held = new Map<string, string>();
  private readonly onTarget = new Map<string, FieldMap>();
  private readonly onOwn = new Map<string, FieldMap>();
  // The type each row was last answered as, so a write by id names its fields
  // as that type holds them.
  private readonly served = new Map<string, string>();
  // The conflicted copies on a target that holds the link as a plain property,
  // each with the link the kit wrote on it. Any other link one holds is its
  // original's, so no view of the copy shows it.
  readonly copies = new Map<string, string | undefined>();
  private readonly tagged = new Set<string>();
  // Shown tagged by their creation, as only a copy Marfa writes is.
  readonly born = new Set<string>();
  // Finds the copies no tag tells among rows of a target.
  sift: ((rows: readonly Item[]) => Promise<void>) | undefined;

  // A type the key reaches, to look rows up under by their IDs.
  private reached: string | undefined;

  // The types that kinds have left and a rewrite lets the key read, each with
  // what lays its rows out, where a run kept that.
  private readonly left = new Map<
    string,
    { readonly own: string; readonly map: TypeMap | undefined }
  >();

  constructor(
    kinds: Iterable<KindPlan>,
    private readonly closed: Pick<Closed, "has"> = new Map(),
  ) {
    for (const kind of kinds) {
      if (kind.off !== undefined) continue;
      this.reached ??= kind.target;
      if (kind.fields !== undefined) {
        this.onTarget.set(kind.target, kind.fields);
        if (kind.target !== kind.own) this.onOwn.set(kind.own, kind.fields);
      }
      if (kind.target === kind.own) continue;
      this.toTarget.set(kind.own, kind.target);
      this.toOwn.set(kind.target, kind.own);
      if (kind.heldLink !== undefined)
        this.held.set(kind.target, kind.heldLink);
    }
  }

  get moved(): boolean {
    return this.toTarget.size > 0;
  }

  // The target, where rows are written, and the kind's own type, which keeps
  // rows written before the mapping until a rewrite moves them.
  reads(type: string): string[] {
    const target = this.toTarget.get(type);
    return [
      ...(target === undefined ? [] : [target]),
      ...(this.closed.has(type) ? [] : [type]),
    ];
  }

  // Marfa finds an item by its ID under any type the key reaches.
  readable(type: string): string {
    return this.reads(type)[0] ?? this.reached ?? type;
  }

  out(type: string): string {
    return this.toTarget.get(type) ?? type;
  }

  own(type: string): string {
    return this.toOwn.get(type) ?? type;
  }

  leave(type: string, own: string, map: TypeMap | undefined): void {
    this.left.set(type, { own, map });
  }

  leftBy(own: string): string[] {
    return [...this.left].flatMap(([type, one]) =>
      one.own === own ? [type] : [],
    );
  }

  // Whether the row is on a type that its kind has left, where the key writes
  // nothing.
  waits(id: string): boolean {
    return this.left.has(this.served.get(id) ?? "");
  }

  item<T extends Item>(item: T): T {
    this.serve(item);
    return this.viewed(item);
  }

  private serve(item: Pick<Item, "id" | "type">): void {
    this.served.set(item.id, item.type);
    this.left.get(item.type)?.map?.serve(item);
  }

  // Notes nothing, for a row as it once was.
  viewed<T extends Item>(item: T): T {
    const left = this.left.get(item.type);
    if (left !== undefined)
      return left.map?.viewed(item) ?? { ...item, type: left.own };
    const type = this.toOwn.get(item.type);
    const onTarget = this.onTarget.get(item.type);
    const onOwn =
      onTarget === undefined ? this.onOwn.get(item.type) : undefined;
    if (type === undefined && onTarget === undefined && onOwn === undefined)
      return item;
    let properties =
      onTarget !== undefined
        ? onTarget.read(item.properties)
        : onOwn !== undefined
          ? onOwn.readUnmoved(item.properties)
          : item.properties;
    const map = onTarget ?? onOwn;
    if (map !== undefined) {
      properties = { ...properties, [statusTypeKey]: item.type };
      if (onOwn !== undefined && !Object.hasOwn(properties, statusLiteralKey)) {
        const field = map.statusField();
        const raw = field === undefined ? undefined : item.properties[field];
        if (typeof raw === "string") properties[statusLiteralKey] = raw;
      }
    }
    return this.apart({ ...item, type: type ?? item.type, properties });
  }

  properties(
    view: Readonly<Record<string, unknown>>,
    at: { type: string } | { id: string },
  ): Record<string, unknown> {
    const served = "type" in at ? this.out(at.type) : this.served.get(at.id);
    const fields = served === undefined ? undefined : this.onTarget.get(served);
    return fields === undefined ? unviewed(view) : fields.write(view);
  }

  view(
    id: string,
    properties: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> {
    const served = this.served.get(id);
    if (served === undefined) return { ...properties };
    const left = this.left.get(served);
    if (left !== undefined)
      return left.map?.view(id, properties) ?? { ...properties };
    const view = this.onTarget.get(served)?.read(properties) ??
      this.onOwn.get(served)?.readUnmoved(properties) ?? { ...properties };
    return this.apart({ id, type: served, properties: view }).properties;
  }

  heldLink(target: string): string | undefined {
    return this.held.get(target);
  }

  noteTag(id: string, tagged: boolean, created: boolean): void {
    if (tagged) this.tagged.add(id);
    else this.tagged.delete(id);
    if (tagged && created) this.born.add(id);
  }

  isTagged(id: string): boolean {
    return this.tagged.has(id) || this.born.has(id);
  }

  holdsLink(type: string): boolean {
    return this.fieldOf(type) !== undefined;
  }

  // A row as Marfa holds it names the target, and one viewed the kind's type.
  private fieldOf(type: string): string | undefined {
    return this.held.get(type) ?? this.held.get(this.out(type));
  }

  // The link the row goes by where its target holds it as a plain property.
  linkBy(item: Pick<Item, "id" | "type" | "properties">): string | undefined {
    const field = this.fieldOf(item.type);
    const link = field === undefined ? undefined : item.properties[field];
    return typeof link !== "string" ||
      link === "" ||
      (this.copies.has(item.id) && this.copies.get(item.id) !== link)
      ? undefined
      : link;
  }

  // Taken from a view and not from what the row holds: another field the
  // mapping fills from the link would give it back.
  apart<T extends Pick<Item, "id" | "type" | "properties">>(item: T): T {
    const field = this.fieldOf(item.type);
    if (
      field === undefined ||
      !this.copies.has(item.id) ||
      this.linkBy(item) !== undefined
    )
      return item;
    const properties = { ...item.properties };
    Reflect.deleteProperty(properties, field);
    return { ...item, properties };
  }

  servedAs(id: string): string | undefined {
    return this.served.get(id);
  }

  // The own type of the kind that the row was last answered as.
  viewedAs(id: string): string | undefined {
    const type = this.served.get(id);
    return type === undefined
      ? undefined
      : (this.left.get(type)?.own ?? this.own(type));
  }
}

type Landing = Pick<ResolvedType, "above" | "roles"> & {
  readonly target: string;
};

function takes(
  list: readonly string[] | undefined,
  { target, above, roles }: Landing,
): boolean {
  if (list === undefined || list.length === 0 || list.includes("*"))
    return true;
  return list.some(
    (one) =>
      one === target ||
      above.includes(one) ||
      (one.startsWith("role:") && roles.has(one.slice("role:".length))),
  );
}

export function unfitConnections(
  connections: readonly ConnectionDefinition[],
  kinds: ReadonlyMap<string, Landing>,
  served: readonly EdgeType[],
): Map<string, Map<string, string>> {
  const unfit = new Map<string, Map<string, string>>();
  const placed = (type: string) => kinds.get(type);
  for (const connection of connections) {
    const wire = wireOf(connection.id);
    const edge = served.find((one) => one.id === wire.edge);
    if (edge === undefined) continue;
    const [rowEnd, otherEnd] = wire.inbound
      ? [edge.to_type_constraints, edge.from_type_constraints]
      : [edge.from_type_constraints, edge.to_type_constraints];
    const others = (connection.to_type_constraints ?? []).flatMap((type) => {
      const there = placed(type);
      return there === undefined || there.target === type
        ? []
        : [{ own: type, ...there }];
    });
    const farMisfit = others.find((other) => !takes(otherEnd, other));
    for (const own of connection.from_type_constraints ?? []) {
      const here = placed(own);
      if (here === undefined) continue;
      const nearMisfit = here.target !== own && !takes(rowEnd, here);
      if (!nearMisfit && farMisfit === undefined) continue;
      const why = nearMisfit
        ? `${own} lands on ${here.target}`
        : `${farMisfit?.own ?? ""} lands on ${farMisfit?.target ?? ""}`;
      const held = unfit.get(own) ?? new Map<string, string>();
      held.set(connection.id, why);
      unfit.set(own, held);
    }
  }
  return unfit;
}

function oneForOne(
  fields: Readonly<Record<string, FieldSource>>,
  overrides: Readonly<Record<string, string>>,
): boolean {
  return (
    Object.keys(overrides).length === 0 &&
    Object.entries(fields).every(
      ([field, source]) => "from" in source && source.from === field,
    )
  );
}

type Fields = Readonly<Record<string, FieldSource>>;

const fillsOver = (fields: Fields | undefined, link: string | undefined) => {
  const source = link === undefined ? undefined : fields?.[link];
  return source !== undefined && !("from" in source && source.from === link);
};

// The owner's fields with the kind's link in its own place, first, so the link
// is read from there. A target that names another link holds it as `heldLink`.
function keepingLink(
  fields: Fields | undefined,
  link: string | undefined,
  heldLink: string | undefined,
): Fields | undefined {
  if (fields === undefined || link === undefined) return fields;
  const rest = Object.fromEntries(
    Object.entries(fields).filter(([field]) => field !== link),
  );
  return heldLink === undefined || (fields[link] && !fillsOver(fields, link))
    ? { [link]: { from: link }, ...rest }
    : rest;
}

function shapeFields(input: {
  label: string;
  own: string;
  target: string;
  kindFields: readonly string[];
  entry: KindMapping | undefined;
  link: string | undefined;
  heldLink: string | undefined;
  ownType: ResolvedType | undefined;
  ownWords: OwnWords | undefined;
  resolved: ResolvedType | undefined;
}): { fields: FieldMap | undefined; omitted: string[] } {
  const { entry, kindFields, heldLink, ownWords } = input;
  const target = input.resolved ?? input.ownType;
  const implicit =
    ownWords !== undefined &&
    target !== undefined &&
    (input.target !== input.own ||
      Object.keys(entry?.status_overrides ?? {}).length > 0);
  const fields: Fields | undefined =
    keepingLink(entry?.fields, input.link, heldLink) ??
    (implicit
      ? Object.fromEntries(
          kindFields
            .filter((name) => target.fields.has(name))
            .map((name) => [name, { from: name }]),
        )
      : undefined);
  if (fields === undefined) return { fields: undefined, omitted: [] };
  const overrides = entry?.status_overrides ?? {};
  const named = new Set(
    Object.values(fields).flatMap((source) =>
      "from" in source ? [source.from] : [],
    ),
  );
  const unnamed = kindFields.filter(
    (field) => field !== heldLink && !named.has(field),
  );
  const simple = oneForOne(fields, overrides);
  if (input.target === input.own && simple) {
    if (unnamed.length === 0) return { fields: undefined, omitted: [] };
    // A field the type does not declare, which the mapping cannot name,
    // was never written; only a declared one the owner left out is.
    const own = input.ownType;
    return {
      fields: undefined,
      omitted:
        own === undefined
          ? unnamed
          : unnamed.filter((field) => own.fields.has(field)),
    };
  }
  if (simple && (ownWords === undefined || !named.has(ownWords.field)))
    return { fields: undefined, omitted: unnamed };
  const map = new FieldMap({
    label: input.label,
    own: input.own,
    target: input.target,
    kindFields,
    fields,
    overrides,
    ownStatus: ownWords,
    targetStatus: target?.status,
    heldLink,
  });
  return { fields: map, omitted: [...map.omitted] };
}

async function readByTemplates(
  entry: KindMapping | undefined,
): Promise<Set<string>> {
  const sources = Object.values(entry?.fields ?? {}).flatMap((source) =>
    "template" in source ? [source.template] : [],
  );
  if (sources.length === 0) return new Set();
  await loadTemplates();
  return new Set(sources.flatMap((source) => templateNames(source)));
}

const fileFields = ["blob_ref", "mime_type"];

// Another kind whose rows a type still holds, and the command that moves them.
export interface Holder {
  readonly kind: string;
  readonly command: string;
}

// Whether the owner's mapping has a kind on, or, where it says nothing, the
// kind's own default.
export function kindEnabled(kind: Kind, mapping: Mapping): boolean {
  const entry = kind.name === undefined ? undefined : mapping.kinds[kind.name];
  return entry?.enabled ?? kind.enabled ?? true;
}

export function landsOnOwn(kind: Kind, mapping: Mapping): boolean {
  const target = mapping.kinds[kind.name ?? ""]?.target_type;
  return (
    kindEnabled(kind, mapping) && (target ?? kind.type.id) === kind.type.id
  );
}

// The connector's own types that the key does not write and no kind lands on,
// as this build declares them.
export type Closed = ReadonlyMap<string, TypeDefinition>;

// A kind is stopped alone, with a condition, where its target is gone, cannot
// hold its file, or is another kind's type or still holds another kind's rows,
// since the kit could not tell their rows apart.
export async function planKinds<E extends SettingsDeclaration>(
  connector: Connector<E>,
  mapping: Mapping,
  resolve: (type: string) => Promise<ResolvedType | undefined>,
  edgeTypes: () => Promise<readonly EdgeType[]>,
  heldBy?: (target: string, own: string) => Promise<Holder | undefined>,
  closed: Closed = new Map(),
): Promise<Plan> {
  const conditions = new Map<string, string>();
  const notes = new Map<string, string>();
  const owns = new Set(connector.types.map((kind) => kind.type.id));
  const chosen = connector.types.map((kind) => {
    const entry =
      kind.name === undefined ? undefined : mapping.kinds[kind.name];
    return {
      kind,
      enabled: kindEnabled(kind, mapping),
      target: entry?.target_type ?? kind.type.id,
    };
  });
  const sharing = new Map<string, number>();
  for (const { enabled, target, kind } of chosen) {
    if (enabled && target !== kind.type.id)
      sharing.set(target, (sharing.get(target) ?? 0) + 1);
  }
  const plans = new Map<string, KindPlan>();
  const placed = new Map<string, Landing>();
  for (const { kind, enabled, target } of chosen) {
    const own = kind.type.id;
    const label = kind.name ?? own;
    const base = {
      name: kind.name,
      own,
      target,
      omitted: [] as string[],
      omittedTables: [] as string[],
      heldLink: undefined,
      unfit: new Set<string>(),
      mapped: kind.name === undefined ? undefined : mapping.kinds[kind.name],
    };
    const stop = (key: string, why: string): void => {
      conditions.set(`${key}:${label}`, why);
      plans.set(own, { ...base, off: why });
    };
    if (!enabled) {
      plans.set(own, {
        ...base,
        off:
          mapping.kinds[kind.name ?? ""]?.enabled === false
            ? `the owner turned the kind ${label} off, so it brings nothing`
            : `the kind ${label} ships off until the owner turns it on, so it brings nothing`,
      });
      continue;
    }
    const entry =
      kind.name === undefined ? undefined : mapping.kinds[kind.name];
    const link = kind.type.link_field;
    if (fillsOver(entry?.fields, link))
      conditions.set(
        `mapping-link:${label}`,
        `${link ?? ""} on ${target} always holds the service's own ID, which is how ${label} items are found, so what your mapping puts there is not written. To keep that value, map it to another field.`,
      );
    const needsVocabulary = kind.fields.some(
      (name) =>
        kind.type.fields[name]?.type === "status" ||
        (kind.type.parent != null && kind.type.fields[name] === undefined),
    );
    const ownType =
      needsVocabulary || entry?.fields !== undefined
        ? await resolve(own)
        : undefined;
    const ownWords = ownWordsOf(kind, ownType);
    if (target === own) {
      const shaped = shapeFields({
        label,
        own,
        target,
        kindFields: kind.fields,
        entry,
        link,
        heldLink: undefined,
        ownType,
        ownWords,
        resolved: undefined,
      });
      const read = await readByTemplates(entry);
      const unread = shaped.omitted.filter((field) => !read.has(field));
      if (unread.length > 0)
        notes.set(
          label,
          `the kind ${label} lands on ${target} without ${unread.join(", ")}, since its mapping fills no field from them`,
        );
      const ownStatus = ownType?.status;
      plans.set(own, {
        ...base,
        off: undefined,
        ownStatus,
        ownWords,
        omitted: shaped.omitted,
        fields: shaped.fields,
      });
      placed.set(own, { target: own, above: [], roles: new Set() });
      continue;
    }
    if (owns.has(target) || (sharing.get(target) ?? 0) > 1) {
      stop(
        "mapping-shared",
        `the kind ${label} is mapped onto ${target}, which ${owns.has(target) ? "is another kind's own type" : "another kind is also mapped onto"}, so the connector could not tell their items apart, and the kind brings nothing until the mapping gives it a type of its own`,
      );
      continue;
    }
    const holder = await heldBy?.(target, own);
    if (holder !== undefined) {
      const first =
        mapping.kinds[holder.kind]?.enabled === false
          ? `turn ${holder.kind} on, map it onto another type and `
          : "";
      stop(
        "mapping-held",
        `the kind ${label} is mapped onto ${target}, which still holds rows of the kind ${holder.kind}, so the connector could not tell their items apart, and the kind brings nothing. To move those rows, ${first}run ${holder.command}, or map ${label} onto another type`,
      );
      continue;
    }
    const resolved = await resolve(target);
    if (resolved === undefined) {
      stop(
        "mapping-target",
        `the kind ${label} is mapped onto ${target}, which the instance does not hold or this connector may not read, so it brings nothing until the type is back or the mapping names another`,
      );
      continue;
    }
    const lacking = kind.fields.includes("blob_ref")
      ? fileFields.filter((field) => !resolved.fields.has(field))
      : [];
    if (lacking.length > 0) {
      stop(
        "mapping-target",
        `the kind ${label} is mapped onto ${target}, which lacks ${lacking.join(" and ")}, so it cannot hold the kind's files, and the kind brings nothing until the mapping names a file type`,
      );
      continue;
    }
    const heldLink =
      link !== undefined && resolved.link !== link ? link : undefined;
    const shaped = shapeFields({
      label,
      own,
      target,
      kindFields: kind.fields,
      entry,
      link,
      heldLink,
      ownType,
      ownWords,
      resolved,
    });
    const omitted =
      entry?.fields === undefined
        ? kind.fields.filter(
            (field) => field !== heldLink && !resolved.fields.has(field),
          )
        : shaped.omitted;
    const omittedTables = Object.keys(kind.type.tables ?? {}).filter(
      (table) => !resolved.tables.has(table),
    );
    const read = await readByTemplates(entry);
    const left = [
      ...omitted.filter((field) => !read.has(field)),
      ...omittedTables.map((table) => `the table ${table}`),
    ];
    if (left.length > 0) {
      notes.set(
        label,
        `the kind ${label} lands on ${target} without ${left.join(", ")}, ${entry?.fields === undefined ? "which that type does not declare" : "since its mapping fills no field from them, or that type does not declare them"}`,
      );
    }
    plans.set(own, {
      ...base,
      off: undefined,
      omitted,
      omittedTables,
      heldLink,
      fields: shaped.fields,
      ownStatus: ownType?.status,
      ownWords,
    });
    placed.set(own, { target, above: resolved.above, roles: resolved.roles });
  }
  if ([...plans.values()].some((plan) => plan.fields?.templated === true))
    await loadTemplates();
  const connections = connector.connections ?? [];
  if (
    connections.length > 0 &&
    [...placed].some(([own, p]) => own !== p.target)
  ) {
    const unfit = unfitConnections(connections, placed, await edgeTypes());
    for (const [own, skipped] of unfit) {
      const plan = plans.get(own);
      if (plan === undefined) continue;
      plans.set(own, { ...plan, unfit: new Set(skipped.keys()) });
      for (const [connection, why] of skipped) {
        conditions.set(
          `mapping-connection:${plan.name ?? own}:${connection}`,
          `the connection ${connection} from ${plan.name ?? own} is not written, since ${why}, which the edge type ${wireOf(connection).edge} does not take`,
        );
      }
    }
  }
  return {
    version: mapping.version,
    kinds: plans,
    map: new TypeMap(plans.values(), closed),
    conditions,
    notes,
  };
}

export function readOnlyTargets(
  plan: Plan,
  readOnly: readonly string[],
): string[] {
  return [
    ...new Set(
      readOnly.flatMap((own) => {
        const kind = plan.kinds.get(own);
        return kind === undefined
          ? [own]
          : kind.off === undefined
            ? [kind.target]
            : [];
      }),
    ),
  ];
}

export function narrowedBy(
  plan: Plan,
  narrowed: Narrowed | undefined,
): Narrowed | undefined {
  const fields = new Map(narrowed?.fields ?? []);
  const tables = new Map(narrowed?.tables ?? []);
  for (const kind of plan.kinds.values()) {
    if (kind.omitted.length > 0)
      fields.set(kind.own, [
        ...new Set([...(fields.get(kind.own) ?? []), ...kind.omitted]),
      ]);
    if (kind.omittedTables.length > 0)
      tables.set(kind.own, [
        ...new Set([...(tables.get(kind.own) ?? []), ...kind.omittedTables]),
      ]);
  }
  if (fields.size === 0 && tables.size === 0) return narrowed;
  return { fields, tables, conditions: narrowed?.conditions ?? new Map() };
}

export interface PreviewKind {
  readonly name?: string | undefined;
  readonly type: { readonly id: string; readonly link_field?: string };
  readonly fields: readonly string[];
}

export function fieldMapOf(input: {
  readonly kind: PreviewKind;
  readonly mapping: KindMapping;
  readonly own: ResolvedType;
  readonly target: ResolvedType;
}): FieldMap {
  const { kind, mapping, own, target } = input;
  const targetType = mapping.target_type ?? own.id;
  const link = kind.type.link_field;
  const heldLink =
    targetType !== own.id && link !== undefined && target.link !== link
      ? link
      : undefined;
  const fields =
    keepingLink(mapping.fields, link, heldLink) ??
    Object.fromEntries(
      kind.fields
        .filter((field) => target.fields.has(field))
        .map((field) => [field, { from: field }]),
    );
  return new FieldMap({
    label: kind.name ?? own.id,
    own: own.id,
    target: targetType,
    kindFields: kind.fields,
    fields,
    overrides: mapping.status_overrides ?? {},
    ownStatus: own.status,
    targetStatus: target.status,
    heldLink,
  });
}

// Reads nothing from Marfa or the vendor: `own` and `target` are the types as
// Marfa answers them. An item already on the target is written back as read, a
// fixed or templated field keeping the row's value; one on a differing own type
// is rendered as an entry.
export async function previewOf(input: {
  readonly kind: PreviewKind;
  readonly mapping: KindMapping;
  readonly own: ResolvedType;
  readonly target: ResolvedType;
  readonly from: { readonly entry: Entry } | { readonly item: Item };
}): Promise<{ result: PreviewResult; conditions: FieldFaults }> {
  const { mapping, own, target } = input;
  const targetType = mapping.target_type ?? own.id;
  const map = fieldMapOf(input);
  let properties: Record<string, unknown>;
  let conditions: FieldFaults;
  let sourceItem: string | null = null;
  if ("item" in input.from && input.from.item.type === targetType) {
    const { item } = input.from;
    sourceItem = item.id;
    conditions = new Map();
    properties = map.write(map.read(item.properties));
  } else {
    if (map.templated) await loadTemplates();
    let entry: Entry;
    let id: string | undefined;
    if ("entry" in input.from) entry = input.from.entry;
    else {
      const { item } = input.from;
      sourceItem = id = item.id;
      entry = {
        source_id: item.source_id ?? item.id,
        properties: { ...item.properties },
      };
    }
    const shaped = map.entry(entry, id);
    properties = map.write(shaped.entry.properties);
    conditions = shaped.faults;
  }
  const titleField = target.titleField;
  const title = titleField === undefined ? undefined : properties[titleField];
  return {
    result: {
      type: targetType,
      properties,
      ...(typeof title === "string" && { title }),
      source_item: sourceItem,
    },
    conditions,
  };
}
