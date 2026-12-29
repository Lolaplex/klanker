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
  persona: "Klanker",
};

/** One question per page. Decision: Fabian, chat, 2026-11-30. */
export const QUESTION_PAGES = ["name", "goal"] as const;

export type QuestionPage = (typeof QUESTION_PAGES)[number];

export const GOAL_PRESETS = [
  "Writing & texts",
  "Research & answers",
  "Everyday & planning",
  "Files & documents",
  "Coding & tech",
  "Learning & explaining",
] as const;

/** Setup pages inside the setup step. Decisions: Fabian, chat,
 *  2026-12-08 (model, host); board klanker#195 mockups, 2026-12-10
 *  (agents — a review surface before the flow ends). */
export const SETUP_PAGES = ["model", "host", "agents"] as const;

export type SetupPage = (typeof SETUP_PAGES)[number];

export const SETUP_LABEL: Record<SetupPage, string> = {
  model: "LLM",
  host: "Host",
  agents: "Agents",
};

export type HostPlace = "" | "local" | "remote";

export const QUESTION_LABEL: Record<QuestionPage, string> = {
  name: "Name",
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
  /** Legacy two-page onboarding answers. New records use `goal`; older hosts
   *  may still send either the selected string list or a plain string. */
  vocation?: string[] | string;
  vocation_text?: string;
  interests?: string[] | string;
  interests_text?: string;
  goal: string;
}

/** Provider choice for the setup step. The key is never part of this record. */
export interface SetupAnswers {
  provider: string;
  provider_model: string;
  host_place: HostPlace;
  /** Remote klanker base URL. Optional for local hosts; never the token. */
  host_url?: string;
  /** Optional remote host DID, when the user knows it. */
  host_did?: string;
  /** Pair code the remote hub minted for this device. Never a raw token. */
  host_pair_code?: string;
  stt_provider?: string;
  tts_provider?: string;
}

export const STT_PROVIDER_CHOICES = ["groq", "openai", "local-whisper"] as const;
export const TTS_PROVIDER_CHOICES = ["groq", "openai", "azure", "local"] as const;

export interface RemoteHostProbe {
  ok: boolean;
  detail: string;
  status?: number;
  version?: string;
  klanker_version?: string;
  latency_ms?: number;
}

/** Probe a remote klanker's public /health route. The optional token is used
 *  for this request only; it is never copied into the onboarding record. */
export async function probeRemoteHost(rawUrl: string, token = "", fetchImpl: typeof fetch = fetch): Promise<RemoteHostProbe> {
  const clean = rawUrl.trim().replace(/\/+$/, "");
  if (!clean) return { ok: false, detail: "Type the remote host URL." };
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    return { ok: false, detail: "The remote host URL is not valid." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, detail: "Use an http:// or https:// URL." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, detail: "Do not embed credentials in the host URL." };
  }
  const started = Date.now();
  try {
    const headers: Record<string, string> = {};
    if (token.trim()) headers.Authorization = `Bearer ${token.trim()}`;
    const res = await fetchImpl(`${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname}/health`, { headers });
    const latency_ms = Date.now() - started;
    const body = await res.json().catch(() => null) as { version?: unknown; klanker_version?: unknown } | null;
    const version = typeof body?.version === "string" ? body.version : undefined;
    const klanker_version = typeof body?.klanker_version === "string" ? body.klanker_version : undefined;
    if (!res.ok) {
      return { ok: false, status: res.status, latency_ms, version, klanker_version, detail: `HTTP ${res.status}` };
    }
    return {
      ok: true,
      status: res.status,
      latency_ms,
      version,
      klanker_version,
      detail: version ? `reachable · klanker ${klanker_version || version}` : "reachable",
    };
  } catch (e) {
    return { ok: false, latency_ms: Date.now() - started, detail: e instanceof Error ? e.message : String(e) };
  }
}

export interface SetupProvider {
  id: string;
  label: string;
  key_env?: string;
  /** Host reports the provider is ready to use. */
  configured?: boolean;
  /** The provider refuses to run without a key. */
  key_required?: boolean;
  /** Resolved endpoint (for display only — editing lives in Settings). */
  url?: string;
}

/** Can this provider answer right now? One that needs no key is only there once
 *  it has shown models, an agent once someone is signed in. */
export function providerConnected(
  row: { name: string; kind?: string; key_required?: boolean; key_present?: boolean; key_configured?: boolean; models?: string[] },
  agents: { providerName?: string; installed: boolean; authenticated?: boolean | null }[] = [],
): boolean {
  if (row.kind === "echo" || row.kind === "scripted") return false;
  if (row.kind === "acp-agent" || row.name.startsWith("acp.")) {
    return row.key_present === true
      || agents.some((agent) => agent.providerName === row.name && agent.installed && agent.authenticated === true);
  }
  if (row.key_required === false) return (row.models?.length ?? 0) > 0;
  return row.key_present === true || row.key_configured === true;
}

