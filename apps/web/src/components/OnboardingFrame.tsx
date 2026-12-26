import React, { useEffect, useRef, useState } from "react";
import { KlankerIntro } from "./KlankerIntro";
import { Dialog } from "./ui/Dialog";
import { Switch } from "./ui/Switch";
import {
  INTEREST_CHOICES,
  QUESTION_LABEL,
  QUESTION_PAGES,
  SETUP_RAIL,
  START_STEPS,
  STEP_LABEL,
  VOCATION_CHOICES,
  chipState,
  emptyAnswers,
  emptySetup,
  nameReady,
  probeRemoteHost,
  providerReady,
  questionChipState,
  railRowState,
  setupChipState,
  toggleChoice,
  STT_PROVIDER_CHOICES,
  TTS_PROVIDER_CHOICES,
  VECTORDB_PROVIDER_CHOICES,
  type CheckStatus,
  type HostPlace,
  type QuestionPage,
  type SetupAgent,
  type SetupAnswers,
  type SetupPage,
  type SetupProvider,
  type SetupRailGroup,
  type RemoteHostProbe,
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
  agents = [],
  setupGroups,
  onTest,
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
  /** Probe outcomes per setup page — feeds the rail dots. */
  const [checks, setChecks] = useState<Partial<Record<SetupPage, CheckStatus>>>({});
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
  const setupDirtyRef = useRef(new Set<keyof SetupAnswers>());
  const trackDraft = (next: StartAnswers) => {
    setDraft((cur) => {
      for (const key of Object.keys(next) as (keyof StartAnswers)[]) {
        if (next[key] !== cur[key]) dirtyRef.current.add(key);
      }
      return next;
    });
  };
  const trackSetupDraft = (next: SetupAnswers) => {
    setSetupDraft((cur) => {
      for (const key of Object.keys(next) as (keyof SetupAnswers)[]) {
        if (next[key] !== cur[key]) setupDirtyRef.current.add(key);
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
  useEffect(() => {
    const saved = record?.setup ?? emptySetup();
    const dirty = setupDirtyRef.current;
    if (JSON.stringify(saved) === JSON.stringify(emptySetup())) {
      dirty.clear();
      setSetupDraft(saved);
    } else {
      setSetupDraft((cur) => {
        const merged = { ...saved };
        dirty.forEach((key) => {
          if (cur[key] === saved[key]) dirty.delete(key);
          else (merged as Record<string, unknown>)[key] = cur[key];
        });
        return merged;
      });
    }
    setKeyText("");
    setChecks({});
  }, [setupKey, record?.setup_page, record?.user]);

  const ambiguous = !!record?.ambiguous;
  const step = record && !record.done && !ambiguous ? record.step : null;
  const nameLocked = step === "questionnaire" && page === "name" && !nameReady(draft.name);
  const keyEnv = providers.find((item) => item.id === setupDraft.provider.trim())?.key_env?.trim() ?? "";
  const keyBlocked = step === "setup" && setupPage === "model" && keyText.trim().length > 0 && !keyEnv;
  const setupLocked = step === "setup" && setupPage === "model" && (!providerReady(setupDraft.provider) || keyBlocked);
  const hostLocked = step === "setup" && setupPage === "host" && setupDraft.host_place === "remote" && !(setupDraft.host_url ?? "").trim();

  const go = () => {
    if (leave.current || busy) return;
    if (setupLocked || hostLocked) return;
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
  }, [step, busy, setupLocked, hostLocked]);

  const title = error
    ? "Start"
    : ambiguous
      ? "Start"
      : step === "setup"
        ? "Set up this host"
        : step
          ? STEP_LABEL[step]
          : "Start";

  return (
    <Dialog open mobileFullScreen onClose={() => onClose?.()} title={title} maxWidth="max-w-3xl">
      <div
        className="flex min-h-[22rem] min-w-0 flex-1 overflow-hidden font-mono text-xs text-ink-primary"
        data-start-frame="true"
        data-start-step={step ?? (error ? "error" : ambiguous ? "ambiguous" : "done")}
        onClick={step === "intro" ? () => go() : undefined}
      >
        {step === "setup" && (
          <aside className="hidden w-56 shrink-0 flex-col gap-4 overflow-y-auto border-r border-subtle p-4 sm:flex" data-setup-rail="true" aria-label="Setup">
            {(setupGroups && setupGroups.length > 0 ? setupGroups : SETUP_RAIL).map((group) => (
              <div key={group.title} className="flex flex-col gap-1.5" data-setup-group={group.title.toLowerCase()}>
                <div className="text-[10px] uppercase tracking-wider text-ink-dim">{group.title}</div>
                <ol className="flex flex-col gap-1">
                  {group.rows.map((row) => {
                    const state = row.page ? setupChipState(setupPage, row.page) : "none";
                    const dot = railRowState(row, setupPage, record?.setup_answered ?? [], checks);
                    return (
                      <li
                        key={row.id}
                        title={row.detail || undefined}
                        data-setup-step={row.page ?? row.id}
                        data-setup-state={state}
                        data-dot-state={dot}
                        data-required={row.required ? "true" : "false"}
                        aria-current={state === "current" ? "step" : undefined}
                        className={`flex items-center gap-2 rounded-md border px-2 py-2 ${
                          state === "current"
                            ? "border-strong bg-elevated text-ink-primary"
                            : row.page
                              ? "border-subtle text-ink-secondary"
                              : "border-transparent text-ink-dim"
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            dot === "pass"
                              ? "bg-success"
                              : dot === "fail"
                                ? "bg-danger"
                                : dot === "wait"
                                  ? "bg-ink-dim"
                                  : "border border-ink-dim"
                          }`}
                        />
                        <span className="min-w-0 flex-1 truncate">{row.label}</span>
                        {row.required && <span className="text-[10px] uppercase tracking-wider text-ink-dim">Required</span>}
                      </li>
                    );
                  })}
                </ol>
              </div>
            ))}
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
              <QuestionPageView page={page} draft={draft} busy={busy} onDraft={trackDraft} onEnter={() => go()} />
            )}
            {step === "setup" && (
              <SetupPageView
                page={setupPage}
                draft={setupDraft}
                providers={providers}
                agents={agents}
                keyText={keyText}
                keyBlocked={keyBlocked}
                busy={busy}
                onDraft={trackSetupDraft}
                onKeyText={setKeyText}
                onCheck={(name, status) => setChecks((cur) => ({ ...cur, [name]: status }))}
                onTest={onTest}
                onEnter={() => go()}
              />
            )}
            {step === "persona" && <p>The Klanker setup opens on this step.</p>}
          </div>
          <footer className="flex items-center justify-between gap-2 border-t border-subtle px-4 py-3">
            <div className="flex items-center gap-3">
              {step === "setup" && (
                <div className="flex items-center gap-3 text-[10px] text-ink-dim" data-check-legend="true">
                  <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-success" />Passed</span>
                  <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-danger" />Failed</span>
                  <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-ink-dim" />Not tested</span>
                  <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full border border-ink-dim" />Not set up</span>
                </div>
              )}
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
                  {step === "setup" ? "Finish later" : "Skip"}
                </button>
              )}
              {step && step !== "intro" && (
                <button
                  type="button"
                  className={solidBtn}
                  data-continue="true"
                  disabled={busy || setupLocked || hostLocked || nameLocked}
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

const PANEL_HEAD: Record<SetupPage, { title: string; blurb: string }> = {
  model: { title: "LLM", blurb: "Choose how this host uses a language model. Then test the connection." },
  host: {
    title: "Host",
    blurb: "Where should this app run? Local is this computer. Remote is another computer. You can skip this step.",
  },
  agents: { title: "Agents", blurb: "Provider credentials and ACP agents on this host. You can test each row." },
};

function SetupPageView({
  page,
  draft,
  providers,
  agents,
  keyText,
  keyBlocked,
  busy,
  onDraft,
  onKeyText,
  onCheck,
  onTest,
  onEnter,
}: {
  page: SetupPage;
  draft: SetupAnswers;
  providers: SetupProvider[];
  agents: SetupAgent[];
  keyText: string;
  keyBlocked: boolean;
  busy: boolean;
  onDraft: (next: SetupAnswers) => void;
  onKeyText: (value: string) => void;
  onCheck: (page: SetupPage, status: CheckStatus) => void;
  onTest?: (provider: string) => Promise<SetupTestResult>;
  onEnter: () => void;
}) {
  const [test, setTest] = useState<{ state: "idle" | "running"; } | { state: "pass" | "fail"; detail: string; models?: number }>({ state: "idle" });
  const [rowTests, setRowTests] = useState<Record<string, SetupTestResult | "running">>({});
  const [hostToken, setHostToken] = useState("");
  const [hostProbe, setHostProbe] = useState<"running" | RemoteHostProbe | null>(null);
  useEffect(() => {
    setTest({ state: "idle" });
    setRowTests({});
    setHostToken("");
    setHostProbe(null);
  }, [page]);
  const enter = (event: React.KeyboardEvent) => {
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    onEnter();
  };
  const remote = draft.host_place === "remote";
  const endpoint = providers.find((item) => item.id === draft.provider.trim())?.url?.trim() ?? "";
  const runTest = async (provider: string, row?: string) => {
    if (!onTest) return;
    const key = row ?? "__panel__";
    setRowTests((cur) => ({ ...cur, [key]: "running" }));
    if (!row) setTest({ state: "running" });
    try {
      const out = await onTest(provider);
      setRowTests((cur) => ({ ...cur, [key]: out }));
      if (!row) setTest({ state: out.ok ? "pass" : "fail", detail: out.detail, models: out.models });
      onCheck(page, out.ok ? "pass" : "fail");
    } catch (e) {
      const out = { ok: false, detail: e instanceof Error ? e.message : String(e) };
      setRowTests((cur) => ({ ...cur, [key]: out }));
      if (!row) setTest({ state: "fail", detail: out.detail });
      onCheck(page, "fail");
    }
  };
  const panelTest = rowTests["__panel__"];
  return (
    <div className="flex w-full max-w-md flex-col gap-4 text-left" data-setup-page={page}>
      <div>
        <p className="text-ink-primary">{PANEL_HEAD[page].title}</p>
        <p className="mt-1 text-[10px] text-ink-dim">{PANEL_HEAD[page].blurb}</p>
      </div>
      {page === "model" && (
        <>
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
            <span className="normal-case tracking-normal text-ink-dim" data-endpoint="true">
              {endpoint ? `Endpoint ${endpoint}` : "The provider is required."}
            </span>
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
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3" data-media-providers="true">
            <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor="start-stt-provider">
              STT
              <select id="start-stt-provider" data-stt-provider="true" className={fieldCls} value={draft.stt_provider ?? ""} disabled={busy} onChange={(event) => onDraft({ ...draft, stt_provider: event.target.value })}>
                <option value="">Host default</option>
                {STT_PROVIDER_CHOICES.map((choice) => <option key={choice} value={choice}>{choice}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor="start-tts-provider">
              TTS
              <select id="start-tts-provider" data-tts-provider="true" className={fieldCls} value={draft.tts_provider ?? ""} disabled={busy} onChange={(event) => onDraft({ ...draft, tts_provider: event.target.value })}>
                <option value="">Host default</option>
                {TTS_PROVIDER_CHOICES.map((choice) => <option key={choice} value={choice}>{choice}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor="start-vectordb-provider">
              Vector DB
              <select id="start-vectordb-provider" data-vectordb-provider="true" className={fieldCls} value={draft.vectordb_provider ?? ""} disabled={busy} onChange={(event) => onDraft({ ...draft, vectordb_provider: event.target.value })}>
                <option value="">Host default</option>
                {VECTORDB_PROVIDER_CHOICES.map((choice) => <option key={choice} value={choice}>{choice}</option>)}
              </select>
            </label>
          </div>
          {(draft.vectordb_provider === "local-http" || draft.vectordb_provider === "fastembed") && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" data-vectordb-config="true">
              {draft.vectordb_provider === "local-http" && (
                <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor="start-vectordb-url">
                  Embedding endpoint
                  <input id="start-vectordb-url" className={fieldCls} value={draft.vectordb_url ?? ""} maxLength={300} autoComplete="off" placeholder="http://127.0.0.1:11434/v1/embeddings" disabled={busy} onChange={(event) => onDraft({ ...draft, vectordb_url: event.target.value })} onKeyDown={enter} />
                </label>
              )}
              <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor="start-vectordb-model">
                Embedding model
                <input id="start-vectordb-model" className={fieldCls} value={draft.vectordb_model ?? ""} maxLength={120} autoComplete="off" disabled={busy} onChange={(event) => onDraft({ ...draft, vectordb_model: event.target.value })} onKeyDown={enter} />
              </label>
            </div>
          )}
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
          {onTest && (
            <button
              type="button"
              data-test-connection="true"
              className={quietBtn}
              disabled={busy || !providerReady(draft.provider) || test.state === "running" || panelTest === "running"}
              onClick={() => void runTest(draft.provider.trim())}
            >
              {test.state === "running" || panelTest === "running" ? "Testing…" : "Test connection"}
            </button>
          )}
          {(test.state === "pass" || test.state === "fail") && (
            <p
              data-test-result={test.state}
              className={`rounded-md border px-2.5 py-2 text-[11px] ${
                test.state === "pass" ? "border-success/60 text-success" : "border-danger/60 text-danger"
              }`}
            >
              {test.state === "pass"
                ? `The connection is good.${typeof test.models === "number" && test.models > 0 ? ` The host found ${test.models} models.` : ""}`
                : `The test failed. ${test.detail}`}
            </p>
          )}
        </>
      )}
      {page === "host" && (
        <>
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
          {remote && (
            <div className="flex flex-col gap-3" data-remote-host-form="true">
              <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor="start-host-url">
                Remote host URL
                <input id="start-host-url" className={fieldCls} value={draft.host_url ?? ""} maxLength={300} autoComplete="off" placeholder="https://host.example:8787" aria-required="true" disabled={busy} onChange={(event) => { setHostProbe(null); onCheck("host", "wait"); onDraft({ ...draft, host_url: event.target.value }); }} onKeyDown={enter} />
              </label>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor="start-host-token">
                  Test token
                  <input id="start-host-token" className={fieldCls} type="password" value={hostToken} maxLength={400} autoComplete="off" disabled={busy} onChange={(event) => setHostToken(event.target.value)} onKeyDown={enter} />
                  <span className="normal-case tracking-normal text-ink-dim">Used only for this test. Never saved here.</span>
                </label>
                <label className="flex flex-col gap-1 text-[10px] uppercase tracking-wider text-ink-dim" htmlFor="start-host-did">
                  Host DID
                  <input id="start-host-did" className={fieldCls} value={draft.host_did ?? ""} maxLength={160} autoComplete="off" placeholder="did:key:z…" disabled={busy} onChange={(event) => onDraft({ ...draft, host_did: event.target.value })} onKeyDown={enter} />
                </label>
              </div>
              <button
                type="button"
                data-test-remote-host="true"
                className={quietBtn}
                disabled={busy || !(draft.host_url ?? "").trim() || hostProbe === "running"}
                onClick={() => {
                  setHostProbe("running");
                  void probeRemoteHost(draft.host_url ?? "", hostToken)
                    .then((out) => {
                      setHostProbe(out);
                      onCheck("host", out.ok ? "pass" : "fail");
                    })
                    .catch((e) => {
                      setHostProbe({ ok: false, detail: e instanceof Error ? e.message : String(e) });
                      onCheck("host", "fail");
                    });
                }}
              >
                {hostProbe === "running" ? "Testing…" : "Test connection"}
              </button>
              {hostProbe && hostProbe !== "running" && (
                <p data-remote-test-result={hostProbe.ok ? "pass" : "fail"} className={`rounded-md border px-2.5 py-2 text-[11px] ${hostProbe.ok ? "border-success/60 text-success" : "border-danger/60 text-danger"}`}>
                  {hostProbe.ok
                    ? `The remote host is reachable. ${hostProbe.version ? `Version ${hostProbe.klanker_version || hostProbe.version}. ` : ""}${typeof hostProbe.latency_ms === "number" ? `Latency ${hostProbe.latency_ms}ms.` : ""}`
                    : `The remote test failed. ${hostProbe.detail}`}
                </p>
              )}
            </div>
          )}
        </>
      )}
      {page === "agents" && (
        <>
          <div>
            <div className="text-[10px] uppercase tracking-wider text-ink-dim">Provider credentials</div>
            <ol className="mt-1 flex flex-col gap-1" data-agent-credentials="true">
              {providers.map((item) => {
                const row = rowTests[item.id];
                const running = row === "running";
                const out = row && row !== "running" ? row : null;
                const keyed = item.key_configured === true;
                const needsKey = item.key_required !== false && !!item.key_env;
                const status = out
                  ? out.ok
                    ? `Pass · ${out.detail || "ok"}`
                    : `Fail · ${out.detail || "unreachable"}`
                  : keyed
                    ? "Key saved · Not tested"
                    : needsKey
                      ? "No key · Not set up"
                      : "No key needed · Not tested";
                return (
                  <li
                    key={item.id}
                    data-agent-provider={item.id}
                    className="flex items-center gap-2 rounded-md border border-subtle px-2.5 py-2"
                  >
                    <span
                      aria-hidden="true"
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        out ? (out.ok ? "bg-success" : "bg-danger") : keyed || !needsKey ? "bg-ink-dim" : "border border-ink-dim"
                      }`}
                    />
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    <span className="shrink-0 text-[10px] text-ink-dim" data-agent-provider-status="true">{status}</span>
                    {onTest && (
                      <button
                        type="button"
                        className={quietBtn}
                        data-agent-test={item.id}
                        disabled={busy || running}
                        onClick={() => void runTest(item.id, item.id)}
                      >
                        {running ? "Testing…" : "Test"}
                      </button>
                    )}
                  </li>
                );
              })}
              {providers.length === 0 && <li className="text-[10px] text-ink-dim">No provider is set.</li>}
            </ol>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-wider text-ink-dim">ACP agents</div>
            <ol className="mt-1 flex flex-col gap-1" data-acp-agents="true">
              {agents.map((agent) => (
                <li
                  key={agent.id}
                  data-acp-agent={agent.id}
                  className="flex items-center gap-2 rounded-md border border-subtle px-2.5 py-2"
                >
                  <span
                    aria-hidden="true"
                    className={`h-2 w-2 shrink-0 rounded-full ${
                      agent.installed ? (agent.authenticated === true ? "bg-success" : "bg-ink-dim") : "border border-ink-dim"
                    }`}
                  />
                  <span className="min-w-0 flex-1 truncate">{agent.label}</span>
                  <span className="shrink-0 text-[10px] text-ink-dim">
                    {agent.installed ? (agent.authenticated === true ? "Signed in" : "Installed") : "Not installed"}
                  </span>
                </li>
              ))}
              {agents.length === 0 && <li className="text-[10px] text-ink-dim">No ACP agent is set.</li>}
            </ol>
          </div>
          <p className="text-[10px] text-ink-dim">You can add keys and agents later in Settings.</p>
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
