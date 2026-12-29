import React, { useEffect, useRef, useState } from "react";
import { KlankerIntro } from "./KlankerIntro";
import { Dialog } from "./ui/Dialog";
import { useI18n } from "../i18n";
import {
  GOAL_PRESETS,
  QUESTION_LABEL,
  QUESTION_PAGES,
  START_STEPS,
  STEP_LABEL,
  chipState,
  emptyAnswers,
  emptySetup,
  nameReady,
  questionChipState,
  toggleChoice,
  type QuestionPage,
  type SetupAgent,
  type SetupAnswers,
  type SetupPage,
  type SetupProvider,
  type SetupRailGroup,
  type SetupTestResult,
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
  /** ACP agents detected on this host, for the agents review page. */
  agents?: SetupAgent[];
  /** Capability-driven setup rail groups from /v1/onboarding/setup-items. */
  setupGroups?: SetupRailGroup[];
  /** "Test connection" probe for a provider id. Absent: no test buttons. */
  onTest?: (provider: string) => Promise<SetupTestResult>;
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
  /** Open the real provider settings surface instead of duplicating setup here. */
  onOpenProviderSetup?: () => void;
  /** Leave provider setup for later and continue straight to persona design. */
  onSkipToPersona?: () => void;
}

/**
 * One centred card on a dark scrim. One step per page.
 * Back is hidden on the first step. Provider setup is a calm Settings handoff.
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
  onOpenProviderSetup,
  onSkipToPersona,
}) => {
  const { t } = useI18n();
  const page: QuestionPage = record?.page ?? "name";
  const setupPage: SetupPage = record?.setup_page ?? "model";
  const answersKey = JSON.stringify(record?.answers ?? null);
  const [draft, setDraft] = useState<StartAnswers>(() => record?.answers ?? emptyAnswers());
  const leave = useRef(false);
  const advanceRef = useRef(onAdvance);
  const submitRef = useRef(onSubmit);
  const setupSubmitRef = useRef(onSetup);
  advanceRef.current = onAdvance;
  submitRef.current = onSubmit;
  setupSubmitRef.current = onSetup;
  // Fields the user edited but has not submitted yet. Back/Continue page
  // moves and the record echo that follows a save must not clobber them.
  const dirtyRef = useRef(new Set<keyof StartAnswers>());
  const trackDraft = (next: StartAnswers) => {
    setDraft((cur) => {
      for (const key of Object.keys(next) as (keyof StartAnswers)[]) {
        if (next[key] !== cur[key]) dirtyRef.current.add(key);
      }
      return next;
    });
  };
  useEffect(() => {
    const saved = record?.answers ?? emptyAnswers();
    const dirty = dirtyRef.current;
    if (JSON.stringify(saved) === JSON.stringify(emptyAnswers())) {
      dirty.clear();
      setDraft(saved);
      return;
    }
    setDraft((cur) => {
      const merged = { ...saved };
      dirty.forEach((key) => {
        if (cur[key] === saved[key]) dirty.delete(key);
        else (merged as Record<string, unknown>)[key] = cur[key];
      });
      return merged;
    });
  }, [answersKey, record?.user]);

  const setupKey = JSON.stringify(record?.setup ?? null);
  // Local is the default host choice on first launch; a saved remote pick
  // still wins when the record carries one.
  const withDefaultPlace = (base: SetupAnswers): SetupAnswers => ({ ...base, host_place: base.host_place || "local" });
  const [setupDraft, setSetupDraft] = useState<SetupAnswers>(() => withDefaultPlace({ ...emptySetup(), ...(record?.setup ?? {}) }));
  useEffect(() => {
    setSetupDraft(withDefaultPlace({ ...emptySetup(), ...(record?.setup ?? {}) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setupKey]);

  const ambiguous = !!record?.ambiguous;
  const step = record && !record.done && !ambiguous ? record.step : null;
  const nameLocked = step === "questionnaire" && page === "name" && !nameReady(draft.name);

  const go = () => {
    if (leave.current || busy || nameLocked) return;
    leave.current = true;
    if (step === "questionnaire") {
      submitRef.current?.(page, draft, "answer");
    } else if (step === "setup") {
      setupSubmitRef.current?.(setupPage, setupDraft, "answer");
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
    } else if (step === "setup") {
      leave.current = true;
      setupSubmitRef.current?.(setupPage, { ...setupDraft, host_place: "" }, "skip");
    } else {
      return;
    }
    window.setTimeout(() => {
      leave.current = false;
    }, 0);
  };

  const connectProvider = () => {
    if (onOpenProviderSetup) onOpenProviderSetup();
    else go();
  };

  const skipToPersona = () => {
    if (onSkipToPersona) onSkipToPersona();
    else skip();
  };

  useEffect(() => {
    if (step !== "intro") return;
    const skipIntro = (event: KeyboardEvent) => {
      if (event.key === "Escape" && onClose) return;
      event.preventDefault();
      go();
    };
    window.addEventListener("keydown", skipIntro);
    return () => window.removeEventListener("keydown", skipIntro);
    // `go` closes over the latest step and lock. Re-bind when those change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, busy, nameLocked]);

  const title = error
    ? t("Start")
    : ambiguous
      ? t("Start")
      : step === "setup"
        ? t("Set up this host")
        : step
          ? t(STEP_LABEL[step])
          : t("Start");

  return (
    <Dialog open mobileFullScreen onClose={() => onClose?.()} title={title} maxWidth="max-w-3xl">
      <div
        className="flex min-h-[22rem] min-w-0 flex-1 overflow-hidden font-mono text-xs text-ink-primary"
        data-start-frame="true"
        data-start-step={step ?? (error ? "error" : ambiguous ? "ambiguous" : "done")}
        onClick={step === "intro" ? () => go() : undefined}
      >
        <section className="flex min-w-0 flex-1 flex-col">
          <div className="flex flex-wrap items-center gap-2 border-b border-subtle px-4 py-3">
            {step && (
              <ol className="flex flex-wrap gap-1" aria-label={t("Steps")}>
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
                      {t(STEP_LABEL[name])}
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
          <div className="flex flex-1 flex-col items-center justify-center gap-4 overflow-y-auto px-6 py-8 text-center">
            {error && <p data-start-error="true">{error}</p>}
            {ambiguous && <p data-start-ambiguous="true">{t("This host has more than one start record. Name the user.")}</p>}
            {step === "intro" && (
              <>
                <KlankerIntro size={280} onDone={() => go()} />
                <p>{t("Click or press a key to skip.")}</p>
              </>
            )}
            {step === "questionnaire" && (
              <QuestionPageView page={page} draft={draft} busy={busy} onDraft={trackDraft} onEnter={() => go()} />
            )}
            {step === "setup" && (
              <div className="flex w-full max-w-md flex-col items-center gap-4">
                <SetupHandoffCard providers={providers} />
                <HostChoiceCard setup={setupDraft} busy={busy} onSetup={setSetupDraft} />
              </div>
            )}
            {step === "persona" && <p>{t("The Klanker setup opens on this step.")}</p>}
          </div>
          <footer className="flex items-center justify-between gap-2 border-t border-subtle px-4 py-3">
            <div className="flex items-center gap-3">
              {step && step !== "intro" && !(step === "questionnaire" && page === "name") && (
                <button type="button" className={quietBtn} data-back="true" disabled={busy} onClick={() => onBack?.()}>
                  {t("Back")}
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              {error && onRetry && (
                <button type="button" className={solidBtn} data-retry="true" disabled={busy} onClick={() => onRetry()}>
                  {t("Try again")}
                </button>
              )}
              {(error || ambiguous) && onClose && (
                <button type="button" className={quietBtn} data-close-start="true" onClick={() => onClose()}>
                  {t("Close")}
                </button>
              )}
              {step === "questionnaire" && page !== "name" && (
                <button type="button" className={quietBtn} data-skip="true" disabled={busy} onClick={() => skip()}>
                  {t("Skip")}
                </button>
              )}
              {step === "setup" && (
                <button type="button" className={quietBtn} data-skip="true" disabled={busy} onClick={() => skipToPersona()}>
                  {t("Set up later")}
                </button>
              )}
              {step && step !== "intro" && (
                <button
                  type="button"
                  className={solidBtn}
                  data-continue="true"
                  disabled={busy || nameLocked}
                  onClick={() => (step === "setup" ? connectProvider() : go())}
                >
                  {step === "setup" ? t("Connect AI provider") : t("Continue")}
                </button>
              )}
            </div>
          </footer>
        </section>
      </div>
    </Dialog>
  );
};

function SetupHandoffCard({ providers }: { providers: SetupProvider[] }) {
  const { t } = useI18n();
  const configured = providers.some((provider) => provider.configured === true || provider.key_configured === true);
  return (
    <div className="flex w-full max-w-md flex-col items-center gap-4 rounded-lg border border-subtle bg-surface px-6 py-7 text-center shadow-sm" data-setup-card="true">
      <div className={`flex h-11 w-11 items-center justify-center rounded-full border text-base ${configured ? "border-success/50 text-success" : "border-subtle text-ink-dim"}`} aria-hidden="true">
        {configured ? "✓" : "AI"}
      </div>
      <div className="flex flex-col gap-2">
        <p className="text-sm text-ink-primary">{t("Connect your AI provider")}</p>
        {configured ? (
          <p className="text-[11px] leading-relaxed text-success" data-provider-configured="true">
            {t("AI provider already connected")}
          </p>
        ) : (
          <p className="text-[11px] leading-relaxed text-ink-dim">
            {t("Connect an AI provider (e.g. OpenRouter, OpenAI, Anthropic, or local Ollama) in Settings. When you close Settings, you can design your Klanker.")}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * The slim host choice for first launch: this device runs a local workspace
 * (default), or the user joins an existing remote hub with its URL and the
 * pair code that hub minted. Deep host configuration (channels, speech,
 * vector store, policies, workflows) lives in Settings, never here.
 */
