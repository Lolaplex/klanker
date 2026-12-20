import { useMemo, useState } from "react";
import { ArrowLeft, ArrowRight, Check, Mic, MessageSquare, Rocket, Server, Volume2, Brain, Database } from "lucide-react";
import { Dialog } from "./ui/Dialog";
import { api } from "../services/api";
import { DEFAULT_MAIN_CLIENT } from "../mainClient";
import type { KlankerInstance } from "../types/klanker";

/* Main-Klanker-aligned (#385) First-Contact & Capability Setup Wizard (#88/#210).
   Strictly lazy-loaded: this module must never be statically imported from
   App.tsx — it renders inside lazy chunks only. */

export const WIZARD_STEPS = ["herder", "capabilities", "launch"] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];

export interface CapabilityStatus {
  id: string;
  label: string;
  detail: string;
  status: "ready" | "missing" | "unknown";
  hint: string;
}

export interface WizardState {
  step: WizardStep;
  herderName: string;
  personaGoal: string;
}

export const DEFAULT_HERDER_NAME = DEFAULT_MAIN_CLIENT.name;

/** Step 1 is ready when the Main Klanker has a non-empty name — the
    default is pre-filled so first contact never starts blank. */
export function herderStepReady(name: string): boolean {
  return name.trim().length > 0;
}

export function nextStep(step: WizardStep): WizardStep | null {
  const idx = WIZARD_STEPS.indexOf(step);
  return idx < WIZARD_STEPS.length - 1 ? WIZARD_STEPS[idx + 1] : null;
}

export function prevStep(step: WizardStep): WizardStep | null {
  const idx = WIZARD_STEPS.indexOf(step);
  return idx > 0 ? WIZARD_STEPS[idx - 1] : null;
}

/** The five capabilities of the #210 onboarding contract, in display order. */
export function defaultCapabilities(): CapabilityStatus[] {
  return [
    {
      id: "llm",
      label: "LLM provider",
      detail: "Chat intelligence — the brain behind every Continuum turn",
      status: "unknown",
      hint: "Configure a provider key (OpenRouter, OpenAI, …)",
    },
    {
      id: "stt",
      label: "Speech-to-text",
      detail: "agents-ears — local microphone input pipeline",
      status: "unknown",
      hint: "pip install agents-ears[stt]",
    },
    {
      id: "tts",
      label: "Text-to-speech",
      detail: "agents-voice — spoken replies and read-aloud",
      status: "unknown",
      hint: "pip install agents-voice",
    },
    {
      id: "memory-ingest",
      label: "Memory ingest",
      detail: "Auto-detect import sources (detect_import_sources)",
      status: "unknown",
      hint: "Scan for importable chat histories",
    },
    {
      id: "mcp",
      label: "MCP servers",
      detail: "Tool servers extending what your Main Klanker can do",
      status: "unknown",
      hint: "Register MCP servers in the host config",
    },
  ];
}

const CAPABILITY_ICONS: Record<string, typeof Brain> = {
  llm: Brain,
  stt: Mic,
  tts: Volume2,
  "memory-ingest": Database,
  mcp: Server,
};

export function capabilitySummary(items: CapabilityStatus[]): { ready: number; total: number } {
  return { ready: items.filter((c) => c.status === "ready").length, total: items.length };
}

const quietBtn =
  "inline-flex min-h-9 items-center gap-1.5 rounded-md border border-subtle bg-surface px-3 py-1.5 text-[11px] text-ink-secondary transition-colors hover:border-strong hover:bg-elevated hover:text-ink-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current disabled:opacity-50";
const solidBtn =
  "inline-flex min-h-9 items-center gap-1.5 rounded-md border border-accent bg-accent px-3 py-1.5 text-[11px] text-accent-ink transition-colors hover:bg-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current disabled:opacity-50";
const fieldCls =
  "w-full rounded-md border border-subtle bg-elevated px-2.5 py-1.5 text-[11px] text-ink-primary outline-none transition-colors hover:border-strong focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current";

