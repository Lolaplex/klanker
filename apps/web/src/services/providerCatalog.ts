import type { ProviderRow } from "../types/klanker";
import { pickerEligible } from "../providerPicker";

export type ProviderPreset = {
  id: string;
  label: string;
  url: string;
  keyEnv?: string;
  keyRequired?: boolean;
  keyUrl?: string;
  local?: boolean;
  hint: string;
};

export type AcpAgentPreset = {
  id: string;
  label: string;
  command: string;
  hint: string;
};

export type AcpAgentInfo = AcpAgentPreset & {
  installed: boolean;
  path?: string;
  error?: string;
  detectionUnavailable?: boolean;
  authenticated?: boolean | null;
  authKind?: string;
  apiKeyEnv?: string;
  canInstall?: boolean;
  installBlockedReason?: string;
};

export const CURATED_PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "anthropic",
    label: "Anthropic",
    url: "https://api.anthropic.com/v1",
    keyEnv: "ANTHROPIC_API_KEY",
    keyRequired: true,
    keyUrl: "https://console.anthropic.com/settings/keys",
    hint: "Claude models through the OpenAI-compatible endpoint",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    url: "https://openrouter.ai/api/v1",
    keyEnv: "OPENROUTER_API_KEY",
    keyRequired: true,
    keyUrl: "https://openrouter.ai/keys",
    hint: "one key, many hosted models",
  },
  {
    id: "openai",
    label: "OpenAI",
    url: "https://api.openai.com/v1",
    keyEnv: "OPENAI_API_KEY",
    keyRequired: true,
    keyUrl: "https://platform.openai.com/api-keys",
    hint: "GPT and OpenAI-compatible responses",
  },
  {
    id: "gemini",
    label: "Google Gemini",
    url: "https://generativelanguage.googleapis.com/v1beta/openai",
    keyEnv: "GEMINI_API_KEY",
    keyRequired: true,
    keyUrl: "https://aistudio.google.com/app/apikey",
    hint: "Gemini through the OpenAI-compatible endpoint",
  },
  {
    id: "lmstudio",
    label: "LM Studio (Local)",
    url: "http://127.0.0.1:1234/v1",
    keyEnv: "LMSTUDIO_API_KEY",
    keyRequired: false,
    local: true,
    hint: "local OpenAI-compatible server",
  },
  {
    id: "ollama",
    label: "Ollama (Local)",
    url: "http://127.0.0.1:11434/v1",
    keyEnv: "OLLAMA_API_KEY",
    keyRequired: false,
    local: true,
    hint: "local Ollama OpenAI-compatible endpoint",
  },
];

export const ACP_AGENT_PRESETS: AcpAgentPreset[] = [
  { id: "devin", label: "Devin CLI", command: "devin acp", hint: "uses the host's Devin CLI login" },
  {
    id: "claude",
    label: "Claude Code",
    command: "claude-agent-acp",
    hint: "Claude Code through the ACP adapter",
  },
  {
    id: "codex",
    label: "Codex CLI",
    command: "codex-acp",
    hint: "Codex through the ACP adapter",
  },
];

const LS_HIDDEN_PROVIDERS = "klanker.hiddenProviders";

function uniqueNames(names: string[]): string[] {
  return [...new Set(names.map((n) => n.trim()).filter(Boolean))];
}

/** Locally mirrored hidden-provider set. The relay endpoint is the source of
 * truth on newer hosts; this mirror keeps hides instant and is the whole
 * fallback on relays that predate /v1/providers/hidden. */
export function readHiddenProviders(): string[] {
  try {
    const raw = localStorage.getItem(LS_HIDDEN_PROVIDERS);
    const list = raw ? (JSON.parse(raw) as unknown[]) : [];
    return Array.isArray(list) ? uniqueNames(list.filter((n): n is string => typeof n === "string")) : [];
  } catch {
    return [];
  }
}

export function writeHiddenProviders(names: string[]): void {
  try {
    localStorage.setItem(LS_HIDDEN_PROVIDERS, JSON.stringify(uniqueNames(names)));
  } catch {}
}