function HostChoiceCard({
  setup,
  busy,
  onSetup,
}: {
  setup: SetupAnswers;
  busy: boolean;
  onSetup: (next: SetupAnswers) => void;
}) {
  const { t } = useI18n();
  const place = setup.host_place === "remote" ? "remote" : "local";
  const pick = (next: "local" | "remote") => onSetup({ ...setup, host_place: next });
  const choiceCls = (on: boolean) =>
    `flex flex-1 flex-col gap-1 rounded-md border px-3 py-2.5 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current disabled:opacity-50 ${
      on ? "border-strong bg-elevated text-ink-primary" : "border-subtle text-ink-secondary hover:border-strong hover:text-ink-primary"
    }`;
  return (
    <div
      className="flex w-full flex-col gap-3 rounded-lg border border-subtle bg-surface px-6 py-5 text-left shadow-sm"
      data-host-choice="true"
    >
      <p className="text-sm text-ink-primary">{t("Where does this workspace run?")}</p>
      <div className="flex flex-col gap-2 sm:flex-row" role="group" aria-label={t("Host location")}>
        <button type="button" data-host-place="local" aria-pressed={place === "local"} disabled={busy} className={choiceCls(place === "local")} onClick={() => pick("local")}>
          <span className="text-[11px]">{t("On this device")}</span>
          <span className="text-[10px] leading-relaxed text-ink-dim">{t("Local workspace, ready to use.")}</span>
        </button>
        <button type="button" data-host-place="remote" aria-pressed={place === "remote"} disabled={busy} className={choiceCls(place === "remote")} onClick={() => pick("remote")}>
          <span className="text-[11px]">{t("Join an existing hub")}</span>
          <span className="text-[10px] leading-relaxed text-ink-dim">{t("Connect to a remote hub with its URL and pair code.")}</span>
        </button>
      </div>
      {place === "remote" && (
        <div className="flex flex-col gap-2" data-remote-join-form="true">
          <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor="setup-host-url">
            {t("Hub URL")}
            <input
              id="setup-host-url"
              data-host-url-input="true"
              className={fieldCls}
              value={setup.host_url ?? ""}
              maxLength={500}
              inputMode="url"
              autoComplete="off"
              disabled={busy}
              onChange={(event) => onSetup({ ...setup, host_url: event.target.value })}
            />
          </label>
          <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor="setup-pair-code">
            {t("Pair code")}
            <input
              id="setup-pair-code"
              data-pair-code-input="true"
              className={fieldCls}
              value={setup.host_pair_code ?? ""}
              maxLength={120}
              autoComplete="off"
              disabled={busy}
              onChange={(event) => onSetup({ ...setup, host_pair_code: event.target.value })}
            />
          </label>
        </div>
      )}
      <p className="text-[10px] leading-relaxed text-ink-dim">
        {t("Advanced host configuration (channels, speech, vector store, policies, workflows) lives in Settings after setup.")}
      </p>
    </div>
  );
}

