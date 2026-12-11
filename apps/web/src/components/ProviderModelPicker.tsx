import { useEffect, useRef, useState, type ReactNode } from "react";
import { Bot, Check, ChevronDown, RefreshCw, Star } from "lucide-react";
import { Select } from "./ui/Select";
import type { ModelPick, ProviderRow } from "../types/klanker";
import { groupRows, isStarred, parseFreeId, pickerEligible, pickerRows, picksEqual, splitProviderRows, type PickRow } from "../providerPicker";
import { modelDisplayName, providerDisplayName } from "../providerDisplay";
import {
  EFFORT_SUFFIXES,
  effortLabel,
  groupEffortFamilies,
  readModelEffort,
  splitEffortSuffix,
  writeModelEffort,
  type EffortFamilyEntry,
  type EffortFamilyGroup,
  type EffortSuffix,
} from "../modelEffort";
import { readAcpPref, readReasoningLevel, writeAcpPref, writeReasoningLevel, type ReasoningLevel } from "../services/turnMode";
import { useLongPress } from "../hooks/useLongPress";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { AdaptivePopover } from "./ui/AdaptivePopover";

type EffortMenuTarget =
  | { kind: "family"; family: EffortFamilyGroup<PickRow> }
  | { kind: "llm"; row: PickRow }
  | { kind: "acp"; provider: ProviderRow; row?: PickRow };

const REASONING_MENU_LEVELS: Exclude<ReasoningLevel, "auto">[] = ["off", "low", "medium", "high"];

const isAcpName = (provider: string) => provider.toLowerCase().startsWith("acp.");

