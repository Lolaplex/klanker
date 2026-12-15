import { useState } from "react";
import { Check } from "lucide-react";
import { acpModeHint, acpModeIcon } from "../acpModes";
import { AdaptivePopover } from "./ui/AdaptivePopover";

/** Icon-only agent-mode control (klanker#258, Devin-style): the trigger shows
 *  ONLY the icon of the currently active mode; the dropdown/bottom-sheet rows
 *  pair each mode's icon with its name and check the active one. Rendered only
 *  when the ACP agent actually exposes modes; the plain-LLM composer supplies
 *  the canonical ask/plan/auto/bypass set explicitly. Selection writes through
 *  the shared execution-options persist path or the supplied mode callback. */
export function AgentModePicker({
  modes,
  value,
  disabled = false,
  onChange,
}: {
  /** Agent-exposed mode ids in probe order — dynamic per provider. */
  modes: string[];
  /** Effective mode whose icon the trigger shows (explicit pick, else the
   *  agent-reported default). */
  value: string;
  disabled?: boolean;
  onChange: (mode: string) => void;
}) {
  const [open, setOpen] = useState(false);
  if (!modes.length) return null;
  const active = value || modes[0] || "";
  const ActiveIcon = acpModeIcon(active);
  const bypassActive = active.toLowerCase() === "bypass";
  return (
    <AdaptivePopover
      open={open}
      onOpenChange={setOpen}
      widthClass="w-56 max-w-[92vw]"
      side="top"
      align="end"
      title="Agent mode"
      trigger={
        <button
          type="button"
          aria-disabled={disabled || undefined}
          aria-label={`Agent mode: ${active}`}
          title={disabled ? "Host offline — mode switching is read-only" : `Agent mode: ${active}`}
          data-testid="agent-mode-trigger"
          className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition-colors md:h-8 md:w-8 ${
            bypassActive
              ? "border border-amber-500/50 bg-amber-500/10 text-amber-500"
              : "text-ink-muted"
          } ${disabled ? "cursor-not-allowed opacity-50" : "hover:bg-hover hover:text-ink-primary"}`}
        >
          <ActiveIcon className="h-4 w-4 md:h-3.5 md:w-3.5" />
        </button>
      }
    >
      <div className="py-1" data-testid="agent-mode-menu">
        {modes.map((mode) => {
          const Icon = acpModeIcon(mode);
          const selected = mode === active;
          const bypass = mode.toLowerCase() === "bypass";
          return (
            <button
              key={mode}
              type="button"
              disabled={disabled}
              data-testid={`agent-mode-row-${mode}`}
              onClick={() => {
                setOpen(false);
                if (!selected) onChange(mode);
              }}
              className={`flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left font-mono text-[12px] hover:bg-hover hover:text-ink-primary disabled:opacity-40 md:min-h-8 ${
                bypass ? "text-amber-500/90" : "text-ink-secondary"
              }`}
            >
              <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center text-ink-muted">
                <Icon className="h-3.5 w-3.5" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{mode}</span>
                <span className={`truncate font-sans text-[10px] ${bypass ? "text-amber-500/75" : "text-ink-dim"}`}>
                  {bypass ? "no approval prompts this turn" : acpModeHint(mode)}
                </span>
              </span>
              <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                {selected ? <Check className="h-3.5 w-3.5" /> : null}
              </span>
            </button>
          );
        })}
      </div>
    </AdaptivePopover>
  );
}
