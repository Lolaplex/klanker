import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { Brain, Check, ChevronDown, ChevronRight, Monitor, RefreshCw, Star, Zap } from "lucide-react";
import type { HostBinding, HostRow } from "../hostPicker";
import { hostRowTargetMatches } from "../hostPicker";
import type { ExecutionOptions, ModelPick, ProviderRow } from "../types/klanker";
import { groupRows, isStarred, parseFreeId, pickerEligible, pickerRows, picksEqual, splitProviderRows, type PickRow } from "../providerPicker";
import { modelDisplayLabel, prettifyModelId, providerDisplayName } from "../providerDisplay";
import {
  EFFORT_SUFFIXES,
  effortLabel,
  groupEffortFamilies,
  readModelEffort,
  splitEffortSuffix,
  type EffortFamilyEntry,
  type EffortFamilyGroup,
} from "../modelEffort";
import {
  cleanExecutionOptions,
  legacyExecutionOptionsForPick,
  mergeExecutionOptions,
  readReasoningLevel,
  type ReasoningLevel,
} from "../services/turnMode";
import { speedBadgeLabel } from "../acpModes";
import { useLongPress } from "../hooks/useLongPress";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { AdaptivePopover } from "./ui/AdaptivePopover";
import { VendorBadge } from "./VendorBadge";
import { t as tr, useI18n } from "../i18n";

type EffortMenuTarget =
  | { kind: "family"; family: EffortFamilyGroup<PickRow> }
  | { kind: "row"; row: PickRow };

/** One section of the drill-in menu: thinking/effort rows first, speed rows
 *  last. The desktop context menu flattens sections with separators; the
 *  touch sheet renders the titles as headers (klanker#257). */
interface DrillSection {
  id: string;
  title: string;
  items: ContextMenuItem[];
}

const REASONING_MENU_LEVELS: Exclude<ReasoningLevel, "auto">[] = ["off", "low", "medium", "high"];

const asReasoningLevel = (value: unknown): Exclude<ReasoningLevel, "auto"> | "" =>
  value === "off" || value === "low" || value === "medium" || value === "high" ? value : "";

const isAcpName = (provider: string) => provider.toLowerCase().startsWith("acp.");

/** Drop only a literally repeated vendor prefix (`DeepSeek: DeepSeek V4` →
 *  `DeepSeek V4`). Labels without that exact repetition pass through verbatim. */
export function cleanDisplayLabel(label: string): string {
  const colon = label.indexOf(":");
  if (colon <= 0) return label;
  const vendor = label.slice(0, colon).trim();
  const rest = label.slice(colon + 1).trimStart();
  if (!vendor || rest.length <= vendor.length + 1) return label;
  const repeated = rest.slice(0, vendor.length).toLowerCase() === vendor.toLowerCase();
  return repeated && /\s/.test(rest.charAt(vendor.length)) ? rest : label;
}

export interface ModelPickerHostSelector {
  rows: HostRow[];
  binding: HostBinding;
  switching?: boolean;
  note?: string | null;
  onSwitch: (deviceId: string) => void;
}

