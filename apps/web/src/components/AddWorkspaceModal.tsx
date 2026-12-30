import React, { useState } from "react";
import { Users } from "lucide-react";
import type { KlankerInstance } from "../types/klanker";
import { api } from "../services/api";
import { joinShare } from "../services/shareApi";
import { inputClass, labelClass } from "./ui/inputClass";
import { Dialog } from "./ui/Dialog";
import { Tabs } from "./ui/Tabs";
import { useI18n } from "../i18n";

export type AddWorkspaceTab = "create" | "join";

/** The name is the only input; the internal id is minted server-side. */
function CreateWorkspaceForm({ instance, onClose, onCreated }: {
  instance: KlankerInstance;
  onClose: () => void;
  onCreated?: (wsId: string) => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    const label = name.trim();
    if (busy || !label) return;
    setBusy(true);
    setError(null);
    try {
      const wsId = await api.createWorkspace(instance, label);
      onCreated?.(wsId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void create(e)} className="p-4 flex flex-col gap-3">
      <p className="text-[11px] leading-relaxed text-ink-muted">
        {t("A workspace groups Klankers, chats, memory and repos around one project or topic.")}
      </p>
      <label className="flex flex-col gap-1">
        <span className={labelClass}>{t("Name")}</span>
        <input
          type="text"
          autoFocus
          aria-label="Workspace name"
          placeholder={t("e.g. client work, thesis, side project")}
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
          className={inputClass}
        />
      </label>
      {error && <p role="alert" className="text-[11px] text-red-500">{error}</p>}
      <button
        type="submit"
        disabled={busy || !name.trim()}
        className="w-full min-h-9 px-4 py-1.5 bg-accent hover:bg-accent-hover text-accent-ink font-semibold rounded-md transition-colors disabled:opacity-50"
      >
        {busy ? t("creating…") : t("Create workspace")}
      </button>
    </form>
  );
}

const SHARE_CODE_PREFIX = "klanker-share:";

function serverSentence(error: unknown): string {
  const payload = (error as { payload?: unknown })?.payload;
  if (payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string") {
    return String((payload as { error?: unknown }).error);
  }
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^\d{3}:\s*/, "");
}

/** Redeems a person-to-person `klanker-share:` invitation on this relay and
 *  hands the workspace id to the shell so it opens immediately. */
function JoinWorkspaceForm({ onClose, onJoined }: { onClose: () => void; onJoined?: (ws: string) => void }) {
  const { t } = useI18n();
  const [paste, setPaste] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const join = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    const code = paste.trim();
    if (!code.startsWith(SHARE_CODE_PREFIX) || code.length <= SHARE_CODE_PREFIX.length) {
      setError(t("Paste the klanker-share invitation code"));
      return;
    }
    setBusy(true);
    try {
      const res = await joinShare(code);
      if (!res.ok) throw new Error(t("invite redeem failed"));
      const ws = (res.workspace || "").trim();
      if (!ws) throw new Error(t("invite redeem failed"));
      onJoined?.(ws);
      onClose();
    } catch (err) {
      setError(serverSentence(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void join(e)} className="p-4 flex flex-col gap-3">
      <div className="flex items-start gap-2.5">
        <Users className="w-4 h-4 mt-0.5 shrink-0 text-ink-dim" />
        <p className="text-[11px] leading-relaxed text-ink-muted">
          {t("You received an invitation code? Paste it here. The workspace opens after joining.")}
        </p>
      </div>
      <label className="flex flex-col gap-1">
        <span className={labelClass}>{t("Invitation code")}</span>
        <input
          type="text"
          autoFocus
          aria-label="Invitation code"
          placeholder="klanker-share:…"
          value={paste}
          onChange={(e) => setPaste(e.target.value)}
          className={inputClass}
          spellCheck={false}
        />
      </label>
      {error && <p role="alert" className="text-[11px] text-red-500">{error}</p>}
      <button
        type="submit"
        disabled={busy || !paste.trim()}
        className="w-full min-h-9 px-4 py-1.5 bg-accent hover:bg-accent-hover text-accent-ink font-semibold rounded-md transition-colors disabled:opacity-50"
      >
        {busy ? t("joining…") : t("Accept invitation")}
      </button>
    </form>
  );
}

/** One door for a new workspace: create your own or accept a person's invitation. */
export function AddWorkspaceModal({ instance, open, initialTab = "create", onClose, onCreated, onJoined }: {
  instance: KlankerInstance;
  open: boolean;
  initialTab?: AddWorkspaceTab;
  onClose: () => void;
  /** Fired with the minted workspace id once the create lands. */
  onCreated?: (wsId: string) => void;
  /** Fired after a successful redeem; the shell refreshes workspaces. */
  onJoined?: (ws: string) => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<AddWorkspaceTab>(initialTab);
  return (
    <Dialog open={open} onClose={onClose} title={t("Workspace")}>
      <Tabs
        ariaLabel={t("Workspace")}
        value={tab}
        onValueChange={(value) => setTab(value as AddWorkspaceTab)}
        tabs={[{ value: "create", label: t("Create") }, { value: "join", label: t("Accept invitation") }]}
      />
      {tab === "create"
        ? <CreateWorkspaceForm instance={instance} onClose={onClose} onCreated={onCreated} />
        : <JoinWorkspaceForm onClose={onClose} onJoined={onJoined} />}
    </Dialog>
  );
}
