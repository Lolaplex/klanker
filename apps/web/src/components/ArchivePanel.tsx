import React, { useState } from "react";
import { RefreshCw } from "lucide-react";
import type { ArchivedPersonaRow, ArchivedWorkspaceRow, KlankerInstance } from "../types/klanker";
import { api } from "../services/api";
import { swrKey, useSWR } from "../services/swrCache";
import { dialogs } from "../services/dialogs";
import { friendlyHostName, originHostLabel } from "../hostPicker";
import { t as tr, useI18n } from "../i18n";

export interface ArchivePanelProps {
  instance: KlankerInstance;
  workspace: string;
  workspaceLabel?: string;
  onWorkspaceRestored?: () => void;
  onPersonaRestored?: (workspace: string) => void;
}

type ArchiveData = {
  workspaces: ArchivedWorkspaceRow[];
  personas: ArchivedPersonaRow[];
  unsupported: boolean;
};

const missingArchiveEndpoint = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return /^404\b/.test(message) || message.includes(" 404");
};

const errText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const conflictText = (error: unknown, kind: string): string => {
  const message = errText(error);
  if (/^409\b/.test(message) || message.includes(" 409")) {
    return tr("An active {kind} with this ID already exists.", { kind });
  }
  return message;
};

function formatArchivedAt(value: string): string {
  const raw = (value || "").trim();
  if (!raw) return tr("unknown time");
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) return raw;
  const diff = Math.max(0, Date.now() - ts);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return tr("just now");
  if (minutes < 60) return tr("{minutes}m ago", { minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return tr("{hours}h ago", { hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return tr("{days}d ago", { days });
  return new Date(ts).toLocaleString();
}

/** Settings → Archive: restore or purge archived workspaces and Klankers.
 *  Backend routes stay persona-shaped; every visible noun stays Klanker. */
export const ArchivePanel: React.FC<ArchivePanelProps> = ({
  instance,
  workspace,
  workspaceLabel,
  onWorkspaceRestored,
  onPersonaRestored,
}) => {
  useI18n();
  const archiveKey = swrKey(instance.id, workspace || "default", "archive");
  const archiveSwr = useSWR(
    archiveKey,
    async (): Promise<ArchiveData> => {
      const settled = await Promise.allSettled([
        api.listArchivedWorkspaces(instance),
        api.listArchivedPersonas(instance, workspace || "default"),
      ]);
      const errors = settled.filter((row): row is PromiseRejectedResult => row.status === "rejected").map((row) => row.reason);
      if (errors.some(missingArchiveEndpoint)) {
        return { workspaces: [], personas: [], unsupported: true };
      }
      if (errors.length) throw errors[0];
      return {
        workspaces: settled[0].status === "fulfilled" ? settled[0].value : [],
        personas: settled[1].status === "fulfilled" ? settled[1].value : [],
        unsupported: false,
      };
    },
    { ttlMs: 15_000, persist: "session" }
  );
  // origin_host_id → machine label: the ws hosts map names member machines
  // by device_id or host_id, so archived workspaces created on a paired
  // host show "sigmanas", never a raw host_ hex (klanker#229 follow-up).
  const hostsSwr = useSWR(
    swrKey(instance.id, workspace || "default", "archive:hosts"),
    () => api.fetchWorkspaceHosts(workspace || "default"),
    { ttlMs: 30_000, persist: "session" }
  );
  const hostInfoSwr = useSWR(
    swrKey("local", "host-info"),
    () => api.fetchHostInfo(),
    { ttlMs: 30_000, persist: "session" }
  );
  const labelForOrigin = (originHostId: string, backendLabel?: string): string => {
    const id = (originHostId || "").trim();
    const resolved = originHostLabel(id, {
      selfHostId: hostInfoSwr.data?.host_id,
      selfLabel: hostInfoSwr.data?.host_label,
      hosts: hostsSwr.data,
    });
    // originHostLabel falls back to the shortened-id form when neither the
    // own host nor the hosts map resolve — prefer the backend-resolved
    // machine label over that fallback.
    if (resolved !== friendlyHostName(id)) return resolved;
    const label = (backendLabel || "").trim();
    if (label && label !== id) return label;
    return resolved;
  };
  const [busyId, setBusyId] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const data = archiveSwr.data;
  const archivedWorkspaces = data?.workspaces ?? [];
  const archivedPersonas = data?.personas ?? [];
  const activeWorkspaceLabel = workspaceLabel || workspace || "default";

  const refresh = async () => {
    setNote(null);
    await archiveSwr.refresh().catch((error) => setNote(errText(error)));
  };

  const restoreWorkspace = async (row: ArchivedWorkspaceRow) => {
    const key = `workspace:${row.archive_id}`;
    if (busyId) return;
    setBusyId(key);
    setNote(null);
    try {
      await api.restoreArchivedWorkspace(instance, row.archive_id);
      await archiveSwr.refresh();
      onWorkspaceRestored?.();
    } catch (error) {
      setNote(conflictText(error, tr("workspace")));
    } finally {
      setBusyId(null);
    }
  };

  const purgeWorkspace = async (row: ArchivedWorkspaceRow) => {
    const key = `workspace:${row.archive_id}`;
    if (busyId) return;
    const label = row.label || row.id;
    if (!(await dialogs.confirm(tr("Permanently delete workspace \"{label}\"? This cannot be undone.", { label }), { danger: true }))) return;
    setBusyId(key);
    setNote(null);
    try {
      await api.purgeArchivedWorkspace(instance, row.archive_id);
      await archiveSwr.refresh();
      onWorkspaceRestored?.();
    } catch (error) {
      setNote(errText(error));
    } finally {
      setBusyId(null);
    }
  };

  const restorePersona = async (row: ArchivedPersonaRow) => {
    const key = `persona:${row.archive_id}`;
    if (busyId) return;
    setBusyId(key);
    setNote(null);
    try {
      await api.restoreArchivedPersona(instance, workspace || "default", row.archive_id);
      await archiveSwr.refresh();
      onPersonaRestored?.(workspace || "default");
    } catch (error) {
      setNote(conflictText(error, "Klanker"));
    } finally {
      setBusyId(null);
    }
  };

  const purgePersona = async (row: ArchivedPersonaRow) => {
    const key = `persona:${row.archive_id}`;
    if (busyId) return;
    const label = row.name || row.id;
    if (!(await dialogs.confirm(tr("Permanently delete Klanker \"{label}\"? This cannot be undone.", { label }), { danger: true }))) return;
    setBusyId(key);
    setNote(null);
    try {
      await api.purgeArchivedPersona(instance, workspace || "default", row.archive_id);
      await archiveSwr.refresh();
      onPersonaRestored?.(workspace || "default");
    } catch (error) {
      setNote(errText(error));
    } finally {
      setBusyId(null);
    }
  };

  const actionBtn = "shrink-0 px-2 py-0.5 border border-strong rounded-md text-[10px] text-ink-secondary hover:text-ink-primary disabled:opacity-50";
  const rowKey = (row: ArchivedWorkspaceRow | ArchivedPersonaRow) => row.archive_id || row.id;

  return (
    <div className="flex-1 min-h-0 flex flex-col font-mono text-xs">
      <div className="shrink-0 px-4 py-2.5 border-b border-subtle flex items-center gap-2">
        <span className="text-[10px] uppercase tracking-wider text-ink-muted">{tr("archive")}</span>
        <button
          type="button"
          onClick={() => void refresh()}
          className="ml-auto inline-flex h-9 w-9 shrink-0 items-center justify-center text-ink-muted hover:text-ink-primary transition-colors"
          aria-label={tr("Refresh archive")}
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4 pb-[max(1rem,var(--sab))] md:pb-4 space-y-4">
        {(note || archiveSwr.error) && <div className="text-[11px] text-red-500 break-words">{note || archiveSwr.error}</div>}
        {data?.unsupported ? (
          <p className="text-[11px] text-ink-dim">{tr("Archive management requires a newer agents-relay.")}</p>
        ) : (
          <>
            <section className="space-y-2" aria-label={tr("Archived workspaces")}>
              <div className="text-[10px] uppercase tracking-wider text-ink-muted">{tr("Archived workspaces")}</div>
              {!data && !archiveSwr.error && <div className="text-ink-dim text-[11px]">…</div>}
              {data && archivedWorkspaces.length === 0 && <div className="text-ink-dim text-[11px]">{tr("No archived workspaces.")}</div>}
              {archivedWorkspaces.map((ws) => {
                const key = `workspace:${ws.archive_id}`;
                return (
                  <div key={rowKey(ws)} className="border border-subtle rounded-md p-2.5 space-y-1.5">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-ink-primary">{ws.label || ws.id}</span>
                      <button type="button" disabled={!!busyId} onClick={() => void restoreWorkspace(ws)} className={actionBtn}>
                        {busyId === key ? "…" : tr("Restore")}
                      </button>
                      <button
                        type="button"
                        disabled={!!busyId}
                        onClick={() => void purgeWorkspace(ws)}
                        className={`${actionBtn} text-red-400`}
                      >
                        {tr("Delete permanently")}
                      </button>
                    </div>
                    <div className="text-ink-dim text-[10px] truncate">
                      {tr("archived")} {formatArchivedAt(ws.archived_at)}
                      {ws.origin_host_id ? tr(" · created on {host}", { host: labelForOrigin(ws.origin_host_id, ws.origin_host_label) }) : ""}
                    </div>
                  </div>
                );
              })}
            </section>

            <section className="space-y-2" aria-label={tr("Archived Klankers")}>
              <div className="flex items-center gap-2">
                <div className="text-[10px] uppercase tracking-wider text-ink-muted">{tr("Archived Klankers")}</div>
                <span className="px-1.5 py-0.5 rounded-full border border-strong text-[9px] text-ink-muted">{activeWorkspaceLabel}</span>
              </div>
              {!data && !archiveSwr.error && <div className="text-ink-dim text-[11px]">…</div>}
              {data && archivedPersonas.length === 0 && <div className="text-ink-dim text-[11px]">{tr("No archived Klankers in this workspace.")}</div>}
              {archivedPersonas.map((persona) => {
                const key = `persona:${persona.archive_id}`;
                return (
                  <div key={rowKey(persona)} className="border border-subtle rounded-md p-2.5 space-y-1.5">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-ink-primary">{persona.name || persona.id}</span>
                      {persona.role && <span className="shrink-0 px-1.5 py-0.5 rounded-full border border-strong text-[9px] uppercase tracking-wider text-ink-muted">{persona.role}</span>}
                      <button type="button" disabled={!!busyId} onClick={() => void restorePersona(persona)} className={actionBtn}>
                        {busyId === key ? "…" : tr("Restore")}
                      </button>
                      <button
                        type="button"
                        disabled={!!busyId}
                        onClick={() => void purgePersona(persona)}
                        className={`${actionBtn} text-red-400`}
                      >
                        {tr("Delete permanently")}
                      </button>
                    </div>
                    <div className="text-ink-dim text-[10px] truncate">{tr("archived")} {formatArchivedAt(persona.archived_at)}</div>
                  </div>
                );
              })}
            </section>
          </>
        )}
      </div>
    </div>
  );
};
