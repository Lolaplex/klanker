import { FolderKanban, Lock, Monitor, PanelRight, Users } from "lucide-react";
import { t as tr, useI18n } from "../../i18n";
import type { WorkspaceHosts, WorkspaceRow } from "../../types/klanker";
import { workspaceFacts } from "./facts";

/** Where the open chat works, always in view. Icons appear only for what is
 *  out of the ordinary: locked, on several devices, shared. */
export function WorkspaceChip({ workspace, hosts, open, onClick, compact = false }: { workspace: WorkspaceRow; hosts?: WorkspaceHosts | null; open: boolean; onClick: () => void; compact?: boolean }) {
  useI18n();
  const facts = workspaceFacts(workspace, hosts);
  const name = workspace.label || workspace.id;
  const notes = [
    facts.locked ? tr("Own folders only") : "",
    facts.devices > 1 ? tr("{count} devices", { count: facts.devices }) : "",
    facts.shared ? tr("Shared") : "",
  ].filter(Boolean);
  return (
    <button
      type="button"
      data-testid={compact ? "mobile-workspace-chip" : "workspace-chip"}
      aria-pressed={open}
      aria-label={tr("Workspace {name}: files and settings", { name })}
      title={[name, ...notes].join(" · ") + (compact ? "" : " (Ctrl/⌘ J)")}
      onClick={onClick}
      className={`flex min-w-0 items-center gap-1.5 rounded-md border font-mono text-ink-primary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent ${
        compact ? "h-11 w-11 justify-center border-transparent" : "h-8 max-w-[320px] px-2.5 text-[12px]"
      } ${open ? "border-ink-muted bg-hover" : compact ? "" : "border-strong bg-elevated hover:border-ink-muted hover:bg-hover"}`}
    >
      {compact ? <FolderKanban className="h-5 w-5 shrink-0" /> : (
        <>
          <FolderKanban className="h-3.5 w-3.5 shrink-0 text-ink-secondary" />
          <span className="truncate font-semibold">{name}</span>
          {facts.locked ? <Lock className="h-3 w-3 shrink-0 text-ink-secondary" /> : null}
          {facts.devices > 1 ? <span className="flex shrink-0 items-center gap-0.5 text-[11px] text-ink-secondary"><Monitor className="h-3 w-3" />{facts.devices}</span> : null}
          {facts.shared ? <span className="flex shrink-0 items-center gap-0.5 text-[11px] text-ink-secondary"><Users className="h-3 w-3" />{facts.people > 1 ? facts.people : ""}</span> : null}
          <PanelRight className="ml-1 h-3.5 w-3.5 shrink-0 text-ink-secondary" />
        </>
      )}
    </button>
  );
}