export function mergeHiddenProviders(serverHidden?: string[]): string[] {
  const merged = uniqueNames([...(serverHidden || []), ...readHiddenProviders()]);
  writeHiddenProviders(merged);
  return merged;
}

export function isAcpProviderRow(row: Pick<ProviderRow, "name" | "kind">): boolean {
  return (row.kind || "").toLowerCase() === "acp-agent" || row.name.toLowerCase().startsWith("acp.");
}

function isTestProviderRow(row: ProviderRow): boolean {
  const kind = (row.kind || "").toLowerCase();
  const name = row.name.toLowerCase();
  return (
    kind === "echo" ||
    kind === "scripted" ||
    kind === "scripted.tool" ||
    kind === "acp" ||
    name === "echo" ||
    name === "scripted.tool" ||
    name.startsWith("scripted.")
  );
}

function isEchoProviderRow(row: ProviderRow): boolean {
  return (row.kind || "").toLowerCase() === "echo" || row.name.toLowerCase() === "echo";
}

/** The packaged `openai.default` manifest has no URL, and the harness hard-requires
 * one (`LLM_BASE_URL required`): a key alone can never complete a turn. The shim
 * only works when the operator replaces it with a file manifest carrying a `url`
 * or sets `LLM_BASE_URL` — client-invisible on remote hosts, so the env-active
 * desktop path below is the one place the key-only shim stays visible. Everywhere
 * else a URL-less shim is not a configured provider, must not hide Echo, and must
 * not render as a picker row impersonating first-class OpenAI (both display as
 * "OpenAI") just because a stale vault `LLM_API_KEY` flips `key_configured`.
 * Any other non-fixture row is a real choice, even when a fixture omits
 * `url` / `source`. */
function isUnusableDefaultStub(row: ProviderRow): boolean {
  if (row.name.toLowerCase() !== "openai.default") return false;
  if ((row.url || "").trim()) return false;
  if (row.source === "file") return false;
  return true;
}

/** Echo row injected when the catalog has no usable provider and the host
 * did not advertise provider env. The relay accepts `provider=echo` with no
 * manifest URL. */
export const ECHO_PROVIDER: ProviderRow = {
  name: "echo",
  kind: "echo",
  label: "Echo",
  source: "builtin",
  key_configured: true,
};

let providerEnvActive = false;
const providerEnvListeners = new Set<(active: boolean) => void>();

/** Desktop serve status: true when provider env (LLM_BASE_URL, an API key,
 * or an explicit LOOP_PROVIDER other than echo/openai.default) is set on the
 * host. A configured file manifest is visible on the provider row itself. */
export function localProviderEnvActive(): boolean {
  return providerEnvActive;
}

export function setLocalProviderEnvActive(active: boolean): void {
  if (providerEnvActive === active) return;
  providerEnvActive = active;
  for (const fn of providerEnvListeners) fn(active);
}

export function subscribeProviderEnv(fn: (active: boolean) => void): () => void {
  providerEnvListeners.add(fn);
  return () => {
    providerEnvListeners.delete(fn);
  };
}

export type ProviderFilterOptions = {
  /** Host has provider env. The packaged stub stays visible so env wins
   * over the Echo fallback. */
  envActive?: boolean;
};

/** Registry visibility for settings. This deliberately does not apply picker
 * eligibility: an unconfigured first-class provider must remain configurable
 * in settings even though it is not selectable in chat yet. Echo is a picker
 * fallback, not a registry row, so it never appears here. */
export function filterProviderRegistry(rows: ProviderRow[], opts?: ProviderFilterOptions): ProviderRow[] {
  const hidden = new Set(readHiddenProviders());
  // A canonical `openai` row makes the URL-less `openai.default` env shim a
  // pure duplicate — both display as "OpenAI", so the registry would show
  // two rows for one provider. The shim stays only when it carries its own
  // url/source (not a stub) or when no canonical row exists (old relay) and
  // host env is active.
  const hasCanonicalOpenai = rows.some((row) => row.name.toLowerCase() === "openai");
  return rows
    .filter((row) => !hidden.has(row.name))
    .filter((row) => !isTestProviderRow(row))
    .filter((row) => {
      if (!isUnusableDefaultStub(row)) return true;
      if (hasCanonicalOpenai) return false;
      return !!opts?.envActive;
    });
}

