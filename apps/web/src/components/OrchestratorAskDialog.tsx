import { Users } from "lucide-react";
import { useI18n } from "../i18n";
import { Dialog } from "./ui/Dialog";

export interface OrchestratorAskDialogProps {
  text: string;
  candidates: { id: string; label: string; shared: boolean }[];
  onPick: (id: string) => void;
  onCancel: () => void;
}

/** Popup asking which workspace a message should route to. */
export function OrchestratorAskDialog({ text, candidates, onPick, onCancel }: OrchestratorAskDialogProps) {
  const { t } = useI18n();
  return (
    <Dialog open onClose={onCancel} title={t("Which workspace is this for?")}>
      <div data-testid="orchestrator-ask" className="p-4 font-mono text-xs">
      <div className="mt-1 truncate text-ink-secondary" title={text}>
        {text}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {candidates.map((c) => (
          <button
            key={c.id}
            type="button"
            data-testid={`orchestrator-ask-${c.id}`}
            onClick={() => onPick(c.id)}
            className="flex h-9 min-w-0 items-center gap-1 rounded-md border border-subtle px-2 text-[11px] text-ink-primary transition-colors hover:bg-surface-hover md:h-7"
          >
            {c.shared ? <Users className="h-3 w-3 shrink-0 text-accent" /> : null}
            <span className="truncate">{c.label}</span>
          </button>
        ))}
        <button
          type="button"
          data-testid="orchestrator-ask-cancel"
          onClick={onCancel}
          className="flex h-9 items-center rounded-md px-2 text-[11px] text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink-primary md:h-7"
        >
          {t("Cancel")}
        </button>
      </div>
      </div>
    </Dialog>
  );
}
