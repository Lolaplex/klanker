import React, { useState } from "react";
import type { KlankerInstance } from "../types/klanker";
import { api } from "../services/api";
import { inputClass, labelClass } from "./ui/inputClass";
import { Dialog } from "./ui/Dialog";
import { useI18n } from "../i18n";

interface NewWorkspaceModalProps {
  instance: KlankerInstance;
  open: boolean;
  onClose: () => void;
  /** Fired with the minted workspace id once the create lands. */
  onCreated?: (wsId: string) => void;
}

/** Workspace creation with context (klanker#214): the name is the only
 *  input — the internal id is minted server-side and never shown. */
export const NewWorkspaceModal: React.FC<NewWorkspaceModalProps> = ({ instance, open, onClose, onCreated }) => {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    setName("");
    setError(null);
    onClose();
  };

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    const label = name.trim();
    if (busy || !label) return;
    setBusy(true);
    setError(null);
    try {
      const wsId = await api.createWorkspace(instance, label);
      setName("");
      onCreated?.(wsId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={close} title={t("New workspace")}>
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
    </Dialog>
  );
};