/** Central picker visibility rule. Test fixtures are dev scaffolding, never
 * end-user choices: a stale showTestProviders flag must not leak echo/scripted
 * rows into the picker. `showTest` remains only as a legacy signature for
 * older callers and is intentionally ignored.
 *
 * Eligibility is applied before the Echo fallback: a first-class hosted
 * provider whose required key is explicitly missing is neither selectable nor
 * a reason to suppress Echo. Rows with absent key metadata (old relays) stay
 * visible. When nothing eligible is configured and no provider env is active,
 * Echo is the default.
 *
 * Once any real provider exists, ineligible rows still ride along in the
 * output: `pickerRows` is the one eligibility oracle and must see them,
 * otherwise a stored favorite on a keyless provider ghost-renders through the
 * unknown-provider favorite fallback. They never expand into picker rows. */
export function filterVisibleProviders(
  rows: ProviderRow[],
  _showTest = false,
  opts?: ProviderFilterOptions,
): ProviderRow[] {
  void _showTest;
  const hidden = new Set(readHiddenProviders());
  const visible = rows.filter((row) => !hidden.has(row.name));
  const selectable = visible.filter(pickerEligible);
  const realRows = selectable.filter((row) => !isTestProviderRow(row) && !isUnusableDefaultStub(row));
  if (realRows.length > 0) return visible.filter((row) => !isTestProviderRow(row) && !isUnusableDefaultStub(row));
  if (opts?.envActive) {
    const stubs = visible.filter((row) => !isTestProviderRow(row) && (pickerEligible(row) || isUnusableDefaultStub(row)));
    if (stubs.length > 0) return stubs;
    return [];
  }
  const echo = visible.filter(isEchoProviderRow);
  if (echo.length > 0) return echo;
  const scriptedOnly = visible.length > 0 && visible.every((row) => isTestProviderRow(row) && !isEchoProviderRow(row));
  if (scriptedOnly) return [];
  return [{ ...ECHO_PROVIDER }];
}

/** Provider name to send on a turn. An explicit chat or instance pick wins.
 * A single visible provider (Echo on an empty host, or the one configured
 * provider) is the active choice so the picker can name it. Several ready
 * providers leave the pick empty and the relay chooses. */
export function resolveTurnProvider(args: {
  providers: ProviderRow[];
  pick?: { provider?: string; model?: string };
  instanceProvider?: string;
}): { provider: string; model: string } {
  const picked = (args.pick?.provider || "").trim();
  const model = (args.pick?.model || "").trim();
  if (picked || model) return { provider: picked, model };
  const inst = (args.instanceProvider || "").trim();
  if (inst && inst !== "inherit") return { provider: inst, model: "" };
  if (args.providers.length === 1) {
    const only = args.providers[0];
    return { provider: only.name, model: (only.model || "").trim() };
  }
  return { provider: "", model: "" };
}

export function readShowTestProviders(): boolean {
  try {
    return localStorage.getItem("klanker.showTestProviders") === "1";
  } catch {
    return false;
  }
}

export function writeShowTestProviders(value: boolean): void {
  try {
    localStorage.setItem("klanker.showTestProviders", value ? "1" : "0");
  } catch {}
}

