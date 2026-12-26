import React, { useState } from "react";
import { Users } from "lucide-react";
import { api } from "../services/api";
import { parsePairInput } from "../pairLink";
import { inputClass, labelClass } from "./ui/inputClass";
import { Dialog } from "./ui/Dialog";
import { useI18n } from "../i18n";

interface JoinWorkspaceModalProps {
  open: boolean;
  onClose: () => void;
  /** Fired after a successful redeem — the shell refreshes workspaces. */
  onJoined?: (ws: string) => void;
}

/** Guest-side redeem surface for a shared-workspace invite (klanker#214).
 *  A ws invite pairs this device as a ws-scoped guest member — one paste
 *  field takes the full invite link or the `<code>@<host>` form, the
 *  redeem runs through the same /v1/hub/connect path as device pairing. */
export const JoinWorkspaceModal: React.FC<JoinWorkspaceModalProps> = ({ open, onClose, onJoined }) => {
  const { t } = useI18n();
  const [paste, setPaste] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [joined, setJoined] = useState<string | null>(null);

  const close = () => {
    setPaste("");
    setError(null);
    setJoined(null);
    onClose();
  };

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

  return (
    <Dialog open={open} onClose={close} title={t("Join shared workspace")}>
      {joined ? (
        <div className="p-4 flex flex-col gap-3">
          <p className="text-[11px] leading-relaxed text-ink-secondary">
            {t("Joined {workspace} — this device is now a guest member. The workspace appears in your sidebar as soon as the first sync arrives.", {
              workspace: joined === "shared" ? t("shared") : joined,
            })}
          </p>
          <button
            type="button"
            onClick={close}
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
      )}
    </Dialog>
  );
};
