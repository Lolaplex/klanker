import React, { useEffect, useRef, useState } from "react";
import { KlankerIntro } from "./KlankerIntro";
import {
  SHELL_SETUP_CHECKS,
  START_STEPS,
  STEP_LABEL,
  checkStatusLabel,
  chipState,
  continueLocked,
  finishLater,
  type SetupCheck,
  type StartRecord,
} from "../onboarding";

const quietBtn =
  "inline-flex min-h-9 items-center rounded-md border border-subtle bg-surface px-3 py-1.5 text-[11px] text-ink-secondary transition-colors hover:border-strong hover:bg-elevated hover:text-ink-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current disabled:opacity-50";
const solidBtn =
  "inline-flex min-h-9 items-center rounded-md border border-accent bg-accent px-3 py-1.5 text-[11px] text-accent-ink transition-colors hover:bg-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current disabled:opacity-50";

export interface OnboardingFrameProps {
  record?: StartRecord | null;
  /** Load or save failed. The flow does not start. */
  error?: string | null;
  busy?: boolean;
  checks?: SetupCheck[];
  onAdvance?: () => void;
  onBack?: () => void;
  onRetry?: () => void;
  onClose?: () => void;
}

/**
 * One centred card on a dark scrim. One step per page.
 * Back is hidden on the first step. The setup page carries the side rail.
 */
export const OnboardingFrame: React.FC<OnboardingFrameProps> = ({
  record,
  error,
  busy = false,
  checks,
  onAdvance,
  onBack,
  onRetry,
  onClose,
}) => {
  const [rows, setRows] = useState<SetupCheck[]>(() => checks ?? SHELL_SETUP_CHECKS);
  const leave = useRef(false);
  const advanceRef = useRef(onAdvance);
  advanceRef.current = onAdvance;
  useEffect(() => {
    if (checks) setRows(checks);
  }, [checks]);

  const ambiguous = !!record?.ambiguous;
  const step = record && !record.done && !ambiguous ? record.step : null;
  const locked = continueLocked(rows);

  const go = () => {
    if (leave.current || busy) return;
    if (step === "setup" && locked) return;
    leave.current = true;
    advanceRef.current?.();
    window.setTimeout(() => {
      leave.current = false;
    }, 0);
  };

  useEffect(() => {
    if (step !== "intro") return;
    const skip = (event: KeyboardEvent) => {
      event.preventDefault();
      go();
    };
    window.addEventListener("keydown", skip);
    return () => window.removeEventListener("keydown", skip);
    // `go` closes over the latest step and lock. Re-bind when those change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, busy, locked]);

  const title = error ? "Start" : ambiguous ? "Start" : step ? STEP_LABEL[step] : "Start";

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-4"
      data-start-frame="true"
      data-start-step={step ?? (error ? "error" : ambiguous ? "ambiguous" : "done")}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={step === "intro" ? () => go() : undefined}
    >
      <div className="flex max-h-[90vh] min-h-[22rem] w-full max-w-3xl overflow-hidden rounded-lg border border-strong bg-surface font-mono text-xs text-ink-primary">
        {step === "setup" && (
          <aside className="flex w-56 shrink-0 flex-col gap-3 border-r border-subtle p-4" data-setup-rail="true" aria-label="Checks">
            <div className="text-[10px] uppercase tracking-wider text-ink-dim">Checks</div>
            <ul className="flex flex-col gap-2">
              {rows.map((item) => (
                <li key={item.id} className="rounded-md border border-subtle bg-elevated p-2" data-check={item.id} data-required={item.required ? "true" : "false"} data-check-status={item.status} data-later={item.later ? "true" : "false"}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ink-primary">{item.label}</span>
                    <span className="text-[10px] uppercase tracking-wider text-ink-dim">{item.later ? "Later" : checkStatusLabel(item.status)}</span>
                  </div>
                  <p className="mt-1 text-[10px] text-ink-dim">{item.detail}</p>
                  {item.required ? (
                    <p className="mt-1 text-[10px] uppercase tracking-wider text-ink-muted">Required</p>
                  ) : (
                    <button
                      type="button"
                      className={`${quietBtn} mt-2`}
                      disabled={item.later || busy}
                      data-finish-later={item.id}
                      onClick={(event) => {
                        event.stopPropagation();
                        setRows((prev) => finishLater(prev, item.id));
                      }}
                    >
                      Finish later
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </aside>
        )}
        <section className="flex min-w-0 flex-1 flex-col">
          <header className="flex flex-wrap items-center gap-2 border-b border-subtle px-4 py-3">
            <h2 className="text-[10px] uppercase tracking-wider text-ink-muted">{title}</h2>
            {step && (
              <ol className="flex flex-wrap gap-1" aria-label="Steps">
                {START_STEPS.map((name) => {
                  const state = chipState(step, name);
                  return (
                    <li
                      key={name}
                      data-step-chip={name}
                      data-chip-state={state}
                      aria-current={state === "current" ? "step" : undefined}
                      className={`rounded-md border px-2 py-0.5 text-[10px] uppercase tracking-wider ${
                        state === "current"
                          ? "border-strong bg-elevated text-ink-primary"
                          : "border-subtle text-ink-dim"
                      }`}
                    >
                      {STEP_LABEL[name]}
                    </li>
                  );
                })}
              </ol>
            )}
          </header>
          <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-8 text-center">
            {error && <p data-start-error="true">{error}</p>}
            {ambiguous && <p data-start-ambiguous="true">This host has more than one start record. Name the user.</p>}
            {step === "intro" && (
              <>
                <KlankerIntro size={280} onDone={() => go()} />
                <p>Click or press a key to skip.</p>
              </>
            )}
            {step === "questionnaire" && <p>Questions about you come on this page.</p>}
            {step === "setup" && <p>This page checks the host.</p>}
            {step === "persona" && <p>The persona page opens on this step.</p>}
          </div>
          <footer className="flex items-center justify-between gap-2 border-t border-subtle px-4 py-3">
            <div>
              {step && step !== "intro" && (
                <button type="button" className={quietBtn} data-back="true" disabled={busy} onClick={() => onBack?.()}>
                  Back
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              {error && onRetry && (
                <button type="button" className={solidBtn} data-retry="true" disabled={busy} onClick={() => onRetry()}>
                  Try again
                </button>
              )}
              {(error || ambiguous) && onClose && (
                <button type="button" className={quietBtn} data-close-start="true" onClick={() => onClose()}>
                  Close
                </button>
              )}
              {step && step !== "intro" && (
                <button
                  type="button"
                  className={solidBtn}
                  data-continue="true"
                  disabled={busy || (step === "setup" && locked)}
                  onClick={() => go()}
                >
                  Continue
                </button>
              )}
            </div>
          </footer>
        </section>
      </div>
    </div>
  );
};
