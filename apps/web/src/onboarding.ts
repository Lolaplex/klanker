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

/** One question per page. Decision: Fabian, chat, 2026-11-30. */
export const QUESTION_PAGES = ["name", "vocation", "interests", "goal"] as const;

export type QuestionPage = (typeof QUESTION_PAGES)[number];

export const QUESTION_LABEL: Record<QuestionPage, string> = {
  name: "Name",
  vocation: "Work",
  interests: "Interests",
  goal: "Goal",
};

export const VOCATION_CHOICES = [
  { id: "build", label: "Build" },
  { id: "research", label: "Research" },
  { id: "write", label: "Write" },
  { id: "operate", label: "Operate" },
  { id: "learn", label: "Learn" },
  { id: "design", label: "Design" },
] as const;

export const INTEREST_CHOICES = [
  { id: "code", label: "Code" },
  { id: "writing", label: "Writing" },
  { id: "research", label: "Research" },
  { id: "operations", label: "Operations" },
  { id: "design", label: "Design" },
  { id: "data", label: "Data" },
] as const;

export interface StartAnswers {
  name: string;
  did: string;
  vocation: string[];
  vocation_text: string;
  interests: string[];
  interests_text: string;
  goal: string;
}

export interface StartRecord {
  done: boolean;
  step: StartStep;
  user: string;
  steps: StartStep[];
  page: QuestionPage;
  pages: QuestionPage[];
  answered: QuestionPage[];
  answers: StartAnswers;
  ambiguous: boolean;
}

export function emptyAnswers(): StartAnswers {
  return {
    name: "",
    did: "",
    vocation: [],
    vocation_text: "",
    interests: [],
    interests_text: "",
    goal: "",
  };
}

/** Continue stays off on the name page until the field has text. */
export function nameReady(name: string): boolean {
  return name.trim().length > 0;
}

export function questionChipState(current: QuestionPage, page: QuestionPage): "done" | "current" | "later" {
  const at = QUESTION_PAGES.indexOf(current);
  const index = QUESTION_PAGES.indexOf(page);
  if (index < at) return "done";
  if (index === at) return "current";
  return "later";
}

export function toggleChoice(selected: readonly string[], id: string): string[] {
  return selected.includes(id) ? selected.filter((item) => item !== id) : [...selected, id];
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
  const page = ambiguous ? "name" : parsePage(row.page);
  return {
    done: ambiguous ? false : row.done,
    step: ambiguous ? "intro" : step,
    user: ambiguous ? "" : typeof row.user === "string" ? row.user : "",
    steps: [...START_STEPS],
    page,
    pages: [...QUESTION_PAGES],
    answered: ambiguous ? [] : parseAnswered(row.answered),
    answers: ambiguous ? emptyAnswers() : parseAnswers(row.answers),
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
    page: "name",
    pages: [...QUESTION_PAGES],
    answered: [],
    answers: emptyAnswers(),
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

function isQuestionPage(value: string): value is QuestionPage {
  return (QUESTION_PAGES as readonly string[]).includes(value);
}

function parsePage(value: unknown): QuestionPage {
  if (value == null) return "name";
  if (typeof value !== "string" || !isQuestionPage(value)) {
    throw new Error("The start record is not valid.");
  }
  return value;
}

function parseAnswered(value: unknown): QuestionPage[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error("The start record is not valid.");
  const out: QuestionPage[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !isQuestionPage(item) || out.includes(item)) {
      throw new Error("The start record is not valid.");
    }
    out.push(item);
  }
  return out;
}

function parseAnswers(value: unknown): StartAnswers {
  if (value == null) return emptyAnswers();
  if (!value || typeof value !== "object") throw new Error("The start record is not valid.");
  const row = value as Record<string, unknown>;
  const text = (key: string) => {
    const item = row[key];
    if (typeof item !== "string") throw new Error("The start record is not valid.");
    return item;
  };
  return {
    name: text("name"),
    did: text("did"),
    vocation: textList(row.vocation),
    vocation_text: text("vocation_text"),
    interests: textList(row.interests),
    interests_text: text("interests_text"),
    goal: text("goal"),
  };
}

function textList(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error("The start record is not valid.");
  }
  return [...value];
}

function sameSteps(value: unknown): boolean {
  return Array.isArray(value) && value.length === START_STEPS.length && value.every((item, index) => item === START_STEPS[index]);
}