/** One ACP agent row on the agents review page. */
export interface SetupAgent {
  id: string;
  label: string;
  installed: boolean;
  authenticated?: boolean | null;
  hint?: string;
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
  setup_page: SetupPage;
  setup_pages: SetupPage[];
  setup_answered: SetupPage[];
  setup: SetupAnswers;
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

export function emptySetup(): SetupAnswers {
  return { provider: "", provider_model: "", host_place: "", host_url: "", host_did: "", host_pair_code: "", stt_provider: "", tts_provider: "" };
}

/** Continue stays off on the model page until a provider id has text. */
export function providerReady(provider: string): boolean {
  return provider.trim().length > 0;
}

export function setupChipState(current: SetupPage, page: SetupPage): "done" | "current" | "later" {
  const at = SETUP_PAGES.indexOf(current);
  const index = SETUP_PAGES.indexOf(page);
  if (index < at) return "done";
  if (index === at) return "current";
  return "later";
}

/**
 * The setup rail groups (board klanker#195 mockups): services with
 * status dots, one agents row, and the channel rows this shell plans
 * to surface. Rows without a `page` are not set up yet — the follow-up
 * issues klanker#196–#202 give each a real panel. A row's dot reports
 * test status: pass / fail / wait (not tested) / unset (not set up).
 */
export interface SetupRailRow {
  id: string;
  label: string;
  /** The real page this row reports on; absent rows are placeholders. */
  page?: SetupPage;
  required?: boolean;
  /** Real host capability state from /v1/onboarding/setup-items. */
  configured?: boolean;
  detail?: string;
}

export interface SetupRailGroup {
  title: string;
  rows: SetupRailRow[];
}

export function parseSetupGroups(raw: unknown): SetupRailGroup[] | null {
  if (!raw || typeof raw !== "object") return null;
  const groups = (raw as { groups?: unknown }).groups;
  if (!Array.isArray(groups) || groups.length === 0) return null;
  const out: SetupRailGroup[] = [];
  for (const g of groups) {
    if (!g || typeof g !== "object") continue;
    const title = typeof (g as { title?: unknown }).title === "string" ? (g as { title: string }).title.trim() : "";
    const rawRows = (g as { rows?: unknown }).rows;
    if (!title || !Array.isArray(rawRows)) continue;
    const rows: SetupRailRow[] = [];
    for (const r of rawRows) {
      if (!r || typeof r !== "object") continue;
      const obj = r as Record<string, unknown>;
      const id = typeof obj.id === "string" ? obj.id.trim() : "";
      const label = typeof obj.label === "string" ? obj.label.trim() : "";
      if (!id || !label) continue;
      const page = typeof obj.page === "string" && (SETUP_PAGES as readonly string[]).includes(obj.page)
        ? (obj.page as SetupPage)
        : undefined;
      rows.push({
        id,
        label,
        ...(page ? { page } : {}),
        ...(obj.required === true ? { required: true } : {}),
        ...(typeof obj.configured === "boolean" ? { configured: obj.configured } : {}),
        ...(typeof obj.detail === "string" && obj.detail.trim() ? { detail: obj.detail.trim() } : {}),
      });
    }
    if (rows.length > 0) out.push({ title, rows });
  }
  return out.length > 0 ? out : null;
}

export const SETUP_RAIL: SetupRailGroup[] = [
  {
    title: "Services",
    rows: [
      { id: "llm", label: "LLM", page: "model", required: true },
      { id: "stt", label: "STT" },
      { id: "tts", label: "TTS" },
      { id: "mcp", label: "MCP / Skills" },
      { id: "host", label: "Host", page: "host" },
    ],
  },
  {
    title: "Agents",
    rows: [{ id: "agents", label: "Agents", page: "agents" }],
  },
  {
    title: "Channels",
    rows: [
      { id: "telegram", label: "Telegram" },
      { id: "agents-terminal", label: "agents-terminal" },
      { id: "policies", label: "Policies" },
      { id: "workflows", label: "Workflows & schedules" },
    ],
  },
];

/**
 * The dot on a rail row. `checks` carries probe outcomes keyed by page;
 * a real row with no probe result is "wait" (not tested) once the flow
 * has touched it and "unset" (not set up) while it is still ahead.
 * Placeholder rows are always "unset".
 */
export function railRowState(
  row: SetupRailRow,
  current: SetupPage,
  answered: readonly SetupPage[],
  checks: Partial<Record<SetupPage, CheckStatus>>,
): CheckStatus | "unset" {
  if (!row.page) return row.configured ? "wait" : "unset";
  const probe = checks[row.page];
  if (probe === "pass" || probe === "fail") return probe;
  if (row.page === current || answered.includes(row.page) || row.configured) return "wait";
  return "unset";
}

/**
 * What a setup submit may persist. The key stays off the onboarding record.
 * A model answer may also set the workspace model pick and, when the provider
 * has a key name, write that key through the existing secret route.
 */
export function setupSavePlan(
  page: SetupPage,
  action: "answer" | "skip",
  setup: SetupAnswers,
  secret?: { keyEnv: string; key: string },
): {
  page: SetupPage;
  answers: SetupAnswers;
  modelPick: { provider: string; model: string } | null;
  secret: { keyEnv: string; key: string } | null;
} {
  const key = secret?.key.trim() ?? "";
  const keyEnv = secret?.keyEnv.trim() ?? "";
  const answers: SetupAnswers = {
    provider: setup.provider,
    provider_model: setup.provider_model,
    host_place: action === "skip" ? "" : setup.host_place,
  };
  if (action !== "skip") {
    for (const key of ["host_url", "host_did", "host_pair_code", "stt_provider", "tts_provider"] as const) {
      const value = setup[key];
      if (typeof value === "string" && value) answers[key] = value;
    }
  }
  return {
    page,
    answers,
    modelPick:
      page === "model" && action === "answer"
        ? { provider: setup.provider.trim(), model: setup.provider_model.trim() }
        : null,
    secret: page === "model" && action === "answer" && key && keyEnv ? { keyEnv, key } : null,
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

/** Result of a per-panel "Test connection" probe. */
export interface SetupTestResult {
  ok: boolean;
  detail: string;
  models?: number;
}

export interface SetupCheck {
  id: string;
  label: string;
  detail: string;
  required: boolean;
  status: CheckStatus;
  /** The user chose Finish later. Optional rows only. */
  later: boolean;
}

/** The setup rail. Only the model row is required. */
export const SHELL_SETUP_CHECKS: SetupCheck[] = [
  {
    id: "model",
    label: "Model",
    detail: "Choose a provider.",
    required: true,
    status: "wait",
    later: false,
  },
  {
    id: "host",
    label: "Host",
    detail: "You can choose this later.",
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
    setup_page: ambiguous ? "model" : parseSetupPage(row.setup_page),
    setup_pages: [...SETUP_PAGES],
    setup_answered: ambiguous ? [] : parseSetupAnswered(row.setup_answered),
    setup: ambiguous ? emptySetup() : parseSetup(row.setup),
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
    setup_page: "model",
    setup_pages: [...SETUP_PAGES],
    setup_answered: [],
    setup: emptySetup(),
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

function isSetupPage(value: string): value is SetupPage {
  return (SETUP_PAGES as readonly string[]).includes(value);
}

function isHostPlace(value: string): value is HostPlace {
  return value === "" || value === "local" || value === "remote";
}

function normalizeLegacyQuestionPage(value: string): string {
  return value === "vocation" || value === "interests" ? "goal" : value;
}

function parsePage(value: unknown): QuestionPage {
  if (value == null) return "name";
  if (typeof value !== "string") {
    throw new Error("The start record is not valid.");
  }
  const normalized = normalizeLegacyQuestionPage(value);
  if (!isQuestionPage(normalized)) {
    throw new Error("The start record is not valid.");
  }
  return normalized;
}

function parseAnswered(value: unknown): QuestionPage[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error("The start record is not valid.");
  const out: QuestionPage[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error("The start record is not valid.");
    }
    const normalized = normalizeLegacyQuestionPage(item);
    if (!isQuestionPage(normalized)) {
      throw new Error("The start record is not valid.");
    }
    if (!out.includes(normalized)) out.push(normalized);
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
  const optionalText = (key: string) => {
    const item = row[key];
    if (item == null) return "";
    if (typeof item !== "string") throw new Error("The start record is not valid.");
    return item;
  };
  return {
    name: text("name"),
    did: text("did"),
    vocation: legacyTextOrList(row.vocation),
    vocation_text: optionalText("vocation_text"),
    interests: legacyTextOrList(row.interests),
    interests_text: optionalText("interests_text"),
    goal: text("goal"),
  };
}

function parseSetupPage(value: unknown): SetupPage {
  if (value == null) return "model";
  if (typeof value !== "string" || !isSetupPage(value)) {
    throw new Error("The start record is not valid.");
  }
  return value;
}

function parseSetupAnswered(value: unknown): SetupPage[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error("The start record is not valid.");
  const out: SetupPage[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !isSetupPage(item) || out.includes(item)) {
      throw new Error("The start record is not valid.");
    }
    out.push(item);
  }
  return out;
}

function parseSetup(value: unknown): SetupAnswers {
  if (value == null) return emptySetup();
  if (!value || typeof value !== "object") throw new Error("The start record is not valid.");
  const row = value as Record<string, unknown>;
  const text = (key: string) => {
    const item = row[key];
    if (item == null) return "";
    if (typeof item !== "string") throw new Error("The start record is not valid.");
    return item;
  };
  const place = text("host_place");
  if (!isHostPlace(place)) throw new Error("The start record is not valid.");
  return {
    provider: text("provider"),
    provider_model: text("provider_model"),
    host_place: place,
    host_url: text("host_url"),
    host_did: text("host_did"),
    host_pair_code: text("host_pair_code"),
    stt_provider: text("stt_provider"),
    tts_provider: text("tts_provider"),
  };
}

function legacyTextOrList(value: unknown): string[] | string | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") return value;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error("The start record is not valid.");
  }
  return [...value];
}

function sameSteps(value: unknown): boolean {
  return Array.isArray(value) && value.length === START_STEPS.length && value.every((item, index) => item === START_STEPS[index]);
}
