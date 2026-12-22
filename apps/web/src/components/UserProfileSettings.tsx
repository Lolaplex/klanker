import React, { useEffect, useMemo, useState } from "react";
import { Check } from "lucide-react";

import { api, MANAGEMENT_REQUEST_TIMEOUT_MS } from "../services/api";
import type { KlankerInstance, MemberProfileCard, UserMemoryFile, UserPlaneProfile, WorkspaceMemberProfile } from "../types/klanker";
import { PasskeysCard } from "./PasskeysCard";

interface UserProfileSettingsProps {
  instance: KlankerInstance;
  workspace?: string;
  workspaceLabel?: string;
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

/** Account & Security settings: user-plane identity, workspace presence,
 *  private memory, and relay sign-in methods. Replication topology deliberately
 *  lives in Devices & Sync — this surface owns account content, not devices. */
export const UserProfileSettings: React.FC<UserProfileSettingsProps> = ({ instance, workspace, workspaceLabel }) => {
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
  const [profileReloadKey, setProfileReloadKey] = useState(0);

  const workspaceId = (workspace || instance.workspace || "default").trim() || "default";
  const workspaceName = (workspaceLabel || workspaceId).trim() || workspaceId;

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

      <section className="border border-subtle rounded-md p-3 space-y-3" data-testid="account-user-plane">
        <div>
          <div className="text-[10px] text-ink-muted uppercase tracking-wider">User plane identity</div>
          <p className="mt-1 text-[10px] text-ink-dim">
            Private memory follows this user across solo workspaces. Shared workspaces never read it.
          </p>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <div>
            <div className={labelCls}>User label</div>
            <div className="mt-1 text-[11px] text-ink-primary">{user?.display_name || user?.id || "unknown"}</div>
          </div>
          <div>
            <div className={labelCls}>uid</div>
            <div className="mt-1 break-all font-mono text-[10px] text-ink-secondary">{user?.id || "—"}</div>
          </div>
          <div>
            <div className={labelCls}>Sync state</div>
            <div className="mt-1 text-[11px] text-ink-secondary">
              {user?.sync_policy || "local"}{user?.sync_hosts?.length ? ` · ${user.sync_hosts.length} host${user.sync_hosts.length === 1 ? "" : "s"}` : ""}
            </div>
          </div>
        </div>
        <p className="text-[10px] text-ink-dim">Replication topology is managed in Devices &amp; Sync.</p>
      </section>

      <section className="border border-subtle rounded-md p-3 space-y-3" data-testid="workspace-member-card">
        <div>
          <div className="text-[10px] text-ink-muted uppercase tracking-wider">Workspace member card — {workspaceName}</div>
          <p className="mt-1 text-[10px] text-ink-dim">
            Bounded speaker metadata for the active workspace {workspaceName}{workspaceName !== workspaceId ? ` (${workspaceId})` : ""}. This is visible to collaborators; private memory is not.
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
            No member card is bound to this caller in workspace {workspaceName}.{memberNote ? ` (${memberNote})` : ""}
          </p>
        )}
      </section>

      <section className="space-y-2" data-testid="sign-in-passkeys-section" aria-label="Sign-in and Passkeys">
        <div>
          <div className="text-[10px] text-ink-muted uppercase tracking-wider">Sign-in &amp; Passkeys</div>
          <p className="mt-1 text-[10px] text-ink-dim">Passkeys authenticate this user on the relay; they are account security, not host hardware settings.</p>
        </div>
        <PasskeysCard instance={instance ?? null} />
      </section>

      <section className="border border-subtle rounded-md p-3 space-y-3" data-testid="private-memory-section">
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
    </div>
  );
};
