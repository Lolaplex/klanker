import React, { useEffect, useMemo, useRef, useState } from "react";
import { Archive, Plus, Trash2, X } from "lucide-react";
import type { KlankerInstance, WorkspaceRow } from "../../types/klanker";
import { api } from "../../services/api";
import { swrKey, useSWR, writeSWR } from "../../services/swrCache";
import { buildPolicyPatch, deviceRoleBadge, isHubRow, mergeDeviceRows, normalizeSyncPolicy, shortId, type RepoEditRow } from "../../wsShare";
import { canonicalDeviceIdFor, friendlyHostName } from "../../hostPicker";
import { Select } from "../ui/Select";
import { FoldersPicker } from "../FoldersPicker";
import { WsSkillsRoutinesTab, WsMemoryTab, WsJobsTracesTab } from "../WsManageTabs";
import { WsInboxTab } from "../WsInboxTab";
import { inputClass } from "../ui/inputClass";
import { useI18n } from "../../i18n";
import { Switch } from "../ui/Switch";

const WorkspaceHealthCard = React.lazy(() => import("../WorkspaceHealthCard").then((m) => ({ default: m.WorkspaceHealthCard })));
const SharePeople = React.lazy(() => import("./SharePeople").then((m) => ({ default: m.SharePeople })));
const WsAllowlistPanel = React.lazy(() => import("../WsDataPanels").then((m) => ({ default: m.WsAllowlistPanel })));
const labelClass = "text-[12px] text-ink-primary";

export type WorkspaceSection = "general" | "sharing" | "skills" | "memory" | "jobs" | "inbox";

export interface WorkspaceSettingsHandle {
  isDirty: () => boolean;
  save: () => Promise<boolean>;
  discard: () => void;
}

interface Props {
  instance: KlankerInstance;
  workspace: WorkspaceRow;
  section: WorkspaceSection;
  /** Persona rows of this workspace for the inbox tab (names + targets). */
  treePersonas?: { id: string; name?: string }[];
  /** Inbox "open chat" — selects the contact in the sidebar. */
  onOpenInboxChat?: (ws: string, persona: string) => void;
  /** Job id is its goal-session id — open it as a chat. */
  onOpenSession?: (ws: string, persona: string, session: string) => void;
  onSaved: (row: WorkspaceRow) => void;
  /** Open the name step for a new persona. The shell saves it after a name. */
  onNamePersona?: (workspaceId: string, suggestedName?: string) => void;
  onDeleteWorkspace?: (wsId: string) => void;
  onDeleteWorkspacePermanently?: (wsId: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  actionsRef?: React.MutableRefObject<WorkspaceSettingsHandle | null>;
}

const blankRepo = (): RepoEditRow => ({ slug: "", url: "", checkout_mode: "worktree", path: "" });

type SavedSettings = {
  label: string;
  folders: string[];
  syncPolicy: string;
  checkedHosts: ReadonlySet<string>;
  defaultHost: string;
  failover: string;
  repos: RepoEditRow[];
};

const repoRowsFromWorkspace = (workspace: WorkspaceRow): RepoEditRow[] =>
  (workspace.repos || []).map((r) => ({
    slug: String(r.slug || ""),
    url: String(r.url || ""),
    checkout_mode: r.checkout_mode === "shared" ? "shared" : "worktree",
    path: "",
  }));

const savedSettingsFromWorkspace = (workspace: WorkspaceRow): SavedSettings => ({
  label: workspace.label || "",
  folders: [...(workspace.folders || [])],
  syncPolicy: normalizeSyncPolicy(workspace.sync_policy),
  checkedHosts: new Set(workspace.sync_hosts || []),
  defaultHost: workspace.default_host || "",
  failover: String(workspace.execution?.failover || "none"),
  repos: repoRowsFromWorkspace(workspace),
});

const cloneRepos = (rows: RepoEditRow[]): RepoEditRow[] => rows.map((r) => ({ ...r }));
const cloneSavedSettings = (settings: SavedSettings): SavedSettings => ({
  ...settings,
  folders: [...settings.folders],
  checkedHosts: new Set(settings.checkedHosts),
  repos: cloneRepos(settings.repos),
});

const sameStrings = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i]);

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...a].every((value) => b.has(value));

export const sameRepoDefs = (a: readonly RepoEditRow[], b: readonly RepoEditRow[]): boolean =>
  a.length === b.length &&
  a.every((row, i) => {
    const other = b[i];
    return row.slug === other.slug && row.url === other.url && row.checkout_mode === other.checkout_mode;
  });