const STATUS_COLOR: Record<CapabilityStatus["status"], string> = {
  ready: "text-green-500",
  missing: "text-red-400",
  unknown: "text-ink-muted",
};

export interface OnboardingWizardProps {
  /** Dialog visibility — controlled by the lazy host chunk. */
  open?: boolean;
  /** Live capability inventory; absent → the five contract defaults. */
  capabilities?: CapabilityStatus[];
  /** Initial Main-Klanker name (default "Klanker" — user-wide, renameable). */
  initialHerderName?: string;
  /** Connected relay instance. When present, launch persists the chosen name
   *  into the singular user-wide Main-Klanker profile. */
  instance?: KlankerInstance | null;
  onLaunch?: (state: WizardState) => void;
  onClose?: () => void;
}

export function OnboardingWizard({
  open = true,
  capabilities,
  initialHerderName = DEFAULT_HERDER_NAME,
  instance = null,
  onLaunch,
  onClose,
}: OnboardingWizardProps) {
  const [step, setStep] = useState<WizardStep>("herder");
  const [herderName, setHerderName] = useState(initialHerderName);
  const [personaGoal, setPersonaGoal] = useState("");
  const [launchBusy, setLaunchBusy] = useState(false);
  const [launchError, setLaunchError] = useState("");
  const items = useMemo(() => capabilities ?? defaultCapabilities(), [capabilities]);
  const summary = capabilitySummary(items);

  const state: WizardState = { step, herderName, personaGoal };
  const canAdvance = step !== "herder" || herderStepReady(herderName);

  const finishLaunch = async () => {
    const name = herderName.trim() || DEFAULT_HERDER_NAME;
    if (!instance) {
      onLaunch?.({ ...state, herderName: name });
      return;
    }
    setLaunchBusy(true);
    setLaunchError("");
    try {
      await api.patchMainClient(instance, { name });
      onLaunch?.({ ...state, herderName: name });
    } catch (err) {
      setLaunchError(err instanceof Error ? err.message : String(err));
    } finally {
      setLaunchBusy(false);
    }
  };

  const goNext = () => {
    const next = nextStep(step);
    if (next) setStep(next);
    else void finishLaunch();
  };
  const goPrev = () => {
    const prev = prevStep(step);
    if (prev) setStep(prev);
  };

  return (
    <Dialog open={open} onClose={onClose ?? (() => undefined)} title="Capability setup">
      <div className="flex flex-col gap-4 p-5" data-testid="onboarding-wizard" data-step={step}>
        <div className="flex items-center gap-2" data-testid="wizard-step-indicator">
          {WIZARD_STEPS.map((s, i) => (
            <div
              key={s}
              data-step-pip={s}
              className={`h-1.5 rounded-full transition-all ${
                s === step ? "w-8 bg-accent" : WIZARD_STEPS.indexOf(step) > i ? "w-4 bg-accent/50" : "w-4 bg-elevated"
              }`}
            />
          ))}
          <span className="ml-auto text-[10px] text-ink-muted">
            {WIZARD_STEPS.indexOf(step) + 1} / {WIZARD_STEPS.length}
          </span>
        </div>

        {step === "herder" && (
          <div className="flex flex-col gap-3" data-testid="wizard-step-herder">
            <div className="flex items-center gap-2">
              <MessageSquare className="h-4 w-4 text-ink-secondary" />
              <h2 className="text-sm font-medium text-ink-primary">Meet your Main Klanker</h2>
            </div>
            <p className="text-[11px] text-ink-secondary">
              One user-wide Main Klanker orchestrates everything. Name it — you can always rename it later.
            </p>
            <label className="flex flex-col gap-1">
              <span className="text-[10px] text-ink-muted uppercase tracking-wider">Main Klanker name</span>
              <input
                className={fieldCls}
                value={herderName}
                onChange={(e) => setHerderName(e.target.value)}
                placeholder={DEFAULT_HERDER_NAME}
                data-testid="wizard-herder-name"
                aria-label="Main Klanker name"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[10px] text-ink-muted uppercase tracking-wider">Persona goal (optional)</span>
              <textarea
                className={`${fieldCls} min-h-16 resize-y`}
                value={personaGoal}
                onChange={(e) => setPersonaGoal(e.target.value)}
                placeholder="What should your Main Klanker focus on first?"
                data-testid="wizard-persona-goal"
                aria-label="Persona goal"
              />
            </label>
          </div>
        )}

        {step === "capabilities" && (
          <div className="flex flex-col gap-3" data-testid="wizard-step-capabilities">
            <h2 className="text-sm font-medium text-ink-primary">Capabilities</h2>
            <p className="text-[11px] text-ink-secondary">
              What this host can already do — missing pieces can be added any time, nothing here is a hard blocker.
            </p>
            <div className="flex flex-col gap-1.5" data-testid="wizard-capability-list">
              {items.map((cap) => {
                const Icon = CAPABILITY_ICONS[cap.id] ?? Server;
                return (
                  <div
                    key={cap.id}
                    data-capability={cap.id}
                    data-status={cap.status}
                    className="flex items-center gap-2.5 rounded-md border border-subtle bg-surface px-2.5 py-2"
                  >
                    <Icon className="h-3.5 w-3.5 text-ink-muted" />
                    <div className="flex-1 min-w-0">
                      <div className="text-[11px] text-ink-primary">{cap.label}</div>
                      <div className="text-[10px] text-ink-muted truncate">{cap.status === "ready" ? cap.detail : cap.hint}</div>
                    </div>
                    <span className={`text-[10px] font-medium ${STATUS_COLOR[cap.status]}`} data-testid={`capability-status-${cap.id}`}>
                      {cap.status}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {step === "launch" && (
          <div className="flex flex-col gap-3" data-testid="wizard-step-launch">
            <div className="flex items-center gap-2">
              <Rocket className="h-4 w-4 text-ink-secondary" />
              <h2 className="text-sm font-medium text-ink-primary">Ready to launch</h2>
            </div>
            <div className="rounded-md border border-subtle bg-surface px-3 py-2.5 flex flex-col gap-1" data-testid="wizard-summary">
              <div className="text-[11px] text-ink-primary">
                Main Klanker: <strong data-testid="wizard-summary-name">{herderName.trim() || DEFAULT_HERDER_NAME}</strong>
              </div>
              {personaGoal.trim() && (
                <div className="text-[10px] text-ink-secondary" data-testid="wizard-summary-goal">{personaGoal.trim()}</div>
              )}
              <div className="text-[10px] text-ink-muted" data-testid="wizard-summary-capabilities">
                {summary.ready}/{summary.total} capabilities ready — the rest can be added later
              </div>
            </div>
            <p className="text-[11px] text-ink-secondary">
              Launch straight into your Continuum — one ongoing thread with your Main Klanker.
            </p>
            {launchError && (
              <p className="text-[11px] text-red-400" role="alert" data-testid="wizard-main-client-error">{launchError}</p>
            )}
          </div>
        )}

        <div className="flex items-center gap-2 pt-1">
          {prevStep(step) ? (
            <button type="button" className={quietBtn} onClick={goPrev} data-testid="wizard-back">
              <ArrowLeft className="h-3 w-3" /> Back
            </button>
          ) : (
            <span />
          )}
          <span className="flex-1" />
          <button
            type="button"
            className={solidBtn}
            onClick={goNext}
            disabled={!canAdvance || launchBusy}
            data-testid="wizard-next"
          >
            {step === "launch" ? (
              <>
                <Check className="h-3 w-3" /> {launchBusy ? "Saving…" : "Launch Continuum"}
              </>
            ) : (
              <>
                Next <ArrowRight className="h-3 w-3" />
              </>
            )}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
