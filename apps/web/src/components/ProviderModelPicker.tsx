import { useEffect, useRef, useState, type ReactNode } from "react";
import { Bot, Check, ChevronDown, Group, RefreshCw, Star } from "lucide-react";
import type { ModelPick, ProviderRow } from "../types/klanker";
import { groupRows, isStarred, parseFreeId, pickerRows, picksEqual, splitProviderRows, type PickRow } from "../providerPicker";
import { modelDisplayName, providerDisplayName } from "../providerDisplay";
import { defaultFamilyModel, effortLabel, groupEffortFamilies, splitEffortSuffix, type EffortFamilyGroup } from "../modelEffort";
import { readReasoningLevel, writeReasoningLevel, type ReasoningLevel } from "../services/turnMode";
import { Popover } from "./ui/Popover";

/**
 * The one model/agent picker. Klanker LLM models stay in MODELS; external
 * ACP coding agents get their own section with expandable agent-owned models.
 */
export function ProviderModelPicker({
  providers,
  favorites,
  pick,
  stale = false,
  disabled = false,
  placement = "header",
  onPick,
  onStar,
  onRefresh,
  onOpenSettings,
}: {
  providers: ProviderRow[];
  favorites: ModelPick[];
  pick?: ModelPick;
  /** rows came from the offline cache — show the stale hint. */
  stale?: boolean;
  /** Bound host unreachable — cached rows stay inspectable, but every
   *  model mutation is read-only until the host comes back (klanker#115). */
  disabled?: boolean;
  placement?: "header" | "composer";
  onPick: (p: ModelPick) => void;
  onStar: (p: ModelPick, star: boolean) => void;
  onRefresh?: () => void;
  onOpenSettings?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [grouped, setGrouped] = useState(false);
  const [expandedAgents, setExpandedAgents] = useState<Record<string, boolean>>({});
  const [reasoning, setReasoning] = useState<ReasoningLevel>(() => readReasoningLevel());
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setFilter("");
      setExpandedAgents({});
      window.setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  const { llmProviders, acpProviders } = splitProviderRows(providers);
  const llmPicked = pickerRows(llmProviders, favorites, filter);
  const acpPicked = pickerRows(acpProviders, favorites, filter);
  const favoriteMap = new Map<string, PickRow>();
  for (const row of [...llmPicked.favorites, ...acpPicked.favorites]) {
    const key = `${row.provider} ${row.model}`;
    if (!favoriteMap.has(key)) favoriteMap.set(key, row);
  }
  const favRows = [...favoriteMap.values()];
  const rows = llmPicked.rows;
  const searching = !!filter.trim();
  const agentEntries = acpProviders
    .map((provider) => ({ provider, rows: pickerRows([provider], [], filter).rows }))
    .filter((entry) => entry.rows.length > 0);

  const active = !!(pick?.provider || pick?.model);
  const isAcpPick = !!pick?.provider?.toLowerCase().startsWith("acp.");
  const acpAgentLabel = pick?.provider ? providerDisplayName(pick.provider) : "";
  // W23: effort-suffixed wire ids (`swe-2-1-high`) display as their base
  // (`swe-2-1`) with the effort as a subtle tag — the exact id stays on the wire.
  const pickEffort = pick?.model ? splitEffortSuffix(pick.model) : null;
  const pickModelLabel = pick?.model
    ? modelDisplayName(pickEffort ? pickEffort.base : pick.model, pick.provider).primary
    : "";
  const effortTag = pickEffort
    ? effortLabel(pickEffort.effort)
    : !isAcpPick && pick?.model && reasoning !== "auto"
      ? effortLabel(reasoning)
      : "";
  const shortLabel = isAcpPick
    ? pick?.model
      ? `${acpAgentLabel} · ${pickModelLabel}`
      : acpAgentLabel
    : pick?.model
      ? pickModelLabel
      : pick?.provider
        ? providerDisplayName(pick.provider)
        : "Auto";
  const fullLabel = pick?.provider
    ? `${pick.provider}${pick.model ? `:${pick.model}` : ""}`
    : pick?.model || "workspace default";

  const commit = (p: ModelPick) => {
    if (disabled) return;
    onPick(p);
    setOpen(false);
  };
  const commitFreeId = () => {
    const parsed = parseFreeId(filter, providers, pick?.provider || "");
    if (parsed) commit(parsed);
  };

  const primaryFor = (row: PickRow): string => {
    if (row.isDefault && !row.displayModel) {
      const name = providerDisplayName(row.provider);
      return row.provider.toLowerCase().startsWith("acp.") ? `${name} (default)` : name;
    }
    const raw = row.displayModel || row.model;
    const eff = splitEffortSuffix(raw);
    return modelDisplayName(eff ? eff.base : raw, row.provider).primary;
  };

  const renderRow = (row: PickRow, showProvider: boolean, trailingAction?: ReactNode) => {
    const selected = picksEqual(pick, row);
    const starred = isStarred(row, favorites);
    const rawModel = row.displayModel || row.model;
    const rawId = `${row.provider}:${rawModel}`;
    const soloEffort = splitEffortSuffix(rawModel);
    return (
      <div key={`${row.provider} ${row.model}`} className="group flex items-center gap-1 px-1">
        <button
          type="button"
          onClick={() => commit({ provider: row.provider, model: row.model })}
          disabled={disabled}
          title={disabled ? "Host offline — model switching is read-only" : rawId}
          className={`flex min-h-11 min-w-0 md:min-h-9 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left ${
            selected
              ? "bg-elevated text-ink-primary"
              : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
          } ${disabled ? "cursor-not-allowed opacity-60 hover:bg-transparent hover:text-ink-secondary" : ""}`}
        >
          <span className="w-3.5 shrink-0 text-center">{selected && <Check className="h-3.5 w-3.5" />}</span>
          {row.provider.toLowerCase().startsWith("acp.") ? <Bot className="h-3.5 w-3.5 shrink-0 text-ink-muted" /> : null}
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-primary">{primaryFor(row)}</span>
          {soloEffort ? (
            <span className="shrink-0 rounded border border-subtle px-1.5 py-0.5 text-[9px] text-ink-dim" data-testid="effort-tag">
              {effortLabel(soloEffort.effort)}
            </span>
          ) : null}
          {showProvider ? (
            <span className="shrink-0 rounded border border-subtle bg-surface px-1.5 py-0.5 text-[10px] text-ink-muted">
              {providerDisplayName(row.provider)}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          title={disabled ? "Host offline — starring is read-only" : starred ? "unstar" : "star"}
          aria-label={starred ? `Unstar ${rawId}` : `Star ${rawId}`}
          disabled={disabled}
          onClick={() => onStar({ provider: row.provider, model: row.model }, !starred)}
          className={`inline-flex h-10 w-9 shrink-0 md:h-8 md:w-7 items-center justify-center rounded-md ${
            starred ? "text-ink-primary" : "text-ink-dim opacity-100 md:opacity-0 md:group-hover:opacity-100 hover:text-ink-primary"
          } ${disabled ? "cursor-not-allowed opacity-40 hover:text-ink-dim" : ""}`}
        >
          <Star className="h-3.5 w-3.5" fill={starred ? "currentColor" : "none"} />
        </button>
        {trailingAction}
      </div>
    );
  };

  /** One row per effort family (`swe-2-1` covering `-low/-medium/-high`):
   *  the base name commits the sensible default variant, the inline effort
   *  pills commit the exact wire model id (`swe-2-1-high`). */
  const renderFamily = (family: EffortFamilyGroup<PickRow>, showProvider: boolean) => {
    const inFamily = family.variants.find((v) => v.model === pick?.model && family.provider === pick?.provider);
    const selected = !!inFamily;
    const fallbackModel = defaultFamilyModel(family, undefined);
    const starRow = family.variants.find((v) => v.model === (inFamily?.model || fallbackModel))?.row || family.variants[0]?.row;
    const starred = starRow ? isStarred(starRow, favorites) : false;
    const rawId = `${family.provider}:${family.base}-<effort>`;
    return (
      <div key={`${family.provider} ${family.base}`} className="group flex items-center gap-1 px-1" data-testid={`effort-family-${family.base}`}>
        <div className={`flex min-h-11 min-w-0 md:min-h-9 flex-1 items-center gap-1 rounded-md py-0.5 pl-2 pr-1 ${selected ? "bg-elevated" : ""}`}>
          <button
            type="button"
            onClick={() => commit({ provider: family.provider, model: inFamily?.model || fallbackModel })}
            disabled={disabled}
            title={disabled ? "Host offline — model switching is read-only" : rawId}
            className={`flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-1 text-left ${
              selected ? "text-ink-primary" : "text-ink-secondary hover:text-ink-primary"
            } ${disabled ? "cursor-not-allowed opacity-60" : ""}`}
          >
            <span className="w-3.5 shrink-0 text-center">{selected && <Check className="h-3.5 w-3.5" />}</span>
            {family.provider.toLowerCase().startsWith("acp.") ? <Bot className="h-3.5 w-3.5 shrink-0 text-ink-muted" /> : null}
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-primary">
              {modelDisplayName(family.base, family.provider).primary}
            </span>
            {showProvider ? (
              <span className="shrink-0 rounded border border-subtle bg-surface px-1.5 py-0.5 text-[10px] text-ink-muted">
                {providerDisplayName(family.provider)}
              </span>
            ) : null}
          </button>
          <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-subtle p-0.5" data-testid="effort-picker" role="radiogroup" aria-label="Model effort">
            {family.variants.map((v) => {
              const on = v.model === (inFamily?.model || "");
              return (
                <button
                  key={v.model}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  data-effort={v.effort}
                  data-model={v.model}
                  disabled={disabled}
                  title={v.model}
                  onClick={() => commit({ provider: family.provider, model: v.model })}
                  className={`flex h-6 items-center rounded-full px-2 text-[9px] font-mono transition-colors ${
                    on ? "bg-accent text-accent-ink" : "text-ink-dim hover:bg-hover hover:text-ink-primary"
                  } ${disabled ? "cursor-not-allowed opacity-40" : ""}`}
                >
                  {effortLabel(v.effort)}
                </button>
              );
            })}
          </span>
        </div>
        {starRow ? (
          <button
            type="button"
            title={disabled ? "Host offline — starring is read-only" : starred ? "unstar" : "star"}
            aria-label={starred ? `Unstar ${family.provider}:${starRow.model}` : `Star ${family.provider}:${starRow.model}`}
            disabled={disabled}
            onClick={() => onStar({ provider: starRow.provider, model: starRow.model }, !starred)}
            className={`inline-flex h-10 w-9 shrink-0 md:h-8 md:w-7 items-center justify-center rounded-md ${
              starred ? "text-ink-primary" : "text-ink-dim opacity-100 md:opacity-0 md:group-hover:opacity-100 hover:text-ink-primary"
            } ${disabled ? "cursor-not-allowed opacity-40 hover:text-ink-dim" : ""}`}
          >
            <Star className="h-3.5 w-3.5" fill={starred ? "currentColor" : "none"} />
          </button>
        ) : null}
      </div>
    );
  };

  const renderEntries = (list: PickRow[], showProvider: boolean): ReactNode =>
    groupEffortFamilies(list).map((entry) =>
      entry.type === "family" ? renderFamily(entry, showProvider) : renderRow(entry.row, showProvider),
    );

  const renderAgent = (provider: ProviderRow, agentRows: PickRow[]) => {
    const label = providerDisplayName(provider);
    const probedModels = (provider.models ?? []).filter((m) => m && m.trim());
    const hasModels = probedModels.length > 0;
    const activeAgent = pick?.provider === provider.name;
    const expanded = searching || (expandedAgents[provider.name] ?? activeAgent);
    const count = probedModels.length;

    if (!hasModels) {
      const defaultRow = agentRows[0];
      if (!defaultRow) return null;
      return (
        <div key={provider.name} className="py-0.5" data-acp-agent={provider.name}>
          {renderRow(
            defaultRow,
            false,
            onRefresh ? (
              <button
                type="button"
                onClick={onRefresh}
                disabled={disabled}
                className="mr-1 inline-flex h-7 shrink-0 items-center rounded-md border border-subtle px-1.5 text-[9px] text-ink-muted hover:border-strong hover:text-ink-primary disabled:opacity-40"
              >
                Load models
              </button>
            ) : undefined,
          )}
          {provider.error ? <div className="px-3 pb-1 text-[10px] text-danger">{provider.error}</div> : null}
        </div>
      );
    }

    return (
      <div key={provider.name} className="py-0.5" data-acp-agent={provider.name}>
        <div className="flex items-center gap-1 px-1">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpandedAgents((cur) => ({ ...cur, [provider.name]: !(expandedAgents[provider.name] ?? activeAgent) }))}
            className="flex min-h-11 min-w-0 md:min-h-9 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-ink-secondary hover:bg-hover hover:text-ink-primary"
          >
            <Bot className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
            <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink-primary">{label}</span>
            <span className="shrink-0 rounded border border-subtle bg-surface px-1.5 py-0.5 text-[9px] uppercase text-ink-muted">ACP</span>
            <span className="shrink-0 rounded border border-subtle px-1.5 py-0.5 text-[9px] text-ink-muted">{count} {count === 1 ? "model" : "models"}</span>
            <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-ink-dim transition-transform ${expanded ? "rotate-180" : ""}`} />
          </button>
        </div>
        {provider.error ? <div className="px-3 pb-1 text-[10px] text-danger">{provider.error}</div> : null}
        {expanded ? (
          <div className="max-h-80 overflow-y-auto overscroll-y-contain" data-testid={`acp-models-${provider.name}`}>
            {renderEntries(agentRows, false)}
          </div>
        ) : null}
      </div>
    );
  };

  const noRows = rows.length === 0 && favRows.length === 0 && agentEntries.length === 0;

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      widthClass="w-[400px] max-w-[92vw]"
      side={placement === "composer" ? "top" : "bottom"}
      align="end"
      trigger={
        <button
          type="button"
          aria-disabled={disabled || undefined}
          aria-label="Choose provider and model"
          title={disabled ? `Host offline — ${fullLabel} (read-only)` : fullLabel}
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 text-[11px] outline-none transition-colors ${
            placement === "composer"
              ? "h-11 min-w-0 max-w-none flex-1 md:h-8 md:max-w-[220px] md:flex-none"
              : "h-8 max-w-[220px]"
          } ${
            disabled
              ? "border-subtle text-ink-dim cursor-pointer"
              : active
                ? "border-subtle text-ink-primary cursor-pointer hover:border-strong hover:bg-hover"
                : "border-subtle text-ink-secondary cursor-pointer hover:border-strong hover:bg-hover hover:text-ink-primary"
          }`}
        >
          {stale ? <RefreshCw className="h-3 w-3 shrink-0 text-ink-dim" /> : null}
          {isAcpPick ? <Bot className="h-3 w-3 shrink-0 text-ink-secondary" /> : null}
          <span className="min-w-0 truncate font-mono">{shortLabel}</span>
          {effortTag ? <span className="shrink-0 font-mono text-ink-dim" data-testid="trigger-effort-tag">&nbsp;· {effortTag}</span> : null}
          <ChevronDown className="h-3 w-3 shrink-0 text-ink-dim" />
        </button>
      }
    >
      <div className="flex items-center gap-1 border-b border-subtle p-2">
        <input
          ref={inputRef}
          value={filter}
          spellCheck={false}
          placeholder="Search models or agents…"
          aria-label="Search models or agents"
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitFreeId();
            }
          }}
          className="w-full min-w-0 rounded-md border border-subtle bg-elevated px-2 py-1.5 text-ink-primary outline-none hover:border-strong focus:border-strong"
        />
        {onRefresh ? (
          <button
            type="button"
            title="Refresh providers"
            aria-label="Refresh providers"
            disabled={disabled}
            onClick={onRefresh}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-strong text-ink-muted hover:text-ink-primary disabled:opacity-40"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        ) : null}
        <button
          type="button"
          title={grouped ? "flat list" : "group by provider"}
          aria-label="Group by provider"
          aria-pressed={grouped}
          onClick={() => setGrouped((v) => !v)}
          className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border ${
            grouped
              ? "border-accent text-ink-primary"
              : "border-strong text-ink-muted hover:text-ink-primary"
          }`}
        >
          <Group className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="max-h-80 overflow-y-auto overscroll-y-contain py-1">
        <div className="px-1">
          <button
            type="button"
            onClick={() => commit({ provider: "", model: "" })}
            disabled={disabled}
            title={disabled ? "Host offline — model switching is read-only" : "workspace default"}
            className={`flex min-h-11 w-full md:min-h-9 items-center gap-2 rounded-md px-2 py-1.5 text-left ${
              !active ? "bg-elevated text-ink-primary" : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
            } ${disabled ? "cursor-not-allowed opacity-60 hover:bg-transparent hover:text-ink-secondary" : ""}`}
          >
            <span className="w-3.5 shrink-0 text-center">{!active && <Check className="h-3.5 w-3.5" />}</span>
            <span className="font-mono text-[12px]">workspace default</span>
          </button>
        </div>

        {(disabled || stale) && (
          <div className="mx-2 mt-2 rounded-md border border-subtle bg-elevated px-2 py-1.5 text-[10px] text-ink-secondary" data-testid="offline-provider-banner">
            <div>Host offline — {providers.length ? "showing cached models" : "no cached models"}</div>
            {disabled ? <div className="text-ink-muted">Read-only until the host reconnects.</div> : null}
          </div>
        )}

        {favRows.length > 0 && (
          <>
            <div className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">
              favorites
            </div>
            {favRows.map((r) => renderRow(r, true))}
          </>
        )}

        {rows.length > 0 ? (
          grouped ? (
            <>
              <div className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">MODELS</div>
              {groupRows(rows).map((g) => (
                <div key={g.provider}>
                  <div className="flex items-center gap-2 px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">
                    <span className="truncate">{providerDisplayName(g.provider)}</span>
                    {g.error && <span className="truncate normal-case text-ink-secondary">⚠ {g.error}</span>}
                  </div>
                  {renderEntries(g.rows, false)}
                </div>
              ))}
            </>
          ) : (
            <>
              <div className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">MODELS</div>
              {renderEntries(rows, true)}
            </>
          )
        ) : null}

        {agentEntries.length > 0 ? (
          <>
            <div className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">CODING AGENTS · ACP</div>
            {agentEntries.map(({ provider, rows: agentRows }) => renderAgent(provider, agentRows))}
          </>
        ) : null}

        {noRows && (
          <div className="px-3 py-3 text-ink-dim">
            {filter ? (disabled ? "no match — host offline, free ids are read-only" : "no match — enter keeps it as a free id") : disabled ? "host offline — no cached models" : "no providers"}
          </div>
        )}
      </div>

      {!isAcpPick && (
        <div className="border-t border-subtle px-3 py-2" data-testid="reasoning-effort-section">
          <div className="pb-1.5 text-[10px] uppercase tracking-wider text-ink-muted">Reasoning effort</div>
          <div className="flex flex-wrap items-center gap-1" role="radiogroup" aria-label="Reasoning effort">
            {(["auto", "off", "low", "medium", "high"] as const).map((level) => {
              const on = reasoning === level;
              return (
                <button
                  key={level}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  data-effort-level={level}
                  onClick={() => {
                    writeReasoningLevel(level);
                    setReasoning(level);
                  }}
                  className={`inline-flex h-7 items-center rounded-full border px-2.5 text-[10px] font-mono transition-colors ${
                    on
                      ? "border-accent bg-accent text-accent-ink"
                      : "border-subtle text-ink-secondary hover:border-strong hover:bg-hover hover:text-ink-primary"
                  }`}
                >
                  {level === "auto" ? "Auto" : effortLabel(level)}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="border-t border-subtle p-1.5">
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            onOpenSettings?.();
          }}
          className="flex min-h-10 w-full items-center rounded-md px-2 text-left text-[11px] md:min-h-8 text-ink-secondary hover:bg-hover hover:text-ink-primary"
        >
          + Manage providers & agents
        </button>
      </div>
    </Popover>
  );
}
