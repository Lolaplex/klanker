import { useState } from "react";
import type { CheckpointTelemetry } from "../types/klanker";

export type CheckpointAction = "continue" | "unbounded" | "finish";

export const CHECKPOINT_ACTION_TEXT: Record<CheckpointAction, string> = {
  continue: "Continue for another quantum. Keep executing the current plan; do not stop at this checkpoint unless blocked.",
  unbounded: "Durcharbeiten: continue autonomously through checkpoints until the goal is complete; do not pause for checkpoint confirmation unless truly blocked.",
  finish: "Wrap up now: synthesize the current state, verify the most important result, and stop cleanly.",
};

const ACTIONS: { id: CheckpointAction; label: string }[] = [
  { id: "continue", label: "Weiter (+Quantum)" },
  { id: "unbounded", label: "Durcharbeiten" },
  { id: "finish", label: "Abschließen" },
];

/** Compact LoopGovernor checkpoint affordance for the live chat timeline. */
export function CheckpointCard({
  checkpoint,
  compactionCount = 0,
  onAction,
}: {
  checkpoint?: CheckpointTelemetry;
  compactionCount?: number;
  onAction?: (action: CheckpointAction) => void | Promise<void>;
}) {
  const [pending, setPending] = useState<CheckpointAction | null>(null);
  const [error, setError] = useState("");
  if (!checkpoint) return null;

  const interactive = checkpoint.status === "checkin" || checkpoint.stall_score >= 2;
  const progress = checkpoint.stall_score > 0 ? `Stall ${checkpoint.stall_score}` : "Progress OK";
  const compacted = compactionCount > 0 ? `Compacted ${compactionCount}x` : "";

  const run = (action: CheckpointAction) => {
    if (!onAction || pending) return;
    setError("");
    setPending(action);
    void Promise.resolve(onAction(action))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setPending(null));
  };

  if (!interactive) {
    return (
      <details
        data-testid="checkpoint-pill"
        className="group min-w-0 max-w-full rounded-full border border-strong bg-surface-raised px-2.5 py-1 text-[10px] text-ink-muted open:rounded-md"
      >
        <summary className="flex min-w-0 cursor-pointer list-none flex-wrap items-center gap-x-1.5 gap-y-0.5 select-none">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
          <span className="min-w-0 break-words text-ink-primary">Round {checkpoint.round} · {progress} · Auto-extending</span>
          {compacted ? <span className="shrink-0 rounded-full border border-strong px-1.5 py-px text-[9px] text-accent">{compacted}</span> : null}
        </summary>
        <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 border-t border-subtle pt-1.5 text-[10px] text-ink-muted">
          <span>quantum {checkpoint.quantum}</span>
          <span>{checkpoint.progress_rounds} productive rounds</span>
          <span>stall score {checkpoint.stall_score}</span>
        </div>
      </details>
    );
  }

  return (
    <section
      data-testid="checkpoint-card"
      className="flex min-w-0 max-w-full flex-col gap-2 overflow-hidden rounded-md border border-strong bg-surface-raised p-2.5 text-[11px] text-ink-secondary"
      aria-label="Checkpoint"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
        <span className="min-w-0 break-words font-semibold text-ink-primary">
          Round {checkpoint.round} · {checkpoint.status === "checkin" ? "Checkpoint" : progress}
        </span>
        {compacted ? <span className="shrink-0 rounded-full border border-strong px-1.5 py-px text-[9px] text-accent">{compacted}</span> : null}
      </div>
      <div className="min-w-0 text-[10px] leading-relaxed text-ink-muted">
        {checkpoint.progress_rounds} productive rounds · stall score {checkpoint.stall_score} · quantum {checkpoint.quantum}
      </div>
      <div className="flex min-w-0 flex-wrap gap-1.5">
        {ACTIONS.map((action) => (
          <button
            key={action.id}
            type="button"
            data-testid={`checkpoint-action-${action.id}`}
            disabled={!onAction || !!pending}
            onClick={() => run(action.id)}
            className={`inline-flex min-h-8 max-w-full items-center rounded-md border px-2 py-1 text-[10px] transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
              action.id === "unbounded"
                ? "border-accent text-accent hover:bg-hover"
                : "border-strong text-ink-secondary hover:bg-hover hover:text-ink-primary"
            }`}
          >
            {pending === action.id ? "…" : action.label}
          </button>
        ))}
      </div>
      {error ? <div className="min-w-0 break-words text-[10px] text-danger">{error}</div> : null}
    </section>
  );
}
