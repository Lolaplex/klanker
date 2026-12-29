import { useCallback, useEffect, useRef, useState } from "react";
import { Bot, Check, ChevronDown, Copy, Download, EyeOff, ExternalLink, LogIn, Pencil, Play, Plus, RefreshCw, RotateCcw, Trash2, X } from "lucide-react";
import { copyText } from "../lib/clipboard";
import type { KlankerInstance, ProviderRow } from "../types/klanker";
import { api, type AgentAuthSession } from "../services/api";
import { isDesktopRuntime, openExternalUrl } from "../services/desktopApi";
import { dialogs } from "../services/dialogs";
import { fetchSWR, invalidateSWR, mutateSWR, peekSWR, swrKey, useSWR } from "../hooks/useSWR";
import { providerCatalogKey, providerRowsKey } from "../services/sessionCache";
import {
  CURATED_PROVIDER_PRESETS,
  filterProviderRegistry,
  isAcpProviderRow,
  localProviderEnvActive,
  mergeCodingAgentCatalog,
  readHiddenProviders,
  type CodingAgentEntry,
  type ProviderPreset,
} from "../services/providerCatalog";
import { providerDisplayName } from "../providerDisplay";
import { AgentAppsSection } from "./AgentAppsSection";
import { inputClass } from "./ui/inputClass";
import { t as tr, useI18n } from "../i18n";

/** Compatibility export for the older settings tests. Settings show the
 * registry (including not-yet-keyed hosted providers); picker eligibility is
 * deliberately a separate filter in services/providerCatalog. */
export function visibleProviderRows(rows: ProviderRow[], showTest: boolean): ProviderRow[] {
  void showTest;
  return filterProviderRegistry(rows);
}

type ProbeInfo = { status: string; detail?: string; models?: string[]; modes?: string[] };
type ProviderListResult = { rows: ProviderRow[]; stale: boolean; hidden?: string[] };
type ProviderListEntry = { type: "provider"; row: ProviderRow } | { type: "preset"; preset: ProviderPreset };
type EditForm = {
  label: string;
  url: string;
  key_env: string;
  model: string;
  models: string;
  kind: "openai_compat" | "acp-agent";
  command: string;
};
type ConfigureForm = {
  label: string;
  url: string;
  key_env: string;
  key_required: boolean;
  model: string;
  auto_discover: boolean;
  models: string;
};

const emptyCustomProviderForm = {
  name: "",
  label: "",
  url: "",
  key_env: "",
  api_key: "",
  auto_discover: true,
  model: "",
  models: "",
};

const emptyCustomAcpForm = {
  name: "",
  label: "",
  command: "",
};

const emptyEditForm: EditForm = {
  label: "",
  url: "",
  key_env: "LLM_API_KEY",
  model: "",
  models: "",
  kind: "openai_compat",
  command: "",
};

const emptyConfigureForm: ConfigureForm = {
  label: "",
  url: "",
  key_env: "",
  key_required: false,
  model: "",
  auto_discover: false,
  models: "",
};

const FIRST_CLASS_ORDER = ["anthropic", "openrouter", "openai", "gemini", "lmstudio", "ollama"] as const;
const presetById = new Map(CURATED_PROVIDER_PRESETS.map((preset) => [preset.id, preset]));

function pillFor(status: string): { label: string; cls: string } {
  const s = status.toLowerCase();
  if (s === "ok" || s === "configured") return { label: tr(s === "configured" ? "CONFIGURED" : s), cls: "border-success/50 text-success" };
  if (s === "not-configured" || s === "missing-key" || s === "missing-url") {
    return { label: tr("NOT CONFIGURED"), cls: "border-strong text-ink-muted" };
  }
  if (s === "auth") return { label: tr(s), cls: "border-warn/50 text-warn" };
  if (s === "error") return { label: tr(s), cls: "border-danger/50 text-danger" };
  return { label: tr(status || "unknown"), cls: "border-strong text-ink-muted" };
}

function probeText(info: ProbeInfo): string {
  return `${tr(info.status)}${info.detail ? ` — ${info.detail}` : ""}${info.models?.length ? ` · ${tr("{count} model(s)", { count: info.models.length })}` : ""}`;
}

function parseModelsInput(raw: string): string[] {
  return [...new Set(raw.split(/[\n,]+/).map((m) => m.trim()).filter(Boolean))];
}

function modelCountLabel(count: number | undefined): string {
  if (!count) return "";
  return tr(count === 1 ? "{count} model" : "{count} models", { count });
}

function formatModelTimestamp(ts: number): string {
  const ms = ts > 1_000_000_000_000 ? ts : ts * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? String(ts) : date.toLocaleString();
}

function presetFor(row: ProviderRow): ProviderPreset | undefined {
  return presetById.get(row.name);
}

function keyEnvFor(row: ProviderRow): string {
  return (row.key_env || presetFor(row)?.keyEnv || "").trim();
}

function keyRequiredFor(row: ProviderRow): boolean {
  if (!keyEnvFor(row)) return false;
  if (typeof row.key_required === "boolean") return row.key_required;
  return presetFor(row)?.keyRequired ?? true;
}

function isFirstClassProvider(row: ProviderRow): boolean {
  return (FIRST_CLASS_ORDER as readonly string[]).includes(row.name);
}

/** Hosted built-ins configure by key alone — URL/model/discovery are fixed
 * curated preset values, so the inline configure surface is just the key. */
function isHostedBuiltin(row: ProviderRow): boolean {
  return row.name === "anthropic" || row.name === "openrouter" || row.name === "openai" || row.name === "gemini";
}

/** Local built-ins (lmstudio/ollama) configure a base URL plus an optional
 * key — never a full manifest editor. */
function isLocalBuiltin(row: ProviderRow): boolean {
  return row.name === "lmstudio" || row.name === "ollama";
}

function legacyUpgradeCandidate(row: ProviderRow): boolean {
  return isFirstClassProvider(row) && row.source === "file" && row.auto_discover === undefined;
}

function keyStatusFor(row: ProviderRow): string {
  if (isLocalBuiltin(row)) {
    const hasModels = (row.models?.length ?? 0) > 0;
    if (hasModels || row.source === "file" || row.key_present === true) return "configured";
    return "not-configured";
  }
  const keyEnv = keyEnvFor(row);
  if (!keyEnv) return "";
  if (!keyRequiredFor(row)) return row.key_configured === true || row.key_present === true ? "configured" : "not-configured";
  if (row.key_configured === true || row.key_present === true) return "configured";
  if (row.key_configured === false) return "not-configured";
  return "unknown";
}

/** Host-scoped provider setup. Model providers and external ACP coding agents
 * are separate capability classes: a configured acp.* row renders exactly once,
 * in the coding-agent section, never as a duplicate model-provider card. */
