import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, Bot, ChevronDown, EyeOff, ExternalLink, Pencil, Play, Plus, RefreshCw, RotateCcw, Trash2, X } from "lucide-react";
import type { KlankerInstance, ProviderRow } from "../types/klanker";
import { api } from "../services/api";
import { dialogs } from "../services/dialogs";
import { fetchSWR, invalidateSWR, mutateSWR, peekSWR, swrKey, useSWR } from "../services/swrCache";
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
import { inputClass } from "./ui/inputClass";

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

const FIRST_CLASS_ORDER = ["openrouter", "openai", "gemini", "lmstudio", "ollama"] as const;
const presetById = new Map(CURATED_PROVIDER_PRESETS.map((preset) => [preset.id, preset]));

function pillFor(status: string): { label: string; cls: string } {
  const s = status.toLowerCase();
  if (s === "ok" || s === "configured") return { label: s === "configured" ? "CONFIGURED" : s, cls: "border-success/50 text-success" };
  if (s === "auth" || s === "missing-key" || s === "missing-url") return { label: s === "missing-key" ? "missing key" : s, cls: "border-warn/50 text-warn" };
  if (s === "error") return { label: s, cls: "border-danger/50 text-danger" };
  return { label: status || "unknown", cls: "border-strong text-ink-muted" };
}

function probeText(info: ProbeInfo): string {
  return `${info.status}${info.detail ? ` — ${info.detail}` : ""}${info.models?.length ? ` · ${info.models.length} model(s)` : ""}`;
}

function parseModelsInput(raw: string): string[] {
  return [...new Set(raw.split(/[\n,]+/).map((m) => m.trim()).filter(Boolean))];
}

