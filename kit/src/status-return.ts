import {
  agreedState,
  held,
  mark,
  sideOf,
  type Agreement,
} from "./agreement.js";
import type { Marfa } from "./marfa.js";
import type { Plan } from "./mapping.js";
import { unsentAs } from "./restored.js";
import { Store, type Kept } from "./store.js";
import { leftUnsent } from "./unsent.js";

export interface StatusReturn {
  id: string;
  version: number;
  key: string;
  own?: string;
  sourceId?: string;
  mapping?: string;
  landed?: Record<string, string>;
  from: string;
  to: string;
  field: string;
  word: string | null;
  base: string | null;
  editAt?: string;
  writtenAt?: string;
  connectorWrite?: true;
  restore?: true;
  exactWords: string[];
  restoredFields: string[];
}

export function readStatusReturn(value: unknown): StatusReturn {
  if (typeof value !== "object" || !value)
    throw new Error("invalid status return");
  const record = value as Record<keyof StatusReturn, unknown>;
  const literal = (v: unknown) => v === null || typeof v === "string";
  if (
    ![record.id, record.key, record.from, record.to, record.field].every(
      (v) => typeof v === "string",
    ) ||
    !Number.isSafeInteger(record.version) ||
    ![record.own, record.sourceId, record.mapping].every(
      (v) => v === undefined || typeof v === "string",
    ) ||
    (record.landed !== undefined &&
      (!record.landed ||
        typeof record.landed !== "object" ||
        Array.isArray(record.landed) ||
        !Object.values(record.landed).every((v) => typeof v === "string"))) ||
    !literal(record.word) ||
    !literal(record.base) ||
    (record.editAt !== undefined && typeof record.editAt !== "string") ||
    (record.writtenAt !== undefined && typeof record.writtenAt !== "string") ||
    (record.connectorWrite !== undefined && record.connectorWrite !== true) ||
    !Array.isArray(record.exactWords) ||
    !record.exactWords.every((word) => typeof word === "string") ||
    !Array.isArray(record.restoredFields) ||
    !record.restoredFields.every((field) => typeof field === "string") ||
    (record.restore !== undefined && record.restore !== true)
  )
    throw new Error("invalid status return");
  return record as unknown as StatusReturn;
}

