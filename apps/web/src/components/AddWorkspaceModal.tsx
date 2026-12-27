import React, { useState } from "react";
import { Users } from "lucide-react";
import type { KlankerInstance } from "../types/klanker";
import { api } from "../services/api";
import { parsePairInput } from "../pairLink";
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

/** Redeems a workspace invite: this device joins as a guest of that one
 *  workspace, over the same /v1/hub/connect path as device pairing. */
function JoinWorkspaceForm({ onClose, onJoined }: { onClose: () => void; onJoined?: (ws: string) => void }) {
  const { t } = useI18n();
  const [paste, setPaste] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [joined, setJoined] = useState<string | null>(null);

  const join = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    const target = parsePairInput(paste);
    if (!target) {
      setError(t("paste the full invite link — or type it as CODE@host, e.g. ABCD-1234@klanker.example.com"));
      return;
    }
    setBusy(true);
    try {
      const res = await api.connectHub({
        url: target.origin,
        code: target.credential,
      });
      if (!res.ok) throw new Error(res.error || t("invite redeem failed"));
      const ws = (res.ws || "").trim();
      setJoined(ws || "shared");
      onJoined?.(ws);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return joined ? (
      <div className="p-4 flex flex-col gap-3">
        <p className="text-[11px] leading-relaxed text-ink-secondary">
          {t("Joined {workspace} — this device is now a guest member. The workspace appears in your sidebar as soon as the first sync arrives.", {
            workspace: joined === "shared" ? t("shared") : joined,
          })}
        </p>
        <button
          type="button"
          onClick={onClose}
          className="self-end min-h-9 px-4 py-1.5 bg-accent hover:bg-accent-hover text-accent-ink font-semibold rounded-md transition-colors"
        >
          {t("Done")}
        </button>
      </div>
    ) : (
      <form onSubmit={(e) => void join(e)} className="p-4 flex flex-col gap-3">
        <div className="flex items-start gap-2.5">
          <Users className="w-4 h-4 mt-0.5 shrink-0 text-ink-dim" />
          <p className="text-[11px] leading-relaxed text-ink-muted">
            {t("Someone shared a workspace with you? Paste the invite link they sent. Your device joins as a guest — scoped to that one workspace, nothing else on their machine.")}
          </p>
        </div>
        <label className="flex flex-col gap-1">
          <span className={labelClass}>{t("Invite link")}</span>
          <input
            type="text"
            autoFocus
            aria-label="Invite link"
            placeholder={t("https://klanker.example.com/#ws=…&pair=…")}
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
          {busy ? t("joining…") : t("Join workspace")}
        </button>
      </form>
    );
}

/** One door for a new workspace: create your own or join a shared one. */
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
        tabs={[{ value: "create", label: t("Create") }, { value: "join", label: t("Join") }]}
      />
      {tab === "create"
        ? <CreateWorkspaceForm instance={instance} onClose={onClose} onCreated={onCreated} />
        : <JoinWorkspaceForm onClose={onClose} onJoined={onJoined} />}
    </Dialog>
  );
}
