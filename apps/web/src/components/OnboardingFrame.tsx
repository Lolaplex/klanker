import React, { useEffect, useRef, useState } from "react";
import { KlankerIntro } from "./KlankerIntro";
import {
  INTEREST_CHOICES,
  QUESTION_LABEL,
  QUESTION_PAGES,
  SHELL_SETUP_CHECKS,
  START_STEPS,
  STEP_LABEL,
  VOCATION_CHOICES,
  checkStatusLabel,
  chipState,
  continueLocked,
  emptyAnswers,
  finishLater,
  nameReady,
  questionChipState,
  toggleChoice,
  type QuestionPage,
  type SetupCheck,
  type StartAnswers,
  type StartRecord,
} from "../onboarding";

const quietBtn =
  "inline-flex min-h-9 items-center rounded-md border border-subtle bg-surface px-3 py-1.5 text-[11px] text-ink-secondary transition-colors hover:border-strong hover:bg-elevated hover:text-ink-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current disabled:opacity-50";
const solidBtn =
  "inline-flex min-h-9 items-center rounded-md border border-accent bg-accent px-3 py-1.5 text-[11px] text-accent-ink transition-colors hover:bg-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current disabled:opacity-50";
const fieldCls =
  "w-full rounded-md border border-subtle bg-elevated px-2.5 py-1.5 text-left text-[11px] text-ink-primary outline-none transition-colors hover:border-strong focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current";