/** The thinking level where there is no room for its word. */
function EffortBars({ effort }: { effort: string }) {
  const level = { minimal: 1, low: 1, medium: 2, high: 3, xhigh: 4, max: 4 }[effort.toLowerCase()] ?? 0;
  if (!level) return null;
  return (
    <svg viewBox="0 0 14 10" className="cq-only h-2.5 w-3.5" aria-hidden="true" data-testid="trigger-effort-bars" data-level={level}>
      {[1, 2, 3, 4].map((bar) => (
        <rect key={bar} x={(bar - 1) * 4} y={10 - bar * 2.5} width="2" height={bar * 2.5} fill="currentColor" opacity={bar <= level ? 1 : 0.3} />
      ))}
    </svg>
  );
}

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
  pick: chatPick,
  helperPick,
  onPickHelpers,
  stale = false,
  disabled = false,
  placement = "header",
  onPick: onPickChat,
  onStar,
  onRefresh,
  onOpenSettings,
  onExecutionOptionsChange: onChatOptionsChange,
  hostSelector,
}: {
  providers: ProviderRow[];
  favorites: ModelPick[];
  pick?: ModelPick;
  /** The model for helpers; empty means the one of the chat. The switch to it
   *  only shows when the choice can be saved. */
  helperPick?: ModelPick;
  onPickHelpers?: (p: ModelPick) => void;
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
  /** Controlled server-pick execution-option patch path (klanker#256). Drill
   *  selections on the already-active row write through it; everything else
   *  rides the pick commit — both end in the same persist write. */
  onExecutionOptionsChange?: (patch: Partial<ExecutionOptions>) => void;
  /** Execution-host switcher strip at the popover top — only rendered when
   *  more than one compute host exists. */
  hostSelector?: ModelPickerHostSelector | null;
}) {
  useI18n();
  const [open, setOpen] = useState(false);
  const [forHelpers, setForHelpers] = useState(false);
  const pick = forHelpers ? helperPick : chatPick;
  const onPick = forHelpers && onPickHelpers ? onPickHelpers : onPickChat;
  // Options of a helper model are saved with the model itself.
  const onExecutionOptionsChange = forHelpers ? undefined : onChatOptionsChange;
  // The button always names the chat's model, also while helpers are chosen.
  const chatTrigger = useRef<ReactElement | null>(null);
  const [filter, setFilter] = useState("");
  const [effortDrill, setEffortDrill] = useState<EffortMenuTarget | null>(null);
  const [sheetMode, setSheetMode] = useState(false);
  const sheetModeRef = useRef(false);
  const [expandedAgents, setExpandedAgents] = useState<Record<string, boolean>>({});
  const [legacyReasoningSeed] = useState<ReasoningLevel>(() => readReasoningLevel());
  const [reasoningOverride, setReasoningOverride] = useState<Exclude<ReasoningLevel, "auto"> | "">("");
  const [autoLoadingAcp, setAutoLoadingAcp] = useState(false);
  const autoProbedAcpRef = useRef<Set<string>>(new Set());
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const inputRef = useRef<HTMLInputElement>(null);
  const { openMenu } = useContextMenu();

  useEffect(() => {
    if (!open) setForHelpers(false);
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

  useEffect(() => {
    setReasoningOverride("");
  }, [pick?.provider, pick?.model, pick?.options?.reasoning]);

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
  // klanker#259: the provider-supplied discovery name wins verbatim when the
  // relay carries one; its text already carries any variant word, so the
  // redundant suffix tag drops — the prettified id is the fallback.
  const pickEffort = pick?.model ? splitEffortSuffix(pick.model) : null;
  const pickProviderRow = pick?.provider ? providers.find((p) => p.name === pick.provider) : undefined;
  const pickExplicitName = pick?.model ? pickProviderRow?.model_names?.[pick.model] : undefined;
  const pickModelLabel = pick?.model
    ? cleanDisplayLabel(modelDisplayLabel(pickEffort ? pickEffort.base : pick.model, pickExplicitName))
    : "";
  const serverReasoning = asReasoningLevel(pick?.options?.reasoning);
  const reasoning: ReasoningLevel = serverReasoning || reasoningOverride ||
    (pick?.options !== undefined ? "auto" : legacyReasoningSeed);
  // klanker#257: a non-standard execution speed (ultrafast costs real money)
  // is a permanent compact badge on the pill — never hidden inside the drill.
  // The badge mirrors the exact wire fallback chain: explicit pick option,
  // then the agent-probed current speed, then the first advertised speed.
  const explicitPickSpeed = isAcpPick && pick?.provider
    ? pick.options !== undefined
      ? cleanExecutionOptions(pick.options).speed
      : legacyExecutionOptionsForPick(pick.provider, pick.model).speed
    : "";
  const wireSpeed = isAcpPick ? explicitPickSpeed || pickProviderRow?.speed || pickProviderRow?.speeds?.[0] || "" : "";
  const speedBadge = wireSpeed && wireSpeed !== "standard" ? speedBadgeLabel(wireSpeed) : "";
  const shortLabel = isAcpPick
    ? pick?.model
      ? `${acpAgentLabel} · ${pickModelLabel}`
      : acpAgentLabel
    : pick?.model
      ? pickModelLabel
      : pick?.provider
        ? providerDisplayName(pick.provider)
        : tr("Auto");
  // klanker#260: no default/recent provenance copy anywhere in model
  // selection — the preselected state simply is what it is, and the unset
  // pick reads "Auto" exactly like the trigger pill.
  const fullLabel = pick?.provider
    ? `${pick.provider}${pick.model ? `:${pick.model}` : ""}`
    : pick?.model || tr("Auto");

  const commit = (p: ModelPick, explicitReasoning: Exclude<ReasoningLevel, "auto"> | "" = "") => {
    if (disabled) return;
    // Reasoning is part of the server pick now. Retired per-model localStorage
    // memory is only a migration seed for older relays; the currently selected
    // server reasoning otherwise carries across plain model changes.
    let next = p;
    if (p.provider && !isAcpName(p.provider)) {
      const saved = asReasoningLevel(readModelEffort(`${p.provider}:${p.model}`));
      const level = explicitReasoning || saved || asReasoningLevel(reasoning);
      if (level) {
        next = {
          ...p,
          options: cleanExecutionOptions({ ...(p.options || {}), reasoning: level }),
        };
        setReasoningOverride(level);
      }
    }
    onPick(next);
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
      // Provider-default rows carry no default provenance suffix — the
      // agent/provider name is the whole label (klanker#260).
      return providerDisplayName(row.provider);
    }
    const raw = row.displayModel || row.model;
    const eff = splitEffortSuffix(raw);
    // klanker#259: discovery name verbatim when carried, else the prettified
    // effort-stripped base — the exact wire id stays on the row's tooltip.
    return cleanDisplayLabel(modelDisplayLabel(eff ? eff.base : raw, row.modelName));
  };

  /** The variant a plain click on the family row would activate: the exact
   *  server-selected in-family variant first, then retired local memory as a
   *  migration seed, then medium, then the first variant. */
  const effectiveFamilyVariant = (family: EffortFamilyGroup<PickRow>) => {
    const inFamily =
      pick?.provider === family.provider ? family.variants.find((v) => v.model === pick?.model) : undefined;
    if (inFamily) return inFamily;
    const saved = readModelEffort(`${family.provider}:${family.base}`);
    const savedVariant = saved ? family.variants.find((v) => v.effort === saved) : undefined;
    if (savedVariant) return savedVariant;
    return family.variants.find((v) => v.effort === "medium") || family.variants[0];
  };

  const canonicalVariants = (family: EffortFamilyGroup<PickRow>) =>
    [...family.variants].sort((a, b) => EFFORT_SUFFIXES.indexOf(a.effort) - EFFORT_SUFFIXES.indexOf(b.effort));

  const targetProvider = (target: EffortMenuTarget): string =>
    target.kind === "family" ? target.family.provider : target.row.provider;

  /** Exact server pick state wins for merge bases; an absent options object
   *  seeds retired local memory once (the seed path is read-only by design). */
  const optionsSeedFor = (provider: string, model: string): ExecutionOptions =>
    pick?.provider === provider && pick.options !== undefined
      ? cleanExecutionOptions(pick.options)
      : legacyExecutionOptionsForPick(provider, model);

  /** The capability value the wire will actually carry for the provider:
   *  explicit option first, then the agent-reported current value, then the
   *  first advertised value — mirroring the turn payload fallback chain. */
  const effectiveCapValue = (provider: string, key: "thought_level" | "speed"): string => {
    const row = providers.find((p) => p.name === provider);
    const explicit = pick?.provider === provider ? optionsSeedFor(provider, pick?.model || "")[key] : "";
    if (explicit) return explicit;
    const probeDefault = key === "speed" ? row?.speed : row?.thought_level;
    const list = key === "speed" ? row?.speeds : row?.thought_levels;
    return probeDefault || list?.[0] || "";
  };

  // Trigger effort tag: a suffixed wire id tags its own variant effort (a
  // provider-supplied discovery name already carries the variant word, so the
  // badge suppresses). A non-suffixed ACP pick tags the effective session
  // thought level — the exact fallback chain the turn payload wires, so the
  // pill never contradicts what the agent will run (dev-stream parity adapted
  // onto the server-pick options chain). LLM picks tag non-auto reasoning.
  const acpSessionThought = isAcpPick && pick?.provider && pick?.model && !pickEffort
    ? effectiveCapValue(pick.provider, "thought_level")
    : "";
  const effortTag = pickEffort
    ? pickExplicitName
      ? ""
      : effortLabel(pickEffort.effort)
    : isAcpPick
      ? pick?.model && acpSessionThought
        ? effortLabel(acpSessionThought)
        : ""
      : pick?.model && reasoning !== "auto"
        ? effortLabel(reasoning)
        : "";

  /** Is the drill target the currently active pick (for a family: any of its
   *  in-family variants)? Only then is a capability selection a pure option
   *  patch — everything else is a model activation carrying merged options. */
  const targetIsActive = (target: EffortMenuTarget): boolean => {
    if (pick?.provider !== targetProvider(target)) return false;
    if (target.kind === "family") return target.family.variants.some((v) => v.model === pick?.model);
    return pick?.model === target.row.model;
  };

  /** Drill selection for thought_level/speed (klanker#257): the active target
   *  patches the running pick through the controlled execution-options path;
   *  any other target activates its row with merged options. Both lands in the
   *  same save-on-pick server write — there is no parallel local state. */
  const selectCapability = (target: EffortMenuTarget, patch: Partial<ExecutionOptions>) => {
    if (targetIsActive(target) && onExecutionOptionsChange) {
      onExecutionOptionsChange(patch);
      setOpen(false);
      return;
    }
    const provider = targetProvider(target);
    const model = target.kind === "family" ? effectiveFamilyVariant(target.family)?.model || "" : target.row.model;
    const merged = mergeExecutionOptions(optionsSeedFor(provider, model), patch);
    commit({ provider, model, options: merged });
  };

  /** Sections of the drill-in menu: thinking/effort first, speed last. ACP
   *  rows expose agent-probed thought levels and speeds; plain LLM rows keep
   *  the reasoning levels; effort families keep their exact wire variants. */
  const drillSectionsFor = (target: EffortMenuTarget): DrillSection[] => {
    const provider = targetProvider(target);
    const sections: DrillSection[] = [];
    if (target.kind === "family") {
      const effective = effectiveFamilyVariant(target.family);
      sections.push({
        id: "thinking",
        title: tr("thinking"),
        items: canonicalVariants(target.family).map((v) => ({
          id: `effort-${v.effort}`,
          label: effortLabel(v.effort),
          icon: v.model === effective?.model ? <Check className="h-3.5 w-3.5" /> : <Brain className="h-3.5 w-3.5 text-ink-dim" />,
          onSelect: () => {
            commit({ provider: target.family.provider, model: v.model });
          },
        })),
      });
    } else if (!isAcpName(provider)) {
      const row = target.row;
      const key = `${row.provider}:${row.model}`;
      const saved = asReasoningLevel(readModelEffort(key));
      const rowSelected = pick?.provider === row.provider && pick?.model === row.model;
      const selectedServerReasoning = rowSelected ? asReasoningLevel(pick?.options?.reasoning) : "";
      const effectiveReasoning = rowSelected && pick?.options !== undefined
        ? selectedServerReasoning
        : selectedServerReasoning || saved;
      sections.push({
        id: "thinking",
        title: tr("thinking"),
        items: REASONING_MENU_LEVELS.map((level) => ({
          id: `reasoning-${level}`,
          label: effortLabel(level),
          icon: effectiveReasoning === level ? <Check className="h-3.5 w-3.5" /> : <Brain className="h-3.5 w-3.5 text-ink-dim" />,
          onSelect: () => {
            commit({ provider: row.provider, model: row.model }, level);
          },
        })),
      });
    }
    if (isAcpName(provider)) {
      const caps = providers.find((p) => p.name === provider);
      const thoughtLevels = caps?.thought_levels || [];
      const speeds = caps?.speeds || [];
      if (thoughtLevels.length) {
        const effectiveThought = effectiveCapValue(provider, "thought_level");
        const items = thoughtLevels.map((level) => ({
          id: `thought-${level}`,
          label: effortLabel(level),
          icon: effectiveThought === level ? <Check className="h-3.5 w-3.5" /> : <Brain className="h-3.5 w-3.5 text-ink-dim" />,
          onSelect: () => selectCapability(target, { thought_level: level }),
        }));
        const thinking = sections.find((s) => s.id === "thinking");
        if (thinking) thinking.items.push(...items);
        else sections.push({ id: "thinking", title: tr("thinking"), items });
      }
      if (speeds.length) {
        const effectiveSpeed = effectiveCapValue(provider, "speed");
        sections.push({
          id: "speed",
          title: tr("speed"),
          items: speeds.map((speed) => ({
            id: `speed-${speed}`,
            label: effortLabel(speed),
            icon: effectiveSpeed === speed ? <Check className="h-3.5 w-3.5" /> : <Zap className="h-3.5 w-3.5 text-ink-dim" />,
            onSelect: () => selectCapability(target, { speed }),
          })),
        });
      }
    }
    return sections;
  };

  /** Desktop context menu: sections flatten into one item list separated by
   *  thin rules; the touch sheet renders the same sections with headers. */
  const menuItemsFor = (target: EffortMenuTarget): ContextMenuItem[] => {
    const sections = drillSectionsFor(target);
    const out: ContextMenuItem[] = [];
    sections.forEach((section, index) => {
      if (index > 0 && section.items.length) out.push({ id: `sep-${section.id}`, separator: true });
      out.push(...section.items);
    });
    return out;
  };

  const openTargetMenuAt = (target: EffortMenuTarget, x: number, y: number) => {
    if (disabled) return;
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

  /** Drill target for one picker row: plain LLM rows always carry the
   *  reasoning drill; ACP rows drill only when the agent actually exposes
   *  thought levels or speeds — capability-less rows stay menu-free while the
   *  app-wide chrome handler owns native-menu suppression (klanker#257). */
  const drillTargetFor = (row: PickRow): EffortMenuTarget | null => {
    if (!isAcpName(row.provider)) return { kind: "row", row };
    const caps = providers.find((p) => p.name === row.provider);
    return caps?.thought_levels?.length || caps?.speeds?.length ? { kind: "row", row } : null;
  };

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
            openMenu(e, menuItemsFor(target));
          },
          ...bindLongPress(target),
        }
      : {};

  /** Shared drill-section renderer for the in-place drill view in popover
   *  and sheet modes. */
  const renderDrillSections = (target: EffortMenuTarget, dismiss: () => void) =>
    drillSectionsFor(target).map((section) => (
      <div key={section.id} data-testid={`drill-section-${section.id}`}>
        <div className="px-4 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">{section.title}</div>
        {section.items.map((item) => (
          <button
            key={item.id}
            type="button"
            disabled={item.disabled}
            data-menu-item={item.id}
            onClick={() => {
              dismiss();
              item.onSelect?.();
            }}
            className="flex min-h-11 w-full items-center gap-2 px-4 py-2 text-left font-mono text-[12px] text-ink-secondary hover:bg-hover hover:text-ink-primary disabled:opacity-40"
          >
            {item.icon ? <span className="inline-flex h-3.5 w-3.5 items-center justify-center">{item.icon}</span> : <span className="h-3.5 w-3.5" />}
            <span className="flex-1">{item.label}</span>
          </button>
        ))}
      </div>
    ));

  const renderDrillButton = (target: EffortMenuTarget | null, id: string) => {
    if (!target) return null;
    return (
      <button
        type="button"
        data-testid="row-drill"
        aria-label={tr("Thinking and speed for {id}", { id })}
        title={tr("Thinking and speed for {id}", { id })}
        disabled={disabled}
        onClick={() => setEffortDrill(target)}
        className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-ink-dim hover:bg-hover hover:text-ink-primary disabled:opacity-40 md:h-8 md:w-7"
      >
        <ChevronRight className="h-3.5 w-3.5" />
      </button>
    );
  };

  const renderRow = (row: PickRow, showProvider: boolean, trailingAction?: ReactNode) => {
    const selected = picksEqual(pick, row);
    const starred = isStarred(row, favorites);
    const rawModel = row.displayModel || row.model;
    const rawId = `${row.provider}:${rawModel}`;
    // A provider-supplied name is the authoritative label — when it already
    // carries the variant word (`Qwen3 Max`), the suffix-derived badge would
    // duplicate it. Nameless rows keep the W23 split-badge display.
    const soloEffort = row.modelName ? null : splitEffortSuffix(rawModel);
    const isAcp = isAcpName(row.provider);
    const savedReasoning = !isAcp ? asReasoningLevel(readModelEffort(`${row.provider}:${row.model}`)) : "";
    const rowSelected = pick?.provider === row.provider && pick?.model === row.model;
    const serverReasoningForRow = rowSelected ? asReasoningLevel(pick?.options?.reasoning) : "";
    const effectiveRowReasoning = rowSelected && pick?.options !== undefined
      ? serverReasoningForRow
      : serverReasoningForRow || savedReasoning;
    const reasoningBadge = effectiveRowReasoning ? effortLabel(effectiveRowReasoning) : "";
    const displayLabel = primaryFor(row);
    const compactRawId = row.model;
    const showRawModelId = !!compactRawId
      && compactRawId.toLowerCase() !== displayLabel.toLowerCase()
      && (!!row.modelName || compactRawId.includes("/") || compactRawId.includes(":") || compactRawId.length > 28 || displayLabel.length > 28);
    const rowTitle = `${displayLabel} — ${rawId}`;
    return (
      <div key={`${row.provider} ${row.model}`} className="group flex items-center gap-1 px-1">
        <button
          type="button"
          onClick={() => commit({ provider: row.provider, model: row.model })}
          disabled={disabled}
          title={disabled ? tr("Host offline — {label} (read-only)", { label: rowTitle }) : rowTitle}
          {...effortMenuProps(drillTargetFor(row))}
          className={`flex min-h-11 min-w-0 md:min-h-9 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left ${
            selected
              ? "bg-elevated text-ink-primary"
              : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
          } ${disabled ? "cursor-not-allowed opacity-60 hover:bg-transparent hover:text-ink-secondary" : ""}`}
        >
          <span className="w-3.5 shrink-0 text-center">{selected && <Check className="h-3.5 w-3.5" />}</span>
          <VendorBadge provider={row.provider} model={row.model} />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-mono text-[12px] leading-snug text-ink-primary">{displayLabel}</span>
            {showRawModelId ? (
              <span className="block truncate font-mono text-[10px] leading-snug text-ink-dim">{compactRawId}</span>
            ) : null}
          </span>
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
          title={disabled ? tr("Host offline — starring is read-only") : starred ? tr("unstar") : tr("star")}
          aria-label={starred ? tr("Unstar {id}", { id: rawId }) : tr("Star {id}", { id: rawId })}
          disabled={disabled}
          onClick={() => onStar({ provider: row.provider, model: row.model }, !starred)}
          className={`inline-flex h-11 w-11 shrink-0 md:h-8 md:w-7 items-center justify-center rounded-md ${
            starred ? "text-ink-primary" : "text-ink-dim opacity-100 md:opacity-0 md:group-hover:opacity-100 hover:text-ink-primary"
          } ${disabled ? "cursor-not-allowed opacity-40 hover:text-ink-dim" : ""}`}
        >
          <Star className="h-3.5 w-3.5" fill={starred ? "currentColor" : "none"} />
        </button>
        {renderDrillButton(drillTargetFor(row), displayLabel)}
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
    const familyLabel = cleanDisplayLabel(prettifyModelId(family.base));
    const familyTitle = `${familyLabel} — ${rawId}`;
    return (
      <div key={`${family.provider} ${family.base}`} className="group flex items-center gap-1 px-1" data-testid={`effort-family-${family.base}`}>
        <button
          type="button"
          onClick={() => effective && commit({ provider: family.provider, model: effective.model })}
          disabled={disabled}
          title={disabled ? tr("Host offline — {label} (read-only)", { label: familyTitle }) : familyTitle}
          {...effortMenuProps({ kind: "family", family })}
          className={`flex min-h-11 min-w-0 md:min-h-9 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left ${
            selected
              ? "bg-elevated text-ink-primary"
              : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
          } ${disabled ? "cursor-not-allowed opacity-60 hover:bg-transparent hover:text-ink-secondary" : ""}`}
        >
          <span className="w-3.5 shrink-0 text-center">{selected && <Check className="h-3.5 w-3.5" />}</span>
          <VendorBadge provider={family.provider} model={family.base} />
          <span className="min-w-0 flex-1 whitespace-normal break-words font-mono text-[12px] leading-snug text-ink-primary">
            {familyLabel}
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
            title={disabled ? tr("Host offline — starring is read-only") : starred ? tr("unstar") : tr("star")}
            aria-label={starred ? tr("Unstar {id}", { id: `${family.provider}:${starRow.model}` }) : tr("Star {id}", { id: `${family.provider}:${starRow.model}` })}
            disabled={disabled}
            onClick={() => onStar({ provider: starRow.provider, model: starRow.model }, !starred)}
            className={`inline-flex h-11 w-11 shrink-0 md:h-8 md:w-7 items-center justify-center rounded-md ${
              starred ? "text-ink-primary" : "text-ink-dim opacity-100 md:opacity-0 md:group-hover:opacity-100 hover:text-ink-primary"
            } ${disabled ? "cursor-not-allowed opacity-40 hover:text-ink-dim" : ""}`}
          >
            <Star className="h-3.5 w-3.5" fill={starred ? "currentColor" : "none"} />
          </button>
        ) : null}
        {renderDrillButton({ kind: "family", family }, familyLabel)}
      </div>
    );
  };

  const renderEntry = (entry: EffortFamilyEntry<PickRow>, showProvider: boolean): ReactNode =>
    entry.type === "family" ? renderFamily(entry, showProvider) : renderRow(entry.row, showProvider);

  const renderEntries = (list: PickRow[], showProvider: boolean): ReactNode =>
    groupEffortFamilies(list).map((entry) => renderEntry(entry, showProvider));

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
                {tr("Loading…")}
              </span>
            ) : onRefresh ? (
              <button
                type="button"
                onClick={onRefresh}
                disabled={disabled}
                className="mr-1 inline-flex h-7 shrink-0 items-center rounded-md border border-subtle px-1.5 text-[9px] text-ink-muted hover:border-strong hover:text-ink-primary disabled:opacity-40"
              >
                {tr("Load models")}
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
            <VendorBadge provider={provider.name} />
            <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink-primary">{label}</span>
            <span className="shrink-0 rounded border border-subtle bg-surface px-1.5 py-0.5 text-[9px] uppercase text-ink-muted">ACP</span>
            <span className="shrink-0 rounded border border-subtle px-1.5 py-0.5 text-[9px] text-ink-muted">{count} {count === 1 ? tr("model") : tr("models")}</span>
            <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-ink-dim transition-transform ${expanded ? "rotate-180" : ""}`} />
          </button>
        </div>
        {provider.error ? <div className="px-3 pb-1 text-[10px] text-danger">{provider.error}</div> : null}
        {expanded ? (
          // W25: no inner scroll container — expansion content flows in the
          // picker's single outer scroll context so wheel/touch never traps.
          <div data-testid={`acp-models-${provider.name}`}>
            {entries.map((entry) => renderEntry(entry, false))}
          </div>
        ) : null}
      </div>
    );
  };

  const noRows = searching
    ? flatSearchRows.length === 0
    : browsingRows.length === 0 && favRows.length === 0 && agentEntries.length === 0;

  // Composer-strip glyphs normalize to 14px on touch, 12px on desktop —
  // the same sizing the uniform 40px strip uses for labeled pills.
  const tIconCls = placement === "composer" ? "h-3.5 w-3.5 md:h-3 md:w-3" : "h-3 w-3";

  const trigger = forHelpers && chatTrigger.current ? chatTrigger.current : (
    <button
      type="button"
      aria-disabled={disabled || undefined}
      aria-label={tr("Choose provider and model")}
      title={disabled ? tr("Host offline — {label} (read-only)", { label: fullLabel }) : fullLabel}
      className={`inline-flex items-center gap-1 rounded-full border px-2.5 text-[11px] outline-none transition-colors ${
        placement === "composer"
          ? "h-10 min-w-0 max-w-[180px] sm:max-w-[220px] shrink md:h-8"
          : "h-8 max-w-[220px]"
      } ${
        disabled
          ? "border-subtle text-ink-dim cursor-pointer"
          : active
            ? "border-subtle text-ink-primary cursor-pointer hover:border-strong hover:bg-hover"
            : "border-subtle text-ink-secondary cursor-pointer hover:border-strong hover:bg-hover hover:text-ink-primary"
      }`}
    >
      {stale ? <RefreshCw className={`${tIconCls} shrink-0 text-ink-dim`} /> : null}
      {active && pick?.provider ? <VendorBadge provider={pick.provider} model={pick.model || ""} className="cq-hide" /> : null}
      {isAcpPick && pick?.model ? (
        // The agent prefix and bot icon drop below ~480px of strip room
        // (container query, not viewport); the model name ellipsizes and
        // the effort word becomes bars, so the name keeps the room. Plain spaces keep the trigger's
        // textContent literal ("Devin · Swe 2-1") for tests and copy.
        <>
          <span className="shrink-0 font-mono cq-hide">{acpAgentLabel}{" · "}</span>
          <span className="min-w-0 truncate font-mono">{pickModelLabel}</span>
        </>
      ) : (
        <span className="min-w-0 truncate font-mono">{shortLabel}</span>
      )}
      {effortTag ? (
        <span className="shrink-0 font-mono text-ink-dim" data-testid="trigger-effort-tag">
          <span className="cq-hide">{" "}{effortTag}</span>
          <EffortBars effort={effortTag} />
        </span>
      ) : null}
      {speedBadge ? (
        <span
          className="shrink-0 rounded border border-strong px-1 font-mono text-[9px] font-medium text-ink-primary"
          data-testid="speed-badge"
          title={tr("speed: {speed}", { speed: wireSpeed })}
        >
          {speedBadge}
        </span>
      ) : null}
      <ChevronDown className={`${tIconCls} shrink-0 text-ink-dim`} />
    </button>
  );
  chatTrigger.current = trigger;

  return (
    <AdaptivePopover
      open={open}
      onOpenChange={setOpen}
      onModeChange={(next) => {
        sheetModeRef.current = next;
        setSheetMode(next);
      }}
      widthClass="w-72 max-w-[92vw]"
      side={placement === "composer" ? "top" : "bottom"}
      align="start"
      lockAlign
      trigger={trigger}
    >
      <div className={sheetMode ? "" : "flex max-h-[min(24rem,var(--available-height))] flex-col"} data-testid="model-picker-panel">
      {hostSelector && hostSelector.rows.length > 1 ? (
        <div className="border-b border-subtle px-2.5 py-2" data-testid="model-picker-host-section">
          <div className="flex items-center justify-between text-[9px] uppercase tracking-wider text-ink-muted">
            <span className="inline-flex items-center gap-1">
              <Monitor className="h-3 w-3" />
              {tr("Execution device")}
            </span>
            <span>{hostSelector.switching ? tr("switching…") : ""}</span>
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {hostSelector.rows.map((r) => {
              const selected = hostRowTargetMatches(r, hostSelector.binding.host);
              const locked = hostSelector.binding.kind === "locked" || !!hostSelector.switching;
              return (
                <button
                  type="button"
                  key={r.deviceId}
                  aria-pressed={selected}
                  disabled={locked || (selected && hostSelector.binding.kind !== "unbound") || !r.online}
                  data-testid={`model-picker-host-${r.deviceId}`}
                  onClick={() => hostSelector.onSwitch(r.deviceId)}
                  className={`inline-flex min-w-0 max-w-[140px] items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] disabled:opacity-60 ${
                    selected
                      ? "border-strong bg-elevated text-ink-primary"
                      : "border-subtle text-ink-secondary hover:border-strong hover:text-ink-primary"
                  }`}
                >
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${r.online ? "bg-accent" : "bg-hover"}`} />
                  <span className="min-w-0 truncate">{r.label}</span>
                </button>
              );
            })}
          </div>
          {hostSelector.note ? <div className="mt-1 truncate text-[9px] text-ink-muted">{hostSelector.note}</div> : null}
        </div>
      ) : null}

      {onPickHelpers && !effortDrill ? (
        <div className="flex gap-1 border-b border-subtle p-1.5" role="group" aria-label={tr("Model for")}>
          {([[false, tr("This chat")], [true, tr("Helpers")]] as const).map(([helpers, label]) => (
            <button
              key={String(helpers)}
              type="button"
              aria-pressed={forHelpers === helpers}
              data-model-for={helpers ? "helpers" : "chat"}
              onClick={() => setForHelpers(helpers)}
              className={`min-h-10 flex-1 rounded-md px-2 text-[11px] md:min-h-8 ${
                forHelpers === helpers ? "bg-elevated text-ink-primary" : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}

      <div className={`${effortDrill ? "hidden " : ""}flex items-center gap-1 border-b border-subtle p-2`}>
        <input
          ref={inputRef}
          value={filter}
          spellCheck={false}
          placeholder={tr("Search models or agents…")}
          aria-label={tr("Search models or agents")}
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
            title={tr("Refresh providers")}
            aria-label={tr("Refresh providers")}
            disabled={disabled}
            onClick={onRefresh}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-strong text-ink-muted hover:text-ink-primary disabled:opacity-40"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>

      <div className={`${effortDrill ? "hidden " : ""}min-h-0 ${sheetMode ? "max-h-80" : "flex-1"} overflow-y-auto overscroll-y-contain py-1`} data-testid="model-picker-scroll">
        {!searching ? (
          <div className="px-1">
            <button
              type="button"
              onClick={() => commit({ provider: "", model: "" })}
              disabled={disabled}
              title={disabled ? tr("Host offline — model switching is read-only") : tr("Auto")}
              className={`flex min-h-11 w-full md:min-h-9 items-center gap-2 rounded-md px-2 py-1.5 text-left ${
                !active ? "bg-elevated text-ink-primary" : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
              } ${disabled ? "cursor-not-allowed opacity-60 hover:bg-transparent hover:text-ink-secondary" : ""}`}
            >
              <span className="w-3.5 shrink-0 text-center">{!active && <Check className="h-3.5 w-3.5" />}</span>
              <span className="font-mono text-[12px]">{forHelpers ? tr("Same as this chat") : tr("Auto")}</span>
            </button>
          </div>
        ) : null}

        {(disabled || stale) && (
          <div className="mx-2 mt-2 rounded-md border border-subtle bg-elevated px-2 py-1.5 text-[10px] text-ink-secondary" data-testid="offline-provider-banner">
            <div>{tr("Host offline — {state}", { state: providers.length ? tr("showing cached models") : tr("no cached models") })}</div>
            {disabled ? <div className="text-ink-muted">{tr("Read-only until the host reconnects.")}</div> : null}
          </div>
        )}

        {!searching && favRows.length > 0 && (
          <>
            <div className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">{tr("favorites")}</div>
            {favRows.map((r) => renderRow(r, true))}
          </>
        )}

        {searching ? (
          flatSearchRows.length > 0 ? (
            <>
              <div className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">{tr("RESULTS")}</div>
              {favRows.map((r) => renderRow(r, true))}
              {renderEntries(allPicked.rows, true)}
            </>
          ) : null
        ) : browsingRows.length > 0 ? (
          <>
            <div className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">{tr("MODELS")}</div>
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
                        {g.rows.length} {g.rows.length === 1 ? tr("model") : tr("models")}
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
            <div className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-muted">{tr("CODING AGENTS · ACP")}</div>
            {agentEntries.map(({ provider, rows: agentRows, entries }) => renderAgent(provider, agentRows, entries))}
          </>
        ) : null}

        {noRows && (
          <div className="px-3 py-3 text-ink-dim">
            {filter
              ? freeIdBlockedProvider
                ? tr("{provider} needs its required key — configure it in settings", { provider: providerDisplayName(freeIdBlockedProvider.name) })
                : disabled
                  ? tr("no match — host offline, free ids are read-only")
                  : tr("no match — enter keeps it as a free id")
              : disabled ? tr("host offline — no cached models") : tr("no providers")}
          </div>
        )}
      </div>

      {effortDrill ? (
        <div className="min-h-0 overflow-y-auto py-1" data-testid="effort-drill">
          <button
            type="button"
            onClick={() => setEffortDrill(null)}
            className="flex min-h-11 w-full items-center gap-2 px-4 py-2 text-left font-mono text-[12px] text-ink-secondary hover:bg-hover hover:text-ink-primary"
          >
            ← {effortDrill.kind === "family" ? prettifyModelId(effortDrill.family.base) : primaryFor(effortDrill.row)}
          </button>
          {renderDrillSections(effortDrill, () => setEffortDrill(null))}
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
          {tr("+ Manage providers & agents")}
        </button>
      </div>
      </div>
    </AdaptivePopover>
  );
}
