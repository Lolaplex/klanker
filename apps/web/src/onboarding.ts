/**
 * First-launch frame. The host record decides the step.
 *
 * Order (Fabian, chat, 2026-11-30): desktop cold start paints the static
 * mark, then this frame. The intro is step 1 and plays only while that
 * record is on the intro step. A tray open starts neither the mark nor
 * the intro. Web has no native mark, so the intro is step 1 there too.
 * The flow runs once per user. A later launch resumes the last step.
 * Settings can restart it.
 *
 * The desktop shell owns the static mark. This module owns the frame.
 * A tray open does not remount the page, so the frame that is already
 * open stays open. `activationPlan` says what a new activation may start.
 */

export const START_STEPS = ["intro", "questionnaire", "setup", "persona"] as const;

export type StartStep = (typeof START_STEPS)[number];

export const STEP_LABEL: Record<StartStep, string> = {
  intro: "Start",
  questionnaire: "About you",
  setup: "Setup",
  persona: "Persona",
};

export interface StartRecord {
  done: boolean;
  step: StartStep;
  user: string;
  steps: StartStep[];
  ambiguous: boolean;
}

export type StartSurface = "desktop-cold" | "tray" | "web";

export interface ActivationPlan {
  /** Static mark. Desktop cold start only. */
  splash: boolean;
  /** SVG intro. Only the intro step of an open flow. */
  intro: boolean;
  /** Centred card. Off when the flow is done, and a tray open does not start it. */
  frame: boolean;
  step: StartStep | null;
}

export type CheckStatus = "pass" | "fail" | "wait";

export interface SetupCheck {
  id: string;
  label: string;
  detail: string;
  required: boolean;
  status: CheckStatus;
  /** The user chose Finish later. Optional rows only. */
  later: boolean;
}

/** Placeholder rows until the setup step has real checks. */
export const SHELL_SETUP_CHECKS: SetupCheck[] = [
  {
    id: "required-check",
    label: "Required check",
    detail: "No check is set.",
    required: true,
    status: "pass",
    later: false,
  },
  {
    id: "optional-item",
    label: "Optional item",
    detail: "You can finish this item later.",
    required: false,
    status: "wait",
    later: false,
  },
];

export function parseStartRecord(raw: unknown): StartRecord {
  if (!raw || typeof raw !== "object") {
    throw new Error("The start record is not valid.");
  }
  const row = raw as Record<string, unknown>;
  if (!sameSteps(row.steps)) {
    throw new Error("The start record is not valid.");
  }
  const ambiguous = row.ambiguous === true;
  const step = row.step;
  if (typeof step !== "string" || !isStep(step)) {
    throw new Error("The start record is not valid.");
  }
  if (typeof row.done !== "boolean") {
    throw new Error("The start record is not valid.");
  }
  return {
    done: ambiguous ? false : row.done,
    step: ambiguous ? "intro" : step,
    user: ambiguous ? "" : typeof row.user === "string" ? row.user : "",
    steps: [...START_STEPS],
    ambiguous,
  };
}

export function resumeStep(record: StartRecord): StartStep | null {
  if (record.ambiguous || record.done) return null;
  return record.step;
}

export function restartRecord(record: StartRecord): StartRecord {
  return {
    done: false,
    step: "intro",
    user: record.user,
    steps: [...START_STEPS],
    ambiguous: false,
  };
}

export function activationPlan(surface: StartSurface, record: StartRecord | null): ActivationPlan {
  if (surface === "tray") {
    return { splash: false, intro: false, frame: false, step: null };
  }
  const splash = surface === "desktop-cold";
  const step = record ? resumeStep(record) : null;
  if (!step) {
    return { splash, intro: false, frame: false, step: null };
  }
  return { splash, intro: step === "intro", frame: true, step };
}

export function chipState(current: StartStep, step: StartStep): "done" | "current" | "later" {
  const at = START_STEPS.indexOf(current);
  const index = START_STEPS.indexOf(step);
  if (index < at) return "done";
  if (index === at) return "current";
  return "later";
}

/** Continue stays off while any required row is not pass. */
export function continueLocked(items: readonly SetupCheck[]): boolean {
  return items.some((item) => item.required && item.status !== "pass");
}

export function finishLater(items: readonly SetupCheck[], id: string): SetupCheck[] {
  return items.map((item) => (item.id === id && !item.required ? { ...item, later: true } : item));
}

export function checkStatusLabel(status: CheckStatus): string {
  if (status === "pass") return "Pass";
  if (status === "fail") return "Fail";
  return "Wait";
}

function isStep(value: string): value is StartStep {
  return (START_STEPS as readonly string[]).includes(value);
}

function sameSteps(value: unknown): boolean {
  return Array.isArray(value) && value.length === START_STEPS.length && value.every((item, index) => item === START_STEPS[index]);
}
