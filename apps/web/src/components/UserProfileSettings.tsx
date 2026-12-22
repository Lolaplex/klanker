import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, Copy } from "lucide-react";

import { api, MANAGEMENT_REQUEST_TIMEOUT_MS } from "../services/api";
import type { HubDevice, HubLinksState, KlankerInstance, MemberProfileCard, UserMemoryFile, UserPlaneProfile, WorkspaceMemberProfile } from "../types/klanker";
import {
  buildUserSyncPatch,
  cleanUserSyncHostIds,
  hubLinksExposeOwnerState,
  legacyOwnerLinkHubs,
  unknownUserSyncHosts,
  userSyncHostChoices,
} from "../userSync";
import { Switch } from "./ui/Switch";

interface UserProfileSettingsProps {
  instance: KlankerInstance;
  workspace?: string;
}

const inputCls = "w-full bg-elevated border border-subtle hover:border-strong focus:border-strong rounded-md px-2.5 py-1.5 text-[11px] text-ink-primary outline-none";
const labelCls = "text-[10px] uppercase tracking-wider text-ink-dim";
const buttonCls = "inline-flex min-h-9 items-center gap-1 rounded-md border border-subtle bg-surface px-3 py-1.5 text-[11px] text-ink-secondary transition-colors hover:border-strong hover:bg-elevated hover:text-ink-primary disabled:opacity-50";
const managementOptions = { timeoutMs: MANAGEMENT_REQUEST_TIMEOUT_MS };