export const sameRepoPaths = (a: readonly RepoEditRow[], b: readonly RepoEditRow[]): boolean =>
  a.length === b.length &&
  a.every((row, i) => {
    const other = b[i];
    return row.slug.trim() === other.slug.trim() && row.path.trim() === other.path.trim();
  });

const sameSavedSettings = (a: SavedSettings, b: SavedSettings): boolean =>
  a.label === b.label &&
  sameStrings(a.folders, b.folders) &&
  a.syncPolicy === b.syncPolicy &&
  sameSet(a.checkedHosts, b.checkedHosts) &&
  a.defaultHost === b.defaultHost &&
  a.failover === b.failover &&
  sameRepoDefs(a.repos, b.repos) &&
  sameRepoPaths(a.repos, b.repos);

const mergeRepoPaths = (rows: readonly RepoEditRow[], paths: Record<string, string>, onlyEmpty: boolean): RepoEditRow[] =>
  rows.map((row) => {
    const path = paths[row.slug] || "";
    if (!path) return { ...row };
    return onlyEmpty && row.path ? { ...row } : { ...row, path };
  });

/** Workspace settings body for the side panel: one surface for workspace
 *  config (General), layer-2 sharing (Sharing), skills/routines, memory
 *  files and jobs/traces. Secrets never belong here: provider keys live
 *  in the host vault only. */