/**
 * The one model/agent picker. Klanker LLM models stay in MODELS; external
 * ACP coding agents get their own section with expandable agent-owned models.
 * Effort selection is a dropdown-in-dropdown (W25): right-click / long-press
 * a row opens a small context menu with the thinking levels, a plain click
 * activates the row with the per-model remembered effort.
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
  const [effortDrill, setEffortDrill] = useState<EffortMenuTarget | null>(null);
  const [sheetMode, setSheetMode] = useState(false);
  const sheetModeRef = useRef(false);
  const [expandedAgents, setExpandedAgents] = useState<Record<string, boolean>>({});
  const [reasoning, setReasoning] = useState<ReasoningLevel>(() => readReasoningLevel());
  const [, bumpAcpPrefTick] = useState(0);
  const [autoLoadingAcp, setAutoLoadingAcp] = useState(false);
  const autoProbedAcpRef = useRef<Set<string>>(new Set());
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const inputRef = useRef<HTMLInputElement>(null);
  const { openMenu } = useContextMenu();

  useEffect(() => {
    if (open) {
      setFilter("");
      setEffortDrill(null);
      setExpandedAgents({});
      window.setTimeout(() => {
        if (!sheetModeRef.current) inputRef.current?.focus();
      }, 0);
    }
  }, [open]);

  const searching = !!filter.trim();
  const { acpProviders } = splitProviderRows(providers);

  // Auto-probe installed ACP agents whose model list has not been cached yet
  // when the picker opens (once per agent per mount so empty results never loop).
  const unprobedAcpKey = acpProviders
    .filter((p) => !p.error && (p.models ?? []).filter((m) => m && m.trim()).length === 0)
    .map((p) => p.name)
    .sort()
    .join(",");

  useEffect(() => {
    if (!open || disabled || !onRefreshRef.current || !unprobedAcpKey) return;
    const names = unprobedAcpKey.split(",").filter(Boolean);
    const fresh = names.filter((name) => !autoProbedAcpRef.current.has(name));
    if (fresh.length === 0) return;
    for (const name of fresh) autoProbedAcpRef.current.add(name);
    setAutoLoadingAcp(true);
    onRefreshRef.current();
    const timer = window.setTimeout(() => setAutoLoadingAcp(false), 12_000);
    return () => window.clearTimeout(timer);
  }, [open, disabled, unprobedAcpKey]);

  useEffect(() => {
    if (!autoLoadingAcp) return;
    if (!unprobedAcpKey) setAutoLoadingAcp(false);
  }, [autoLoadingAcp, unprobedAcpKey]);
  const acpProviderNames = new Set(acpProviders.map((provider) => provider.name));
  const allPicked = pickerRows(providers, favorites, filter);
  const favRows = allPicked.favorites;
  const browsingRows = searching ? [] : allPicked.rows.filter((row) => !acpProviderNames.has(row.provider));
  // Search is one flat ranked result surface across LLM rows and ACP rows;
  // starred rows stay on top and provider badges replace the group headers.
  const flatSearchRows = searching ? [...allPicked.favorites, ...allPicked.rows] : [];
  const agentEntries = searching
    ? []
    : acpProviders
      .map((provider) => {
        // Effort families need the provider's complete model list. The shared
        // browsing tail is favorite-deduped, so using it here can degrade a
        // family to a plain ACP row once variants are starred.
        const rows = pickerRows([provider], [], "").rows;
        const entries = groupEffortFamilies(rows).filter((entry) =>
          entry.type === "family" || !isStarred(entry.row, favorites)
        );
        return { provider, rows, entries };
      })
      .filter((entry) => entry.entries.length > 0);

  const active = !!(pick?.provider || pick?.model);
  const isAcpPick = !!pick?.provider?.toLowerCase().startsWith("acp.");
  const acpAgentLabel = pick?.provider ? providerDisplayName(pick.provider) : "";
  // W23: effort-suffixed wire ids (`swe-2-1-high`) display as their base
  // (`swe-2-1`) with the effort as a subtle tag — the exact id stays on the wire.
  const pickEffort = pick?.model ? splitEffortSuffix(pick.model) : null;
  const pickModelLabel = pick?.model
    ? modelDisplayName(pickEffort ? pickEffort.base : pick.model, pick.provider).primary
    : "";
  // For ACP picks the tag is the *session* effort (thought_level), seeded by
  // the model id's effort suffix — it must never contradict the drill select.
  const pickProviderRow = pick?.provider ? providers.find((p) => p.name === pick.provider) : undefined;
  const acpThoughtLevels = isAcpPick ? (pickProviderRow?.thought_levels ?? []) : [];
  const acpEffort = isAcpPick
    ? readAcpPref(pick?.provider || "").thought_level ||
      (pickEffort && acpThoughtLevels.includes(pickEffort.effort) ? pickEffort.effort : "") ||
      pickProviderRow?.thought_level ||
      acpThoughtLevels[0] ||
      ""
    : "";
  const effortTag = isAcpPick
    ? effortLabel(acpEffort || pickEffort?.effort || "")
    : pickEffort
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
    // Per-model effort memory: any exact effort-variant activation is the
    // user's last chosen effort for that family; a standard provider pick
    // restores its remembered reasoning level into the global wire key.
    if (p.model) {
      const split = splitEffortSuffix(p.model);
      if (split) writeModelEffort(`${p.provider}:${split.base}`, split.effort);
    }
    if (p.provider && !isAcpName(p.provider)) {
      const saved = readModelEffort(`${p.provider}:${p.model}`);
      if (saved === "off" || saved === "low" || saved === "medium" || saved === "high") {
        writeReasoningLevel(saved);
        setReasoning(saved);
      }
    }
    onPick(p);
    setOpen(false);
  };
  const parsedFreeId = searching ? parseFreeId(filter, providers, pick?.provider || "") : null;
  const freeIdBlockedProvider = parsedFreeId?.provider
    ? providers.find((provider) => provider.name === parsedFreeId.provider && !pickerEligible(provider))
    : undefined;
  const commitFreeId = () => {
    if (!parsedFreeId || freeIdBlockedProvider) return;
    commit(parsedFreeId);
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

  /** The variant a plain click on the family row would activate: the
   *  remembered effort when still offered, then the current pick inside the
   *  family, then medium, then the first variant. */
  const effectiveFamilyVariant = (family: EffortFamilyGroup<PickRow>) => {
    const inFamily =
      pick?.provider === family.provider ? family.variants.find((v) => v.model === pick?.model) : undefined;
    const saved = readModelEffort(`${family.provider}:${family.base}`);
    const savedVariant = saved ? family.variants.find((v) => v.effort === saved) : undefined;
    if (savedVariant) return savedVariant;
    if (inFamily) return inFamily;
    return family.variants.find((v) => v.effort === "medium") || family.variants[0];
  };

  const canonicalVariants = (family: EffortFamilyGroup<PickRow>) =>
    [...family.variants].sort((a, b) => EFFORT_SUFFIXES.indexOf(a.effort) - EFFORT_SUFFIXES.indexOf(b.effort));

  // Mode is owned by the composer pill; the drill only carries thought/speed.
  const setAcpField = (provider: ProviderRow, field: "thought_level" | "speed", value: string) => {
    if (!value) return;
    writeAcpPref(provider.name, { [field]: value });
    bumpAcpPrefTick((t) => t + 1);
  };

  const menuItemsFor = (target: EffortMenuTarget): ContextMenuItem[] => {
    if (target.kind === "family") {
      const effective = effectiveFamilyVariant(target.family);
      return canonicalVariants(target.family).map((v) => ({
        id: `effort-${v.effort}`,
        label: effortLabel(v.effort),
        icon: v.model === effective?.model ? <Check className="h-3 w-3" /> : undefined,
        onSelect: () => {
          writeModelEffort(`${target.family.provider}:${target.family.base}`, v.effort);
          commit({ provider: target.family.provider, model: v.model });
        },
      }));
    }
    if (target.kind !== "llm") return [];
    const row = target.row;
    const key = `${row.provider}:${row.model}`;
    const saved = readModelEffort(key);
    return REASONING_MENU_LEVELS.map((level) => ({
      id: `reasoning-${level}`,
      label: effortLabel(level),
      icon: saved === level ? <Check className="h-3 w-3" /> : undefined,
      onSelect: () => {
        writeModelEffort(key, level);
        writeReasoningLevel(level);
        setReasoning(level);
        commit({ provider: row.provider, model: row.model });
      },
    }));
  };

  const openTargetMenuAt = (target: EffortMenuTarget, x: number, y: number) => {
    if (disabled) return;
    // ACP agent options are a drill panel, not a flat menu — mode/thinking/
    // speed each need an option list a context menu cannot carry.
    if (target.kind === "acp") {
      setEffortDrill(target);
      return;
    }
    // Long-press inside an already-open touch sheet drills in place. Opening
    // a second sheet here would trap the model picker underneath it.
    if (open && sheetMode) {
      setEffortDrill(target);
      return;
    }
    openMenu({ clientX: x, clientY: y, pointerType: "touch", preventDefault: () => {}, stopPropagation: () => {} }, menuItemsFor(target));
  };

  const bindLongPress = useLongPress<EffortMenuTarget>((target, point) => {
    openTargetMenuAt(target, point.x, point.y);
  });

  /** Row gestures for targets with an effort menu: right-click (desktop) and
   *  long-press (touch) open the level dropdown next to the row. */
  const effortMenuProps = (target: EffortMenuTarget | null) =>
    target
      ? {
          onContextMenu: (e: React.MouseEvent) => {
            if (disabled) {
              e.preventDefault();
              return;
            }
            if (target.kind === "acp") {
              e.preventDefault();
              setEffortDrill(target);
              return;
            }
            openMenu(e, menuItemsFor(target));
          },
          ...bindLongPress(target),
        }
      : {};

  const renderRow = (row: PickRow, showProvider: boolean, trailingAction?: ReactNode, acpProvider?: ProviderRow) => {
    const selected = picksEqual(pick, row);
    const starred = isStarred(row, favorites);
    const rawModel = row.displayModel || row.model;
    const rawId = `${row.provider}:${rawModel}`;
    const soloEffort = splitEffortSuffix(rawModel);
    const isAcp = isAcpName(row.provider);
    // Favorites and flat search rows render outside the agent section — resolve
    // the provider row by name so the options drill gesture works there too.
    const acpRow = isAcp ? acpProvider ?? providers.find((p) => p.name === row.provider) : undefined;
    const savedReasoning = !isAcp ? readModelEffort(`${row.provider}:${row.model}`) : "";
    const reasoningBadge =
      savedReasoning === "off" || savedReasoning === "low" || savedReasoning === "medium" || savedReasoning === "high"
        ? effortLabel(savedReasoning)
        : "";
    return (
      <div key={`${row.provider} ${row.model}`} className="group flex items-center gap-1 px-1">
        <button
          type="button"
          onClick={() => commit({ provider: row.provider, model: row.model })}
          disabled={disabled}
          title={disabled ? "Host offline — model switching is read-only" : rawId}
          {...effortMenuProps(isAcp ? (acpRow ? { kind: "acp", provider: acpRow, row } : null) : { kind: "llm", row })}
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
          ) : reasoningBadge ? (
            <span className="shrink-0 rounded border border-subtle px-1.5 py-0.5 text-[9px] text-ink-dim" data-testid="effort-tag">
              {reasoningBadge}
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
          className={`inline-flex h-11 w-11 shrink-0 md:h-8 md:w-7 items-center justify-center rounded-md ${
            starred ? "text-ink-primary" : "text-ink-dim opacity-100 md:opacity-0 md:group-hover:opacity-100 hover:text-ink-primary"
          } ${disabled ? "cursor-not-allowed opacity-40 hover:text-ink-dim" : ""}`}
        >
          <Star className="h-3.5 w-3.5" fill={starred ? "currentColor" : "none"} />
        </button>
        {trailingAction}
      </div>
    );
  };

  /** One row per effort family (`swe-2-1` covering `-low/-medium/-high`): a
   *  plain click commits the remembered effort's exact wire id, right-click /
   *  long-press opens the effort dropdown next to the row (W25). */
  const renderFamily = (family: EffortFamilyGroup<PickRow>, showProvider: boolean) => {
    const inFamily = family.variants.find((v) => v.model === pick?.model && family.provider === pick?.provider);
    const selected = !!inFamily;
    const effective = effectiveFamilyVariant(family);
    const starRow = family.variants.find((v) => v.model === (effective?.model || ""))?.row || family.variants[0]?.row;
    const starred = starRow ? isStarred(starRow, favorites) : false;
    const rawId = `${family.provider}:${family.base}-<effort>`;
    return (
      <div key={`${family.provider} ${family.base}`} className="group flex items-center gap-1 px-1" data-testid={`effort-family-${family.base}`}>
        <button
          type="button"
          onClick={() => effective && commit({ provider: family.provider, model: effective.model })}
          disabled={disabled}
          title={disabled ? "Host offline — model switching is read-only" : rawId}
          {...effortMenuProps({ kind: "family", family })}
          className={`flex min-h-11 min-w-0 md:min-h-9 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left ${
            selected
              ? "bg-elevated text-ink-primary"
              : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
          } ${disabled ? "cursor-not-allowed opacity-60 hover:bg-transparent hover:text-ink-secondary" : ""}`}
        >
          <span className="w-3.5 shrink-0 text-center">{selected && <Check className="h-3.5 w-3.5" />}</span>
          {family.provider.toLowerCase().startsWith("acp.") ? <Bot className="h-3.5 w-3.5 shrink-0 text-ink-muted" /> : null}
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-primary">
            {modelDisplayName(family.base, family.provider).primary}
          </span>
          {effective ? (
            <span className="shrink-0 rounded border border-subtle px-1.5 py-0.5 text-[9px] text-ink-dim" data-testid="effort-tag">
              {effortLabel(effective.effort)}
            </span>
          ) : null}
          {showProvider ? (
            <span className="shrink-0 rounded border border-subtle bg-surface px-1.5 py-0.5 text-[10px] text-ink-muted">
              {providerDisplayName(family.provider)}
            </span>
          ) : null}
        </button>
        {starRow ? (
          <button
            type="button"
            title={disabled ? "Host offline — starring is read-only" : starred ? "unstar" : "star"}
            aria-label={starred ? `Unstar ${family.provider}:${starRow.model}` : `Star ${family.provider}:${starRow.model}`}
            disabled={disabled}
            onClick={() => onStar({ provider: starRow.provider, model: starRow.model }, !starred)}
            className={`inline-flex h-11 w-11 shrink-0 md:h-8 md:w-7 items-center justify-center rounded-md ${
              starred ? "text-ink-primary" : "text-ink-dim opacity-100 md:opacity-0 md:group-hover:opacity-100 hover:text-ink-primary"
            } ${disabled ? "cursor-not-allowed opacity-40 hover:text-ink-dim" : ""}`}
          >
            <Star className="h-3.5 w-3.5" fill={starred ? "currentColor" : "none"} />
          </button>
        ) : null}
      </div>
    );
  };

  const renderEntry = (entry: EffortFamilyEntry<PickRow>, showProvider: boolean, acpProvider?: ProviderRow): ReactNode =>
    entry.type === "family" ? renderFamily(entry, showProvider) : renderRow(entry.row, showProvider, undefined, acpProvider);

  const renderEntries = (list: PickRow[], showProvider: boolean, acpProvider?: ProviderRow): ReactNode =>
    groupEffortFamilies(list).map((entry) => renderEntry(entry, showProvider, acpProvider));

  const renderAgent = (provider: ProviderRow, agentRows: PickRow[], entries: EffortFamilyEntry<PickRow>[]) => {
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
            autoLoadingAcp ? (
              <span className="mr-1 inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-subtle px-1.5 text-[9px] text-ink-dim">
                <RefreshCw className="h-2.5 w-2.5 animate-spin" />
                Loading…
              </span>
            ) : onRefresh ? (
              <button
                type="button"
                onClick={onRefresh}
                disabled={disabled}
                className="mr-1 inline-flex h-7 shrink-0 items-center rounded-md border border-subtle px-1.5 text-[9px] text-ink-muted hover:border-strong hover:text-ink-primary disabled:opacity-40"
              >
                Load models
              </button>
            ) : undefined,
            provider,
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
            title={disabled ? "Host offline — agent options are read-only" : `${provider.name} — right-click / long-press for agent options`}
            {...effortMenuProps({ kind: "acp", provider })}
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
          // W25: no inner scroll container — expansion content flows in the
          // picker's single outer scroll context so wheel/touch never traps.
          <div data-testid={`acp-models-${provider.name}`}>
            {entries.map((entry) => renderEntry(entry, false, provider))}
          </div>
        ) : null}
      </div>
    );
  };

  const noRows = searching
    ? flatSearchRows.length === 0
    : browsingRows.length === 0 && favRows.length === 0 && agentEntries.length === 0;

  return (
    <AdaptivePopover
      open={open}
      onOpenChange={setOpen}
      onModeChange={(next) => {
        sheetModeRef.current = next;
        setSheetMode(next);
      }}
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
      <div className={`${effortDrill ? "hidden " : ""}flex items-center gap-1 border-b border-subtle p-2`}>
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
      </div>

      <div className={`${effortDrill ? "hidden " : ""}max-h-80 overflow-y-auto overscroll-y-contain py-1`} data-testid="model-picker-scroll">
        {!searching ? (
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
        ) : null}

        {(disabled || stale) && (
          <div className="mx-2 mt-2 rounded-md border border-subtle bg-elevated px-2 py-1.5 text-[10px] text-ink-secondary" data-testid="offline-provider-banner">
            <div>Host offline — {providers.length ? "showing cached models" : "no cached models"}</div>
            {disabled ? <div className="text-ink-muted">Read-only until the host reconnects.</div> : null}
          </div>
        )}

        {!searching && favRows.length > 0 && (
          <>
            <div className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">
              favorites
            </div>
            {favRows.map((r) => renderRow(r, true))}
          </>
        )}

        {searching ? (
          flatSearchRows.length > 0 ? (
            <>
              <div className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">RESULTS</div>
              {favRows.map((r) => renderRow(r, true))}
              {renderEntries(allPicked.rows, true)}
            </>
          ) : null
        ) : browsingRows.length > 0 ? (
          <>
            <div className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">MODELS</div>
            {groupRows(browsingRows).map((g) => {
              // Provider sections collapse exactly like the ACP agent sections:
              // chevron header row, collapsed by default, auto-expanded when the
              // active pick lives inside the group.
              const activeGroup = pick?.provider === g.provider;
              const expanded = expandedAgents[g.provider] ?? activeGroup;
              return (
                <div key={g.provider} className="py-0.5" data-testid={`provider-group-${g.provider}`}>
                  <div className="flex items-center gap-1 px-1">
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => setExpandedAgents((cur) => ({ ...cur, [g.provider]: !(expandedAgents[g.provider] ?? activeGroup) }))}
                      className="flex min-h-11 min-w-0 md:min-h-9 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-ink-secondary hover:bg-hover hover:text-ink-primary"
                    >
                      <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink-primary">{providerDisplayName(g.provider)}</span>
                      {g.error ? <span className="shrink-0 truncate text-[9px] text-danger">⚠ {g.error}</span> : null}
                      <span className="shrink-0 rounded border border-subtle px-1.5 py-0.5 text-[9px] text-ink-muted">
                        {g.rows.length} {g.rows.length === 1 ? "model" : "models"}
                      </span>
                      <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-ink-dim transition-transform ${expanded ? "rotate-180" : ""}`} />
                    </button>
                  </div>
                  {expanded ? (
                    <div data-testid={`provider-models-${g.provider}`}>
                      {renderEntries(g.rows, false)}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </>
        ) : null}

        {agentEntries.length > 0 ? (
          <>
            <div className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">CODING AGENTS · ACP</div>
            {agentEntries.map(({ provider, rows: agentRows, entries }) => renderAgent(provider, agentRows, entries))}
          </>
        ) : null}

        {noRows && (
          <div className="px-3 py-3 text-ink-dim">
            {filter
              ? freeIdBlockedProvider
                ? `${providerDisplayName(freeIdBlockedProvider.name)} needs its required key — configure it in settings`
                : disabled
                  ? "no match — host offline, free ids are read-only"
                  : "no match — enter keeps it as a free id"
              : disabled ? "host offline — no cached models" : "no providers"}
          </div>
        )}
      </div>

      {effortDrill?.kind === "acp" ? (
        (() => {
          const provider = effortDrill.provider;
          const row = effortDrill.row;
          const pref = readAcpPref(provider.name);
          const starred = row ? isStarred(row, favorites) : false;
          // "Reasoning effort" is the agent's session-level thought_level —
          // the full advertised list (e.g. medium/high/max). The model id's
          // effort suffix (swe-2-high) seeds the shown value so the select
          // matches the row/trigger tag. Agents without advertised levels
          // fall back to switching the model's effort variant instead.
          const agentRows = pickerRows([provider], [], "").rows;
          const splitOf = (model: string) => splitEffortSuffix(model || "");
          const targetModel = row?.model || (pick?.provider === provider.name ? pick?.model : "") || "";
          const targetSplit = targetModel ? splitOf(targetModel) : null;
          const thoughtOptions = provider.thought_levels ?? [];
          const speedOptions = provider.speeds ?? [];
          const family = targetSplit
            ? (groupEffortFamilies(agentRows).find(
                (entry): entry is EffortFamilyGroup<PickRow> => entry.type === "family" && entry.base === targetSplit.base,
              ) ?? null)
            : null;
          const variants: { model: string; effort: EffortSuffix }[] =
            !thoughtOptions.length && targetSplit
              ? family
                ? canonicalVariants(family)
                : agentRows
                    .filter((r) => splitOf(r.model)?.base === targetSplit.base)
                    .map((r) => ({ model: r.model, effort: splitOf(r.model)!.effort }))
              : [];
          const effortCurrent = (() => {
            if (!variants.length) return "";
            const pickSplit = pick?.provider === provider.name && pick?.model ? splitOf(pick.model) : null;
            if (pickSplit && pickSplit.base === targetSplit?.base) return pickSplit.effort;
            if (targetSplit) {
              const saved = readModelEffort(`${provider.name}:${targetSplit.base}`);
              if (variants.some((v) => v.effort === saved)) return saved as EffortSuffix;
            }
            if (targetSplit) return targetSplit.effort;
            return (variants.find((v) => v.effort === "medium") || variants[0]).effort;
          })();
          const pickEffortVariant = (effort: string) => {
            const variant = variants.find((v) => v.effort === effort);
            if (!variant || !targetSplit) return;
            writeModelEffort(`${provider.name}:${targetSplit.base}`, effort);
            onPick({ provider: provider.name, model: variant.model });
          };
          const rows: { key: string; label: string; options: { value: string; label: string }[]; current: string; onChange: (value: string) => void }[] = [];
          if (thoughtOptions.length) {
            rows.push({
              key: "thought_level",
              label: "Reasoning effort",
              options: thoughtOptions.map((option) => ({ value: option, label: option })),
              current:
                pref.thought_level ||
                (targetSplit && thoughtOptions.includes(targetSplit.effort) ? targetSplit.effort : "") ||
                provider.thought_level ||
                thoughtOptions[0] ||
                "",
              onChange: (value) => setAcpField(provider, "thought_level", value),
            });
          } else if (variants.length) {
            rows.push({
              key: "effort",
              label: "Reasoning effort",
              options: variants.map((v) => ({ value: v.effort, label: effortLabel(v.effort) })),
              current: effortCurrent,
              onChange: pickEffortVariant,
            });
          }
          rows.push({
            key: "speed",
            label: "Fast mode",
            options: speedOptions.map((option) => ({ value: option, label: option })),
            current: pref.speed || provider.speed || speedOptions[0] || "",
            onChange: (value) => setAcpField(provider, "speed", value),
          });
          const title = row
            ? modelDisplayName(splitEffortSuffix(row.displayModel || row.model)?.base || row.displayModel || row.model, provider.name).primary
            : providerDisplayName(provider);
          return (
            <div className="py-1" data-testid="acp-options-drill">
              <button
                type="button"
                onClick={() => setEffortDrill(null)}
                className="flex min-h-11 w-full items-center gap-2 px-4 py-2 text-left font-mono text-[12px] text-ink-secondary hover:bg-hover hover:text-ink-primary"
              >
                ← {providerDisplayName(provider)} options
              </button>
              <div className="flex items-center gap-2 px-4 pb-1">
                <Bot className="h-4 w-4 shrink-0 text-ink-muted" />
                <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-primary">{title}</span>
                {row ? (
                  <button
                    type="button"
                    title={disabled ? "Host offline — starring is read-only" : starred ? "unstar" : "pin"}
                    aria-label={starred ? `Unstar ${provider.name}:${row.model}` : `Star ${provider.name}:${row.model}`}
                    disabled={disabled}
                    onClick={() => onStar({ provider: row.provider, model: row.model }, !starred)}
                    className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md ${starred ? "text-ink-primary" : "text-ink-dim hover:text-ink-primary"} disabled:opacity-40`}
                  >
                    <Star className="h-3.5 w-3.5" fill={starred ? "currentColor" : "none"} />
                  </button>
                ) : null}
              </div>
              <div className="flex items-center gap-2 px-4 pb-2">
                <span className="font-mono text-[10px] text-ink-dim">{provider.name}</span>
                <span className="rounded border border-subtle bg-surface px-1.5 py-0.5 text-[9px] uppercase text-ink-muted">ACP</span>
              </div>
              {rows.map((group) =>
                group.options.length ? (
                  <div key={group.key} className="flex min-h-11 items-center gap-3 px-4 py-1" data-testid={`acp-option-${group.key}`}>
                    <span className="flex-1 text-[12px] text-ink-secondary">{group.label}</span>
                    <Select
                      ariaLabel={`ACP ${group.label}`}
                      value={group.current}
                      variant="compact"
                      className="w-40 shrink-0"
                      disabled={disabled}
                      options={group.options}
                      onChange={group.onChange}
                    />
                  </div>
                ) : null,
              )}
            </div>
          );
        })()
      ) : effortDrill ? (
        <div className="py-1" data-testid="effort-drill">
          <button
            type="button"
            onClick={() => setEffortDrill(null)}
            className="flex min-h-11 w-full items-center gap-2 px-4 py-2 text-left font-mono text-[12px] text-ink-secondary hover:bg-hover hover:text-ink-primary"
          >
            ← thinking level
          </button>
          {menuItemsFor(effortDrill).map((item) => (
            <button
              key={item.id}
              type="button"
              disabled={item.disabled}
              onClick={() => {
                setEffortDrill(null);
                item.onSelect?.();
              }}
              className="flex min-h-11 w-full items-center gap-2 px-4 py-2 text-left font-mono text-[12px] text-ink-secondary hover:bg-hover hover:text-ink-primary disabled:opacity-40"
            >
              {item.icon ? <span className="inline-flex h-3.5 w-3.5 items-center justify-center">{item.icon}</span> : <span className="h-3.5 w-3.5" />}
              <span className="flex-1">{item.label}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div className={`${effortDrill ? "hidden " : ""}border-t border-subtle p-1.5`}>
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
    </AdaptivePopover>
  );
}