export interface OnboardingFrameProps {
  record?: StartRecord | null;
  /** Load or save failed. The flow does not start. */
  error?: string | null;
  busy?: boolean;
  checks?: SetupCheck[];
  onAdvance?: () => void;
  onBack?: () => void;
  /** Save or skip the open questionnaire page. */
  onSubmit?: (page: QuestionPage, answers: StartAnswers, action: "answer" | "skip") => void;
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
  onSubmit,
  onRetry,
  onClose,
}) => {
  const [rows, setRows] = useState<SetupCheck[]>(() => checks ?? SHELL_SETUP_CHECKS);
  const page: QuestionPage = record?.page ?? "name";
  const answersKey = JSON.stringify(record?.answers ?? null);
  const [draft, setDraft] = useState<StartAnswers>(() => record?.answers ?? emptyAnswers());
  const leave = useRef(false);
  const advanceRef = useRef(onAdvance);
  const submitRef = useRef(onSubmit);
  advanceRef.current = onAdvance;
  submitRef.current = onSubmit;
  useEffect(() => {
    if (checks) setRows(checks);
  }, [checks]);
  useEffect(() => {
    setDraft(record?.answers ?? emptyAnswers());
  }, [answersKey, record?.page, record?.user]);

  const ambiguous = !!record?.ambiguous;
  const step = record && !record.done && !ambiguous ? record.step : null;
  const locked = continueLocked(rows);
  const nameLocked = step === "questionnaire" && page === "name" && !nameReady(draft.name);

  const go = () => {
    if (leave.current || busy) return;
    if (step === "setup" && locked) return;
    if (nameLocked) return;
    leave.current = true;
    if (step === "questionnaire") {
      submitRef.current?.(page, draft, "answer");
    } else {
      advanceRef.current?.();
    }
    window.setTimeout(() => {
      leave.current = false;
    }, 0);
  };

  const skip = () => {
    if (leave.current || busy) return;
    if (step !== "questionnaire" || page === "name") return;
    leave.current = true;
    submitRef.current?.(page, draft, "skip");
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
          <div className="flex flex-1 flex-col items-center justify-center gap-4 overflow-y-auto px-6 py-8 text-center">
            {error && <p data-start-error="true">{error}</p>}
            {ambiguous && <p data-start-ambiguous="true">This host has more than one start record. Name the user.</p>}
            {step === "intro" && (
              <>
                <KlankerIntro size={280} onDone={() => go()} />
                <p>Click or press a key to skip.</p>
              </>
            )}
            {step === "questionnaire" && (
              <QuestionPageView page={page} draft={draft} busy={busy} onDraft={setDraft} onEnter={() => go()} />
            )}
            {step === "setup" && <p>This page checks the host.</p>}
            {step === "persona" && <p>The persona page opens on this step.</p>}
          </div>
          <footer className="flex items-center justify-between gap-2 border-t border-subtle px-4 py-3">
            <div>
              {step && step !== "intro" && !(step === "questionnaire" && page === "name") && (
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
              {step === "questionnaire" && page !== "name" && (
                <button type="button" className={quietBtn} data-skip="true" disabled={busy} onClick={() => skip()}>
                  Skip
                </button>
              )}
              {step && step !== "intro" && (
                <button
                  type="button"
                  className={solidBtn}
                  data-continue="true"
                  disabled={busy || (step === "setup" && locked) || nameLocked}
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

function QuestionPageView({
  page,
  draft,
  busy,
  onDraft,
  onEnter,
}: {
  page: QuestionPage;
  draft: StartAnswers;
  busy: boolean;
  onDraft: (next: StartAnswers) => void;
  onEnter: () => void;
}) {
  const choices = page === "vocation" ? VOCATION_CHOICES : page === "interests" ? INTEREST_CHOICES : [];
  const selected = page === "vocation" ? draft.vocation : draft.interests;
  const note = page === "vocation" ? draft.vocation_text : draft.interests_text;
  const enter = (event: React.KeyboardEvent) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    onEnter();
  };
  return (
    <div className="flex w-full max-w-md flex-col gap-4 text-left" data-question-page={page}>
      <ol className="flex flex-wrap gap-1" aria-label="Questions">
        {QUESTION_PAGES.map((name) => {
          const state = questionChipState(page, name);
          return (
            <li
              key={name}
              data-question-chip={name}
              data-question-state={state}
              aria-current={state === "current" ? "step" : undefined}
              className={`rounded-md border px-2 py-0.5 text-[10px] uppercase tracking-wider ${
                state === "current" ? "border-strong bg-elevated text-ink-primary" : "border-subtle text-ink-dim"
              }`}
            >
              {QUESTION_LABEL[name]}
            </li>
          );
        })}
      </ol>
      {page === "name" && (
        <>
          <div>
            <p className="text-ink-primary">What is your name?</p>
            <p className="mt-1 text-[10px] text-ink-dim">Type your name.</p>
          </div>
          <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor="start-name">
            Name
            <input
              id="start-name"
              data-name-input="true"
              className={fieldCls}
              value={draft.name}
              maxLength={80}
              autoComplete="name"
              aria-required="true"
              disabled={busy}
              onChange={(event) => onDraft({ ...draft, name: event.target.value })}
              onKeyDown={enter}
            />
          </label>
        </>
      )}
      {(page === "vocation" || page === "interests") && (
        <>
          <div>
            <p className="text-ink-primary">{page === "vocation" ? "What work do you do?" : "What subjects do you like?"}</p>
            <p className="mt-1 text-[10px] text-ink-dim">Choose one or more. You can type other words. You can skip this page.</p>
          </div>
          <div className="flex flex-wrap gap-1" role="group" aria-label={page === "vocation" ? "Work" : "Subjects"}>
            {choices.map((choice) => {
              const on = selected.includes(choice.id);
              return (
                <button
                  key={choice.id}
                  type="button"
                  data-choice={choice.id}
                  aria-pressed={on}
                  disabled={busy}
                  className={`inline-flex min-h-8 items-center rounded-md border px-2.5 py-1 text-[11px] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current ${
                    on
                      ? "border-strong bg-elevated text-ink-primary"
                      : "border-subtle bg-surface text-ink-secondary hover:border-strong hover:text-ink-primary"
                  }`}
                  onClick={() => {
                    const next = toggleChoice(selected, choice.id);
                    onDraft(page === "vocation" ? { ...draft, vocation: next } : { ...draft, interests: next });
                  }}
                >
                  {choice.label}
                </button>
              );
            })}
          </div>
          <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor={`start-${page}-note`}>
            {page === "vocation" ? "Other work" : "Other subjects"}
            <input
              id={`start-${page}-note`}
              data-free-text="true"
              className={fieldCls}
              value={note}
              maxLength={240}
              disabled={busy}
              onChange={(event) =>
                onDraft(page === "vocation" ? { ...draft, vocation_text: event.target.value } : { ...draft, interests_text: event.target.value })
              }
              onKeyDown={enter}
            />
          </label>
        </>
      )}
      {page === "goal" && (
        <>
          <div>
            <p className="text-ink-primary">What do you want your first klanker to do?</p>
            <p className="mt-1 text-[10px] text-ink-dim">Type the first task. You can skip this page.</p>
          </div>
          <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor="start-goal">
            First task
            <textarea
              id="start-goal"
              data-goal-input="true"
              className={`${fieldCls} min-h-24 resize-y`}
              value={draft.goal}
              maxLength={500}
              rows={4}
              disabled={busy}
              onChange={(event) => onDraft({ ...draft, goal: event.target.value })}
            />
          </label>
        </>
      )}
    </div>
  );
}