function cleanProfile(profile: MemberProfileCard): MemberProfileCard {
  const out: MemberProfileCard = {};
  for (const key of ["display_name", "language", "tone", "style_note"] as const) {
    const value = String(profile[key] || "").trim();
    if (value) out[key] = value;
  }
  return out;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** User-plane profile and private memory settings.

 *  The member card is collaboration metadata scoped to the selected workspace;
 *  memory files live in `<host>/users/<uid>/memory` and never in a shared
 *  workspace mirror. */
export const UserProfileSettings: React.FC<UserProfileSettingsProps> = ({ instance, workspace }) => {
  const [user, setUser] = useState<UserPlaneProfile | null>(null);
  const [files, setFiles] = useState<UserMemoryFile[]>([]);
  const [filePath, setFilePath] = useState("profile.md");
  const [memoryDraft, setMemoryDraft] = useState("");
  const [member, setMember] = useState<WorkspaceMemberProfile | null>(null);
  const [profileDraft, setProfileDraft] = useState<MemberProfileCard>({});
  const [loading, setLoading] = useState(true);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [profileBusy, setProfileBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [memberNote, setMemberNote] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [hubDevices, setHubDevices] = useState<HubDevice[]>([]);
  const [hubDevicesLoaded, setHubDevicesLoaded] = useState(false);
  const [hubDevicesError, setHubDevicesError] = useState<string | null>(null);
  const [hubLinksState, setHubLinksState] = useState<HubLinksState | null>(null);
  const [hubLinksError, setHubLinksError] = useState<string | null>(null);
  const [hubLinksBusy, setHubLinksBusy] = useState(false);
  const [syncEnabled, setSyncEnabled] = useState(false);
  const [syncSelection, setSyncSelection] = useState<string[]>([]);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const [profileReloadKey, setProfileReloadKey] = useState(0);
  const [hubReloadKey, setHubReloadKey] = useState(0);

  const workspaceId = (workspace || instance.workspace || "default").trim() || "default";

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setMemberNote(null);
    void (async () => {
      const [userResult, memberResult] = await Promise.allSettled([
        api.fetchUserProfile(instance, "", managementOptions),
        api.fetchMemberProfile(instance, workspaceId, "self", managementOptions),
      ]);
      if (cancelled) return;

      if (memberResult.status === "fulfilled") {
        setMember(memberResult.value.member);
        setProfileDraft(memberResult.value.profile || {});
      } else {
        setMember(null);
        setMemberNote(memberResult.reason instanceof Error ? memberResult.reason.message : String(memberResult.reason));
      }

      if (userResult.status === "rejected") {
        setError(userResult.reason instanceof Error ? userResult.reason.message : String(userResult.reason));
        setLoading(false);
        return;
      }

      const userRow = userResult.value;
      setUser(userRow);
      setSyncEnabled(userRow.sync_policy === "synced");
      setSyncSelection(cleanUserSyncHostIds(userRow.sync_hosts));
      setSyncError(null);
      setSyncNote(null);

      try {
        let memoryError = "";
        const rows = await api.listUserMemory(instance, userRow.id, "", managementOptions).catch((e) => {
          memoryError = e instanceof Error ? e.message : String(e);
          return [];
        });
        if (cancelled) return;
        setFiles(rows);
        const preferred = rows.find((row) => row.path === "profile.md")
          || rows.find((row) => row.path === "USER.md")
          || { path: "profile.md", bytes: 0 };
        setFilePath(preferred.path);
        if (preferred.bytes > 0 || rows.some((row) => row.path === preferred.path)) {
          const content = await api.readUserMemory(instance, preferred.path, userRow.id, managementOptions).catch(() => "");
          if (!cancelled) setMemoryDraft(content);
        } else if (!cancelled) {
          setMemoryDraft("");
        }
        if (memoryError && !cancelled) setError(`memory: ${memoryError}`);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [instance, workspaceId, profileReloadKey]);

  useEffect(() => {
    let cancelled = false;
    setHubDevices([]);
    setHubDevicesLoaded(false);
    setHubDevicesError(null);
    setHubLinksState(null);
    setHubLinksError(null);
    void (async () => {
      const [devicesResult, linksResult] = await Promise.allSettled([
        api.fetchHubDevices(instance, managementOptions),
        api.fetchHubLinksState(instance, managementOptions),
      ]);
      if (cancelled) return;
      if (devicesResult.status === "fulfilled") {
        setHubDevices(devicesResult.value);
        setHubDevicesLoaded(true);
      } else {
        setHubDevicesError(devicesResult.reason instanceof Error ? devicesResult.reason.message : String(devicesResult.reason));
      }
      if (linksResult.status === "fulfilled") {
        setHubLinksState(linksResult.value);
      } else {
        setHubLinksError(linksResult.reason instanceof Error ? linksResult.reason.message : String(linksResult.reason));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [instance, hubReloadKey]);

  const knownPaths = useMemo(() => {
    const rows = new Map(files.map((row) => [row.path, row]));
    if (!rows.has(filePath)) rows.set(filePath, { path: filePath, bytes: 0 });
    return Array.from(rows.values()).sort((a, b) => a.path.localeCompare(b.path));
  }, [files, filePath]);

  const selectMemoryFile = async (path: string) => {
    setFilePath(path);
    setSavedNote(null);
    if (!user) return;
    try {
      const content = await api.readUserMemory(instance, path, user.id, managementOptions);
      setMemoryDraft(content);
    } catch {
      setMemoryDraft("");
    }
  };

  const saveMemory = async () => {
    if (!user || memoryBusy) return;
    setMemoryBusy(true);
    setError(null);
    setSavedNote(null);
    try {
      await api.writeUserMemory(instance, filePath, memoryDraft, user.id);
      const rows = await api.listUserMemory(instance, user.id, "", managementOptions).catch(() => files);
      setFiles(rows);
      setSavedNote("memory saved");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setMemoryBusy(false);
    }
  };

  const saveProfile = async () => {
    if (!member || profileBusy) return;
    setProfileBusy(true);
    setError(null);
    setSavedNote(null);
    try {
      const saved = await api.saveMemberProfile(instance, workspaceId, member.id || "self", cleanProfile(profileDraft));
      setProfileDraft(saved);
      setMember((cur) => (cur ? { ...cur, profile: saved } : cur));
      setSavedNote("member profile saved");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setProfileBusy(false);
    }
  };

  const savedSyncHosts = useMemo(() => cleanUserSyncHostIds(user?.sync_hosts), [user]);
  const hostRows = useMemo(
    () => userSyncHostChoices(syncSelection, hubDevices, hubLinksState),
    [syncSelection, hubDevices, hubLinksState],
  );
  const legacyHubs = useMemo(() => legacyOwnerLinkHubs(hubLinksState), [hubLinksState]);
  const ownerLinkEvidenceMissing = Boolean(
    hubLinksState && hubLinksState.links.length > 0 && !hubLinksExposeOwnerState(hubLinksState),
  );
  const syncDirty = Boolean(
    user && (
      syncEnabled !== (user.sync_policy === "synced")
      || !sameStringList(syncSelection, savedSyncHosts)
    ),
  );
  const syncValidation = useMemo(() => {
    if (!syncEnabled) return null;
    if (!hubDevicesLoaded) {
      return hubDevicesError
        ? "Paired-host registry unavailable; enabling sync is disabled fail-closed."
        : "Loading paired host devices…";
    }
    try {
      buildUserSyncPatch(true, syncSelection);
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    const unknown = unknownUserSyncHosts(syncSelection, hubDevices, hubLinksState);
    if (unknown.length) {
      return `Not paired host device${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}. Remove them before saving.`;
    }
    return null;
  }, [syncEnabled, hubDevicesLoaded, hubDevicesError, syncSelection, hubDevices, hubLinksState]);

  const resetSyncDraft = () => {
    setSyncEnabled(user?.sync_policy === "synced");
    setSyncSelection(cleanUserSyncHostIds(user?.sync_hosts));
    setSyncError(null);
    setSyncNote(null);
  };

  const toggleSyncHost = (id: string, checked: boolean) => {
    setSyncSelection((cur) => {
      if (checked) return cleanUserSyncHostIds([...cur, id]);
      return cur.filter((item) => item !== id);
    });
    setSyncError(null);
    setSyncNote(null);
  };

  const saveSync = async () => {
    if (!user || syncBusy) return;
    if (syncValidation) {
      setSyncError(syncValidation);
      return;
    }
    setSyncBusy(true);
    setSyncError(null);
    setSyncNote(null);
    try {
      const patch = buildUserSyncPatch(syncEnabled, syncSelection);
      const saved = await api.updateUserProfile(instance, user.id, patch);
      setUser(saved);
      setSyncEnabled(saved.sync_policy === "synced");
      setSyncSelection(cleanUserSyncHostIds(saved.sync_hosts));
      setSyncNote("user sync saved");
    } catch (e) {
      setSyncError(e instanceof Error ? e.message : String(e));
    } finally {
      setSyncBusy(false);
    }
  };

  const recheckOwnerLinks = async () => {
    if (hubLinksBusy) return;
    setHubLinksBusy(true);
    setSyncError(null);
    setSyncNote(null);
    try {
      const state = await api.fetchHubLinksState(instance, managementOptions);
      setHubLinksState(state);
      setHubLinksError(null);
      if (hubLinksExposeOwnerState(state) && !legacyOwnerLinkHubs(state).length) {
        setSyncNote("legacy hub links resolved");
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setHubLinksError(message);
      setSyncError(`owner-link re-check failed: ${message}`);
    } finally {
      setHubLinksBusy(false);
    }
  };

  const copyLegacyCommands = async () => {
    const template = hubLinksState?.owner_link_nudge?.command || "klanker hub mark-owner <hub>";
    const commands = legacyHubs.map((hub) => template.split("<hub>").join(hub));
    if (!commands.length) return;
    try {
      await navigator.clipboard.writeText(commands.join("\n"));
      setSyncError(null);
      setSyncNote(commands.length === 1 ? "repair command copied" : "repair commands copied");
    } catch {
      setSyncNote(null);
      setSyncError("Clipboard unavailable — copy the repair command manually.");
    }
  };

  if (loading) {
    return <p className="p-4 text-[10px] text-ink-dim">loading user profile…</p>;
  }

  if (!user && error) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4" data-testid="user-profile-settings">
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-danger/50 bg-main px-3 py-2 text-[11px] text-danger" role="alert">
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button type="button" onClick={() => setProfileReloadKey((key) => key + 1)} className={buttonCls} data-testid="profile-retry-btn">
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4 space-y-4" data-testid="user-profile-settings">
      {error && <p className="rounded-md border border-danger/50 bg-main px-3 py-2 text-[11px] text-danger">{error}</p>}
      {savedNote && <p className="text-[10px] text-ink-dim">{savedNote}</p>}

      <section className="border border-subtle rounded-md p-3 space-y-3">
        <div>
          <div className="text-[10px] text-ink-muted uppercase tracking-wider">User plane</div>
          <p className="mt-1 text-[10px] text-ink-dim">
            Private memory follows this user across solo workspaces. Shared workspaces never read it.
          </p>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <div>
            <div className={labelCls}>User</div>
            <div className="mt-1 text-[11px] text-ink-primary">{user?.display_name || user?.id || "unknown"}</div>
          </div>
          <div>
            <div className={labelCls}>User id</div>
            <div className="mt-1 break-all font-mono text-[10px] text-ink-secondary">{user?.id || "—"}</div>
          </div>
          <div>
            <div className={labelCls}>Sync</div>
            <div className="mt-1 text-[11px] text-ink-secondary">
              {user?.sync_policy || "local"}{user?.sync_hosts?.length ? ` · ${user.sync_hosts.length} host${user.sync_hosts.length === 1 ? "" : "s"}` : ""}
            </div>
          </div>
        </div>
      </section>

      <section className="border border-subtle rounded-md p-3 space-y-3" data-testid="user-sync-settings">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-[10px] text-ink-muted uppercase tracking-wider">User sync hosts</div>
            <p className="mt-1 max-w-xl text-[10px] text-ink-dim">
              Private user memory syncs only to owner-fleet host devices. Workspace guests, ws_member credentials,
              client devices, and unknown ids are refused fail-closed.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2 pt-0.5">
            <span className="text-[10px] uppercase tracking-wider text-ink-dim">{syncEnabled ? "synced" : "local"}</span>
            <Switch
              checked={syncEnabled}
              onCheckedChange={(checked) => {
                setSyncEnabled(checked);
                setSyncError(null);
                setSyncNote(null);
              }}
              disabled={syncBusy || !user}
              ariaLabel="Enable user memory sync"
            />
          </div>
        </div>

        {user?.policy_error && (
          <p className="rounded-md border border-amber-500/50 px-2.5 py-2 text-[10px] text-amber-500">
            Stored sync policy is malformed. Saving this editor rewrites it explicitly; nothing is repaired implicitly.
          </p>
        )}

        {(legacyHubs.length > 0 || hubLinksError || ownerLinkEvidenceMissing) && (
          <div className="flex items-start gap-2 rounded-md border border-amber-500/50 bg-main px-2.5 py-2" data-testid="owner-link-nudge">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden />
            <div className="min-w-0 flex-1 space-y-1.5">
              {legacyHubs.length > 0 ? (
                <>
                  <div className="text-[10px] uppercase tracking-wider text-amber-500">Legacy hub links need review</div>
                  <p className="text-[10px] leading-4 text-ink-secondary">
                    {legacyHubs.length === 1 ? "One hub link predates" : `${legacyHubs.length} hub links predate`} the owner-link marker,
                    so credential kind is ambiguous. It stays excluded from user sync until you explicitly repair it on this host —
                    never mark a workspace-invite or guest link as owner. After repairing, re-check and select the device below if it
                    should sync.
                  </p>
                  <div className="space-y-1">
                    {legacyHubs.map((hub) => {
                      const template = hubLinksState?.owner_link_nudge?.command || "klanker hub mark-owner <hub>";
                      const command = template.split("<hub>").join(hub);
                      return <code key={hub} className="block w-fit max-w-full overflow-x-auto rounded bg-elevated px-2 py-1 font-mono text-[10px] text-ink-primary">{command}</code>;
                    })}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" onClick={() => void copyLegacyCommands()} className={buttonCls}>
                      <Copy className="h-3.5 w-3.5" />
                      Copy repair command{legacyHubs.length === 1 ? "" : "s"}
                    </button>
                    <button type="button" onClick={() => void recheckOwnerLinks()} disabled={hubLinksBusy} className={buttonCls}>
                      {hubLinksBusy ? "re-checking…" : "Re-check"}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="text-[10px] uppercase tracking-wider text-amber-500">Legacy-link state unavailable</div>
                  <p className="text-[10px] leading-4 text-ink-secondary">
                    {hubLinksError
                      ? `Could not read owner-link evidence: ${hubLinksError}`
                      : "This relay does not expose owner-link metadata, so legacy hub links cannot be ruled out here."}
                  </p>
                  <div>
                    <button type="button" onClick={() => void recheckOwnerLinks()} disabled={hubLinksBusy} className={buttonCls}>
                      {hubLinksBusy ? "re-checking…" : "Re-check"}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        <div className="space-y-2">
          <div className={labelCls}>Sync hosts</div>
          {!hubDevicesLoaded && !hubDevicesError && <p className="text-[10px] text-ink-dim">loading paired host devices…</p>}
          {hubDevicesError && (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-danger/50 px-2.5 py-2 text-[10px] text-danger" role="alert">
              <span className="min-w-0 flex-1 break-words">
                Host device registry unavailable: {hubDevicesError}. Enabling sync is refused fail-closed.
              </span>
              <button type="button" onClick={() => setHubReloadKey((key) => key + 1)} className={buttonCls} data-testid="profile-hosts-retry-btn">
                Retry
              </button>
            </div>
          )}
          {hubDevicesLoaded && hostRows.length === 0 && (
            <p className="text-[10px] text-ink-dim">
              No paired host devices are known. Pair an owner-fleet host first; guest and client devices are never eligible.
            </p>
          )}
          {hubDevicesLoaded && hostRows.length > 0 && (
            <div className="space-y-1.5">
              {hostRows.map((row) => (
                <label key={row.id} className="flex min-h-8 cursor-pointer items-center gap-2 rounded-md border border-subtle bg-elevated px-2.5 py-1.5 hover:border-strong">
                  <input
                    type="checkbox"
                    checked={row.selected}
                    disabled={syncBusy}
                    onChange={(e) => toggleSyncHost(row.id, e.target.checked)}
                    className="h-3.5 w-3.5 accent-white"
                  />
                  <span className="min-w-0 flex-1 truncate text-[11px] text-ink-primary">{row.label}</span>
                  <span className="max-w-40 truncate font-mono text-[9px] text-ink-dim">{row.id}</span>
                  {!row.knownHost && (
                    <span className="shrink-0 rounded-full border border-amber-500/60 px-1.5 py-px text-[9px] uppercase tracking-wider text-amber-500">
                      not a paired host
                    </span>
                  )}
                </label>
              ))}
            </div>
          )}
        </div>

        {syncValidation && <p className="text-[10px] text-amber-500">{syncValidation}</p>}
        {syncError && <p className="rounded-md border border-danger/50 bg-main px-2.5 py-2 text-[10px] text-danger">{syncError}</p>}
        {syncNote && <p className="text-[10px] text-ink-dim">{syncNote}</p>}

        <div className="flex items-center justify-between gap-2">
          <p className="text-[10px] text-ink-dim">
            Current: {user?.sync_policy || "local"}{savedSyncHosts.length ? ` · ${savedSyncHosts.length} host${savedSyncHosts.length === 1 ? "" : "s"}` : ""}
          </p>
          <div className="flex items-center gap-2">
            <button type="button" onClick={resetSyncDraft} disabled={!syncDirty || syncBusy} className={buttonCls}>
              Reset
            </button>
            <button type="button" onClick={() => void saveSync()} disabled={!syncDirty || syncBusy || Boolean(syncValidation)} className={buttonCls}>
              <Check className="h-3.5 w-3.5" />
              {syncBusy ? "saving…" : "Save sync policy"}
            </button>
          </div>
        </div>
      </section>

      <section className="border border-subtle rounded-md p-3 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-[10px] text-ink-muted uppercase tracking-wider">Private memory</div>
            <p className="mt-1 text-[10px] text-ink-dim">Canonical files under the user store, projected into the user sync log when syncing is enabled.</p>
          </div>
          <select
            value={filePath}
            onChange={(e) => void selectMemoryFile(e.target.value)}
            aria-label="User memory file"
            className="max-w-44 bg-elevated border border-subtle rounded-md px-2 py-1 text-[10px] text-ink-primary outline-none"
          >
            {knownPaths.map((row) => <option key={row.path} value={row.path}>{row.path}</option>)}
          </select>
        </div>
        <textarea
          value={memoryDraft}
          onChange={(e) => setMemoryDraft(e.target.value)}
          rows={12}
          spellCheck={false}
          aria-label="User memory content"
          className="min-h-48 w-full resize-y rounded-md border border-subtle bg-elevated px-3 py-2 font-mono text-[11px] leading-5 text-ink-primary outline-none hover:border-strong focus:border-strong"
        />
        <div className="flex justify-end">
          <button type="button" onClick={() => void saveMemory()} disabled={memoryBusy || !user} className={buttonCls}>
            <Check className="h-3.5 w-3.5" />
            {memoryBusy ? "saving…" : "Save memory"}
          </button>
        </div>
      </section>

      <section className="border border-subtle rounded-md p-3 space-y-3">
        <div>
          <div className="text-[10px] text-ink-muted uppercase tracking-wider">Workspace member card</div>
          <p className="mt-1 text-[10px] text-ink-dim">
            Bounded speaker metadata for workspace {workspaceId}. This is visible to collaborators; private memory is not.
          </p>
        </div>
        {member ? (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className={labelCls}>Display name</span>
                <input value={profileDraft.display_name || ""} onChange={(e) => setProfileDraft({ ...profileDraft, display_name: e.target.value })} className={inputCls} />
              </label>
              <label className="flex flex-col gap-1">
                <span className={labelCls}>Language</span>
                <input value={profileDraft.language || ""} onChange={(e) => setProfileDraft({ ...profileDraft, language: e.target.value })} placeholder="en" className={inputCls} />
              </label>
              <label className="flex flex-col gap-1">
                <span className={labelCls}>Tone</span>
                <select value={profileDraft.tone || "normal"} onChange={(e) => setProfileDraft({ ...profileDraft, tone: e.target.value })} className={inputCls}>
                  <option value="normal">normal</option>
                  <option value="concise">concise</option>
                  <option value="terse">terse</option>
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className={labelCls}>Style note</span>
                <input value={profileDraft.style_note || ""} onChange={(e) => setProfileDraft({ ...profileDraft, style_note: e.target.value })} className={inputCls} />
              </label>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="break-all font-mono text-[10px] text-ink-dim">{member.id}</span>
              <button type="button" onClick={() => void saveProfile()} disabled={profileBusy} className={buttonCls}>
                <Check className="h-3.5 w-3.5" />
                {profileBusy ? "saving…" : "Save member card"}
              </button>
            </div>
          </>
        ) : (
          <p className="text-[10px] text-ink-dim">
            No member card is bound to this caller in workspace {workspaceId}.{memberNote ? ` (${memberNote})` : ""}
          </p>
        )}
      </section>
    </div>
  );
};
