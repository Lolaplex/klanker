import React, { useEffect, useRef, useState } from "react";
import { KlankerIntro } from "./KlankerIntro";
import { Dialog } from "./ui/Dialog";
import { Switch } from "./ui/Switch";
import {
  INTEREST_CHOICES,
  QUESTION_LABEL,
  QUESTION_PAGES,
  SETUP_LABEL,
  SETUP_PAGES,
  START_STEPS,
  STEP_LABEL,
  VOCATION_CHOICES,
  chipState,
  emptyAnswers,
  emptySetup,
  nameReady,
  providerReady,
  questionChipState,
  setupChipState,
  toggleChoice,
  type HostPlace,
  type QuestionPage,
  type SetupAnswers,
  type SetupPage,
  type SetupProvider,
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
  /** Providers this host already knows. The text field still accepts an id. */
  providers?: SetupProvider[];
  onAdvance?: () => void;
  onBack?: () => void;
  /** Save or skip the open questionnaire page. */
  onSubmit?: (page: QuestionPage, answers: StartAnswers, action: "answer" | "skip") => void;
  /** Save or skip the open setup page. The key is not part of `setup`. */
  onSetup?: (
    page: SetupPage,
    setup: SetupAnswers,
    action: "answer" | "skip",
    secret?: { keyEnv: string; key: string },
  ) => void;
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
  providers = [],
  onAdvance,
  onBack,
  onSubmit,
  onSetup,
  onRetry,
  onClose,
}) => {
  const page: QuestionPage = record?.page ?? "name";
  const setupPage: SetupPage = record?.setup_page ?? "model";
  const answersKey = JSON.stringify(record?.answers ?? null);
  const setupKey = JSON.stringify(record?.setup ?? null);
  const [draft, setDraft] = useState<StartAnswers>(() => record?.answers ?? emptyAnswers());
  const [setupDraft, setSetupDraft] = useState<SetupAnswers>(() => record?.setup ?? emptySetup());
  const [keyText, setKeyText] = useState("");
  const leave = useRef(false);
  const advanceRef = useRef(onAdvance);
  const submitRef = useRef(onSubmit);
  const setupSubmitRef = useRef(onSetup);
  advanceRef.current = onAdvance;
  submitRef.current = onSubmit;
  setupSubmitRef.current = onSetup;
  useEffect(() => {
    setDraft(record?.answers ?? emptyAnswers());
  }, [answersKey, record?.page, record?.user]);
  useEffect(() => {
    setSetupDraft(record?.setup ?? emptySetup());
    setKeyText("");
  }, [setupKey, record?.setup_page, record?.user]);

  const ambiguous = !!record?.ambiguous;
  const step = record && !record.done && !ambiguous ? record.step : null;
  const nameLocked = step === "questionnaire" && page === "name" && !nameReady(draft.name);
  const keyEnv = providers.find((item) => item.id === setupDraft.provider.trim())?.key_env?.trim() ?? "";
  const keyBlocked = step === "setup" && setupPage === "model" && keyText.trim().length > 0 && !keyEnv;
  const setupLocked = step === "setup" && setupPage === "model" && (!providerReady(setupDraft.provider) || keyBlocked);

  const go = () => {
    if (leave.current || busy) return;
    if (setupLocked) return;
    if (nameLocked) return;
    leave.current = true;
    if (step === "questionnaire") {
      submitRef.current?.(page, draft, "answer");
    } else if (step === "setup") {
      const hostPlace: HostPlace = setupDraft.host_place === "remote" ? "remote" : "local";
      const setup = setupPage === "host" ? { ...setupDraft, host_place: hostPlace } : setupDraft;
      const secret = setupPage === "model" && keyText.trim() && keyEnv ? { keyEnv, key: keyText } : undefined;
      setupSubmitRef.current?.(setupPage, setup, "answer", secret);
    } else {
      advanceRef.current?.();
    }
    window.setTimeout(() => {
      leave.current = false;
    }, 0);
  };

  const skip = () => {
    if (leave.current || busy) return;
    if (step === "questionnaire") {
      if (page === "name") return;
      leave.current = true;
      submitRef.current?.(page, draft, "skip");
    } else if (step === "setup" && setupPage === "host") {
      leave.current = true;
      setupSubmitRef.current?.(setupPage, { ...setupDraft, host_place: "" }, "skip");
    } else {
      return;
    }
    window.setTimeout(() => {
      leave.current = false;
    }, 0);
  };

  useEffect(() => {
    if (step !== "intro") return;
    const skip = (event: KeyboardEvent) => {
      if (event.key === "Escape" && onClose) return;
      event.preventDefault();
      go();
    };
    window.addEventListener("keydown", skip);
    return () => window.removeEventListener("keydown", skip);
    // `go` closes over the latest step and lock. Re-bind when those change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, busy, setupLocked]);

  const title = error ? "Start" : ambiguous ? "Start" : step ? STEP_LABEL[step] : "Start";

  return (
    <Dialog open onClose={() => onClose?.()} title={title} maxWidth="max-w-3xl">
      <div
        className="flex min-h-[22rem] min-w-0 flex-1 overflow-hidden font-mono text-xs text-ink-primary"
        data-start-frame="true"
        data-start-step={step ?? (error ? "error" : ambiguous ? "ambiguous" : "done")}
        onClick={step === "intro" ? () => go() : undefined}
      >
        {step === "setup" && (
          <aside className="flex w-56 shrink-0 flex-col gap-3 border-r border-subtle p-4" data-setup-rail="true" aria-label="Setup">
            <div className="text-[10px] uppercase tracking-wider text-ink-dim">Setup</div>
            <ol className="flex flex-col gap-2">
              {SETUP_PAGES.map((name) => {
                const state = setupChipState(setupPage, name);
                const required = name === "model";
                return (
                  <li
                    key={name}
                    data-setup-step={name}
                    data-setup-state={state}
                    data-required={required ? "true" : "false"}
                    aria-current={state === "current" ? "step" : undefined}
                    className={`rounded-md border px-2 py-2 ${
                      state === "current" ? "border-strong bg-elevated text-ink-primary" : "border-subtle text-ink-dim"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span>{SETUP_LABEL[name]}</span>
                      <span className="text-[10px] uppercase tracking-wider">{required ? "Required" : "Optional"}</span>
                    </div>
                  </li>
                );
              })}
            </ol>
          </aside>
        )}
        <section className="flex min-w-0 flex-1 flex-col">
          <div className="flex flex-wrap items-center gap-2 border-b border-subtle px-4 py-3">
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
          </div>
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
            {step === "setup" && (
              <SetupPageView
                page={setupPage}
                draft={setupDraft}
                providers={providers}
                keyText={keyText}
                keyBlocked={keyBlocked}
                busy={busy}
                onDraft={setSetupDraft}
                onKeyText={setKeyText}
                onEnter={() => go()}
              />
            )}
            {step === "persona" && <p>The Klanker setup opens on this step.</p>}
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
              {((step === "questionnaire" && page !== "name") || (step === "setup" && setupPage !== "model")) && (
                <button type="button" className={quietBtn} data-skip="true" disabled={busy} onClick={() => skip()}>
                  Skip
                </button>
              )}
              {step && step !== "intro" && (
                <button
                  type="button"
                  className={solidBtn}
                  data-continue="true"
                  disabled={busy || setupLocked || nameLocked}
                  onClick={() => go()}
                >
                  Continue
                </button>
              )}
            </div>
          </footer>
        </section>
      </div>
    </Dialog>
  );
};

function SetupPageView({
  page,
  draft,
  providers,
  keyText,
  keyBlocked,
  busy,
  onDraft,
  onKeyText,
  onEnter,
}: {
  page: SetupPage;
  draft: SetupAnswers;
  providers: SetupProvider[];
  keyText: string;
  keyBlocked: boolean;
  busy: boolean;
  onDraft: (next: SetupAnswers) => void;
  onKeyText: (value: string) => void;
  onEnter: () => void;
}) {
  const enter = (event: React.KeyboardEvent) => {
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    onEnter();
  };
  const remote = draft.host_place === "remote";
  return (
    <div className="flex w-full max-w-md flex-col gap-4 text-left" data-setup-page={page}>
      {page === "model" && (
        <>
          <div>
            <p className="text-ink-primary">Choose a provider.</p>
            <p className="mt-1 text-[10px] text-ink-dim">The provider is required. You can leave the model name and the key empty.</p>
          </div>
          {providers.length > 0 && (
            <div className="flex flex-wrap gap-1" role="group" aria-label="Providers">
              {providers.map((item) => {
                const on = draft.provider === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-provider={item.id}
                    aria-pressed={on}
                    disabled={busy}
                    className={`inline-flex min-h-8 items-center rounded-md border px-2.5 py-1 text-[11px] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current ${
                      on
                        ? "border-strong bg-elevated text-ink-primary"
                        : "border-subtle bg-surface text-ink-secondary hover:border-strong hover:text-ink-primary"
                    }`}
                    onClick={() => onDraft({ ...draft, provider: item.id })}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          )}
          <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor="start-provider">
            Provider
            <input
              id="start-provider"
              data-provider-input="true"
              className={fieldCls}
              value={draft.provider}
              maxLength={80}
              autoComplete="off"
              aria-required="true"
              disabled={busy}
              onChange={(event) => onDraft({ ...draft, provider: event.target.value })}
              onKeyDown={enter}
            />
          </label>
          <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor="start-model">
            Model name
            <input
              id="start-model"
              data-model-input="true"
              className={fieldCls}
              value={draft.provider_model}
              maxLength={120}
              autoComplete="off"
              disabled={busy}
              onChange={(event) => onDraft({ ...draft, provider_model: event.target.value })}
              onKeyDown={enter}
            />
            <span className="normal-case tracking-normal text-ink-dim">You can leave this empty.</span>
          </label>
          <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor="start-provider-key">
            Key
            <input
              id="start-provider-key"
              data-key-input="true"
              className={fieldCls}
              type="password"
              value={keyText}
              maxLength={400}
              autoComplete="off"
              disabled={busy}
              onChange={(event) => onKeyText(event.target.value)}
              onKeyDown={enter}
            />
            <span className="normal-case tracking-normal text-ink-dim">You can add a key later.</span>
          </label>
          {keyBlocked && <p data-key-note="true">Clear the key. This provider has no key name.</p>}
        </>
      )}
      {page === "host" && (
        <>
          <div>
            <p className="text-ink-primary">Where should this app run?</p>
            <p className="mt-1 text-[10px] text-ink-dim">Local is this computer. Remote is another computer. You can skip this step.</p>
          </div>
          <div className="flex items-center gap-3" data-host-switch="true">
            <span className={remote ? "text-ink-dim" : "text-ink-primary"}>Local</span>
            <Switch
              checked={remote}
              disabled={busy}
              ariaLabel="Remote host"
              onCheckedChange={(on) => onDraft({ ...draft, host_place: on ? "remote" : "local" })}
            />
            <span className={remote ? "text-ink-primary" : "text-ink-dim"}>Remote</span>
          </div>
        </>
      )}
    </div>
  );
}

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
