import { createHash } from "node:crypto";
import type { Entry, Item } from "@withmarfa/connector";
import type { Scope } from "../src/files.js";

type Held = Item & { fileKey?: string };

/** A scope over rows kept in memory: an upsert loads the file as the kit does, and a load that throws leaves the row unwritten. */
export class FakeScope {
  readonly rows = new Map<string, Held>();
  readonly gone = new Set<string>();
  readonly loads: string[] = [];
  // The kit loads a file again where Marfa's limit refused its upload.
  loadsEach = 1;
  // How many keys each `inspect` was asked for.
  readonly inspected: number[] = [];
  readonly controller = new AbortController();
  private next = 1;

  readonly scope = {
    signal: this.controller.signal,
    log: { info: () => undefined, condition: () => undefined },
    linkedEach: (
      type: string,
      edge: string,
      targets: { type: string; ids: readonly string[] },
    ) =>
      Promise.resolve(
        new Map(
          targets.ids.map((id) => {
            const target =
              this.rows.get(`${targets.type} ${id}`)?.id ?? `id-${id}`;
            return [
              id,
              {
                rows: [...this.rows.values()].filter(
                  (row) =>
                    row.type === type &&
                    row.state === "active" &&
                    row.edges?.[edge]?.data.some(
                      (one) => one.to_id === target,
                    ) === true,
                ),
                waiting: [],
              },
            ];
          }),
        ),
      ),
    inspect: (type: string, by: { source_ids?: readonly string[] }) => {
      this.inspected.push(by.source_ids?.length ?? 0);
      return Promise.resolve({
        items: [...this.rows.values()].filter(
          (row) =>
            row.type === type &&
            by.source_ids?.includes(row.source_id ?? "") === true,
        ),
        tombstones: [...this.gone]
          .filter((key) => key.startsWith(`${type} `))
          .map((key) => ({ key: key.slice(type.length + 1) })),
      });
    },
    upsert: async (type: string, entries: readonly Entry[]) => {
      for (const entry of entries) {
        const from =
          typeof entry.movedFrom === "string" ? entry.movedFrom : undefined;
        const movedKey = from === undefined ? undefined : `${type} ${from}`;
        const moved =
          movedKey === undefined ? undefined : this.rows.get(movedKey);
        if (movedKey !== undefined) this.rows.delete(movedKey);
        const was = this.rows.get(`${type} ${entry.source_id}`) ?? moved;
        if (was?.state === "trashed") continue;
        const properties: Record<string, unknown> = {
          ...was?.properties,
          ...entry.properties,
        };
        let fileKey = was?.fileKey;
        if (entry.file !== undefined && entry.file.key !== was?.fileKey) {
          this.loads.push(entry.source_id);
          try {
            let loaded = await entry.file.load(this.controller.signal);
            const whole = async (): Promise<Uint8Array> =>
              loaded.bytes instanceof Uint8Array
                ? loaded.bytes
                : new Uint8Array(
                    await new Response(loaded.bytes).arrayBuffer(),
                  );
            let bytes = await whole();
            for (let again = 1; again < this.loadsEach; again += 1) {
              loaded = await entry.file.load(this.controller.signal);
              bytes = await whole();
            }
            properties["blob_ref"] =
              `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
            properties["mime_type"] = loaded.mime_type;
            properties["bytes"] = bytes.length;
            fileKey = entry.file.key;
          } catch {
            if (this.controller.signal.aborted)
              throw this.controller.signal.reason;
            continue;
          }
        }
        const edges = Object.fromEntries(
          Object.entries(entry.connections ?? {}).map(([edge, targets]) => [
            edge,
            {
              data: targets.map((target) => ({
                to_id:
                  this.rows.get(`${target.type} ${target.id}`)?.id ??
                  `id-${target.id}`,
              })),
            },
          ]),
        );
        this.rows.set(`${type} ${entry.source_id}`, {
          id: was?.id ?? `id-${entry.source_id}-${String(this.next++)}`,
          type,
          source_id: entry.source_id,
          state: was?.state ?? "active",
          properties,
          edges: Object.keys(edges).length > 0 ? edges : was?.edges,
          ...(fileKey !== undefined && { fileKey }),
        } as unknown as Held);
      }
    },
  } as unknown as Scope;

  state(type: string, sourceId: string, state: string): void {
    const row = this.rows.get(`${type} ${sourceId}`);
    if (row !== undefined) row.state = state as Item["state"];
  }

  purge(type: string, sourceId: string): void {
    this.rows.delete(`${type} ${sourceId}`);
    this.gone.add(`${type} ${sourceId}`);
  }

  of(type: string): Held[] {
    return [...this.rows.values()].filter((row) => row.type === type);
  }
}