export const WorkspaceSettings: React.FC<Props> = ({
  instance,
  workspace,
  section,
  treePersonas = [],
  onOpenInboxChat,
  onOpenSession,
  onSaved,
  onNamePersona,
  onDeleteWorkspace,
  onDeleteWorkspacePermanently,
  onDirtyChange,
  actionsRef,
}) => {
  const { t } = useI18n();
  const [savedSettings, setSavedSettings] = useState<SavedSettings>(() => savedSettingsFromWorkspace(workspace));
  const [label, setLabel] = useState(savedSettings.label);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [note, setNote] = useState<string | null>(null);
  const [savedFlash, setSavedFlash] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [adoptBusy, setAdoptBusy] = useState(false);
  const [adoptError, setAdoptError] = useState<string | null>(null);
  const [homeBusy, setHomeBusy] = useState(false);

  const showSharing = instance.kind === "local" || instance.id === "local";
  // Legacy rows may read `shared` from disk — the backend enforces it
  // identically to `synced`, so the UI normalizes it away (klanker#187).
  const [syncPolicy, setSyncPolicy] = useState(savedSettings.syncPolicy);
  const [checkedHosts, setCheckedHosts] = useState<ReadonlySet<string>>(
    () => new Set(savedSettings.checkedHosts)
  );
  const [defaultHost, setDefaultHost] = useState(savedSettings.defaultHost);
  const [failover, setFailover] = useState(savedSettings.failover);
  const [repos, setRepos] = useState<RepoEditRow[]>(() => cloneRepos(savedSettings.repos));
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // Attached folders are host-local server-side and never land in synced state.
  const [folders, setFolders] = useState<string[]>(() => [...savedSettings.folders]);
  const hostsKey = swrKey(instance.id, workspace.id, "workspace-modal:hosts");
  const hostsSwr = useSWR(
    hostsKey,
    () => api.fetchWorkspaceHosts(workspace.id),
    { ttlMs: 15_000, persist: "session", enabled: showSharing }
  );
  const hubDevicesSwr = useSWR(
    swrKey("local", "hub-devices"),
    () => api.fetchHubDevices(),
    { ttlMs: 15_000, persist: "session", enabled: showSharing }
  );
  const hostInfoSwr = useSWR(
    swrKey("local", "host-info"),
    () => api.fetchHostInfo(),
    { ttlMs: 30_000, persist: "session" }
  );
  const wsHosts = hostsSwr.data ?? null;
  const hubDevices = hubDevicesSwr.data ?? [];
  const hostInfo = hostInfoSwr.data ?? null;
  const hostsNote = hostsSwr.error || hubDevicesSwr.error || null;

  // Auto-recall is scoped to THIS workspace (moved out of global Settings,
  // klanker#160 U05) — fetch once per open.
  const recallKey = swrKey(instance.id, workspace.id, "recall");
  const recallSwr = useSWR(
    recallKey,
    () => api.getRecall(instance, workspace.id),
    { ttlMs: 30_000, persist: "session" }
  );
  const [recallEdited, setRecallEdited] = useState<boolean | null>(null);
  const recallOn = recallEdited ?? recallSwr.data ?? null;
  const [recallNote, setRecallNote] = useState<string | null>(null);

  const wasSynced = normalizeSyncPolicy(workspace.sync_policy) !== "local";
  const freezeWarning = wasSynced && syncPolicy === "local";
  const policyDirty = useRef(false);
  const pathsLoaded = useRef(false);
  const hostsSeeded = useRef(false);
  const defaultHostDirty = useRef(false);
  const checkedHostsDirty = useRef(false);

  useEffect(() => () => {
    if (savedTimer.current !== null) clearTimeout(savedTimer.current);
  }, []);

  const toggleRecall = (on: boolean) => {
    setRecallEdited(on);
    setRecallNote(null);
    api
      .setRecall(instance, workspace.id, on)
      .then((applied) => {
        writeSWR(recallKey, applied, { persist: "session" });
        setRecallEdited(null);
      })
      .catch((e) => {
        setRecallEdited(null);
        const message = e instanceof Error ? e.message : String(e);
        setRecallNote(t("recall off: {message}", { message }));
      });
  };

  // Member presence + the full paired-device list (members that went
  // offline stay listed; never-paired devices can be checked in).
  useEffect(() => {
    if (!showSharing) return;
    const h = hostsSwr.data;
    if (h) {
      if (!hostsSeeded.current) {
        hostsSeeded.current = true;
        const seed = (prev: ReadonlySet<string>) => {
          const next = new Set(prev);
          for (const host of h.hosts || []) if (host.self || host.role === "owner") next.add(host.device_id);
          return next;
        };
        if (!checkedHostsDirty.current) setCheckedHosts((prev) => seed(prev));
        setSavedSettings((prev) => ({ ...prev, checkedHosts: seed(prev.checkedHosts) }));
      }
      if (h.sync_policy) {
        const relayed = normalizeSyncPolicy(h.sync_policy);
        if (!policyDirty.current) setSyncPolicy((prev) => (prev === relayed ? prev : relayed));
        setSavedSettings((prev) => (prev.syncPolicy === relayed ? prev : { ...prev, syncPolicy: relayed }));
      }
      if (h.default_host) {
        const canonicalDefault = canonicalDeviceIdFor(h, h.default_host);
        if (!defaultHostDirty.current) setDefaultHost((prev) => (prev === canonicalDefault ? prev : canonicalDefault));
        setSavedSettings((prev) => (prev.defaultHost === canonicalDefault ? prev : { ...prev, defaultHost: canonicalDefault }));
      }
    }
    // Host-local checkout paths come from the relay (host_paths.json) —
    // merge into empty path fields only, an edited value is never
    // overwritten by the slower fetch.
    void api
      .fetchRepoPaths(workspace.id)
      .then((paths) => {
        if (pathsLoaded.current) return;
        pathsLoaded.current = true;
        setRepos((prev) => mergeRepoPaths(prev, paths, true));
        setSavedSettings((prev) => ({ ...prev, repos: mergeRepoPaths(prev.repos, paths, false) }));
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace.id, showSharing, hostsSwr.data]);

  const deviceRows = useMemo(() => mergeDeviceRows(wsHosts, hubDevices), [wsHosts, hubDevices]);
  const originHostId = (workspace.origin_host_id || "").trim();
  const originLabel = useMemo(() => {
    if (!originHostId) return "";
    if (hostInfo?.host_id === originHostId && hostInfo.host_label) return hostInfo.host_label;
    const wsRow = wsHosts?.hosts?.find((row) => row.host_id === originHostId || row.device_id === originHostId);
    if (wsRow?.label) return wsRow.label;
    const deviceRow = hubDevices.find((row) => row.host_id === originHostId || row.id === originHostId);
    if (deviceRow?.label) return deviceRow.label;
    const backendLabel = (workspace.origin_host_label || "").trim();
    if (backendLabel && backendLabel !== originHostId) return backendLabel;
    return friendlyHostName(originHostId);
  }, [originHostId, hostInfo, wsHosts, hubDevices, workspace.origin_host_label]);
  const owner = wsHosts?.owner || "";
  /** The hub is infrastructure, not a peer — peer rows are the toggleable
   *  member devices besides the hub and this device itself. */
  const hubRowPresent = deviceRows.some(isHubRow);
  const peerRows = deviceRows.filter((d) => !isHubRow(d) && !d.self);
  const pendingCollisions = wsHosts?.pending_collisions ?? [];

  const toggleHost = (deviceId: string) => {
    checkedHostsDirty.current = true;
    setCheckedHosts((prev) => {
      const next = new Set(prev);
      if (next.has(deviceId)) next.delete(deviceId);
      else next.add(deviceId);
      return next;
    });
  };

  const setRepo = (idx: number, patch: Partial<RepoEditRow>) => {
    setRepos((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  };

  const currentSettings = (): SavedSettings => ({
    label,
    folders: [...folders],
    syncPolicy,
    checkedHosts: new Set(checkedHosts),
    defaultHost,
    failover,
    repos: cloneRepos(repos),
  });
  const settingsDirty = !sameSavedSettings(currentSettings(), savedSettings);
  const dirtySection = section === "general" || section === "sharing";
  const showSaveBar = dirtySection && settingsDirty;

  const flashSaved = () => {
    setSavedFlash(true);
    if (savedTimer.current !== null) clearTimeout(savedTimer.current);
    savedTimer.current = setTimeout(() => {
      setSavedFlash(false);
      savedTimer.current = null;
    }, 2500);
  };

  const discard = () => {
    const saved = cloneSavedSettings(savedSettings);
    setLabel(saved.label);
    setFolders(saved.folders);
    setSyncPolicy(saved.syncPolicy);
    setCheckedHosts(new Set(saved.checkedHosts));
    setDefaultHost(saved.defaultHost);
    setFailover(saved.failover);
    setRepos(cloneRepos(saved.repos));
    policyDirty.current = false;
    defaultHostDirty.current = false;
    checkedHostsDirty.current = false;
    setNote(null);
  };

  const adoptRemoteWorkspace = async (hub = "") => {
    if (adoptBusy) return;
    setAdoptBusy(true);
    setAdoptError(null);
    try {
      await api.adoptWorkspace(workspace.id, hub);
      const rows = await api.listWorkspaces(instance).catch(() => [] as WorkspaceRow[]);
      onSaved(rows.find((row) => row.id === workspace.id) || workspace);
      await hostsSwr.refresh().catch(() => undefined);
    } catch (e) {
      setAdoptError(e instanceof Error ? e.message : String(e));
    } finally {
      setAdoptBusy(false);
    }
  };

  const setAsHome = async () => {
    if (homeBusy || workspace.is_home) return;
    setHomeBusy(true);
    setNote(null);
    try {
      const row = await api.setWorkspaceHome(instance, workspace.id);
      onSaved(row || { ...workspace, is_home: true });
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setHomeBusy(false);
    }
  };

  const translatePolicyError = (error: string): string => {
    const syncHostPrefix = "invalid sync_hosts device id: ";
    if (error.startsWith(syncHostPrefix)) {
      return t("invalid sync_hosts device id: {value}", { value: error.slice(syncHostPrefix.length) });
    }
    const defaultHostPrefix = "invalid default_host id: ";
    if (error.startsWith(defaultHostPrefix)) {
      return t("invalid default_host id: {value}", { value: error.slice(defaultHostPrefix.length) });
    }
    const invalidSlugPrefix = "invalid repo slug: ";
    if (error.startsWith(invalidSlugPrefix)) {
      return t("invalid repo slug: {value}", { value: error.slice(invalidSlugPrefix.length) });
    }
    const duplicateSlugPrefix = "duplicate repo slug: ";
    if (error.startsWith(duplicateSlugPrefix)) {
      return t("duplicate repo slug: {value}", { value: error.slice(duplicateSlugPrefix.length) });
    }
    if (error === "sync_policy must be local|synced") return t("sync_policy must be local|synced");
    if (error === "failover must be standby|none") return t("failover must be standby|none");
    return error;
  };

  const save = async (): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    const submitted = cloneSavedSettings(currentSettings());
    setBusy(true);
    setNote(null);
    try {
      const labelChanged = label.trim() !== savedSettings.label.trim();
      const foldersChanged = !sameStrings(folders, savedSettings.folders);
      const policyChanged =
        showSharing &&
        (syncPolicy !== savedSettings.syncPolicy ||
          !sameSet(checkedHosts, savedSettings.checkedHosts) ||
          defaultHost !== savedSettings.defaultHost ||
          failover !== savedSettings.failover ||
          !sameRepoDefs(repos, savedSettings.repos));
      const repoPathsChanged = showSharing && !sameRepoPaths(repos, savedSettings.repos);

      let patch: Parameters<typeof api.updateWorkspace>[2] = {};
      if (labelChanged) patch.label = label.trim();
      if (foldersChanged) patch.folders = folders;
      if (policyChanged) {
        const built = buildPolicyPatch(
          {
            sync_policy: syncPolicy,
            sync_hosts: [...checkedHosts],
            default_host: defaultHost,
            failover,
            repos,
          },
          workspace
        );
        if (!built.ok) {
          setNote(translatePolicyError(built.error));
          return false;
        }
        patch = { ...patch, ...built.patch };
      }

      let row: WorkspaceRow | null = null;
      if (Object.keys(patch).length > 0) {
        row = await api.updateWorkspace(instance, workspace.id, patch);
      }
      if (repoPathsChanged) {
        const paths: Record<string, string> = {};
        for (const r of repos) if (r.slug.trim() && r.path.trim()) paths[r.slug.trim()] = r.path.trim();
        await api.putRepoPaths(workspace.id, paths);
      }
      onSaved(
        row || {
          ...workspace,
          ...(labelChanged ? { label: label.trim() || workspace.id } : {}),
          ...(foldersChanged ? { folders: [...folders] } : {}),
        }
      );
      setSavedSettings(cloneSavedSettings(submitted));
      flashSaved();
      return true;
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  useEffect(() => {
    if (settingsDirty) return;
    const nextLabel = workspace.label || "";
    const nextFolders = [...(workspace.folders || [])];
    setSavedSettings((prev) =>
      prev.label === nextLabel && sameStrings(prev.folders, nextFolders)
        ? prev
        : { ...prev, label: nextLabel, folders: [...nextFolders] }
    );
    setLabel((prev) => (prev === nextLabel ? prev : nextLabel));
    setFolders((prev) => (sameStrings(prev, nextFolders) ? prev : nextFolders));
  }, [settingsDirty, workspace]);

  useEffect(() => {
    onDirtyChange?.(settingsDirty);
  }, [onDirtyChange, settingsDirty]);

  useEffect(() => {
    if (!actionsRef) return;
    actionsRef.current = { isDirty: () => settingsDirty, save, discard };
    return () => {
      actionsRef.current = null;
    };
  });

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-3 flex flex-col gap-3">
          {section === "general" && (
            <>
              <section className="border border-strong rounded-lg p-3 flex flex-col gap-3" aria-label="Workspace">
                <div className="text-[13px] font-semibold text-ink-primary">{t("Workspace")}</div>
                <label className="flex flex-col gap-1">
                  <span className={labelClass}>{t("label")}</span>
                  <input className={inputClass} value={label} onChange={(e) => setLabel(e.target.value)} placeholder={workspace.id} />
                </label>
                <div className="flex items-center gap-2">
                  {workspace.is_home ? (
                    <span className="rounded-full border border-subtle px-2 py-0.5 text-[11px] text-ink-secondary" data-testid="workspace-home-badge">{t("Home workspace")}</span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void setAsHome()}
                      disabled={homeBusy}
                      className="rounded-md border border-subtle px-2.5 py-1 text-[11px] text-ink-secondary hover:border-strong hover:text-ink-primary disabled:opacity-50"
                      data-testid="set-workspace-home"
                    >
                      {homeBusy ? t("setting…") : t("Set as Home")}
                    </button>
                  )}
                  {workspace.is_home && (
                    <span className="text-[11px] text-ink-secondary">{t("Move Home to another workspace before archiving or deleting this one.")}</span>
                  )}
                </div>
                <label className="flex items-center gap-2">
                  <Switch
                    checked={!!recallOn}
                    disabled={recallOn === null}
                    onCheckedChange={toggleRecall}
                    ariaLabel="auto-recall memory"
                  />
                  <span className={labelClass}>{t("Auto-recall memory before each turn")}</span>
                </label>
                {recallNote && <p className="text-[11px] text-ink-secondary">{recallNote}</p>}
              </section>

              <section className="border border-strong rounded-lg p-3 flex flex-col gap-2" aria-label="Folders and boundary">
                <div className="text-[13px] font-semibold text-ink-primary">{t("Folders & boundary")}</div>
                <FoldersPicker folders={folders} onChange={setFolders} />
              </section>

              <React.Suspense fallback={null}>
                <WorkspaceHealthCard instance={instance} workspace={workspace.id} />
              </React.Suspense>

              <details className="border border-strong rounded-lg p-3 flex flex-col gap-3" data-testid="general-advanced" open={advancedOpen} onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}>
                <summary className="text-[13px] font-semibold text-ink-primary cursor-pointer select-none">{t("Advanced")}</summary>
                <div className="flex flex-col gap-3 pt-2">
                  {advancedOpen && (
                    <React.Suspense fallback={null}>
                      <WsAllowlistPanel instance={instance} workspace={workspace.id} />
                    </React.Suspense>
                  )}
                  <div className="pt-1 text-[11px] text-ink-secondary font-mono space-y-0.5" aria-label="Workspace provenance">
                    <div>{t("workspace id: {id}", { id: workspace.id })}</div>
                    {originHostId && originLabel && <div>{t("created on: {host}", { host: originLabel })}</div>}
                  </div>
                </div>
              </details>

              {(onDeleteWorkspace || onDeleteWorkspacePermanently) && (
                <div className="flex items-center justify-between gap-2 rounded-md border border-subtle px-3 py-2">
                  <span className="text-[11px] text-ink-secondary">
                    {workspace.is_home ? t("wsDeleteLeaveHome") : t("Archive or delete this workspace")}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="workspace-modal-archive"
                      disabled={!!workspace.is_home || busy}
                      onClick={() => onDeleteWorkspace?.(workspace.id)}
                      className="inline-flex items-center gap-1 rounded-md border border-strong px-2.5 py-1 text-[11px] text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Archive className="h-3.5 w-3.5" />
                      {t("Archive")}
                    </button>
                    <button
                      type="button"
                      data-testid="workspace-modal-delete"
                      disabled={!!workspace.is_home || busy}
                      onClick={() => (onDeleteWorkspacePermanently ?? onDeleteWorkspace)?.(workspace.id)}
                      className="inline-flex items-center gap-1 rounded-md border border-danger/50 px-2.5 py-1 text-[11px] text-danger transition-colors hover:bg-danger/10 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      {t("Delete")}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {section === "sharing" && showSharing && (
            <>
              <section className="flex flex-col gap-3 border border-strong rounded-lg p-3" aria-label="Your paired devices">
                <div className="border-b border-subtle pb-1">
                  <div className="text-[13px] font-semibold text-ink-primary">{t("Your paired devices — own instances")}</div>
                </div>
              <label className="flex flex-col gap-1">
                <span className={labelClass}>{t("sync policy")}</span>
                <Select
                  value={syncPolicy}
                  onChange={(v) => {
                    policyDirty.current = true;
                    setSyncPolicy(v);
                  }}
                  ariaLabel="sync policy"
                  options={[
                    { value: "local", label: t("local only — stays on this device") },
                    { value: "synced", label: t("synced — two-way sync across selected devices & hub") },
                  ]}
                />
              </label>
              {freezeWarning && (
                <p className="text-[11px] text-amber-500">
                  {t("switching to local freezes sync — member devices stop receiving updates and keep their last synced copy.")}
                </p>
              )}
              {wsHosts?.hub_offline && (
                <p className="text-[11px] text-amber-500">{t("Your other devices cannot be reached right now. Changes are sent as soon as they are back.")}</p>
              )}
              {pendingCollisions.length > 0 && (
                <div className="flex flex-col gap-2 rounded-md border border-danger/50 px-2.5 py-2" data-testid="ws-pending-collisions">
                  <p className="text-[11px] text-danger">
                    {t("A remote workspace with this ID is waiting on your hub. Adopt it explicitly to replace this local shell with the shared workspace.")}
                  </p>
                  <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-2">
                    {pendingCollisions.map((collision) => (
                      <button
                        key={collision.hub}
                        type="button"
                        onClick={() => void adoptRemoteWorkspace(collision.hub)}
                        disabled={adoptBusy}
                        className="inline-flex min-h-[40px] items-center justify-center rounded-md border border-danger/50 px-3 text-[11px] text-danger hover:bg-hover disabled:opacity-50 sm:h-8 sm:min-h-0"
                      >
                        {adoptBusy ? t("adopting…") : t("Adopt remote workspace")}
                      </button>
                    ))}
                    {adoptError && (
                      <p className="text-[11px] text-danger" data-testid="ws-adopt-error">{adoptError}</p>
                    )}
                  </div>
                </div>
              )}
              {wsHosts?.sync_rejected && (
                <div className="flex flex-col gap-2 rounded-md border border-danger/50 px-2.5 py-2" data-testid="ws-sync-rejected">
                  <p className="text-[11px] text-danger">
                    {wsHosts.sync_error || t("Hub rejected sync for this workspace — its ID may collide with a local workspace on the hub.")}
                  </p>
                  {pendingCollisions.length === 0 && (
                    <p className="text-[11px] text-ink-secondary">
                      {t("No adoptable remote workspace announcement is stored on this device.")}
                    </p>
                  )}
                </div>
              )}
              {!wsHosts?.hub_offline && !wsHosts?.sync_rejected && wsHosts?.peers_degraded && (
                <p className="text-[11px] text-amber-500">
                  {t("peer list unavailable — hub link is live; showing only this device and the hub.")}
                </p>
              )}

              {syncPolicy !== "local" && (
                <>
                  <div className="flex flex-col gap-1">
                    <span className={labelClass}>{t("Shared devices")}</span>
                    {hostsNote && <p className="text-[11px] text-red-500">{hostsNote}</p>}
                    {!hostsNote && deviceRows.length === 0 && (
                      <p className="text-[11px] text-ink-secondary">{t("no paired devices — pair one from Settings → Devices first.")}</p>
                    )}
                    {!hostsNote && deviceRows.length > 0 && peerRows.length === 0 && (
                      hubRowPresent ? (
                        <p className="text-[11px] text-ink-secondary">
                          {t("syncs with your hub — share with more devices by pairing them first.")}
                        </p>
                      ) : (
                        <p className="text-[11px] text-ink-secondary">
                          {t("no other paired devices — pair one from Settings → Devices first.")}
                        </p>
                      )
                    )}
                    <div className="flex flex-col gap-1">
                      {deviceRows.map((d) =>
                        isHubRow(d) ? (
                          // The hub is the automatic sync destination of a
                          // synced workspace — infrastructure, never a
                          // toggleable member row (klanker#187).
                          <div
                            key={d.device_id}
                            className="flex items-center gap-2 px-2 py-1.5 border border-subtle rounded-md"
                          >
                            <span className="text-ink-primary truncate">{d.label || shortId(d.device_id)}</span>
                            {d.label && d.label !== d.device_id && (
                              <span className="text-ink-secondary truncate text-[11px]">{shortId(d.device_id)}</span>
                            )}
                            <span className="text-ink-secondary text-[11px] truncate">{t("automatic sync destination")}</span>
                            <span
                              className={`ml-auto shrink-0 px-1.5 py-0.5 rounded-full border text-[11px] ${
                                d.online ? "border-accent text-ink-primary" : "border-subtle text-ink-secondary"
                              }`}
                            >
                              {d.online ? t("online") : t("offline")}
                            </span>
                            <span className="shrink-0 px-1.5 py-0.5 rounded-full border border-accent bg-accent text-[11px] text-accent-ink">
                              {t("hub")}
                            </span>
                          </div>
                        ) : (
                        <label
                          key={d.device_id}
                          className="flex items-center gap-2 px-2 py-1.5 border border-subtle rounded-md hover:border-strong"
                        >
                          <input
                            type="checkbox"
                            className="accent-white"
                            checked={checkedHosts.has(d.device_id)}
                            disabled={d.device_id === owner}
                            onChange={() => toggleHost(d.device_id)}
                            aria-label={`sync member ${d.label}`}
                          />
                          <span className="text-ink-primary truncate">{d.label || shortId(d.device_id)}</span>
                          {d.label && d.label !== d.device_id && (
                            <span className="text-ink-secondary truncate text-[11px]">{shortId(d.device_id)}</span>
                          )}
                          <span
                            className={`ml-auto shrink-0 px-1.5 py-0.5 rounded-full border text-[11px] ${
                              d.online ? "border-accent text-ink-primary" : "border-subtle text-ink-secondary"
                            }`}
                          >
                            {d.online ? t("online") : t("offline")}
                          </span>
                          <span className="shrink-0 px-1.5 py-0.5 rounded-full border border-subtle text-[11px] text-ink-secondary">
                            {t(deviceRoleBadge(d.role))}
                          </span>
                        </label>
                        )
                      )}
                    </div>
                  </div>

                  <details className="border border-subtle rounded-md p-2.5" data-testid="sharing-advanced">
                    <summary className="text-[13px] font-semibold text-ink-primary cursor-pointer select-none">{t("Advanced sync & git repos")}</summary>
                    <div className="flex flex-col gap-3 pt-2">
                  <label className="flex flex-col gap-1">
                    <span className={labelClass}>{t("default host — where sessions execute")}</span>
                    <Select
                      value={defaultHost}
                      onChange={(v) => {
                        defaultHostDirty.current = true;
                        setDefaultHost(v);
                      }}
                      ariaLabel="default host"
                      options={[
                        { value: "", label: t("this host (local)") },
                        ...deviceRows
                          .filter((d) => checkedHosts.has(d.device_id) || d.member)
                          .map((d) => ({
                            value: d.device_id,
                            label: `${d.label || shortId(d.device_id)}${d.label && d.label !== d.device_id ? ` (${shortId(d.device_id)})` : ""}`,
                          })),
                      ]}
                    />
                  </label>

                  <label className="flex flex-col gap-1">
                    <span className={labelClass}>{t("execution failover")}</span>
                    <Select
                      value={failover}
                      onChange={setFailover}
                      ariaLabel="execution failover"
                      options={[
                        { value: "none", label: t("none — refuse loudly when the bound host is offline") },
                        { value: "standby", label: t("standby — a member may take over after failover") },
                      ]}
                    />
                  </label>

                  <div className="flex flex-col gap-1">
                    <span className={labelClass}>{t("repos — synced checkout map")}</span>
                    {repos.map((r, i) => (
                      // Index key on purpose: rows are never reordered and every
                      // input is controlled. Keying on `r.slug` remounted the card
                      // the moment the first slug character was typed, stealing
                      // focus mid-keystroke.
                      <div key={i} className="flex flex-col gap-1 border border-subtle rounded-md p-2">
                        <div className="flex min-w-0 flex-wrap gap-1">
                          <div className="min-w-0 flex-1">
                            <input
                              className={inputClass}
                              value={r.slug}
                              onChange={(e) => setRepo(i, { slug: e.target.value })}
                              placeholder={t("slug (org/app)")}
                              aria-label={`repo ${i + 1} slug`}
                            />
                          </div>
                          <Select
                            className="w-28 shrink-0"
                            value={r.checkout_mode}
                            onChange={(v) => setRepo(i, { checkout_mode: v === "shared" ? "shared" : "worktree" })}
                            ariaLabel={`repo ${i + 1} checkout mode`}
                            options={[
                              { value: "worktree", label: t("worktree") },
                              { value: "shared", label: t("shared") },
                            ]}
                          />
                          <button
                            type="button"
                            onClick={() => setRepos((prev) => prev.filter((_, j) => j !== i))}
                            className="shrink-0 px-2 text-ink-secondary hover:text-ink-primary"
                            aria-label={`remove repo ${i + 1}`}
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        <input
                          className={inputClass}
                          value={r.url}
                          onChange={(e) => setRepo(i, { url: e.target.value })}
                          placeholder={t("git url (git@host:org/app.git)")}
                          aria-label={`repo ${i + 1} git url`}
                        />
                        <input
                          className={inputClass}
                          value={r.path}
                          onChange={(e) => setRepo(i, { path: e.target.value })}
                          placeholder={t("checkout path — stays local to this device only")}
                          aria-label={`repo ${i + 1} checkout path`}
                        />
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={() => setRepos((prev) => [...prev, blankRepo()])}
                      className="inline-flex items-center gap-1 self-start px-2 py-1 border border-dashed border-subtle rounded-md text-ink-secondary hover:text-ink-primary hover:border-strong"
                    >
                      <Plus className="w-3 h-3" /> {t("add repo")}
                    </button>
                  </div>
                    </div>
                  </details>
                </>
              )}
              </section>

              <React.Suspense fallback={null}>
                <SharePeople workspace={workspace} />
              </React.Suspense>
            </>
          )}

          {section === "sharing" && !showSharing && (
            <p className="text-[11px] text-ink-secondary">
              {t("sharing is edited on the host that owns this workspace — open the workspace modal on that host.")}
            </p>
          )}

          {section === "skills" && <WsSkillsRoutinesTab instance={instance} workspace={workspace.id} />}
          {section === "memory" && <WsMemoryTab instance={instance} workspace={workspace.id} />}
          {section === "jobs" && (
            <WsJobsTracesTab
              instance={instance}
              workspace={workspace.id}
              onOpenSession={onOpenSession}
              onNamePersona={onNamePersona}
            />
          )}
          {section === "inbox" && (
            <WsInboxTab
              instance={instance}
              workspace={workspace.id}
              personas={treePersonas}
              onOpenChat={(ws, persona) => {
                onOpenInboxChat?.(ws, persona);
              }}
            />
          )}

        {note && !showSaveBar && <div role="alert" className="text-red-500">{note}</div>}
      </div>

      {showSaveBar && (
        <div className="border-t border-subtle bg-surface p-3 pb-[max(0.75rem,var(--sab))] md:pb-3">
          {note && <div role="alert" className="mb-2 text-red-500">{note}</div>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-ink-secondary">{t("Unsaved changes")}</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={discard}
                disabled={busy}
                className="px-3 py-1.5 border border-subtle rounded-md text-ink-secondary hover:border-strong hover:text-ink-primary hover:bg-elevated disabled:opacity-50"
              >
                {t("Discard")}
              </button>
              <button
                type="button"
                onClick={() => void save()}
                disabled={busy}
                className="px-3 py-1.5 border border-accent rounded-md bg-accent text-accent-ink hover:bg-accent-hover disabled:opacity-50"
              >
                {busy ? t("saving…") : t("save")}
              </button>
            </div>
          </div>
        </div>
      )}
      {!showSaveBar && savedFlash && (
        <div className="border-t border-subtle bg-surface p-3">
          <span role="status" className="text-ink-secondary">{t("Saved")}</span>
        </div>
      )}
    </div>
  );
};
