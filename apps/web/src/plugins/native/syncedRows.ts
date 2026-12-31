import type { AbiStreamFrame } from "../../services/api";

export interface SyncedRow { rev: number; value: unknown }
export interface SyncedEntry extends SyncedRow { key: string; deleted: boolean }

interface Watch {
  subscribe: (topics: string[], onFrame: (frame: AbiStreamFrame) => void) => () => void;
  workspaceId: string;
  pluginId: string;
  /** All rows, at the start and after every reconnect. */
  onBaseline: (rows: Record<string, SyncedRow>) => void;
  onDelta: (entries: SyncedEntry[]) => void;
}

/** What a plugin saved with `synced.set`, kept fresh while others write.
 *  Only rows of this plugin in this workspace get through. */
export function watchSyncedRows({ subscribe, workspaceId, pluginId, onBaseline, onDelta }: Watch): { rows: () => Record<string, SyncedRow>; stop: () => void } {
  let rows: Record<string, SyncedRow> = {};
  const stop = subscribe(["ui-state"], (frame) => {
    if (frame.topic !== "ui-state") return;
    if (frame.event === "baseline") {
      const data = frame.data as Record<string, Record<string, Record<string, SyncedRow>>> | undefined;
      rows = { ...(data?.[workspaceId]?.[pluginId] ?? {}) };
      onBaseline(rows);
      return;
    }
    if (frame.event !== "delta") return;
    const payload = frame.payload as Record<string, unknown> | undefined;
    if (!payload || payload.workspace_id !== workspaceId || payload.storage_class !== "synced-store") return;
    // One write from here, or a batch from another computer.
    const written = Array.isArray(payload.entries) ? payload.entries as Array<Record<string, unknown> | null> : [payload];
    const entries: SyncedEntry[] = [];
    for (const row of written) {
      if (!row || row.scope !== pluginId || typeof row.key !== "string") continue;
      const entry = { key: row.key, rev: Number(row.rev ?? 0), value: row.value ?? null, deleted: row.deleted === true };
      if (entry.deleted) delete rows[entry.key];
      else rows[entry.key] = { rev: entry.rev, value: entry.value };
      entries.push(entry);
    }
    if (entries.length) onDelta(entries);
  });
  return { rows: () => rows, stop };
}
