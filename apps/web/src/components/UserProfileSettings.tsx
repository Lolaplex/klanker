import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check } from "lucide-react";

import { api, MANAGEMENT_REQUEST_TIMEOUT_MS } from "../services/api";
import type { KlankerInstance, MemberProfileCard, UserMemoryFile, UserPlaneProfile, WorkspaceMemberProfile } from "../types/klanker";
import { PasskeysCard } from "./PasskeysCard";
import { peekSWR, profileMemberKey, profileMemoryIndexKey, profileUserKey, useSWR, writeSWR } from "../hooks/useSWR";
import { t as tr, useI18n } from "../i18n";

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

function preferredMemoryPath(rows: UserMemoryFile[]): string {
  return rows.find((row) => row.path === "profile.md")?.path
    || rows.find((row) => row.path === "USER.md")?.path
    || rows[0]?.path
    || "profile.md";
}

function profileSignature(profile: MemberProfileCard): string {
  return JSON.stringify(cleanProfile(profile));
}

/** Account & Security settings: user-plane identity, workspace presence,
 *  private memory, and relay sign-in methods. Replication topology deliberately
 *  lives in Devices & Sync — this surface owns account content, not devices. */
export const UserProfileSettings: React.FC<UserProfileSettingsProps> = ({ instance, workspace, workspaceLabel }) => {
  useI18n();
  const workspaceId = (workspace || instance.workspace || "default").trim() || "default";
  const workspaceName = (workspaceLabel || workspaceId).trim() || workspaceId;
  const userKey = profileUserKey(instance.id);
  const memberKey = profileMemberKey(instance.id, workspaceId, "self");
  const memoryKey = profileMemoryIndexKey(instance.id);
  const cachedUser = peekSWR<UserPlaneProfile>(userKey);
  const cachedMember = peekSWR<{ member: WorkspaceMemberProfile; profile: MemberProfileCard }>(memberKey);
  const cachedFiles = peekSWR<UserMemoryFile[]>(memoryKey);
  const userSwr = useSWR(userKey, () => api.fetchUserProfile(instance, "", managementOptions), { ttlMs: 30_000, persist: "session" });
  const memberSwr = useSWR(memberKey, () => api.fetchMemberProfile(instance, workspaceId, "self", managementOptions), { ttlMs: 30_000, persist: "session" });
  const user = userSwr.data ?? cachedUser ?? null;
  const userId = user?.id || "";
  const memorySwr = useSWR(memoryKey, () => api.listUserMemory(instance, userId, "", managementOptions), {
    ttlMs: 30_000,
    persist: "session",
    enabled: !!userId,
  });
  const memberPayload = memberSwr.data ?? cachedMember ?? null;
  const member = memberPayload?.member ?? null;
  const files = memorySwr.data ?? cachedFiles ?? [];
  const [filePath, setFilePath] = useState(() => preferredMemoryPath(cachedFiles ?? []));
  const [memoryDraft, setMemoryDraft] = useState("");
  const [profileDraft, setProfileDraft] = useState<MemberProfileCard>(() => cachedMember?.profile || {});
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [profileBusy, setProfileBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const memoryFileTouched = useRef(false);
  const adoptedProfileRef = useRef(cachedMember ? profileSignature(cachedMember.profile || {}) : "");

  useEffect(() => {
    if (!memberPayload) return;
    const signature = profileSignature(memberPayload.profile || {});
    if (adoptedProfileRef.current === signature) return;
    adoptedProfileRef.current = signature;
    setProfileDraft(memberPayload.profile || {});
  }, [memberPayload]);

  useEffect(() => {
    const rows = memorySwr.data;
    if (!rows || memoryFileTouched.current) return;
    const preferred = preferredMemoryPath(rows);
    setFilePath((current) => (rows.some((row) => row.path === current) ? current : preferred));
  }, [memorySwr.data]);

  useEffect(() => {
    if (!userId || !filePath) return undefined;
    let cancelled = false;
    void api.readUserMemory(instance, filePath, userId, managementOptions)
      .then((content) => {
        if (!cancelled) setMemoryDraft(content);
      })
      .catch(() => {
        if (!cancelled) setMemoryDraft("");
      });
    return () => {
      cancelled = true;
    };
  }, [instance, userId, filePath]);

  const knownPaths = useMemo(() => {
    const rows = new Map(files.map((row) => [row.path, row]));
    if (!rows.has(filePath)) rows.set(filePath, { path: filePath, bytes: 0 });
    return Array.from(rows.values()).sort((a, b) => a.path.localeCompare(b.path));
  }, [files, filePath]);

  const selectMemoryFile = (path: string) => {
    memoryFileTouched.current = true;
    setFilePath(path);
    setSavedNote(null);
  };

  const saveMemory = async () => {
    if (!user || memoryBusy) return;
    setMemoryBusy(true);
    setError(null);
    setSavedNote(null);
    try {
      await api.writeUserMemory(instance, filePath, memoryDraft, user.id);
      const bytes = new TextEncoder().encode(memoryDraft).length;
      const nextFiles = [...files.filter((row) => row.path !== filePath), { path: filePath, bytes }]
        .sort((a, b) => a.path.localeCompare(b.path));
      writeSWR(memoryKey, nextFiles, { persist: "session" });
      void memorySwr.revalidate().catch(() => {});
      setSavedNote(tr("memory saved"));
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
      writeSWR(memberKey, { member: { ...member, profile: saved }, profile: saved }, { persist: "session" });
      void memberSwr.revalidate().catch(() => {});
      setSavedNote(tr("member profile saved"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setProfileBusy(false);
    }
  };

  if (!user && userSwr.error) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4" data-testid="user-profile-settings">
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-danger/50 bg-main px-3 py-2 text-[11px] text-danger" role="alert">
          <span className="min-w-0 flex-1 break-words">{userSwr.error}</span>
          <button type="button" onClick={() => void userSwr.revalidate().catch(() => {})} className={buttonCls} data-testid="profile-retry-btn">
            {tr("Retry")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4 space-y-4" data-testid="user-profile-settings">
      {(error || userSwr.error || memorySwr.error) && (
        <p className="rounded-md border border-danger/50 bg-main px-3 py-2 text-[11px] text-danger">
          {[error, userSwr.error, memorySwr.error ? `${tr("memory")}: ${memorySwr.error}` : ""].filter(Boolean).join(" · ")}
        </p>
      )}
      {savedNote && <p className="text-[10px] text-ink-dim">{savedNote}</p>}

      <section className="border border-subtle rounded-md p-3 space-y-3" data-testid="account-user-plane">
        <div>
          <div className="text-[10px] text-ink-muted uppercase tracking-wider">{tr("User plane identity")}</div>
          <p className="mt-1 text-[10px] text-ink-dim">
            {tr("Private memory follows this user across solo workspaces. Shared workspaces never read it.")}
          </p>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <div>
            <div className={labelCls}>{tr("User label")}</div>
            <div className="mt-1 text-[11px] text-ink-primary">{user?.display_name || user?.id || tr("unknown")}</div>
          </div>
          <div>
            <div className={labelCls}>{tr("uid")}</div>
            <div className="mt-1 break-all font-mono text-[10px] text-ink-secondary">{user?.id || "—"}</div>
          </div>
          <div>
            <div className={labelCls}>{tr("Sync state")}</div>
            <div className="mt-1 text-[11px] text-ink-secondary">
              {tr(user?.sync_policy || "local")}{user?.sync_hosts?.length ? ` · ${user.sync_hosts.length} ${tr(user.sync_hosts.length === 1 ? "host" : "hosts")}` : ""}
            </div>
          </div>
        </div>
        {userSwr.isLoading && <p className="text-[10px] text-ink-dim">{tr("loading user profile…")}</p>}
        <p className="text-[10px] text-ink-dim">{tr("Replication topology is managed in Devices & Sync.")}</p>
      </section>

      <section className="border border-subtle rounded-md p-3 space-y-3" data-testid="workspace-member-card">
        <div>
          <div className="text-[10px] text-ink-muted uppercase tracking-wider">{tr("Workspace member card")} — {workspaceName}</div>
          <p className="mt-1 text-[10px] text-ink-dim">
            {tr("Bounded speaker metadata for the active workspace")} {workspaceName}{workspaceName !== workspaceId ? ` (${workspaceId})` : ""}. {tr("This is visible to collaborators; private memory is not.")}
          </p>
        </div>
        {member ? (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className={labelCls}>{tr("Display name")}</span>
                <input value={profileDraft.display_name || ""} onChange={(e) => setProfileDraft({ ...profileDraft, display_name: e.target.value })} className={inputCls} />
              </label>
              <label className="flex flex-col gap-1">
                <span className={labelCls}>{tr("Language")}</span>
                <input value={profileDraft.language || ""} onChange={(e) => setProfileDraft({ ...profileDraft, language: e.target.value })} placeholder={tr("en")} className={inputCls} />
              </label>
              <label className="flex flex-col gap-1">
                <span className={labelCls}>{tr("Tone")}</span>
                <select value={profileDraft.tone || "normal"} onChange={(e) => setProfileDraft({ ...profileDraft, tone: e.target.value })} className={inputCls}>
                  <option value="normal">{tr("normal")}</option>
                  <option value="concise">{tr("concise")}</option>
                  <option value="terse">{tr("terse")}</option>
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className={labelCls}>{tr("Style note")}</span>
                <input value={profileDraft.style_note || ""} onChange={(e) => setProfileDraft({ ...profileDraft, style_note: e.target.value })} className={inputCls} />
              </label>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="break-all font-mono text-[10px] text-ink-dim">{member.id}</span>
              <button type="button" onClick={() => void saveProfile()} disabled={profileBusy} className={buttonCls}>
                <Check className="h-3.5 w-3.5" />
                {profileBusy ? tr("saving…") : tr("Save member card")}
              </button>
            </div>
          </>
        ) : (
          <p className="text-[10px] text-ink-dim">
            {memberSwr.isLoading
              ? tr("loading member card…")
              : <>{tr("No member card is bound to this caller in workspace")} {workspaceName}.{memberSwr.error ? ` (${memberSwr.error})` : ""}</>}
          </p>
        )}
      </section>

      <section className="space-y-2" data-testid="sign-in-passkeys-section" aria-label={tr("Sign-in and Passkeys")}>
        <div>
          <div className="text-[10px] text-ink-muted uppercase tracking-wider">{tr("Sign-in & Passkeys")}</div>
          <p className="mt-1 text-[10px] text-ink-dim">{tr("Passkeys authenticate this user on the relay; they are account security, not host hardware settings.")}</p>
        </div>
        <PasskeysCard instance={instance ?? null} />
      </section>

      <section className="border border-subtle rounded-md p-3 space-y-3" data-testid="private-memory-section">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-[10px] text-ink-muted uppercase tracking-wider">{tr("Private memory")}</div>
            <p className="mt-1 text-[10px] text-ink-dim">{tr("Canonical files under the user store, projected into the user sync log when syncing is enabled.")}</p>
          </div>
          <select
            value={filePath}
            onChange={(e) => void selectMemoryFile(e.target.value)}
            aria-label={tr("User memory file")}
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
          aria-label={tr("User memory content")}
          className="min-h-48 w-full resize-y rounded-md border border-subtle bg-elevated px-3 py-2 font-mono text-[11px] leading-5 text-ink-primary outline-none hover:border-strong focus:border-strong"
        />
        <div className="flex justify-end">
          <button type="button" onClick={() => void saveMemory()} disabled={memoryBusy || !user} className={buttonCls}>
            <Check className="h-3.5 w-3.5" />
            {memoryBusy ? tr("saving…") : tr("Save memory")}
          </button>
        </div>
      </section>
    </div>
  );
};