function modelCountLabel(count: number | undefined): string {
  if (!count) return "";
  return `${count} ${count === 1 ? "model" : "models"}`;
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

function legacyUpgradeCandidate(row: ProviderRow): boolean {
  return isFirstClassProvider(row) && row.source === "file" && row.auto_discover === undefined;
}

function keyStatusFor(row: ProviderRow): string {
  const keyEnv = keyEnvFor(row);
  if (!keyEnv) return "";
  if (!keyRequiredFor(row)) return row.key_configured === true || row.key_present === true ? "configured" : "";
  if (row.key_configured === true || row.key_present === true) return "configured";
  if (row.key_configured === false) return "missing-key";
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
  const [keyTarget, setKeyTarget] = useState("");
  const [keyValues, setKeyValues] = useState<Record<string, string>>({});
  const [keyNote, setKeyNote] = useState<Record<string, string>>({});
  const [preset, setPreset] = useState<ProviderPreset | null>(null);
  const [presetKey, setPresetKey] = useState("");
  const [presetUrl, setPresetUrl] = useState("");
  const [presetModel, setPresetModel] = useState("");
  const [agentRows, setAgentRows] = useState<unknown[] | null>(null);
  const [agentBusy, setAgentBusy] = useState("");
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
        ? { status: "unknown", detail: "probe unsupported on this relay" }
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

  const setKey = async (row: ProviderRow) => {
    const value = (keyValues[row.name] || "").trim();
    const keyEnv = keyEnvFor(row);
    if (!value || !keyEnv) return;
    try {
      await api.setProviderSecret(instance, keyEnv, value);
      setKeyValues((prev) => ({ ...prev, [row.name]: "" }));
      setKeyTarget("");
      setKeyNote((prev) => ({ ...prev, [row.name]: "key saved to host vault" }));
      invalidateProviders();
      load();
      onChanged?.();
    } catch (e) {
      setKeyNote((prev) => ({ ...prev, [row.name]: `key: ${e instanceof Error ? e.message : e}` }));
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

  const visibleRows = filterProviderRegistry(rows, {
    envActive: instance.kind === "local" && localProviderEnvActive(),
  });
  const registryLlmRows = visibleRows.filter((row) => !isAcpProviderRow(row));
  const llmRowsByName = new Map(registryLlmRows.map((row) => [row.name, row]));
  // Zed-style settings: one stable provider list. New relays supply the
  // first-class registry rows themselves; missing rows are preset fallback
  // entries in the same list for old relays, never a separate add grid.
  const firstClassEntries: ProviderListEntry[] = FIRST_CLASS_ORDER.flatMap((id): ProviderListEntry[] => {
    const row = llmRowsByName.get(id);
    if (row) return [{ type: "provider", row }];
    const preset = presetById.get(id);
    if (preset && !hiddenProviders.includes(id)) return [{ type: "preset", preset }];
    return [];
  });
  const customProviderEntries: ProviderListEntry[] = registryLlmRows
    .filter((row) => !isFirstClassProvider(row))
    .map((row) => ({ type: "provider", row }));
  const providerListEntries: ProviderListEntry[] = [...firstClassEntries, ...customProviderEntries];
  const agents = mergeCodingAgentCatalog(agentRows, agentRows !== null, visibleRows);
  const hiddenCount = hiddenProviders.length;

  const renderInlineEditor = (row: ProviderRow, displayName: string) => (
    <div className="mt-3 space-y-2 rounded-lg border border-subtle bg-main p-2.5" data-testid="inline-provider-edit">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] uppercase tracking-wider text-ink-muted">edit {displayName}</span>
        <button type="button" onClick={cancelEdit} aria-label="Close provider editor" className="text-ink-muted hover:text-ink-primary"><X className="h-3.5 w-3.5" /></button>
      </div>
      <label className="block space-y-1">
        <span className="text-[10px] uppercase tracking-wider text-ink-dim">Display name</span>
        <input autoFocus value={editForm.label} onChange={(e) => setEditForm((f) => ({ ...f, label: e.target.value }))} placeholder={displayName} aria-label="Display name" spellCheck={false} className={inputClass} />
      </label>
      {editForm.kind === "acp-agent" ? (
        <label className="block space-y-1">
          <span className="text-[10px] uppercase tracking-wider text-ink-dim">Spawn command</span>
          <input value={editForm.command} onChange={(e) => setEditForm((f) => ({ ...f, command: e.target.value }))} placeholder='spawn command, e.g. "devin acp"' aria-label="Spawn command" spellCheck={false} className={inputClass} />
        </label>
      ) : (
        <>
          <label className="block space-y-1">
            <span className="text-[10px] uppercase tracking-wider text-ink-dim">Base URL</span>
            <input value={editForm.url} onChange={(e) => setEditForm((f) => ({ ...f, url: e.target.value }))} placeholder="base url" aria-label="Base URL" spellCheck={false} className={inputClass} />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="block space-y-1">
              <span className="text-[10px] uppercase tracking-wider text-ink-dim">Default model</span>
              <input value={editForm.model} onChange={(e) => setEditForm((f) => ({ ...f, model: e.target.value }))} placeholder="default model" aria-label="Default model" spellCheck={false} className={inputClass} />
            </label>
            <label className="block space-y-1">
              <span className="text-[10px] uppercase tracking-wider text-ink-dim">Key env var</span>
              <input value={editForm.key_env} onChange={(e) => setEditForm((f) => ({ ...f, key_env: e.target.value }))} placeholder="key env var" aria-label="Key env var" spellCheck={false} className={inputClass} />
            </label>
          </div>
          <label className="block space-y-1">
            <span className="text-[10px] uppercase tracking-wider text-ink-dim">Models</span>
            <textarea value={editForm.models} onChange={(e) => setEditForm((f) => ({ ...f, models: e.target.value }))} placeholder="model ids, comma or newline separated" aria-label="Models list" spellCheck={false} rows={3} className={`${inputClass} min-h-16 resize-y`} />
          </label>
        </>
      )}
      <div className="flex items-center justify-end gap-2 pt-1">
        <button type="button" onClick={cancelEdit} className="rounded-md px-3 py-1.5 text-[10px] text-ink-muted hover:text-ink-primary">Cancel</button>
        <button type="button" onClick={() => void saveEdit(row)} disabled={busy || (editForm.kind === "acp-agent" ? !editForm.command.trim() : !editForm.url.trim())} className="rounded-md bg-accent px-3 py-1.5 text-[10px] text-accent-ink disabled:bg-hover disabled:text-ink-dim">{busy ? "saving…" : "Save"}</button>
      </div>
    </div>
  );

  /** Lowkey key entry (pre-w25b compactness): no always-visible key block on
   *  the card — clicking the small key affordance reveals one inline input. */
  const renderInlineKeyEntry = (row: ProviderRow) => {
    const keyEnv = keyEnvFor(row);
    const keyUrl = presetFor(row)?.keyUrl || "";
    return (
      <div className="mt-2" data-testid={`inline-key-entry-${row.name}`}>
        <div className="flex items-center gap-1">
          <input
            type="password"
            autoFocus
            value={keyValues[row.name] || ""}
            onChange={(e) => setKeyValues((prev) => ({ ...prev, [row.name]: e.target.value }))}
            onKeyDown={(e) => {
              if (e.key === "Enter") void setKey(row);
              if (e.key === "Escape") { setKeyTarget(""); setKeyValues((prev) => ({ ...prev, [row.name]: "" })); }
            }}
            placeholder={`${keyEnv} value`}
            aria-label={`API key for ${row.name}`}
            spellCheck={false}
            className={inputClass}
          />
          <button type="button" onClick={() => void setKey(row)} disabled={!(keyValues[row.name] || "").trim()} className="shrink-0 rounded-md bg-accent px-3 py-2 text-[10px] text-accent-ink disabled:opacity-40">Save key</button>
        </div>
        <div className="mt-1 text-[9px] text-ink-dim">
          stored in host vault, env fallback {keyEnv}
          {keyUrl ? (
            <>
              {" · "}
              <a href={keyUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 underline decoration-subtle underline-offset-2 hover:text-ink-primary">
                get a key<ExternalLink className="h-2.5 w-2.5" />
              </a>
            </>
          ) : null}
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
    return (
      <article key={row.name} className="p-3" data-provider={row.name}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-[12px] font-medium text-ink-primary">{displayName}</span>
              {row.kind ? <span className="rounded-md border border-strong px-1.5 py-0.5 text-[9px] uppercase text-ink-muted">{row.kind}</span> : null}
              {pill ? <span className={`rounded-md border px-1.5 py-0.5 text-[9px] uppercase ${pill.cls}`}>{pill.label}</span> : null}
              {row.models?.length ? <span className="text-[10px] text-ink-dim">{modelCountLabel(row.models.length)}</span> : null}
            </div>
            {displayName !== row.name ? <div className="mt-0.5 truncate text-[10px] font-mono text-ink-dim">{row.name}</div> : null}
            <div className="mt-1 truncate text-[10px] text-ink-dim" title={row.url || row.model || ""}>{row.url || row.model || "host provider"}</div>
            {probed ? <div className="mt-1 text-[10px] text-ink-secondary">{probeText(probed)}</div> : row.error ? <div className="mt-1 text-[10px] text-danger">{row.error}</div> : null}
            {row.models_error ? <div className="mt-1 text-[10px] text-danger">Model discovery error: {row.models_error}</div> : null}
            {row.models_ts ? <div className="mt-0.5 text-[9px] text-ink-dim">Model cache: {formatModelTimestamp(row.models_ts)}</div> : null}
            {fileOverlay ? <div className="mt-1 text-[9px] text-ink-dim">{reset ? "Reset deletes only the file overlay; the package default returns." : "File overlay — deleting it restores the package default."}</div> : null}
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
            <button type="button" onClick={() => void probe(row.name)} disabled={probeBusy === row.name} className="inline-flex h-8 items-center gap-1 rounded-md border border-strong px-2 text-[10px] text-ink-secondary hover:text-ink-primary disabled:opacity-40">{probeBusy === row.name ? <RefreshCw className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}Probe</button>
            {keyEnvFor(row) ? (
              <button
                type="button"
                onClick={() => { setKeyTarget(keyTarget === row.name ? "" : row.name); setKeyValues((prev) => ({ ...prev, [row.name]: "" })); }}
                aria-expanded={keyTarget === row.name}
                className={rowStatus === "configured"
                  ? "h-8 rounded-md border border-strong px-2 text-[10px] text-ink-secondary hover:text-ink-primary"
                  : "h-8 rounded-md border border-warn/60 px-2 text-[10px] text-warn hover:text-ink-primary"}
              >
                {rowStatus === "configured" ? "Update key" : "Set API key"}
              </button>
            ) : null}
            <button type="button" onClick={() => configure(row)} className="inline-flex h-8 items-center gap-1 rounded-md border border-strong px-2 text-[10px] text-ink-secondary hover:text-ink-primary"><Pencil className="h-3 w-3" />Configure</button>
            {row.source === "file" ? (
              <button type="button" onClick={() => void drop(row)} title={fileOverlay ? "The package default returns" : undefined} className="inline-flex h-8 items-center gap-1 rounded-md border border-strong px-2 text-[10px] text-ink-secondary hover:text-danger"><Trash2 className="h-3 w-3" />{reset ? "Reset" : "Delete"}</button>
            ) : (
              <button type="button" onClick={() => void hideProvider(row)} className="inline-flex h-8 items-center gap-1 rounded-md border border-strong px-2 text-[10px] text-ink-secondary hover:text-ink-primary"><EyeOff className="h-3 w-3" />Hide</button>
            )}
          </div>
        </div>
        {legacyUpgradeCandidate(row) ? (
          <button type="button" onClick={() => void upgradeLegacyProvider(row)} disabled={busy} className="mt-3 w-full rounded-lg border border-accent/50 bg-elevated px-3 py-2 text-left text-[10px] text-ink-primary hover:border-accent disabled:opacity-50">
            Upgrade this provider for model discovery
          </button>
        ) : null}
        {keyTarget === row.name && keyEnvFor(row) ? renderInlineKeyEntry(row) : null}
        {keyNote[row.name] ? <div className="mt-1 text-[10px] text-ink-muted">{keyNote[row.name]}</div> : null}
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
            <span className="mt-1 block truncate text-[10px] text-ink-dim">{item.hint} · not exposed by this relay</span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-strong px-2 py-1 text-[10px] text-ink-secondary">
            <Plus className="h-3 w-3" />Add
          </span>
        </button>
        {open ? (
          <div className="mt-3 space-y-2 rounded-lg border border-accent/60 bg-elevated p-3" data-testid="curated-provider-setup">
            <div className="flex items-center justify-between"><span className="text-[11px] text-ink-primary">Set up {item.label}</span><button type="button" onClick={() => setPreset(null)} className="text-ink-muted hover:text-ink-primary" aria-label="Close provider setup"><X className="h-3.5 w-3.5" /></button></div>
            {item.keyRequired !== false && item.keyEnv ? (
              <input type="password" value={presetKey} onChange={(e) => setPresetKey(e.target.value)} placeholder={`${item.keyEnv} API key`} aria-label={`${item.label} API key`} className={inputClass} />
            ) : (
              <input value={presetUrl} onChange={(e) => setPresetUrl(e.target.value)} placeholder="server URL" aria-label={`${item.label} URL`} className={inputClass} />
            )}
            <input value={presetModel} onChange={(e) => setPresetModel(e.target.value)} placeholder="default model (optional)" aria-label={`${item.label} model`} className={inputClass} />
            <button type="button" onClick={() => void enablePreset()} disabled={busy || (item.keyRequired !== false && !!item.keyEnv && !presetKey.trim()) || (item.keyRequired === false && !presetUrl.trim())} className="w-full rounded-xl bg-accent px-4 py-2.5 text-[11px] text-accent-ink disabled:bg-hover disabled:text-ink-dim">{busy ? "setting up…" : `Add ${item.label}`}</button>
          </div>
        ) : null}
      </article>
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
    return (
      <article key={providerName} className="rounded-xl border border-strong bg-surface p-3" data-coding-agent={agent.id} {...(configured ? { "data-provider": providerName } : {})}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <Bot className="h-3.5 w-3.5 text-ink-muted" />
              <span className="truncate text-[12px] text-ink-primary">{agent.label}</span>
              {agent.installed ? <span className="rounded-md border border-success/50 px-1.5 py-0.5 text-[9px] uppercase text-success" title={agent.path || "installed"}>INSTALLED</span> : <span className="rounded-md border border-strong px-1.5 py-0.5 text-[9px] uppercase text-ink-muted">NOT INSTALLED</span>}
              {configured ? <span className="rounded-md border border-success/50 px-1.5 py-0.5 text-[9px] uppercase text-success">ENABLED</span> : null}
              {countLabel ? <span className="rounded-md border border-subtle px-1.5 py-0.5 text-[9px] text-ink-muted">{countLabel}</span> : null}
              {agent.custom ? <span className="rounded-md border border-subtle px-1.5 py-0.5 text-[9px] uppercase text-ink-muted">custom</span> : null}
            </div>
            <div className="mt-1 truncate font-mono text-[10px] text-ink-dim" title={agent.command}>{agent.command || "no spawn command configured"}</div>
            <div className="mt-1 text-[10px] text-ink-dim">{agent.detectionUnavailable ? "Restart local relay to refresh CLI detection" : agent.hint}</div>
            {agent.error ? <div className="mt-1 text-[10px] text-danger">{agent.error}</div> : null}
            {agentProbe && agentProbe.status !== "ok" ? <div className="mt-1 text-[10px] text-danger">probe: {probeText(agentProbe)}</div> : null}
            {!agent.error && !probeError && agentProbe?.detail ? <div className="mt-1 text-[10px] text-ink-secondary">{agentProbe.detail}</div> : null}
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
            {configured && row ? (
              <>
                <button type="button" onClick={() => void probe(providerName)} disabled={probeBusy === providerName} className="inline-flex h-8 items-center gap-1 rounded-md border border-strong px-2 text-[10px] text-ink-secondary hover:text-ink-primary disabled:opacity-40">{probeBusy === providerName ? <RefreshCw className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}Probe</button>
                <button type="button" onClick={() => edit(row)} aria-expanded={editing === providerName} className="inline-flex h-8 items-center gap-1 rounded-md border border-strong px-2 text-[10px] text-ink-secondary hover:text-ink-primary"><Pencil className="h-3 w-3" />Edit</button>
                <button type="button" onClick={() => void disableAgent(row)} disabled={agentBusy === providerName} className="inline-flex h-8 items-center gap-1 rounded-md border border-strong px-2 text-[10px] text-ink-secondary hover:text-danger disabled:opacity-40"><Trash2 className="h-3 w-3" />{agentBusy === providerName ? "disabling…" : "Disable"}</button>
              </>
            ) : (
              <button type="button" onClick={() => void enableAgent(agent.id, agent.command)} disabled={agentBusy === agent.id || !agent.command.trim()} className="shrink-0 rounded-md bg-accent px-3 py-2 text-[10px] text-accent-ink disabled:bg-hover disabled:text-ink-dim">{agentBusy === agent.id ? "enabling…" : "Enable"}</button>
            )}
          </div>
        </div>
        {configured && row && editing === row.name ? renderInlineEditor(row, agent.label) : null}
      </article>
    );
  };

  const renderConfigureSubpage = () => {
    const row = rows.find((item) => item.name === configuringProvider);
    if (!row) {
      return (
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4 pb-[max(1rem,var(--sab))] md:pb-4">
          <button type="button" onClick={closeConfigure} className="inline-flex items-center gap-1 rounded-md border border-strong px-2 py-1.5 text-[10px] text-ink-secondary hover:text-ink-primary"><ArrowLeft className="h-3 w-3" />Back</button>
          <div className="mt-4 rounded-xl border border-subtle bg-surface p-4 text-[11px] text-ink-dim">provider no longer exists on this host</div>
        </div>
      );
    }
    const displayName = providerDisplayName(row);
    const keyEnv = configureForm.key_env.trim();
    const keyRequired = configureForm.key_required;
    const discoveryKnown = row.auto_discover !== undefined;
    const probed = probeOut[row.name];
    const localKeyCopy = row.name === "lmstudio"
      ? "Usually no key required. Set LMSTUDIO_API_KEY only if your server requires one."
      : row.name === "ollama"
        ? "Usually no key required. Set OLLAMA_API_KEY only if your server requires one."
        : "";
    return (
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4 pb-[max(1rem,var(--sab))] md:pb-4 space-y-4" data-testid="configure-provider-page">
        <div className="flex items-center justify-between gap-3">
          <button type="button" onClick={closeConfigure} className="inline-flex items-center gap-1 rounded-md border border-strong px-2 py-1.5 text-[10px] text-ink-secondary hover:text-ink-primary"><ArrowLeft className="h-3 w-3" />Back</button>
          <div className="text-right">
            <div className="text-[10px] uppercase tracking-wider text-ink-muted">configure provider</div>
            <div className="mt-0.5 text-[10px] text-ink-dim">{row.name}</div>
          </div>
        </div>
        {note ? <p className="rounded-md border border-danger/50 px-2.5 py-2 text-[11px] text-danger">{note}</p> : null}
        <section className="space-y-3 rounded-xl border border-strong bg-surface p-3" aria-label={`Configure ${displayName}`}>
          <div>
            <div className="text-[12px] font-medium text-ink-primary">{displayName}</div>
            <div className="mt-0.5 text-[10px] text-ink-dim">OpenAI-compatible endpoint settings</div>
          </div>
          <label className="block space-y-1">
            <span className="text-[10px] uppercase tracking-wider text-ink-dim">Display name</span>
            <input autoFocus value={configureForm.label} onChange={(e) => setConfigureForm((f) => ({ ...f, label: e.target.value }))} placeholder={displayName} aria-label="Configure display name" spellCheck={false} className={inputClass} />
          </label>
          <label className="block space-y-1">
            <span className="text-[10px] uppercase tracking-wider text-ink-dim">Base URL</span>
            <input value={configureForm.url} onChange={(e) => setConfigureForm((f) => ({ ...f, url: e.target.value }))} placeholder="base URL ending in /v1" aria-label="Configure base URL" spellCheck={false} className={inputClass} />
          </label>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-[10px] uppercase tracking-wider text-ink-dim">Key env var</span>
              <input value={configureForm.key_env} onChange={(e) => setConfigureForm((f) => ({ ...f, key_env: e.target.value }))} placeholder="optional" aria-label="Configure key env var" spellCheck={false} className={inputClass} />
            </label>
            <label className="block space-y-1">
              <span className="text-[10px] uppercase tracking-wider text-ink-dim">Default model</span>
              <input value={configureForm.model} onChange={(e) => setConfigureForm((f) => ({ ...f, model: e.target.value }))} placeholder="optional" aria-label="Configure default model" spellCheck={false} className={inputClass} />
            </label>
          </div>
          <label className="flex items-center gap-2 text-[11px] text-ink-secondary">
            <input type="checkbox" checked={configureForm.key_required} disabled={!keyEnv} onChange={(e) => setConfigureForm((f) => ({ ...f, key_required: e.target.checked }))} aria-label="Key required" className="h-3.5 w-3.5 accent-[rgb(var(--accent-rgb))]" />
            Key required
          </label>
          <label className="block space-y-1">
            <span className="text-[10px] uppercase tracking-wider text-ink-dim">API key {keyRequired ? "(required)" : "(optional)"}</span>
            <input type="password" value={configureKeyValue} onChange={(e) => setConfigureKeyValue(e.target.value)} placeholder={keyEnv ? `${keyEnv} value` : "set a key env var first"} aria-label="Configure API key" spellCheck={false} disabled={!keyEnv} className={`${inputClass} disabled:opacity-50`} />
          </label>
          {localKeyCopy ? <div className="text-[10px] text-ink-secondary">{localKeyCopy}</div> : null}
          {!localKeyCopy && keyEnv ? (
            <div className="text-[9px] text-ink-dim">stored in host vault, env fallback {keyEnv}</div>
          ) : null}
          <label className="flex items-center gap-2 text-[11px] text-ink-secondary">
            <input type="checkbox" checked={configureForm.auto_discover} disabled={!discoveryKnown} onChange={(e) => setConfigureForm((f) => ({ ...f, auto_discover: e.target.checked }))} aria-label="Auto-discover models" className="h-3.5 w-3.5 accent-[rgb(var(--accent-rgb))]" />
            Auto-discover models
          </label>
          {!discoveryKnown ? <div className="text-[9px] text-ink-dim">Model discovery metadata is unavailable on this relay; manual models are used.</div> : null}
          <label className="block space-y-1">
            <span className="text-[10px] uppercase tracking-wider text-ink-dim">Manual models</span>
            <textarea value={configureForm.models} onChange={(e) => setConfigureForm((f) => ({ ...f, models: e.target.value }))} placeholder="model ids, comma or newline separated" aria-label="Configure manual models" spellCheck={false} rows={4} className={`${inputClass} min-h-20 resize-y`} />
          </label>
          {row.models_error ? <div className="rounded-md border border-danger/50 px-2 py-1.5 text-[10px] text-danger">Model discovery error: {row.models_error}</div> : null}
          {probed?.status === "error" && probed.detail ? <div className="rounded-md border border-danger/50 px-2 py-1.5 text-[10px] text-danger">{probed.detail}</div> : null}
          {row.models_ts ? <div className="text-[9px] text-ink-dim">Model cache: {formatModelTimestamp(row.models_ts)}</div> : null}
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-subtle pt-3">
            <button type="button" onClick={() => void probe(row.name)} disabled={probeBusy === row.name} className="inline-flex items-center gap-1 rounded-md border border-strong px-3 py-2 text-[10px] text-ink-secondary hover:text-ink-primary disabled:opacity-40">
              {probeBusy === row.name ? <RefreshCw className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}Probe / Fetch models
            </button>
            <button type="button" onClick={() => void saveConfigure(row)} disabled={busy || !configureForm.url.trim()} className="rounded-md bg-accent px-4 py-2 text-[10px] text-accent-ink disabled:bg-hover disabled:text-ink-dim">{busy ? "saving…" : "Save"}</button>
          </div>
        </section>
      </div>
    );
  };

  if (configuringProvider) return renderConfigureSubpage();

  return (
    <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain p-4 pb-[max(1rem,var(--sab))] md:pb-4 space-y-5">
      <div className="flex items-center justify-between gap-3">
        <div>
          <div className="text-[10px] uppercase tracking-wider text-ink-muted">providers &amp; agents</div>
          <div className="mt-0.5 text-[10px] text-ink-dim">{stale ? "offline cache" : "host-scoped model access"}{instance.name ? ` · ${instance.name}` : ""}</div>
        </div>
      </div>
      {note ? <p className="rounded-md border border-danger/50 px-2.5 py-2 text-[11px] text-danger">{note}</p> : null}

      <section className="space-y-4" aria-label="Model Providers">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-[10px] uppercase tracking-wider text-ink-muted">Model Providers</div>
            <div className="mt-0.5 text-[10px] text-ink-dim">Klanker harness models and OpenAI-compatible endpoints</div>
          </div>
          {hiddenCount > 0 ? (
            <button type="button" onClick={() => void restoreHidden()} disabled={busy} className="inline-flex h-7 items-center gap-1 rounded-md border border-subtle px-2 text-[10px] text-ink-secondary hover:border-strong hover:text-ink-primary disabled:opacity-40">
              <RotateCcw className="h-3 w-3" />Restore defaults ({hiddenCount})
            </button>
          ) : null}
        </div>
        <div data-testid="model-provider-list" className="overflow-hidden rounded-xl border border-strong bg-surface divide-y divide-subtle">
          {providerListEntries.map((entry) => entry.type === "provider" ? renderModelProvider(entry.row) : renderPresetFallback(entry.preset))}
          {providerListEntries.length === 0 ? <div className="px-3 py-4 text-center text-[11px] text-ink-dim">no visible model providers</div> : null}
          {customProviderOpen ? (
            <div className="space-y-2 p-3" data-testid="custom-provider-form">
              <div className="grid gap-2 sm:grid-cols-2">
                <input value={customProviderForm.name} onChange={(e) => setCustomProviderForm((f) => ({ ...f, name: e.target.value }))} placeholder="myprovider" aria-label="Custom provider name" spellCheck={false} className={inputClass} />
                <input value={customProviderForm.label} onChange={(e) => setCustomProviderForm((f) => ({ ...f, label: e.target.value }))} placeholder="display name (optional)" aria-label="Custom provider label" spellCheck={false} className={inputClass} />
              </div>
              <div className="space-y-1">
                <input value={customProviderForm.url} onChange={(e) => setCustomProviderForm((f) => ({ ...f, url: e.target.value }))} placeholder="https://host.example/v1" aria-label="Custom provider base URL" spellCheck={false} className={inputClass} />
                <div className="text-[9px] text-ink-dim">base URL ending in /v1</div>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <input value={customProviderForm.key_env} onChange={(e) => setCustomProviderForm((f) => ({ ...f, key_env: e.target.value }))} placeholder="key env var (optional)" aria-label="Custom provider key env var" spellCheck={false} className={inputClass} />
                <input type="password" value={customProviderForm.api_key} onChange={(e) => setCustomProviderForm((f) => ({ ...f, api_key: e.target.value }))} placeholder={customProviderForm.key_env.trim() ? "API key (optional)" : "set a key env var first"} aria-label="Custom provider API key" spellCheck={false} disabled={!customProviderForm.key_env.trim()} className={`${inputClass} disabled:opacity-50`} />
              </div>
              <label className="flex items-center gap-2 text-[11px] text-ink-secondary">
                <input type="checkbox" checked={customProviderForm.auto_discover} onChange={(e) => setCustomProviderForm((f) => ({ ...f, auto_discover: e.target.checked }))} aria-label="Auto-discover models" className="h-3.5 w-3.5 accent-[rgb(var(--accent-rgb))]" />
                Auto-discover models
              </label>
              <input value={customProviderForm.model} onChange={(e) => setCustomProviderForm((f) => ({ ...f, model: e.target.value }))} placeholder="default model (optional)" aria-label="Custom provider default model" spellCheck={false} className={inputClass} />
              {!customProviderForm.auto_discover ? (
                <textarea value={customProviderForm.models} onChange={(e) => setCustomProviderForm((f) => ({ ...f, models: e.target.value }))} placeholder="manual model ids, comma or newline separated" aria-label="Custom provider manual models" spellCheck={false} rows={3} className={`${inputClass} min-h-16 resize-y`} />
              ) : null}
              <div className="text-[9px] text-ink-dim">key stored in host vault, never in the manifest</div>
              <button type="button" onClick={() => void submitCustomProvider()} disabled={busy || !customProviderForm.name.trim() || !customProviderForm.url.trim()} className="w-full rounded-xl bg-accent px-4 py-2.5 text-[11px] text-accent-ink disabled:bg-hover disabled:text-ink-dim">{busy ? "saving…" : "Add custom provider"}</button>
            </div>
          ) : null}
          <button
            type="button"
            data-testid="add-custom-provider-row"
            aria-expanded={customProviderOpen}
            onClick={() => setCustomProviderOpen((v) => !v)}
            className="flex min-h-11 w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-[11px] text-ink-secondary hover:bg-hover hover:text-ink-primary"
          >
            <span>+ Custom OpenAI-compatible</span>
            <ChevronDown className={`h-3.5 w-3.5 transition-transform ${customProviderOpen ? "rotate-180" : ""}`} />
          </button>
        </div>
      </section>

      <section className="space-y-2" aria-label="Coding Agents · ACP">
        <div>
          <div className="text-[10px] uppercase tracking-wider text-ink-muted">Coding Agents · ACP</div>
          <div className="mt-0.5 text-[10px] text-ink-dim">external coding agents; models stay agent-owned</div>
        </div>
        {agents.map(renderCodingAgent)}
        {agents.length === 0 ? <div className="text-[10px] text-ink-dim">no ACP agent catalog entries available</div> : null}
        <section className="rounded-xl border border-subtle bg-surface">
          <button type="button" onClick={() => setCustomAcpOpen((v) => !v)} className="flex w-full items-center justify-between px-3 py-2.5 text-left text-[11px] text-ink-secondary hover:text-ink-primary">
            <span>+ Custom ACP agent…</span><ChevronDown className={`h-3.5 w-3.5 transition-transform ${customAcpOpen ? "rotate-180" : ""}`} />
          </button>
          {customAcpOpen ? (
            <div className="space-y-2 border-t border-subtle p-3">
              <input value={customAcpForm.name} onChange={(e) => setCustomAcpForm((f) => ({ ...f, name: e.target.value }))} placeholder="acp.myagent" aria-label="Custom ACP agent name" spellCheck={false} className={inputClass} />
              <input value={customAcpForm.label} onChange={(e) => setCustomAcpForm((f) => ({ ...f, label: e.target.value }))} placeholder="display name (optional)" aria-label="Custom ACP agent display name" spellCheck={false} className={inputClass} />
              <input value={customAcpForm.command} onChange={(e) => setCustomAcpForm((f) => ({ ...f, command: e.target.value }))} placeholder='spawn command, e.g. "my-agent acp"' aria-label="Custom ACP agent command" spellCheck={false} className={inputClass} />
              <button type="button" onClick={() => void submitCustomAcp()} disabled={busy || !customAcpForm.name.trim() || !customAcpForm.command.trim()} className="w-full rounded-xl bg-accent px-4 py-2.5 text-[11px] text-accent-ink disabled:bg-hover disabled:text-ink-dim">{busy ? "saving…" : "Add custom ACP agent"}</button>
            </div>
          ) : null}
        </section>
      </section>
    </div>
  );
}