function splitGoal(value: string): { selected: string[]; freeText: string } {
  const parts = value.split(",").map((part) => part.trim()).filter(Boolean);
  const selected = parts.filter((part) => (GOAL_PRESETS as readonly string[]).includes(part));
  const freeText = parts.filter((part) => !(GOAL_PRESETS as readonly string[]).includes(part)).join(", ");
  return { selected, freeText };
}

function combineGoal(selected: readonly string[], freeText: string): string {
  return [...selected, freeText.trim()].filter(Boolean).join(", ");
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
  const { t } = useI18n();
  const enter = (event: React.KeyboardEvent) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    onEnter();
  };
  const goal = splitGoal(draft.goal);
  return (
    <div className="flex w-full max-w-md flex-col gap-4 text-left" data-question-page={page}>
      <ol className="flex flex-wrap gap-1" aria-label={t("Questions")}>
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
              {t(QUESTION_LABEL[name])}
            </li>
          );
        })}
      </ol>
      {page === "name" && (
        <>
          <div>
            <p className="text-ink-primary">{t("What is your name?")}</p>
            <p className="mt-1 text-[10px] text-ink-dim">{t("Type your name.")}</p>
          </div>
          <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor="start-name">
            {t("Name")}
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
      {page === "goal" && (
        <>
          <div>
            <p className="text-ink-primary">{t("What should your Klanker help with?")}</p>
            <p className="mt-1 text-[10px] text-ink-dim">{t("Choose one or more topics, or describe your goal in your own words. You can skip this page.")}</p>
          </div>
          <div className="flex flex-wrap gap-2" role="group" aria-label={t("Goals")}>
            {GOAL_PRESETS.map((preset) => {
              const on = goal.selected.includes(preset);
              return (
                <button
                  key={preset}
                  type="button"
                  data-choice={preset}
                  aria-pressed={on}
                  disabled={busy}
                  className={`inline-flex min-h-8 items-center rounded-full border px-3 py-1 text-[11px] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current ${
                    on
                      ? "border-strong bg-elevated text-ink-primary"
                      : "border-subtle text-ink-secondary hover:border-strong hover:text-ink-primary"
                  }`}
                  onClick={() => {
                    const next = toggleChoice(goal.selected, preset);
                    onDraft({ ...draft, goal: combineGoal(next, goal.freeText) });
                  }}
                >
                  {t(preset)}
                </button>
              );
            })}
          </div>
          <input
            id="start-goal"
            data-goal-input="true"
            data-free-text="true"
            className={fieldCls}
            value={goal.freeText}
            maxLength={500}
            placeholder={t("Or describe in your own words (optional)…")}
            aria-label={t("Or describe in your own words (optional)…")}
            disabled={busy}
            onChange={(event) => onDraft({ ...draft, goal: combineGoal(goal.selected, event.target.value) })}
            onKeyDown={enter}
          />
        </>
      )}
    </div>
  );
}
