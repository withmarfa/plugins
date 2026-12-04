import { closeSync, fsyncSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { readIfThere, writeWhole } from "./files.js";

export interface MintRecord {
  version: string | null;
  start_sequence: number;
}

function valid(sequence: unknown): sequence is number {
  return (
    typeof sequence === "number" &&
    Number.isSafeInteger(sequence) &&
    sequence >= 0
  );
}

// Answers nothing for a record that is lost, which one that cannot be parsed
// or holds the wrong fields is too: it would never mend itself. A file that
// cannot be read throws, since what it holds may be whole.
export function readMintRecord(path: string): MintRecord | undefined {
  const text = readIfThere(path);
  if (text === undefined) return undefined;
  // An earlier release wrote only the version, with no sequence: read it as sequence 0, not as a lost record.
  if (/^\d+\.\d+\.\d+$/.test(text)) return { version: text, start_sequence: 0 };
  let record: Partial<MintRecord> | null;
  try {
    record = JSON.parse(text) as Partial<MintRecord> | null;
  } catch {
    return undefined;
  }
  if (
    !record ||
    (record.version !== null && typeof record.version !== "string") ||
    !valid(record.start_sequence)
  )
    return undefined;
  return { version: record.version, start_sequence: record.start_sequence };
}

export function writeMintRecord(path: string, record: MintRecord): void {
  writeWhole(path, JSON.stringify(record), 0o600);
  // writeWhole syncs the temporary file before renaming. Sync the rename
  // too, before a launch can send the reserved number to Marfa.
  const directory = openSync(dirname(path), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

export function reserveStart(
  path: string,
  version: string,
  local: number,
  observed: number,
): number {
  if (!valid(local) || !valid(observed))
    throw new Error("invalid sandbox start sequence");
  const next = Math.max(local, observed) + 1;
  if (!Number.isSafeInteger(next))
    throw new Error("sandbox start sequence is exhausted");
  writeMintRecord(path, { version, start_sequence: next });
  return next;
}