export async function finishStatusReturn(
  marfa: Marfa,
  connectorId: string,
  process: string,
  kept: Kept,
  intent: StatusReturn,
  plan: Plan | undefined,
  conditions: Map<string, string>,
): Promise<string | undefined> {
  const planned = intent.own ? plan?.kinds.get(intent.own) : undefined;
  const store = new Store(marfa, connectorId, process);
  store.restoredAt = kept.restored?.at;
  const row = await marfa.item(intent.id, true);
  const clear = async () => {
    const next = { ...kept };
    next.statusReturns =
      kept.statusReturns?.filter((r) => r.id !== intent.id) ?? [];
    await store.save(next);
    kept.statusReturns = next.statusReturns;
  };
  const hold = (why: string) => {
    conditions.set(
      `status-return:${intent.id}`,
      `${intent.id} is held because ${why}. Move it back to ${intent.from} and retry the rewrite to recover its current status`,
    );
  };
  // The row is on a type the kind has since left, where Marfa may not show it,
  // and the rewrite that moves it on takes over what this return holds.
  if (
    planned !== undefined &&
    planned.off === undefined &&
    planned.target !== intent.to &&
    (row === undefined || row.type === intent.to)
  )
    return;
  if (row?.type !== intent.to) {
    await clear();
    return;
  }
  const map = planned?.fields;
  if (intent.mapping !== undefined && map?.mark !== intent.mapping) {
    hold("its destination mapping changed before the agreement was saved");
    return;
  }
  const after =
    row.version === intent.version + 1
      ? []
      : (await marfa.versions(row.id)).filter(
          (v) => v.version >= intent.version + 1,
        );
  const moved = after[0] ?? row;
  if (
    !intent.landed &&
    (moved.version !== intent.version + 1 ||
      moved.type !== intent.to ||
      moved.writer?.kind !== "key" ||
      moved.writer.id !== intent.key ||
      (moved.properties[intent.field] ?? null) !== intent.word)
  ) {
    hold(
      `its retained versions cannot confirm the return at version ${String(intent.version + 1)}`,
    );
    return;
  }
  const saved = new Map<string, string>();
  await store.fetch([row.id], saved);
  const record: Agreement = store.get(row.id) ?? {
    state: agreedState(row.state),
    vendor: {},
    marfa: sideOf(Object.keys(moved.properties), moved.properties),
  };
  const field = map?.statusField() ?? intent.field;
  const paired = record.paired;
  const savedAt = Date.parse(saved.get(row.id) ?? "");
  // An edit from before a move that never settled, or that landed as a word that
  // isn't sent, is in the agreement alone.
  const unsent =
    paired?.choice === undefined
      ? undefined
      : paired.choice === intent.word
        ? record.waiting?.[field]
        : intent.restore && intent.writtenAt;
  const editAt = intent.editAt ?? unsent;
  const settledSinceEdit =
    editAt !== undefined &&
    savedAt > Date.parse(editAt) &&
    (record.marfa[field] ?? "") === mark(intent.word) &&
    record.waiting?.[field] === undefined &&
    paired?.choice === undefined;
  const laterAgreement =
    intent.writtenAt === undefined || savedAt > Date.parse(intent.writtenAt);
  const markedBase = laterAgreement
    ? intent.exactWords.find((word) => mark(word) === record.marfa[field])
    : undefined;
  const agreedBase =
    (unsent !== undefined ||
      (laterAgreement && paired?.type === intent.from)) &&
    paired?.base !== undefined
      ? paired.base
      : (markedBase ?? intent.base);
  // As the last run left it on the type it came from.
  const isLeft =
    leftUnsent(record, field, paired?.row) &&
    (editAt === undefined || savedAt > Date.parse(editAt));
  const pending =
    editAt !== undefined &&
    intent.word !== agreedBase &&
    !settledSinceEdit &&
    !isLeft;
  const confirmed =
    !intent.connectorWrite || laterAgreement || paired?.base === intent.base;
  const vendor = !confirmed
    ? undefined
    : paired?.vendor !== undefined
      ? paired.vendor
      : intent.exactWords.find((word) => mark(word) === record.vendor[field]);
  const raw = paired?.sent !== undefined ? paired.sent : vendor;
  const ownWords = planned?.ownWords?.words;
  // A return to the kind's own type often has no field map. The recorded
  // vendor word is written only when that type declares it.
  const landing = (raw: string | null): string | null | undefined => {
    if (raw === null) return null;
    if (map) return map.word(raw);
    return ownWords?.some((word) => word.value === raw) === true
      ? raw
      : undefined;
  };
  const view = (word: string | null) =>
    word === null || !map ? word : map.wordBack(word);
  const isRestored = intent.restore === true && unsent === undefined;
  const restored = isRestored && raw !== undefined ? landing(raw) : undefined;
  const word = restored === undefined ? intent.word : restored;
  if (
    word !== intent.word &&
    (row.properties[intent.field] ?? null) === intent.word
  ) {
    const uninterrupted =
      after.length === row.version - (intent.version + 1) &&
      after.every(
        (v, index) =>
          v.version === intent.version + 1 + index &&
          v.type === intent.to &&
          (v.properties[intent.field] ?? null) === intent.word,
      );
    if (uninterrupted && row.type === intent.to) {
      const properties = { ...row.properties };
      if (word === null) Reflect.deleteProperty(properties, intent.field);
      else properties[intent.field] = word;
      await marfa.update(
        row.id,
        row.version,
        properties,
        undefined,
        undefined,
        true,
      );
    } else {
      hold(
        "its retained versions cannot distinguish a later status choice from its return",
      );
      return;
    }
  }
  const base = pending || isLeft ? agreedBase : word;
  const agreement: Agreement = {
    ...(isLeft ? unsentAs(record, field, word) : record),
    marfa: { ...record.marfa },
    vendor: { ...record.vendor },
    paired: {
      type: intent.to,
      row: word,
      base,
      ...(pending && { choice: intent.word }),
      ...(vendor !== undefined && { vendor }),
      ...(paired?.sent !== undefined && confirmed && { sent: paired.sent }),
    },
  };
  const projected = map?.read(moved.properties) ?? moved.properties;
  for (const restored of intent.restoredFields) {
    const value = intent.landed
      ? intent.landed[restored]
      : mark(held(projected, restored));
    if (value) agreement.marfa[restored] = value;
  }
  const localMark = mark(view(isLeft ? word : base));
  if (!localMark) Reflect.deleteProperty(agreement.marfa, field);
  else agreement.marfa[field] = localMark;
  if (!confirmed) Reflect.deleteProperty(agreement.vendor, field);
  else if (raw !== undefined) {
    const physical = landing(raw);
    const vendorMark = physical === undefined ? "" : mark(view(physical));
    if (!vendorMark) Reflect.deleteProperty(agreement.vendor, field);
    else agreement.vendor[field] = vendorMark;
  }
  if (pending) {
    agreement.waiting = { ...agreement.waiting, [field]: editAt };
    agreement.edited = {
      ...agreement.edited,
      [field]: mark(view(intent.word)),
    };
  } else if (agreement.waiting) {
    agreement.waiting = { ...agreement.waiting };
    Reflect.deleteProperty(agreement.waiting, field);
    if (!Object.keys(agreement.waiting).length) delete agreement.waiting;
  }
  store.set(row.id, agreement);
  await store.flush();
  await clear();
  // A word the own type does not declare is not written on the next send
  // either, so it is not an older value waiting for that send.
  if (raw !== undefined && landing(raw) === undefined) return undefined;
  return isRestored && restored === undefined ? field : undefined;
}