export function ProvidersPanel({
  instance,
  onChanged,
}: {
  instance: KlankerInstance;
  onChanged?: () => void;
}) {
  useI18n();
  const providersKey = providerRowsKey(instance.id);
  const catalogKey = providerCatalogKey(instance.id);
  const cachedProviders = peekSWR<ProviderListResult>(providersKey);
  const providersSwr = useSWR(providersKey, () => api.listProviders(instance), { ttlMs: 60_000, persist: "session", revalidateOnFocus: true });
  const agentsSwr = useSWR(catalogKey, () => api.listProviderAgents(instance), { ttlMs: 300_000, persist: "local" });
  const [rows, setRows] = useState<ProviderRow[]>(cachedProviders?.rows ?? []);
  const [stale, setStale] = useState(cachedProviders?.stale ?? false);
  const [hiddenProviders, setHiddenProviders] = useState<string[]>(() => cachedProviders?.hidden ?? readHiddenProviders());
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [probeBusy, setProbeBusy] = useState<string | null>(null);
  const [probeOut, setProbeOut] = useState<Record<string, ProbeInfo>>({});
  const [preset, setPreset] = useState<ProviderPreset | null>(null);
  const [presetKey, setPresetKey] = useState("");
  const [presetUrl, setPresetUrl] = useState("");
  const [presetModel, setPresetModel] = useState("");
  const [agentRows, setAgentRows] = useState<unknown[] | null>(null);
  const [agentBusy, setAgentBusy] = useState("");
  const [installStates, setInstallStates] = useState<Record<string, { status: string; error?: string }>>({});
  const [authOpen, setAuthOpen] = useState("");
  const [authStates, setAuthStates] = useState<Record<string, {
    starting?: boolean;
    submitting?: boolean;
    session?: AgentAuthSession;
    error?: string;
    keyBusy?: boolean;
    keyError?: string;
  }>>({});
  const [authCodeInput, setAuthCodeInput] = useState("");
  const [copiedAuthCode, setCopiedAuthCode] = useState("");
  const [authKeyInput, setAuthKeyInput] = useState("");
  const authTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const installTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const authOpenRef = useRef("");
  useEffect(() => {
    authOpenRef.current = authOpen;
  }, [authOpen]);

  useEffect(() => {
    const auth = authTimers.current;
    const install = installTimers.current;
    return () => {
      Object.values(auth).forEach(clearTimeout);
      Object.values(install).forEach(clearTimeout);
    };
  }, []);
  const [customProviderOpen, setCustomProviderOpen] = useState(false);
  const [customAcpOpen, setCustomAcpOpen] = useState(false);
  const [editing, setEditing] = useState("");
  const [configuringProvider, setConfiguringProvider] = useState("");
  const [customProviderForm, setCustomProviderForm] = useState(emptyCustomProviderForm);
  const [customAcpForm, setCustomAcpForm] = useState(emptyCustomAcpForm);
  const [editForm, setEditForm] = useState<EditForm>(emptyEditForm);
  const [configureForm, setConfigureForm] = useState<ConfigureForm>(emptyConfigureForm);
  const [configureKeyValue, setConfigureKeyValue] = useState("");

  useEffect(() => {
    if (!providersSwr.data) return;
    setRows(providersSwr.data.rows);
    setStale(providersSwr.data.stale);
    setHiddenProviders(providersSwr.data.hidden ?? readHiddenProviders());
  }, [providersSwr.data]);

  useEffect(() => {
    if (agentsSwr.hasData) setAgentRows(agentsSwr.data ?? null);
  }, [agentsSwr.data, agentsSwr.hasData]);

  const invalidateProviders = useCallback(() => {
    invalidateSWR(providersKey);
    invalidateSWR(catalogKey);
  }, [catalogKey, providersKey]);

  const load = useCallback(() => {
    void providersSwr.refresh().catch(() => {});
    void agentsSwr.refresh().catch(() => {});
  }, [agentsSwr, providersSwr]);

  const rememberProbe = (name: string, out: Awaited<ReturnType<typeof api.probeProvider>>) => {
    setProbeOut((prev) => ({
      ...prev,
      [name]: out === null
        ? { status: "unknown", detail: tr("probe unsupported on this relay") }
        : { status: out.status || "unknown", detail: out.detail, models: out.models, modes: out.modes },
    }));
  };

  const probe = async (name: string) => {
    setProbeBusy(name);
    try {
      rememberProbe(name, await fetchSWR(swrKey(instance.id, "_root", `providers:probe:${name}`), () => api.probeProvider(instance, name), { ttlMs: 15_000, persist: false, force: true }));
      invalidateProviders();
      load();
      onChanged?.();
    } finally {
      setProbeBusy(null);
    }
  };

  const drop = async (row: ProviderRow) => {
    const reset = row.shadows_builtin === true;
    const message = reset
      ? `Reset provider ${row.name}? The package default returns.`
      : `Delete provider ${row.name}?${isFirstClassProvider(row) ? " The package default returns." : ""}`;
    if (!(await dialogs.confirm(message, { danger: true }))) return;
    try {
      await mutateSWR<ProviderListResult>(
        providersKey,
        (current) => {
          const baseRows = current?.rows ?? rows;
          return { rows: baseRows.filter((p) => p.name !== row.name), stale: current?.stale ?? false, hidden: current?.hidden ?? readHiddenProviders() };
        },
        async () => {
          await api.deleteProvider(instance, row.name);
        },
        () => setNote(`delete failed — restored ${row.name}`)
      );
      invalidateProviders();
      load();
      onChanged?.();
    } catch (e) {
      setNote(`delete: ${e instanceof Error ? e.message : e}`);
    }
  };

  const disableAgent = async (row: ProviderRow) => {
    setAgentBusy(row.name);
    setNote(null);
    try {
      await api.deleteProvider(instance, row.name);
      setProbeOut((prev) => {
        const next = { ...prev };
        delete next[row.name];
        return next;
      });
      if (editing === row.name) cancelEdit();
      invalidateProviders();
      load();
      onChanged?.();
    } catch (e) {
      setNote(`disable: ${e instanceof Error ? e.message : e}`);
    } finally {
      setAgentBusy("");
    }
  };

  const edit = (row: ProviderRow) => {
    setNote(null);
    if (editing === row.name) {
      setEditing("");
      return;
    }
    setEditing(row.name);
    setEditForm({
      label: row.label || "",
      kind: row.kind === "acp-agent" ? "acp-agent" : "openai_compat",
      command: row.command || "",
      url: row.url || "",
      key_env: row.key_env || "LLM_API_KEY",
      model: row.model || "",
      models: (row.models || []).join("\n"),
    });
  };

  const cancelEdit = () => {
    setEditing("");
    setEditForm(emptyEditForm);
  };

  const configure = (row: ProviderRow) => {
    setNote(null);
    cancelEdit();
    if (configuringProvider === row.name) {
      closeConfigure();
      return;
    }
    setConfiguringProvider(row.name);
    setConfigureKeyValue("");
    setConfigureForm({
      label: row.label || "",
      url: row.url || presetFor(row)?.url || "",
      key_env: keyEnvFor(row),
      key_required: keyRequiredFor(row),
      model: row.model || "",
      auto_discover: row.auto_discover === true,
      models: (row.models || []).join("\n"),
    });
  };

  const closeConfigure = () => {
    setConfiguringProvider("");
    setConfigureForm(emptyConfigureForm);
    setConfigureKeyValue("");
  };

  const saveEdit = async (row: ProviderRow) => {
    setBusy(true);
    setNote(null);
    try {
      const label = editForm.label.trim();
      if (editForm.kind === "acp-agent") {
        await api.addProvider(instance, {
          name: row.name,
          kind: "acp-agent",
          label,
          command: editForm.command.trim(),
        });
      } else {
        const modelsRaw = editForm.models.trim();
        await api.addProvider(instance, {
          name: row.name,
          kind: "openai_compat",
          label,
          url: editForm.url.trim(),
          key_env: editForm.key_env.trim() || "LLM_API_KEY",
          model: editForm.model.trim(),
          ...(row.models !== undefined || modelsRaw ? { models: parseModelsInput(editForm.models) } : {}),
        });
      }
      cancelEdit();
      invalidateProviders();
      load();
      onChanged?.();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setNote(/^404|^501/.test(msg) ? "host relay predates the provider write API — update agents-relay on that host" : msg);
    } finally {
      setBusy(false);
    }
  };

  const saveConfigure = async (row: ProviderRow) => {
    setBusy(true);
    setNote(null);
    try {
      const keyEnv = configureForm.key_env.trim();
      const modelsRaw = configureForm.models.trim();
      await api.addProvider(instance, {
        name: row.name,
        kind: "openai_compat",
        label: configureForm.label.trim(),
        url: configureForm.url.trim(),
        key_env: keyEnv,
        key_required: keyEnv ? configureForm.key_required : false,
        ...(row.auto_discover !== undefined ? { auto_discover: configureForm.auto_discover } : {}),
        model: configureForm.model.trim(),
        ...(row.models !== undefined || modelsRaw ? { models: parseModelsInput(configureForm.models) } : {}),
      });
      const secret = configureKeyValue.trim();
      if (secret && keyEnv) await api.setProviderSecret(instance, keyEnv, secret);
      rememberProbe(row.name, await api.probeProvider(instance, row.name));
      closeConfigure();
      invalidateProviders();
      load();
      onChanged?.();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setNote(/^404|^501/.test(msg) ? "host relay predates the provider write API — update agents-relay on that host" : msg);
    } finally {
      setBusy(false);
    }
  };

  const submitCustomProvider = async () => {
    const name = customProviderForm.name.trim();
    if (!name) return;
    setBusy(true);
    setNote(null);
    try {
      const keyEnv = customProviderForm.key_env.trim();
      await api.addProvider(instance, {
        name,
        kind: "openai_compat",
        label: customProviderForm.label.trim(),
        url: customProviderForm.url.trim(),
        key_env: keyEnv,
        key_required: !!keyEnv,
        auto_discover: customProviderForm.auto_discover,
        model: customProviderForm.model.trim(),
        ...(!customProviderForm.auto_discover ? { models: parseModelsInput(customProviderForm.models) } : {}),
      });
      const secret = customProviderForm.api_key.trim();
      if (secret && keyEnv) await api.setProviderSecret(instance, keyEnv, secret);
      rememberProbe(name, await api.probeProvider(instance, name));
      setCustomProviderOpen(false);
      setCustomProviderForm(emptyCustomProviderForm);
      invalidateProviders();
      load();
      onChanged?.();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setNote(/^404|^501/.test(msg) ? "host relay predates the provider write API — update agents-relay on that host" : msg);
    } finally {
      setBusy(false);
    }
  };

  const submitCustomAcp = async () => {
    const rawName = customAcpForm.name.trim();
    if (!rawName) return;
    const name = rawName.startsWith("acp.") ? rawName : `acp.${rawName}`;
    setBusy(true);
    setNote(null);
    try {
      await api.addProvider(instance, {
        name,
        kind: "acp-agent",
        label: customAcpForm.label.trim(),
        command: customAcpForm.command.trim(),
      });
      rememberProbe(name, await api.probeProvider(instance, name));
      setCustomAcpOpen(false);
      setCustomAcpForm(emptyCustomAcpForm);
      invalidateProviders();
      load();
      onChanged?.();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setNote(/^404|^501/.test(msg) ? "host relay predates the provider write API — update agents-relay on that host" : msg);
    } finally {
      setBusy(false);
    }
  };

  const saveHostedKey = async (row: ProviderRow) => {
    const value = configureKeyValue.trim();
    const keyEnv = keyEnvFor(row);
    if (!value || !keyEnv) return;
    setBusy(true);
    setNote(null);
    try {
      await api.setProviderSecret(instance, keyEnv, value);
      setConfigureKeyValue("");
      closeConfigure();
      invalidateProviders();
      load();
      onChanged?.();
    } catch (e) {
      setNote(`key: ${e instanceof Error ? e.message : e}`);
    } finally {
      setBusy(false);
    }
  };

  const hideProvider = async (row: ProviderRow) => {
    setNote(null);
    try {
      await api.setProviderHidden(instance, row.name, true);
      setHiddenProviders(readHiddenProviders());
      invalidateProviders();
      load();
      onChanged?.();
    } catch (e) {
      setNote(`hide: ${e instanceof Error ? e.message : e}`);
    }
  };

  const restoreHidden = async () => {
    setBusy(true);
    setNote(null);
    try {
      await api.restoreHiddenProviders(instance);
      setHiddenProviders([]);
      invalidateProviders();
      load();
      onChanged?.();
    } catch (e) {
      setNote(`restore: ${e instanceof Error ? e.message : e}`);
    } finally {
      setBusy(false);
    }
  };

  const openPreset = (next: ProviderPreset) => {
    setPreset(next);
    setPresetKey("");
    setPresetUrl(next.url);
    setPresetModel("");
    setNote(null);
  };

  const enablePreset = async () => {
    if (!preset) return;
    setBusy(true);
    setNote(null);
    try {
      await api.addProvider(instance, {
        name: preset.id,
        kind: "openai_compat",
        label: preset.label,
        url: presetUrl.trim() || preset.url,
        key_env: preset.keyEnv || "",
        key_required: preset.keyRequired !== false,
        auto_discover: true,
        model: presetModel.trim() || undefined,
      });
      if (preset.keyEnv && presetKey.trim()) {
        await api.setProviderSecret(instance, preset.keyEnv, presetKey.trim());
      }
      rememberProbe(preset.id, await api.probeProvider(instance, preset.id));
      setPreset(null);
      setPresetKey("");
      invalidateProviders();
      load();
      onChanged?.();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const upgradeLegacyProvider = async (row: ProviderRow) => {
    const preset = presetFor(row);
    if (!preset) return;
    setBusy(true);
    setNote(null);
    try {
      await api.addProvider(instance, {
        name: row.name,
        kind: "openai_compat",
        label: row.label || preset.label,
        url: row.url || preset.url,
        key_env: preset.keyEnv || "",
        key_required: preset.keyRequired !== false,
        auto_discover: true,
        model: row.model || "",
        ...(row.models !== undefined ? { models: row.models } : {}),
      });
      rememberProbe(row.name, await api.probeProvider(instance, row.name));
      invalidateProviders();
      load();
      onChanged?.();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const enableAgent = async (id: string, command: string) => {
    const name = `acp.${id}`;
    setAgentBusy(id);
    setNote(null);
    try {
      await api.addProvider(instance, { name, kind: "acp-agent", command });
      rememberProbe(name, await api.probeProvider(instance, name));
      invalidateProviders();
      load();
      onChanged?.();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setAgentBusy("");
    }
  };

  const patchInstallState = (id: string, patch: { status: string; error?: string } | null) => {
    setInstallStates((prev) => {
      const next = { ...prev };
      if (patch === null) delete next[id];
      else next[id] = patch;
      return next;
    });
  };

  const pollInstall = (agentId: string) => {
    const tick = async () => {
      try {
        const { job } = await api.getProviderAgentInstall(instance, agentId);
        if (job.status === "running") {
          installTimers.current[agentId] = setTimeout(() => void tick(), 2000);
          return;
        }
        if (job.status === "done") {
          patchInstallState(agentId, null);
          invalidateProviders();
          load();
          onChanged?.();
          return;
        }
        patchInstallState(agentId, { status: "error", error: job.error || "install failed" });
      } catch (e) {
        patchInstallState(agentId, { status: "error", error: e instanceof Error ? e.message : String(e) });
      }
    };
    installTimers.current[agentId] = setTimeout(() => void tick(), 1500);
  };

  const installAgent = async (agent: CodingAgentEntry) => {
    setNote(null);
    patchInstallState(agent.id, { status: "running" });
    try {
      await api.installProviderAgent(instance, agent.id);
      pollInstall(agent.id);
    } catch (e) {
      patchInstallState(agent.id, { status: "error", error: e instanceof Error ? e.message : String(e) });
    }
  };

  const patchAuthState = (id: string, patch: Partial<{
    starting: boolean;
    submitting: boolean;
    session: AgentAuthSession;
    error: string;
    keyBusy: boolean;
    keyError: string;
  }> | null) => {
    setAuthStates((prev) => {
      const next = { ...prev };
      if (patch === null) delete next[id];
      else next[id] = { ...next[id], ...patch };
      return next;
    });
  };

  const clearAuthTimer = (id: string) => {
    if (authTimers.current[id]) {
      clearTimeout(authTimers.current[id]);
      delete authTimers.current[id];
    }
  };

  const finishAuthIfDone = (agentId: string, session: AgentAuthSession): boolean => {
    if (session.status !== "done") return false;
    clearAuthTimer(agentId);
    setAuthOpen("");
    patchAuthState(agentId, null);
    setAuthCodeInput("");
    setAuthKeyInput("");
    invalidateProviders();
    load();
    onChanged?.();
    return true;
  };

  const pollAuth = (agentId: string, sessionId: string) => {
    clearAuthTimer(agentId);
    const tick = async () => {
      if (authOpenRef.current !== agentId) return;
      try {
        const { session } = await api.getProviderAgentAuthStatus(instance, agentId, sessionId);
        patchAuthState(agentId, { session });
        if (finishAuthIfDone(agentId, session)) return;
        if (session.status === "error" || session.status === "cancelled") return;
        authTimers.current[agentId] = setTimeout(() => void tick(), 2000);
      } catch {
        // transient poll failure — keep waiting while the panel is open
        authTimers.current[agentId] = setTimeout(() => void tick(), 3000);
      }
    };
    authTimers.current[agentId] = setTimeout(() => void tick(), 2000);
  };

  const startBrowserAuth = async (agent: CodingAgentEntry) => {
    patchAuthState(agent.id, { starting: true, submitting: false, error: undefined });
    try {
      const { session } = await api.startProviderAgentAuth(instance, agent.id);
      patchAuthState(agent.id, { starting: false, session });
      if (finishAuthIfDone(agent.id, session)) return;
      pollAuth(agent.id, session.session_id);
    } catch (e) {
      patchAuthState(agent.id, { starting: false, error: e instanceof Error ? e.message : String(e) });
    }
  };

  const openAgentAuth = async (agent: CodingAgentEntry) => {
    setNote(null);
    if (authOpen === agent.id) {
      void closeAgentAuth(agent);
      return;
    }
    setAuthOpen(agent.id);
    setAuthCodeInput("");
    setAuthKeyInput("");
    if (agent.authKind === "api_key" || !agent.installed) return;
    // PAT path exists → browser sign-in is a choice, never an auto-launch
    // (a headless host reports "can't open browser" before the user can
    // paste the key they actually wanted to use).
    if ((agent.apiKeyEnv || "").trim()) return;
    void startBrowserAuth(agent);
  };

  const closeAgentAuth = async (agent: CodingAgentEntry) => {
    const state = authStates[agent.id];
    const session = state?.session;
    clearAuthTimer(agent.id);
    if (session && session.status !== "done" && session.status !== "error" && session.status !== "cancelled") {
      try {
        await api.cancelProviderAgentAuth(instance, agent.id, session.session_id);
      } catch {}
    }
    setAuthOpen((cur) => (cur === agent.id ? "" : cur));
    patchAuthState(agent.id, null);
    setAuthCodeInput("");
    setAuthKeyInput("");
  };

  const submitAgentAuthCode = async (agent: CodingAgentEntry) => {
    const state = authStates[agent.id];
    const session = state?.session;
    const code = authCodeInput.trim();
    if (!session || !code || state?.submitting) return;
    setNote(null);
    patchAuthState(agent.id, { submitting: true, error: undefined });
    try {
      const out = await api.submitProviderAgentAuthCode(instance, agent.id, session.session_id, code);
      patchAuthState(agent.id, { submitting: false, session: out.session });
      setAuthCodeInput("");
      if (finishAuthIfDone(agent.id, out.session)) return;
      if (out.session.status !== "error" && out.session.status !== "cancelled") {
        pollAuth(agent.id, session.session_id);
      }
    } catch (e) {
      patchAuthState(agent.id, { submitting: false, error: e instanceof Error ? e.message : String(e) });
    }
  };

  const saveAgentKey = async (agent: CodingAgentEntry) => {
    const keyEnv = (agent.apiKeyEnv || "").trim();
    const value = authKeyInput.trim();
    if (!keyEnv || !value) return;
    patchAuthState(agent.id, { keyBusy: true, keyError: undefined });
    try {
      await api.setProviderSecret(instance, keyEnv, value);
      clearAuthTimer(agent.id);
      setAuthOpen("");
      patchAuthState(agent.id, null);
      setAuthKeyInput("");
      invalidateProviders();
      load();
      onChanged?.();
    } catch (e) {
      patchAuthState(agent.id, { keyBusy: false, keyError: e instanceof Error ? e.message : String(e) });
    }
  };

  const visibleRows = filterProviderRegistry(rows, {
    envActive: instance.kind === "local" && localProviderEnvActive(),
  });
  const registryLlmRows = visibleRows.filter((row) => !isAcpProviderRow(row));
  const llmRowsByName = new Map(registryLlmRows.map((row) => [row.name, row]));
  // Zed-style settings: one stable provider list. New relays supply the
  // first-class registry rows themselves; missing rows are preset fallback
  // entries in the same list for old relays, never a separate add grid.
  const entryLabel = (entry: ProviderListEntry): string =>
    entry.type === "provider" ? providerDisplayName(entry.row) : entry.preset.label;
  const firstClassEntries: ProviderListEntry[] = FIRST_CLASS_ORDER.flatMap((id): ProviderListEntry[] => {
    const row = llmRowsByName.get(id);
    if (row) return [{ type: "provider", row }];
    const preset = presetById.get(id);
    if (preset && !hiddenProviders.includes(id)) return [{ type: "preset", preset }];
    return [];
  }).sort((a, b) => entryLabel(a).localeCompare(entryLabel(b)));
  const customProviderEntries: ProviderListEntry[] = registryLlmRows
    .filter((row) => !isFirstClassProvider(row))
    .map((row) => ({ type: "provider", row }));
  const providerListEntries: ProviderListEntry[] = [...firstClassEntries, ...customProviderEntries];
  const agents = mergeCodingAgentCatalog(agentRows, agentRows !== null, visibleRows);
  const hiddenCount = hiddenProviders.length;

  const renderInlineEditor = (row: ProviderRow, displayName: string) => (
    <div className="mt-3 space-y-2 rounded-lg border border-subtle bg-main p-2.5" data-testid="inline-provider-edit">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] uppercase tracking-wider text-ink-muted">{tr("edit")} {displayName}</span>
        <button type="button" onClick={cancelEdit} aria-label={tr("Close provider editor")} className="text-ink-muted hover:text-ink-primary"><X className="h-3.5 w-3.5" /></button>
      </div>
      <label className="block space-y-1">
        <span className="text-[10px] uppercase tracking-wider text-ink-dim">{tr("Display name")}</span>
        <input autoFocus value={editForm.label} onChange={(e) => setEditForm((f) => ({ ...f, label: e.target.value }))} placeholder={displayName} aria-label={tr("Display name")} spellCheck={false} className={inputClass} />
      </label>
      {editForm.kind === "acp-agent" ? (
        <label className="block space-y-1">
          <span className="text-[10px] uppercase tracking-wider text-ink-dim">{tr("Spawn command")}</span>
          <input value={editForm.command} onChange={(e) => setEditForm((f) => ({ ...f, command: e.target.value }))} placeholder={tr("spawn command, e.g. \"devin acp\"")} aria-label={tr("Spawn command")} spellCheck={false} className={inputClass} />
        </label>
      ) : (
        <>
          <label className="block space-y-1">
            <span className="text-[10px] uppercase tracking-wider text-ink-dim">{tr("Base URL")}</span>
            <input value={editForm.url} onChange={(e) => setEditForm((f) => ({ ...f, url: e.target.value }))} placeholder={tr("base url")} aria-label={tr("Base URL")} spellCheck={false} className={inputClass} />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="block space-y-1">
              <span className="text-[10px] uppercase tracking-wider text-ink-dim">{tr("Default model")}</span>
              <input value={editForm.model} onChange={(e) => setEditForm((f) => ({ ...f, model: e.target.value }))} placeholder={tr("default model")} aria-label={tr("Default model")} spellCheck={false} className={inputClass} />
            </label>
            <label className="block space-y-1">
              <span className="text-[10px] uppercase tracking-wider text-ink-dim">{tr("Key env var")}</span>
              <input value={editForm.key_env} onChange={(e) => setEditForm((f) => ({ ...f, key_env: e.target.value }))} placeholder={tr("key env var")} aria-label={tr("Key env var")} spellCheck={false} className={inputClass} />
            </label>
          </div>
          <label className="block space-y-1">
            <span className="text-[10px] uppercase tracking-wider text-ink-dim">{tr("Models")}</span>
            <textarea value={editForm.models} onChange={(e) => setEditForm((f) => ({ ...f, models: e.target.value }))} placeholder={tr("model ids, comma or newline separated")} aria-label={tr("Models list")} spellCheck={false} rows={3} className={`${inputClass} min-h-16 resize-y`} />
          </label>
        </>
      )}
      <div className="flex items-center justify-end gap-2 pt-1">
        <button type="button" onClick={cancelEdit} className="rounded-md px-3 py-1.5 text-[10px] text-ink-muted hover:text-ink-primary">{tr("Cancel")}</button>
        <button type="button" onClick={() => void saveEdit(row)} disabled={busy || (editForm.kind === "acp-agent" ? !editForm.command.trim() : !editForm.url.trim())} className="rounded-md bg-accent px-3 py-1.5 text-[10px] text-accent-ink disabled:bg-hover disabled:text-ink-dim">{busy ? tr("saving…") : tr("Save")}</button>
      </div>
    </div>
  );

  /** Inline lowkey configure — expands inside the row, never swaps views.
   *  Hosted built-ins are key-only (their endpoint metadata is the fixed
   *  curated preset); local built-ins take a base URL plus an optional key;
   *  custom providers edit the full manifest in place. */
  const renderInlineConfigure = (row: ProviderRow) => {
    const keyEnv = keyEnvFor(row);
    if (isHostedBuiltin(row)) {
      const keyUrl = presetFor(row)?.keyUrl || "";
      return (
        <div className="mt-2" data-testid={`inline-key-entry-${row.name}`}>
          <div className="flex items-center gap-1">
            <input
              type="password"
              autoFocus
              value={configureKeyValue}
              onChange={(e) => setConfigureKeyValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void saveHostedKey(row);
                if (e.key === "Escape") closeConfigure();
              }}
              placeholder={tr("{keyEnv} value", { keyEnv })}
              aria-label={tr("API key for {name}", { name: row.name })}
              spellCheck={false}
              className={inputClass}
            />
            <button type="button" onClick={() => void saveHostedKey(row)} disabled={busy || !configureKeyValue.trim()} className="shrink-0 rounded-md bg-accent px-3 py-2 text-[10px] text-accent-ink disabled:opacity-40">{tr("Save")}</button>
          </div>
          <div className="mt-1 text-[9px] text-ink-dim">
            {tr("stored in host vault, env fallback")} {keyEnv}
            {keyUrl ? (
              <>
                {" · "}
                <a
                  href={keyUrl}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => {
                    if (isDesktopRuntime()) {
                      e.preventDefault();
                      void openExternalUrl(keyUrl);
                    }
                  }}
                  className="inline-flex items-center gap-0.5 underline decoration-subtle underline-offset-2 hover:text-ink-primary"
                >
                  {tr("get a key")}<ExternalLink className="h-2.5 w-2.5" />
                </a>
              </>
            ) : null}
          </div>
        </div>
      );
    }
    if (isLocalBuiltin(row)) {
      return (
        <div className="mt-2 space-y-2" data-testid={`inline-configure-local-${row.name}`}>
          <div className="flex items-center gap-1">
            <input
              autoFocus
              value={configureForm.url}
              onChange={(e) => setConfigureForm((f) => ({ ...f, url: e.target.value }))}
              placeholder={tr("base URL ending in /v1")}
              aria-label={tr("Configure base URL")}
              spellCheck={false}
              className={inputClass}
            />
            {keyEnv ? (
              <input
                type="password"
                value={configureKeyValue}
                onChange={(e) => setConfigureKeyValue(e.target.value)}
                placeholder={tr("{keyEnv} (optional)", { keyEnv })}
                aria-label={tr("API key for {name}", { name: row.name })}
                spellCheck={false}
                className={inputClass}
              />
            ) : null}
          </div>
          {keyEnv ? <div className="text-[9px] text-ink-dim">{tr("optional key, stored in host vault")}</div> : null}
          <div className="flex items-center justify-end gap-2">
            <button type="button" onClick={closeConfigure} className="rounded-md px-3 py-1.5 text-[10px] text-ink-muted hover:text-ink-primary">{tr("Cancel")}</button>
            <button type="button" onClick={() => void saveConfigure(row)} disabled={busy || !configureForm.url.trim()} className="rounded-md bg-accent px-3 py-1.5 text-[10px] text-accent-ink disabled:bg-hover disabled:text-ink-dim">{busy ? tr("saving…") : tr("Save")}</button>
          </div>
        </div>
      );
    }
    return (
      <div className="mt-2 space-y-2" data-testid={`inline-configure-custom-${row.name}`}>
        <div className="grid gap-2 sm:grid-cols-2">
          <input autoFocus value={configureForm.label} onChange={(e) => setConfigureForm((f) => ({ ...f, label: e.target.value }))} placeholder={providerDisplayName(row)} aria-label={tr("Configure display name")} spellCheck={false} className={inputClass} />
          <input value={configureForm.url} onChange={(e) => setConfigureForm((f) => ({ ...f, url: e.target.value }))} placeholder={tr("base URL ending in /v1")} aria-label={tr("Configure base URL")} spellCheck={false} className={inputClass} />
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          <input value={configureForm.model} onChange={(e) => setConfigureForm((f) => ({ ...f, model: e.target.value }))} placeholder={tr("default model (optional)")} aria-label={tr("Configure default model")} spellCheck={false} className={inputClass} />
          <input value={configureForm.key_env} onChange={(e) => setConfigureForm((f) => ({ ...f, key_env: e.target.value }))} placeholder={tr("key env var (optional)")} aria-label={tr("Configure key env var")} spellCheck={false} className={inputClass} />
        </div>
        <input type="password" value={configureKeyValue} onChange={(e) => setConfigureKeyValue(e.target.value)} placeholder={configureForm.key_env.trim() ? tr("{keyEnv} value (optional)", { keyEnv: configureForm.key_env.trim() }) : tr("set a key env var first")} aria-label={tr("Configure API key")} spellCheck={false} disabled={!configureForm.key_env.trim()} className={`${inputClass} disabled:opacity-50`} />
        {configureForm.key_env.trim() ? <div className="text-[9px] text-ink-dim">{tr("stored in host vault, env fallback")} {configureForm.key_env.trim()}</div> : null}
        <label className="flex items-center gap-2 text-[11px] text-ink-secondary">
          <input type="checkbox" checked={configureForm.auto_discover} onChange={(e) => setConfigureForm((f) => ({ ...f, auto_discover: e.target.checked }))} aria-label={tr("Auto-discover models")} className="h-3.5 w-3.5 accent-[rgb(var(--accent-rgb))]" />
          {tr("Auto-discover models")}
        </label>
        {!configureForm.auto_discover ? (
          <textarea value={configureForm.models} onChange={(e) => setConfigureForm((f) => ({ ...f, models: e.target.value }))} placeholder={tr("model ids, comma or newline separated")} aria-label={tr("Configure manual models")} spellCheck={false} rows={3} className={`${inputClass} min-h-16 resize-y`} />
        ) : null}
        {row.models_error ? <div className="rounded-md border border-danger/50 px-2 py-1.5 text-[10px] text-danger">{tr("Model discovery error:")} {row.models_error}</div> : null}
        {row.models_ts ? <div className="text-[9px] text-ink-dim">{tr("Model cache:")} {formatModelTimestamp(row.models_ts)}</div> : null}
        <div className="flex items-center justify-end gap-2">
          <button type="button" onClick={closeConfigure} className="rounded-md px-3 py-1.5 text-[10px] text-ink-muted hover:text-ink-primary">{tr("Cancel")}</button>
          <button type="button" onClick={() => void saveConfigure(row)} disabled={busy || !configureForm.url.trim()} className="rounded-md bg-accent px-3 py-1.5 text-[10px] text-accent-ink disabled:bg-hover disabled:text-ink-dim">{busy ? tr("saving…") : tr("Save")}</button>
        </div>
      </div>
    );
  };

  const renderModelProvider = (row: ProviderRow) => {
    const probed = probeOut[row.name];
    const rowStatus = keyStatusFor(row);
    const status = probed?.status || (row.error ? "error" : rowStatus);
    const pill = status ? pillFor(status) : null;
    const displayName = providerDisplayName(row);
    const reset = row.shadows_builtin === true;
    const fileOverlay = row.source === "file" && isFirstClassProvider(row);
    const expanded = configuringProvider === row.name;
    const firstClass = isFirstClassProvider(row);
    const showDiscoveryError =
      !!row.models_error &&
      !expanded &&
      rowStatus !== "not-configured" &&
      (row.models?.length ?? 0) === 0;
    return (
      <article key={row.name} className="p-3" data-provider={row.name}>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-[12px] font-medium text-ink-primary">{displayName}</span>
              {row.kind && row.kind !== "openai_compat" ? <span className="whitespace-nowrap shrink-0 rounded-md border border-strong px-1.5 py-0.5 text-[9px] uppercase text-ink-muted">{row.kind}</span> : null}
              {pill ? <span className={`whitespace-nowrap shrink-0 rounded-md border px-1.5 py-0.5 text-[9px] uppercase ${pill.cls}`}>{pill.label}</span> : null}
              {row.models?.length ? <span className="text-[10px] text-ink-dim">{modelCountLabel(row.models.length)}</span> : null}
            </div>
            {!firstClass && displayName.toLowerCase() !== row.name.toLowerCase() ? <div className="mt-0.5 truncate text-[10px] font-mono text-ink-dim">{row.name}</div> : null}
            {!firstClass && (row.url || row.model) ? <div className="mt-1 truncate text-[10px] text-ink-dim" title={row.url || row.model || ""}>{row.url || row.model}</div> : null}
            {probed ? <div className="mt-1 text-[10px] text-ink-secondary">{probeText(probed)}</div> : row.error ? <div className="mt-1 text-[10px] text-danger">{row.error}</div> : null}
            {showDiscoveryError ? <div className="mt-1 text-[10px] text-danger">{tr("Model discovery error:")} {row.models_error}</div> : null}
            {fileOverlay ? <div className="mt-1 text-[9px] text-ink-dim">{tr(reset ? "Reset deletes only the file overlay; the package default returns." : "File overlay — deleting it restores the package default.")}</div> : null}
          </div>
          <div className="grid w-full shrink-0 grid-cols-3 gap-2 sm:flex sm:w-auto sm:flex-wrap sm:items-center sm:justify-end sm:gap-1.5">
            <button type="button" onClick={() => void probe(row.name)} disabled={probeBusy === row.name} className="inline-flex min-h-[40px] items-center justify-center gap-1 rounded-md border border-strong px-2 text-[10px] sm:h-8 sm:min-h-0 text-ink-secondary hover:text-ink-primary disabled:opacity-40">{probeBusy === row.name ? <RefreshCw className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}{tr("Probe")}</button>
            <button type="button" onClick={() => configure(row)} aria-expanded={expanded} className="inline-flex min-h-[40px] items-center justify-center gap-1 rounded-md border border-strong px-2 text-[10px] sm:h-8 sm:min-h-0 text-ink-secondary hover:text-ink-primary"><Pencil className="h-3 w-3" />{tr("Configure")}</button>
            {row.source === "file" ? (
              <button type="button" onClick={() => void drop(row)} title={fileOverlay ? tr("The package default returns") : undefined} className="inline-flex min-h-[40px] items-center justify-center gap-1 rounded-md border border-strong px-2 text-[10px] sm:h-8 sm:min-h-0 text-ink-secondary hover:text-danger"><Trash2 className="h-3 w-3" />{tr(reset ? "Reset" : "Delete")}</button>
            ) : (
              <button type="button" onClick={() => void hideProvider(row)} className="inline-flex min-h-[40px] items-center justify-center gap-1 rounded-md border border-strong px-2 text-[10px] sm:h-8 sm:min-h-0 text-ink-secondary hover:text-ink-primary"><EyeOff className="h-3 w-3" />{tr("Hide")}</button>
            )}
          </div>
        </div>
        {legacyUpgradeCandidate(row) ? (
          <button type="button" onClick={() => void upgradeLegacyProvider(row)} disabled={busy} className="mt-3 w-full rounded-lg border border-accent/50 bg-elevated px-3 py-2 text-left text-[10px] text-ink-primary hover:border-accent disabled:opacity-50">
            {tr("Upgrade this provider for model discovery")}
          </button>
        ) : null}
        {expanded ? renderInlineConfigure(row) : null}
      </article>
    );
  };

  const renderPresetFallback = (item: ProviderPreset) => {
    const open = preset?.id === item.id;
    return (
      <article key={`preset-${item.id}`} className="p-3" data-testid={`preset-card-${item.id}`}>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => (open ? setPreset(null) : openPreset(item))}
          className="flex w-full items-center justify-between gap-3 text-left"
        >
          <span className="min-w-0">
            <span className="block truncate text-[12px] font-medium text-ink-primary">{item.label}</span>
            <span className="mt-1 block truncate text-[10px] text-ink-dim">{item.hint} {tr("· not exposed by this relay")}</span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-strong px-2 py-1 text-[10px] text-ink-secondary">
            <Plus className="h-3 w-3" />{tr("Add")}
          </span>
        </button>
        {open ? (
          <div className="mt-3 space-y-2 rounded-lg border border-accent/60 bg-elevated p-3" data-testid="curated-provider-setup">
            <div className="flex items-center justify-between"><span className="text-[11px] text-ink-primary">{tr("Set up")} {item.label}</span><button type="button" onClick={() => setPreset(null)} className="text-ink-muted hover:text-ink-primary" aria-label={tr("Close provider setup")}><X className="h-3.5 w-3.5" /></button></div>
            {item.keyRequired !== false && item.keyEnv ? (
              <input type="password" value={presetKey} onChange={(e) => setPresetKey(e.target.value)} placeholder={tr("{keyEnv} API key", { keyEnv: item.keyEnv })} aria-label={tr("{label} API key", { label: item.label })} className={inputClass} />
            ) : (
              <input value={presetUrl} onChange={(e) => setPresetUrl(e.target.value)} placeholder={tr("server URL")} aria-label={tr("{label} URL", { label: item.label })} className={inputClass} />
            )}
            <input value={presetModel} onChange={(e) => setPresetModel(e.target.value)} placeholder={tr("default model (optional)")} aria-label={tr("{label} model", { label: item.label })} className={inputClass} />
            <button type="button" onClick={() => void enablePreset()} disabled={busy || (item.keyRequired !== false && !!item.keyEnv && !presetKey.trim()) || (item.keyRequired === false && !presetUrl.trim())} className="w-full rounded-xl bg-accent px-4 py-2.5 text-[11px] text-accent-ink disabled:bg-hover disabled:text-ink-dim">{busy ? tr("setting up…") : tr("Add {label}", { label: item.label })}</button>
          </div>
        ) : null}
      </article>
    );
  };

  const renderAgentAuthPanel = (agent: CodingAgentEntry) => {
    const state = authStates[agent.id] || {};
    const session = state.session;
    const sessionEnded = session?.status === "error" || session?.status === "cancelled";
    const sessionActive = Boolean(session && session.status !== "done" && !sessionEnded);
    const keyEnv = (agent.apiKeyEnv || "").trim();
    const browserFlow = agent.authKind !== "api_key" && agent.installed;
    return (
      <div className="mt-2 space-y-2 rounded-lg border border-subtle bg-elevated p-2.5" data-testid={`inline-agent-auth-${agent.id}`}>
        {browserFlow ? (
          <div className="space-y-2">
            {state.starting ? (
              <div className="flex items-center gap-1.5 text-[10px] text-ink-dim"><RefreshCw className="h-3 w-3 animate-spin" />{tr("starting sign-in…")}</div>
            ) : null}
            {!state.starting && (!session || sessionEnded) && (keyEnv || sessionEnded) ? (
              <button
                type="button"
                onClick={() => void startBrowserAuth(agent)}
                className="inline-flex items-center gap-1 rounded-md border border-accent/60 px-2 py-1 text-[10px] text-accent hover:bg-hover"
              >
                <LogIn className="h-3 w-3" />{tr("Sign in with browser")}
              </button>
            ) : null}
            {sessionActive && session?.url ? (
              <div className="flex flex-wrap items-center gap-2">
                <a
                  href={session.url}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => {
                    if (isDesktopRuntime() && session.url) {
                      e.preventDefault();
                      void openExternalUrl(session.url);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-accent/60 px-2 py-1 text-[10px] text-accent hover:bg-hover"
                >
                                  {tr("Open login page")} <ExternalLink className="h-3 w-3" />
                </a>
                {session.user_code ? (
                  <button
                    type="button"
                    onClick={() => {
                      const code = session.user_code || "";
                      void copyText(code).then((ok) => {
                        if (!ok) return;
                        setCopiedAuthCode(code);
                        window.setTimeout(() => setCopiedAuthCode((prev) => (prev === code ? "" : prev)), 1500);
                      });
                    }}
                    title={copiedAuthCode === session.user_code ? tr("Copied") : tr("copy code")}
                    className="inline-flex items-center gap-1 rounded-md border border-subtle px-1.5 py-0.5 font-mono text-[10px] text-ink-secondary hover:text-ink-primary"
                  >
                    {session.user_code}{copiedAuthCode === session.user_code ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  </button>
                ) : null}
              </div>
            ) : null}
            {sessionActive && session?.needs_code ? (
              <div className="flex items-center gap-1.5">
                <input
                  value={authCodeInput}
                  onChange={(e) => setAuthCodeInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void submitAgentAuthCode(agent);
                    if (e.key === "Escape") void closeAgentAuth(agent);
                  }}
                  placeholder={tr("Paste code from sign-in page")}
                  aria-label={tr("{label} sign-in code", { label: agent.label })}
                  autoFocus
                  spellCheck={false}
                  disabled={Boolean(state.submitting)}
                  className={`${inputClass} disabled:opacity-50`}
                />
                <button type="button" onClick={() => void submitAgentAuthCode(agent)} disabled={Boolean(state.submitting) || !authCodeInput.trim()} className="shrink-0 rounded-md bg-accent px-2.5 py-1.5 text-[10px] text-accent-ink disabled:bg-hover disabled:text-ink-dim">{tr("Submit")}</button>
              </div>
            ) : null}
            {session && !session.needs_code && session.status === "awaiting_browser" ? (
              <div className="flex items-center gap-1.5 text-[10px] text-ink-dim"><RefreshCw className="h-3 w-3 animate-spin" />{tr("Waiting for browser sign-in…")}</div>
            ) : null}
            {state.submitting || session?.status === "verifying" ? (
              <div className="flex items-center gap-1.5 text-[10px] text-ink-dim"><RefreshCw className="h-3 w-3 animate-spin" />{tr("verifying…")}</div>
            ) : null}
            {state.error ? <div className="text-[10px] text-danger">{state.error}</div> : null}
            {session?.status === "error" && session.error ? <div className="text-[10px] text-danger">{session.error}</div> : null}
          </div>
        ) : null}
        {keyEnv ? (
          <div className="space-y-1">
            {browserFlow ? <div className="text-[9px] uppercase tracking-wider text-ink-dim">{tr("or")}</div> : null}
            <div className="flex items-center gap-1.5">
              <input
                type="password"
                value={authKeyInput}
                onChange={(e) => setAuthKeyInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void saveAgentKey(agent);
                  if (e.key === "Escape") void closeAgentAuth(agent);
                }}
                placeholder={tr("Or paste {keyEnv}", { keyEnv })}
                aria-label={tr("{label} API key", { label: agent.label })}
                autoFocus={!browserFlow}
                spellCheck={false}
                className={inputClass}
              />
              <button type="button" onClick={() => void saveAgentKey(agent)} disabled={state.keyBusy || !authKeyInput.trim()} className="shrink-0 rounded-md border border-strong px-2.5 py-1.5 text-[10px] text-ink-secondary hover:text-ink-primary disabled:opacity-40">{state.keyBusy ? tr("saving…") : tr("Save")}</button>
            </div>
            {state.keyError ? <div className="text-[10px] text-danger">{state.keyError}</div> : null}
            <div className="text-[9px] text-ink-dim">{tr("stored in host vault")}</div>
          </div>
        ) : null}
        <div>
          <button type="button" onClick={() => void closeAgentAuth(agent)} className="rounded-md border border-subtle px-2 py-1 text-[10px] text-ink-secondary hover:text-ink-primary">{tr("Cancel")}</button>
        </div>
      </div>
    );
  };

  const renderCodingAgent = (agent: CodingAgentEntry) => {
    const row = agent.row;
    const configured = agent.configured && !!row;
    const providerName = agent.providerName;
    const agentProbe = probeOut[providerName];
    const count = agentProbe?.models?.length ?? row?.models?.length;
    const countLabel = configured ? modelCountLabel(count) : "";
    const probeError = agentProbe && agentProbe.status !== "ok" ? probeText(agentProbe) : "";
    const curated = !agent.custom;
    const installState = installStates[agent.id];
    const installing = installState?.status === "running";
    const canInstall = curated && !agent.installed && agent.canInstall !== false && !agent.detectionUnavailable;
    const installBlocked = curated && !agent.installed && !!agent.installBlockedReason;
    const canAuth = curated && agent.installed && !!(agent.authKind || agent.apiKeyEnv);
    return (
      <article key={providerName} className="rounded-xl border border-strong bg-surface p-3" data-coding-agent={agent.id} {...(configured ? { "data-provider": providerName } : {})}>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <Bot className="h-3.5 w-3.5 text-ink-muted" />
              <span className="truncate text-[12px] text-ink-primary">{agent.label}</span>
              {agent.installed ? <span className="whitespace-nowrap shrink-0 rounded-md border border-success/50 px-1.5 py-0.5 text-[9px] uppercase text-success" title={agent.path || "installed"}>{tr("INSTALLED")}</span> : <span className="whitespace-nowrap shrink-0 rounded-md border border-strong px-1.5 py-0.5 text-[9px] uppercase text-ink-muted">{tr("NOT INSTALLED")}</span>}
              {configured ? <span className="whitespace-nowrap shrink-0 rounded-md border border-success/50 px-1.5 py-0.5 text-[9px] uppercase text-success">{tr("ENABLED")}</span> : null}
              {agent.installed && agent.authenticated === true ? <span className="whitespace-nowrap shrink-0 rounded-md border border-success/50 px-1.5 py-0.5 text-[9px] uppercase text-success">{tr("SIGNED IN")}</span> : null}
              {agent.installed && agent.authenticated === false ? <span className="whitespace-nowrap shrink-0 rounded-md border border-warn/50 px-1.5 py-0.5 text-[9px] uppercase text-warn">{tr("SIGN IN NEEDED")}</span> : null}
              {countLabel ? <span className="whitespace-nowrap shrink-0 rounded-md border border-subtle px-1.5 py-0.5 text-[9px] text-ink-muted">{countLabel}</span> : null}
              {agent.custom ? <span className="whitespace-nowrap shrink-0 rounded-md border border-subtle px-1.5 py-0.5 text-[9px] uppercase text-ink-muted">{tr("custom")}</span> : null}
            </div>
            <div className="mt-1 truncate font-mono text-[10px] text-ink-dim" title={agent.command}>{agent.command || tr("no spawn command configured")}</div>
            <div className="mt-1 text-[10px] text-ink-dim">{agent.detectionUnavailable ? tr("Restart Klanker to refresh CLI detection") : agent.hint}</div>
            {installBlocked ? <div className="mt-1 text-[10px] text-ink-dim">{agent.installBlockedReason}</div> : null}
            {installState?.status === "error" ? <div className="mt-1 text-[10px] text-danger">{tr("Install failed:")} {installState.error}</div> : null}
            {agent.error ? <div className="mt-1 text-[10px] text-danger">{agent.error}</div> : null}
            {agentProbe && agentProbe.status !== "ok" ? <div className="mt-1 text-[10px] text-danger">{tr("probe:")} {probeText(agentProbe)}</div> : null}
            {!agent.error && !probeError && agentProbe?.detail ? <div className="mt-1 text-[10px] text-ink-secondary">{agentProbe.detail}</div> : null}
          </div>
          <div className="grid w-full shrink-0 grid-cols-3 gap-2 sm:flex sm:w-auto sm:flex-wrap sm:items-center sm:justify-end sm:gap-1.5">
            {configured && row ? (
              <>
                {canInstall ? (
                  <button type="button" onClick={() => void installAgent(agent)} disabled={installing} className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md bg-accent px-3 text-[10px] text-accent-ink disabled:bg-hover disabled:text-ink-dim">
                    {installing ? <RefreshCw className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}{installing ? tr("Installing…") : tr("Install")}
                  </button>
                ) : null}
                <button type="button" onClick={() => void probe(providerName)} disabled={probeBusy === providerName} className="inline-flex min-h-[40px] items-center justify-center gap-1 rounded-md border border-strong px-2 text-[10px] sm:h-8 sm:min-h-0 text-ink-secondary hover:text-ink-primary disabled:opacity-40">{probeBusy === providerName ? <RefreshCw className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}{tr("Probe")}</button>
                {canAuth ? (
                  <button type="button" onClick={() => void openAgentAuth(agent)} aria-expanded={authOpen === agent.id} className="inline-flex min-h-[40px] items-center justify-center gap-1 rounded-md border border-strong px-2 text-[10px] sm:h-8 sm:min-h-0 text-ink-secondary hover:text-ink-primary"><LogIn className="h-3 w-3" />{tr(agent.authenticated === true ? "Re-auth" : "Sign in")}</button>
                ) : null}
                <button type="button" onClick={() => edit(row)} aria-expanded={editing === providerName} className="inline-flex min-h-[40px] items-center justify-center gap-1 rounded-md border border-strong px-2 text-[10px] sm:h-8 sm:min-h-0 text-ink-secondary hover:text-ink-primary"><Pencil className="h-3 w-3" />{tr("Edit")}</button>
                <button type="button" onClick={() => void disableAgent(row)} disabled={agentBusy === providerName} className="inline-flex min-h-[40px] items-center justify-center gap-1 rounded-md border border-strong px-2 text-[10px] sm:h-8 sm:min-h-0 text-ink-secondary hover:text-danger disabled:opacity-40"><Trash2 className="h-3 w-3" />{agentBusy === providerName ? tr("disabling…") : tr("Disable")}</button>
              </>
            ) : canInstall ? (
              <>
                <button type="button" onClick={() => void installAgent(agent)} disabled={installing} className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md bg-accent px-3 text-[10px] text-accent-ink disabled:bg-hover disabled:text-ink-dim">
                  {installing ? <RefreshCw className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}{installing ? tr("Installing…") : tr("Install")}
                </button>
                {canAuth ? (
                  <button type="button" onClick={() => void openAgentAuth(agent)} aria-expanded={authOpen === agent.id} className="inline-flex min-h-[40px] items-center justify-center gap-1 rounded-md border border-strong px-2 text-[10px] sm:h-8 sm:min-h-0 text-ink-secondary hover:text-ink-primary"><LogIn className="h-3 w-3" />{tr(agent.authenticated === true ? "Re-auth" : "Sign in")}</button>
                ) : null}
              </>
            ) : (
              <>
                <button type="button" onClick={() => void enableAgent(agent.id, agent.command)} disabled={agentBusy === agent.id || !agent.command.trim() || installBlocked} className="shrink-0 rounded-md bg-accent px-3 py-2 text-[10px] text-accent-ink disabled:bg-hover disabled:text-ink-dim">{agentBusy === agent.id ? tr("enabling…") : tr("Enable")}</button>
                {canAuth ? (
                  <button type="button" onClick={() => void openAgentAuth(agent)} aria-expanded={authOpen === agent.id} className="inline-flex min-h-[40px] items-center justify-center gap-1 rounded-md border border-strong px-2 text-[10px] sm:h-8 sm:min-h-0 text-ink-secondary hover:text-ink-primary"><LogIn className="h-3 w-3" />{tr(agent.authenticated === true ? "Re-auth" : "Sign in")}</button>
                ) : null}
              </>
            )}
          </div>
        </div>
        {configured && row && editing === row.name ? renderInlineEditor(row, agent.label) : null}
        {authOpen === agent.id ? renderAgentAuthPanel(agent) : null}
      </article>
    );
  };


  return (
    <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4 pb-[max(1rem,var(--sab))] md:pb-4 space-y-5">
      {stale ? <p className="rounded-md border border-subtle px-2.5 py-1.5 text-[10px] text-ink-dim">{tr("offline cache — last known provider rows for")} {instance.name || tr("this host")}</p> : null}
      {note ? <p className="rounded-md border border-danger/50 px-2.5 py-2 text-[11px] text-danger">{note}</p> : null}

      <section className="space-y-4" aria-label={tr("Model Providers")}>
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-[10px] uppercase tracking-wider text-ink-muted">{tr("Model Providers")}</div>
            <div className="mt-0.5 text-[10px] text-ink-dim">{tr("Klanker harness models and OpenAI-compatible endpoints")}</div>
          </div>
          {hiddenCount > 0 ? (
            <button type="button" onClick={() => void restoreHidden()} disabled={busy} className="inline-flex h-7 items-center gap-1 rounded-md border border-subtle px-2 text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary disabled:opacity-40">
              <RotateCcw className="h-3 w-3" />{tr("Restore defaults ({count})", { count: hiddenCount })}
            </button>
          ) : null}
        </div>
        <div data-testid="model-provider-list" className="overflow-hidden rounded-xl border border-strong bg-surface divide-y divide-subtle">
          {providerListEntries.map((entry) => entry.type === "provider" ? renderModelProvider(entry.row) : renderPresetFallback(entry.preset))}
          {providerListEntries.length === 0 ? <div className="px-3 py-4 text-center text-[11px] text-ink-dim">{tr("no visible model providers")}</div> : null}
          {customProviderOpen ? (
            <div className="space-y-2 p-3" data-testid="custom-provider-form">
              <div className="grid gap-2 sm:grid-cols-2">
                <input value={customProviderForm.name} onChange={(e) => setCustomProviderForm((f) => ({ ...f, name: e.target.value }))} placeholder={tr("myprovider")} aria-label={tr("Custom provider name")} spellCheck={false} className={inputClass} />
                <input value={customProviderForm.label} onChange={(e) => setCustomProviderForm((f) => ({ ...f, label: e.target.value }))} placeholder={tr("display name (optional)")} aria-label={tr("Custom provider label")} spellCheck={false} className={inputClass} />
              </div>
              <div className="space-y-1">
                <input value={customProviderForm.url} onChange={(e) => setCustomProviderForm((f) => ({ ...f, url: e.target.value }))} placeholder={tr("https://host.example/v1")} aria-label={tr("Custom provider base URL")} spellCheck={false} className={inputClass} />
                <div className="text-[9px] text-ink-dim">{tr("base URL ending in /v1")}</div>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <input value={customProviderForm.key_env} onChange={(e) => setCustomProviderForm((f) => ({ ...f, key_env: e.target.value }))} placeholder={tr("key env var (optional)")} aria-label={tr("Custom provider key env var")} spellCheck={false} className={inputClass} />
                <input type="password" value={customProviderForm.api_key} onChange={(e) => setCustomProviderForm((f) => ({ ...f, api_key: e.target.value }))} placeholder={customProviderForm.key_env.trim() ? tr("API key (optional)") : tr("set a key env var first")} aria-label={tr("Custom provider API key")} spellCheck={false} disabled={!customProviderForm.key_env.trim()} className={`${inputClass} disabled:opacity-50`} />
              </div>
              <label className="flex items-center gap-2 text-[11px] text-ink-secondary">
                <input type="checkbox" checked={customProviderForm.auto_discover} onChange={(e) => setCustomProviderForm((f) => ({ ...f, auto_discover: e.target.checked }))} aria-label={tr("Auto-discover models")} className="h-3.5 w-3.5 accent-[rgb(var(--accent-rgb))]" />
                {tr("Auto-discover models")}
              </label>
              <input value={customProviderForm.model} onChange={(e) => setCustomProviderForm((f) => ({ ...f, model: e.target.value }))} placeholder={tr("default model (optional)")} aria-label={tr("Custom provider default model")} spellCheck={false} className={inputClass} />
              {!customProviderForm.auto_discover ? (
                <textarea value={customProviderForm.models} onChange={(e) => setCustomProviderForm((f) => ({ ...f, models: e.target.value }))} placeholder={tr("manual model ids, comma or newline separated")} aria-label={tr("Custom provider manual models")} spellCheck={false} rows={3} className={`${inputClass} min-h-16 resize-y`} />
              ) : null}
              <div className="text-[9px] text-ink-dim">{tr("key stored in host vault, never in the manifest")}</div>
              <button type="button" onClick={() => void submitCustomProvider()} disabled={busy || !customProviderForm.name.trim() || !customProviderForm.url.trim()} className="w-full rounded-xl bg-accent px-4 py-2.5 text-[11px] text-accent-ink disabled:bg-hover disabled:text-ink-dim">{busy ? tr("saving…") : tr("Add custom provider")}</button>
            </div>
          ) : null}
          <button
            type="button"
            data-testid="add-custom-provider-row"
            aria-expanded={customProviderOpen}
            onClick={() => setCustomProviderOpen((v) => !v)}
            className="flex min-h-11 w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-[11px] text-ink-secondary hover:bg-hover hover:text-ink-primary"
          >
            <span>{tr("+ Custom OpenAI-compatible")}</span>
            <ChevronDown className={`h-3.5 w-3.5 transition-transform ${customProviderOpen ? "rotate-180" : ""}`} />
          </button>
        </div>
      </section>

      <section className="space-y-2" aria-label={tr("Coding Agents · ACP")}>
        <div>
          <div className="text-[10px] uppercase tracking-wider text-ink-muted">{tr("Coding Agents · ACP")}</div>
          <div className="mt-0.5 text-[10px] text-ink-dim">{tr("external coding agents; models stay agent-owned")}</div>
        </div>
        {agents.map(renderCodingAgent)}
        {agents.length === 0 ? <div className="text-[10px] text-ink-dim">{tr("no ACP agent catalog entries available")}</div> : null}
        <section className="rounded-xl border border-subtle bg-surface">
          <button type="button" onClick={() => setCustomAcpOpen((v) => !v)} className="flex w-full items-center justify-between px-3 py-2.5 text-left text-[11px] text-ink-secondary hover:text-ink-primary">
            <span>{tr("+ Custom ACP agent…")}</span><ChevronDown className={`h-3.5 w-3.5 transition-transform ${customAcpOpen ? "rotate-180" : ""}`} />
          </button>
          {customAcpOpen ? (
            <div className="space-y-2 border-t border-subtle p-3">
              <input value={customAcpForm.name} onChange={(e) => setCustomAcpForm((f) => ({ ...f, name: e.target.value }))} placeholder={tr("acp.myagent")} aria-label={tr("Custom ACP agent name")} spellCheck={false} className={inputClass} />
              <input value={customAcpForm.label} onChange={(e) => setCustomAcpForm((f) => ({ ...f, label: e.target.value }))} placeholder={tr("display name (optional)")} aria-label={tr("Custom ACP agent display name")} spellCheck={false} className={inputClass} />
              <input value={customAcpForm.command} onChange={(e) => setCustomAcpForm((f) => ({ ...f, command: e.target.value }))} placeholder={tr("spawn command, e.g. \"my-agent acp\"")} aria-label={tr("Custom ACP agent command")} spellCheck={false} className={inputClass} />
              <button type="button" onClick={() => void submitCustomAcp()} disabled={busy || !customAcpForm.name.trim() || !customAcpForm.command.trim()} className="w-full rounded-xl bg-accent px-4 py-2.5 text-[11px] text-accent-ink disabled:bg-hover disabled:text-ink-dim">{busy ? tr("saving…") : tr("Add custom ACP agent")}</button>
            </div>
          ) : null}
        </section>
      </section>

      <AgentAppsSection instance={instance} />
    </div>
  );
}
