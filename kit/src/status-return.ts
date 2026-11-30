import {
  agreedState,
  held,
  mark,
  sideOf,
  type Agreement,
} from "./agreement.js";
import type { Marfa } from "./marfa.js";
import { Store, type Kept } from "./store.js";

/** The exact retype that will make the agreement readable again. Only one
 * row at a time needs a receipt in the connector's state. */
export interface StatusReturn {
  id: string;
  version: number;
  key: string;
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
): Promise<string | undefined> {
  const intent = kept.statusReturn;
  if (!intent) return;
  const store = new Store(marfa, connectorId, process);
  const row = await marfa.item(intent.id, true);
  const clear = async () => {
    const next = { ...kept };
    delete next.statusReturn;
    await store.save(next);
    delete kept.statusReturn;
  };
  // The destination is the kind's own type, granted to the connector.
  // Nothing there, the bin included, needs this return settled.
  if (!row || row.type !== intent.to) {
    await clear();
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
    moved.version !== intent.version + 1 ||
    moved.type !== intent.to ||
    moved.writer?.kind !== "key" ||
    moved.writer.id !== intent.key ||
    (moved.properties[intent.field] ?? null) !== intent.word
  )
    throw new Error(
      `cannot confirm the return of ${intent.id} at version ${String(intent.version + 1)}. Move it back to ${intent.from} to retry with its current status`,
    );
  const saved = new Map<string, string>();
  await store.fetch([row.id], saved);
  const record: Agreement = store.get(row.id) ?? {
    state: agreedState(row.state),
    vendor: {},
    marfa: sideOf(Object.keys(moved.properties), moved.properties),
  };
  const field = intent.field;
  const paired = record.paired;
  const savedAt = Date.parse(saved.get(row.id) ?? "");
  const settledSinceEdit =
    intent.editAt !== undefined &&
    savedAt > Date.parse(intent.editAt) &&
    (record.marfa[field] ?? "") === mark(intent.word) &&
    record.waiting?.[field] === undefined &&
    paired?.choice === undefined;
  const laterAgreement =
    intent.writtenAt === undefined || savedAt > Date.parse(intent.writtenAt);
  const markedBase = laterAgreement
    ? intent.exactWords.find((word) => mark(word) === record.marfa[field])
    : undefined;
  const agreedBase =
    laterAgreement && paired?.type === intent.from && paired.base !== undefined
      ? paired.base
      : (markedBase ?? intent.base);
  const pending =
    intent.editAt !== undefined &&
    intent.word !== agreedBase &&
    !settledSinceEdit;
  const confirmed =
    !intent.connectorWrite || laterAgreement || paired?.base === intent.base;
  const vendor = !confirmed
    ? undefined
    : paired?.vendor !== undefined
      ? paired.vendor
      : intent.exactWords.find((word) => mark(word) === record.vendor[field]);
  const raw = paired?.sent !== undefined ? paired.sent : vendor;
  const word = intent.restore && raw !== undefined ? raw : intent.word;
  if (word !== intent.word && (row.properties[field] ?? null) === intent.word) {
    const uninterrupted =
      after.length === row.version - moved.version &&
      after.every(
        (v, index) =>
          v.version === moved.version + index &&
          v.type === intent.to &&
          (v.properties[field] ?? null) === intent.word,
      );
    if (uninterrupted && row.type === intent.to) {
      const properties = { ...row.properties };
      if (word === null) Reflect.deleteProperty(properties, field);
      else properties[field] = word;
      await marfa.update(
        row.id,
        row.version,
        properties,
        undefined,
        undefined,
        true,
      );
    } else
      throw new Error(
        `cannot distinguish a later status choice on ${row.id} from its return; choose the intended status on the row`,
      );
  }
  const base = pending ? agreedBase : word;
  const agreement: Agreement = {
    ...record,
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
  for (const restored of intent.restoredFields) {
    const value = mark(held(moved.properties, restored));
    if (value) agreement.marfa[restored] = value;
  }
  if (base === null) Reflect.deleteProperty(agreement.marfa, field);
  else agreement.marfa[field] = mark(base);
  if (!confirmed) Reflect.deleteProperty(agreement.vendor, field);
  else if (vendor !== undefined) {
    if (vendor === null) Reflect.deleteProperty(agreement.vendor, field);
    else agreement.vendor[field] = mark(vendor);
  }
  if (pending && intent.editAt !== undefined)
    agreement.waiting = { ...agreement.waiting, [field]: intent.editAt };
  else if (agreement.waiting) {
    agreement.waiting = { ...agreement.waiting };
    Reflect.deleteProperty(agreement.waiting, field);
    if (!Object.keys(agreement.waiting).length) delete agreement.waiting;
  }
  store.set(row.id, agreement);
  await store.flush();
  await clear();
  return intent.restore && raw === undefined ? field : undefined;
}