function scalar(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function truthy(v: unknown): boolean {
  return v === true || v === 1 || v === "1" || v === "true";
}

/** Normalize the optional relay agent endpoint. Its exact shape is still
 * evolving, so accept id/name/command/path aliases and unknown rows. */
export function normalizeAcpAgentRows(raw: unknown): Partial<AcpAgentInfo>[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const rec = item as Record<string, unknown>;
    const id = scalar(rec.id) || scalar(rec.agent) || scalar(rec.name).replace(/^acp\./, "");
    if (!id) return [];
    return [{
      id,
      label: scalar(rec.label) || scalar(rec.title) || id,
      command: scalar(rec.command) || scalar(rec.cmd),
      installed: truthy(rec.installed) || truthy(rec.available) || !!scalar(rec.path),
      path: scalar(rec.path) || scalar(rec.resolved_path) || scalar(rec.executable),
      error: scalar(rec.error),
      authenticated: rec.authenticated === true ? true : rec.authenticated === false ? false : null,
      authKind: scalar(rec.auth_kind),
      apiKeyEnv: scalar(rec.api_key_env),
      canInstall: rec.can_install === undefined ? undefined : truthy(rec.can_install),
      installBlockedReason: scalar(rec.install_blocked_reason),
    }];
  });
}

/** Zed-style coding-agent catalog. When the relay has no detection endpoint,
 * curated agents remain one-click installable but are marked as undetected. */
export function mergeAcpAgentCatalog(rows: unknown, endpointAvailable: boolean): AcpAgentInfo[] {
  const detected = new Map(normalizeAcpAgentRows(rows).map((row) => [row.id || "", row]));
  return ACP_AGENT_PRESETS.map((preset) => {
    const live = detected.get(preset.id) || {};
    return {
      ...preset,
      command: live.command || preset.command,
      installed: endpointAvailable ? !!live.installed : false,
      path: live.path,
      error: live.error,
      detectionUnavailable: !endpointAvailable,
      authenticated: live.authenticated ?? null,
      authKind: live.authKind,
      apiKeyEnv: live.apiKeyEnv,
      canInstall: live.canInstall,
      installBlockedReason: live.installBlockedReason,
    };
  });
}

export type CodingAgentEntry = AcpAgentInfo & {
  providerName: string;
  configured: boolean;
  row?: ProviderRow;
  custom?: boolean;
};

/** One unified coding-agent list: curated detection rows plus every configured
 * acp.* manifest, including custom agents. This is the anti-duplication oracle
 * for the settings surface — configured ACP rows must never also render in the
 * model-provider list. */
export function mergeCodingAgentCatalog(
  rows: unknown,
  endpointAvailable: boolean,
  providers: ProviderRow[],
): CodingAgentEntry[] {
  const detected = new Map(normalizeAcpAgentRows(rows).map((row) => [(row.id || "").toLowerCase(), row]));
  const acpRows = providers.filter(isAcpProviderRow);
  const byProvider = new Map(acpRows.map((row) => [row.name.toLowerCase(), row]));
  const byAgentId = new Map(acpRows.map((row) => [(row.name.replace(/^acp\./i, "") || row.name).toLowerCase(), row]));
  const out: CodingAgentEntry[] = [];
  const seen = new Set<string>();

  for (const agent of mergeAcpAgentCatalog(rows, endpointAvailable)) {
    const canonicalName = `acp.${agent.id}`;
    const row = byProvider.get(canonicalName.toLowerCase()) || byAgentId.get(agent.id.toLowerCase());
    const providerName = row?.name || canonicalName;
    seen.add(canonicalName.toLowerCase());
    if (row) seen.add(row.name.toLowerCase());
    out.push({
      ...agent,
      label: row?.label?.trim() || agent.label,
      command: row?.command?.trim() || agent.command,
      error: row?.error || agent.error,
      providerName,
      configured: !!row,
      row,
    });
  }

  for (const row of acpRows) {
    const key = row.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const id = row.name.replace(/^acp\./i, "") || row.name;
    const live = detected.get(id.toLowerCase()) || {};
    out.push({
      id,
      label: row.label?.trim() || live.label || id,
      command: row.command?.trim() || live.command || "",
      hint: "custom ACP agent",
      installed: endpointAvailable ? !!live.installed : false,
      path: live.path,
      error: row.error || live.error,
      detectionUnavailable: !endpointAvailable,
      providerName: row.name,
      configured: true,
      row,
      custom: true,
    });
  }
  return out;
}

export function isAcpConfigured(rows: ProviderRow[], agentId: string): boolean {
  const name = `acp.${agentId}`;
  return rows.some((row) => row.name === name && isAcpProviderRow(row));
}
