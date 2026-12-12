import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Bot, Check, ChevronDown, Cpu, RefreshCw, Star } from "lucide-react";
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
  const drillAnchorRef = useRef<HTMLElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [cardPos, setCardPos] = useState<{ left: number; top: number } | null>(null);
  const pillLeaveRef = useRef<number>(0);
  const [pillDrill, setPillDrill] = useState<EffortMenuTarget | null>(null);
  const [pillCardPos, setPillCardPos] = useState<{ left: number; top: number; above: boolean } | null>(null);

  useEffect(() => {
    if (open) {
      setFilter("");
      setEffortDrill(null);
      setPillDrill(null);
      setExpandedAgents({});
      window.setTimeout(() => {
        if (!sheetModeRef.current) inputRef.current?.focus();
      }, 0);
    }
  }, [open]);

  /** The options card floats beside the still-open list on desktop, anchored
   *  to the drilled row's height like a submenu — sheets keep the in-place
   *  drill. Position tracks the row while the list scrolls; a row scrolled
   *  fully out of view closes the card. */
  const syncCardPos = useCallback(() => {
    let el = drillAnchorRef.current;
    if (!el || !el.isConnected) el = scrollRef.current;
    if (!el) {
      setCardPos(null);
      return;
    }
    const r = el.getBoundingClientRect();
    const sc = scrollRef.current?.getBoundingClientRect();
    if (sc && (r.bottom < sc.top || r.top > sc.bottom)) {
      setEffortDrill(null);
      return;
    }
    const cardW = cardRef.current?.offsetWidth || 300;
    const cardH = cardRef.current?.offsetHeight || 0;
    // The card is position:absolute inside the popup DOM; floating-ui anchors
    // the positioner via transform, so translate viewport coords into the
    // containing block's space.
    const parentRect = cardRef.current?.offsetParent?.getBoundingClientRect();
    const px = parentRect?.left ?? 0;
    const py = parentRect?.top ?? 0;
    // Prefer the row's right side; when it overflows, clamp into the viewport
    // even if that overlaps the list a little — flipping fully left covers the
    // rows far more. Whichever side covers less of the anchor wins.
    const rightPos = Math.max(8, Math.min(r.right + 8, window.innerWidth - cardW - 8));
    const leftPos = Math.max(8, r.left - cardW - 8);
    const overlap = (x: number) => Math.max(0, Math.min(r.right, x + cardW) - Math.max(r.left, x));
    const left = overlap(leftPos) < overlap(rightPos) ? leftPos : rightPos;
    let top = Math.min(r.top, window.innerHeight - cardH - 8);
    if (sc && cardH <= sc.height) top = Math.min(top, sc.bottom - cardH);
    top = Math.max(8, top);
    setCardPos((prev) => {
      const next = { left: left - px, top: top - py };
      return prev && prev.left === next.left && prev.top === next.top ? prev : next;
    });
  }, []);

  useLayoutEffect(() => {
    if (!effortDrill || sheetMode) {
      setCardPos(null);
      return;
    }
    syncCardPos();
    window.addEventListener("resize", syncCardPos);
    return () => window.removeEventListener("resize", syncCardPos);
  }, [effortDrill, sheetMode, syncCardPos]);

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
  const savedPickLevel = isAcpPick && pick?.model ? readModelEffort(`${pick.provider}:${pick.model}`) : "";
  const acpEffort = isAcpPick
    ? (savedPickLevel && acpThoughtLevels.includes(savedPickLevel) ? savedPickLevel : "") ||
      readAcpPref(pick?.provider || "").thought_level ||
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
    // Sheets stay open after a pick — the picked row immediately shows its
    // inline options; popovers keep the classic pick-and-dismiss.
    if (!sheetModeRef.current) setOpen(false);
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

  interface OptionRow {
    key: string;
    label: string;
    options: { value: string; label: string }[];
    current: string;
    onChange: (value: string) => void;
  }

  /** The one options surface: every row kind resolves to labeled select rows —
   *  ACP agents expose their advertised session knobs (thought_level / speed),
   *  LLM rows carry the per-model reasoning level, effort families their
   *  variant list. Same card everywhere, different options per provider. */
  const buildOptionRows = (target: EffortMenuTarget): OptionRow[] => {
    const out: OptionRow[] = [];
    if (target.kind === "acp") {
      const provider = target.provider;
      const pref = readAcpPref(provider.name);
      const agentRows = pickerRows([provider], [], "").rows;
      const targetModel = target.row?.model || (pick?.provider === provider.name ? pick?.model : "") || "";
      const targetSplit = targetModel ? splitEffortSuffix(targetModel) : null;
      const thoughtOptions = provider.thought_levels ?? [];
      const speedOptions = provider.speeds ?? [];
      if (thoughtOptions.length) {
        // Reasoning effort is remembered per model: the row's exact wire id
        // keys the memory; the provider-level pref only applies when there is
        // no model context (agent-header drill without a picked model).
        const levelKey = targetModel ? `${provider.name}:${targetModel}` : "";
        const savedLevel = levelKey ? readModelEffort(levelKey) : "";
        out.push({
          key: "thought_level",
          label: "Reasoning effort",
          options: thoughtOptions.map((option) => ({ value: option, label: option })),
          current:
            (savedLevel && thoughtOptions.includes(savedLevel) ? savedLevel : "") ||
            pref.thought_level ||
            (targetSplit && thoughtOptions.includes(targetSplit.effort) ? targetSplit.effort : "") ||
            provider.thought_level ||
            thoughtOptions[0] ||
            "",
          onChange: (value) => {
            if (levelKey) {
              writeModelEffort(levelKey, value);
              bumpAcpPrefTick((t) => t + 1);
            } else {
              setAcpField(provider, "thought_level", value);
            }
          },
        });
      } else if (targetSplit) {
        const family = groupEffortFamilies(agentRows).find(
          (entry): entry is EffortFamilyGroup<PickRow> => entry.type === "family" && entry.base === targetSplit.base,
        );
        const variants: { model: string; effort: EffortSuffix }[] = family
          ? canonicalVariants(family)
          : agentRows
              .filter((r) => splitEffortSuffix(r.model)?.base === targetSplit.base)
              .map((r) => ({ model: r.model, effort: splitEffortSuffix(r.model)!.effort }));
        if (variants.length) {
          const pickSplit = pick?.provider === provider.name && pick?.model ? splitEffortSuffix(pick.model) : null;
          const saved = readModelEffort(`${provider.name}:${targetSplit.base}`);
          const current =
            (pickSplit && pickSplit.base === targetSplit.base ? pickSplit.effort : "") ||
            (variants.some((v) => v.effort === saved) ? (saved as EffortSuffix) : "") ||
            targetSplit.effort;
          out.push({
            key: "effort",
            label: "Reasoning effort",
            options: variants.map((v) => ({ value: v.effort, label: effortLabel(v.effort) })),
            current,
            onChange: (effort) => {
              const variant = variants.find((v) => v.effort === effort);
              if (!variant) return;
              writeModelEffort(`${provider.name}:${targetSplit.base}`, effort);
              onPick({ provider: provider.name, model: variant.model });
            },
          });
        }
      }
      if (speedOptions.length) {
        out.push({
          key: "speed",
          label: "Fast mode",
          options: speedOptions.map((option) => ({ value: option, label: option })),
          current: pref.speed || provider.speed || speedOptions[0] || "",
          onChange: (value) => setAcpField(provider, "speed", value),
        });
      }
      return out;
    }
    if (target.kind === "family") {
      const family = target.family;
      const variants = canonicalVariants(family);
      const effective = effectiveFamilyVariant(family);
      out.push({
        key: "effort",
        label: "Reasoning effort",
        options: variants.map((v) => ({ value: v.effort, label: effortLabel(v.effort) })),
        current: effective?.effort || "",
        onChange: (effort) => {
          const variant = variants.find((v) => v.effort === effort);
          if (!variant) return;
          writeModelEffort(`${family.provider}:${family.base}`, effort);
          onPick({ provider: family.provider, model: variant.model });
        },
      });
      return out;
    }
    const row = target.row;
    const effortKey = `${row.provider}:${row.model}`;
    const saved = readModelEffort(effortKey);
    out.push({
      key: "reasoning",
      label: "Reasoning effort",
      options: [{ value: "auto", label: "Auto" }, ...REASONING_MENU_LEVELS.map((level) => ({ value: level, label: effortLabel(level) }))],
      current: saved || (reasoning !== "auto" ? reasoning : "auto"),
      onChange: (level) => {
        writeModelEffort(effortKey, level === "auto" ? "" : level);
        writeReasoningLevel(level as ReasoningLevel);
        setReasoning(level as ReasoningLevel);
        onPick({ provider: row.provider, model: row.model });
      },
    });
    return out;
  };

  const renderOptionControls = (target: EffortMenuTarget) =>
    buildOptionRows(target).map((group) =>
      group.options.length ? (
        <div key={group.key} className="flex min-h-11 items-center gap-3 py-1" data-testid={`model-option-${group.key}`}>
          <span className="w-32 shrink-0 text-[12px] text-ink-secondary">{group.label}</span>
          <Select
            ariaLabel={group.label}
            value={group.current}
            variant="compact"
            className="w-40 min-w-0 shrink"
            disabled={disabled}
            options={group.options}
            onChange={group.onChange}
          />
        </div>
      ) : null,
    );

  const bindLongPress = useLongPress<EffortMenuTarget>((target) => {
    if (!disabled) setEffortDrill(target);
  });

  const hoverTimerRef = useRef<number>(0);
  /** Hover dwell on a precise pointer opens the same options card — no hidden
   *  gesture needed to discover per-model options on desktop. */
  const hoverDrill = (target: EffortMenuTarget) => ({
    onMouseEnter: (e: React.MouseEvent) => {
      drillAnchorRef.current = e.currentTarget as HTMLElement;
      if (disabled || sheetModeRef.current) return;
      try {
        if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
      } catch {
        return;
      }
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = window.setTimeout(() => setEffortDrill(target), 350);
    },
    onMouseLeave: () => window.clearTimeout(hoverTimerRef.current),
  });

  /** Row gestures for the options card: right-click (desktop), long-press
   *  (touch) and hover dwell all open the same drill-in card. */
  const effortMenuProps = (target: EffortMenuTarget | null) =>
    target
      ? {
          onPointerDownCapture: (e: React.PointerEvent) => {
            drillAnchorRef.current = e.currentTarget as HTMLElement;
          },
          onContextMenu: (e: React.MouseEvent) => {
            e.preventDefault();
            drillAnchorRef.current = e.currentTarget as HTMLElement;
            if (!disabled) setEffortDrill(target);
          },
          ...hoverDrill(target),
          ...bindLongPress(target),
        }
      : {};

  // Hovering the composer pill surfaces the picked model's options card
  // without opening the list — same card, anchored to the pill.
  const pillRow: PickRow | null = pick?.provider
    ? { provider: pick.provider, model: pick.model, label: pick.model, group: pick.provider }
    : null;
  const pillTarget: EffortMenuTarget | null = pillRow
    ? isAcpPick
      ? pickProviderRow
        ? { kind: "acp", provider: pickProviderRow, row: pillRow }
        : null
      : { kind: "llm", row: pillRow }
    : null;
  const pillHoverProps = {
    onMouseEnter: (e: React.MouseEvent) => {
      if (disabled || open || !pillTarget || sheetModeRef.current) return;
      try {
        if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
      } catch {
        return;
      }
      const el = e.currentTarget as HTMLElement;
      window.clearTimeout(pillLeaveRef.current);
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = window.setTimeout(() => {
        const r = el.getBoundingClientRect();
        const above = r.top > 240;
        setPillCardPos({
          left: Math.max(8, Math.min(r.left, window.innerWidth - 308)),
          top: above ? r.top - 8 : r.bottom + 8,
          above,
        });
        setPillDrill(pillTarget);
      }, 350);
    },
    onMouseLeave: () => {
      window.clearTimeout(hoverTimerRef.current);
      window.clearTimeout(pillLeaveRef.current);
      pillLeaveRef.current = window.setTimeout(() => setPillDrill(null), 220);
    },
  };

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
    const target: EffortMenuTarget | null = isAcp
      ? acpRow
        ? { kind: "acp", provider: acpRow, row }
        : null
      : { kind: "llm", row };
    const savedReasoning = !isAcp ? readModelEffort(`${row.provider}:${row.model}`) : "";
    const reasoningBadge =
      savedReasoning === "off" || savedReasoning === "low" || savedReasoning === "medium" || savedReasoning === "high"
        ? effortLabel(savedReasoning)
        : "";
    // ACP rows tag the *effective session level*, not the model id's suffix —
    // per-model memory, then agent pref, then suffix/default — like the pill.
    const acpLevels = acpRow?.thought_levels ?? [];
    const savedRowLevel = isAcp ? readModelEffort(`${row.provider}:${row.model}`) : "";
    const acpRowEffort = isAcp
      ? (savedRowLevel && acpLevels.includes(savedRowLevel) ? savedRowLevel : "") ||
        readAcpPref(row.provider).thought_level ||
        (soloEffort && acpLevels.includes(soloEffort.effort) ? soloEffort.effort : "") ||
        acpRow?.thought_level ||
        acpLevels[0] ||
        ""
      : "";
    return (
      <div key={`${row.provider} ${row.model}`} className="px-1">
      <div className="group flex items-center gap-1">
        <button
          type="button"
          onClick={() => commit({ provider: row.provider, model: row.model })}
          disabled={disabled}
          title={disabled ? "Host offline — model switching is read-only" : rawId}
          {...effortMenuProps(target)}
          className={`flex min-h-11 min-w-0 md:min-h-9 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left ${
            selected
              ? "bg-elevated text-ink-primary"
              : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
          } ${disabled ? "cursor-not-allowed opacity-60 hover:bg-transparent hover:text-ink-secondary" : ""}`}
        >
          <span className="w-3.5 shrink-0 text-center">{selected && <Check className="h-3.5 w-3.5" />}</span>
          {row.provider.toLowerCase().startsWith("acp.") ? <Bot className="h-3.5 w-3.5 shrink-0 text-ink-muted" /> : null}
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-primary">{primaryFor(row)}</span>
          {isAcp && (acpRowEffort || soloEffort) ? (
            <span className="shrink-0 rounded border border-subtle px-1.5 py-0.5 text-[9px] text-ink-dim" data-testid="effort-tag">
              {effortLabel(acpRowEffort || soloEffort?.effort || "")}
            </span>
          ) : soloEffort ? (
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
      {selected && target && sheetMode ? (
        // Perplexity-style inline options — touch/sheet only. On desktop the
        // floating card (hover dwell / right-click) is the options surface.
        <div className="pl-10 pr-3 pb-1" data-testid="model-options-inline">
          {renderOptionControls(target)}
        </div>
      ) : null}
      </div>
    );
  };

  /** One row per effort family (`swe-2-1` covering `-low/-medium/-high`): a
   *  plain click commits the remembered effort's exact wire id, right-click /
   *  long-press / hover dwell opens the options card for the family. */
  const renderFamily = (family: EffortFamilyGroup<PickRow>, showProvider: boolean) => {
    const inFamily = family.variants.find((v) => v.model === pick?.model && family.provider === pick?.provider);
    const selected = !!inFamily;
    const effective = effectiveFamilyVariant(family);
    const starRow = family.variants.find((v) => v.model === (effective?.model || ""))?.row || family.variants[0]?.row;
    const starred = starRow ? isStarred(starRow, favorites) : false;
    const rawId = `${family.provider}:${family.base}-<effort>`;
    return (
      <div key={`${family.provider} ${family.base}`} className="px-1" data-testid={`effort-family-${family.base}`}>
      <div className="group flex items-center gap-1">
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
      {selected && sheetMode ? (
        <div className="pl-10 pr-3 pb-1" data-testid="model-options-inline">
          {renderOptionControls({ kind: "family", family })}
        </div>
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

  const renderDrillCard = (target: EffortMenuTarget) => {
    const providerName =
      target.kind === "acp" ? target.provider.name : target.kind === "family" ? target.family.provider : target.row.provider;
    const provider = target.kind === "acp" ? target.provider : providers.find((p) => p.name === providerName);
    const acpProvider = isAcpName(providerName);
    const row = target.kind === "family" ? undefined : target.row;
    const family = target.kind === "family" ? target.family : null;
    const starRow = row
      ? row
      : family
        ? family.variants.find((v) => v.model === effectiveFamilyVariant(family)?.model)?.row || family.variants[0]?.row
        : undefined;
    const starred = starRow ? isStarred(starRow, favorites) : false;
    const title = family
      ? modelDisplayName(family.base, providerName).primary
      : row
        ? modelDisplayName(splitEffortSuffix(row.displayModel || row.model)?.base || row.displayModel || row.model, providerName).primary
        : providerDisplayName(provider ?? providerName);
    return (
      <div className="py-1" data-testid="model-options-drill">
        {sheetMode ? (
          // The sheet drill replaces the list — this is the only path back.
          <button
            type="button"
            onClick={() => setEffortDrill(null)}
            className="flex min-h-11 w-full items-center gap-2 px-4 py-2 text-left font-mono text-[12px] text-ink-secondary hover:bg-hover hover:text-ink-primary"
          >
            ← {providerDisplayName(provider ?? providerName)} options
          </button>
        ) : null}
        <div className="flex items-center gap-2 px-4 pb-1">
          {acpProvider ? <Bot className="h-4 w-4 shrink-0 text-ink-muted" /> : <Cpu className="h-4 w-4 shrink-0 text-ink-muted" />}
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-primary">{title}</span>
          {starRow ? (
            <button
              type="button"
              title={disabled ? "Host offline — starring is read-only" : starred ? "unstar" : "pin"}
              aria-label={starred ? `Unstar ${providerName}:${starRow.model}` : `Star ${providerName}:${starRow.model}`}
              disabled={disabled}
              onClick={() => onStar({ provider: starRow.provider, model: starRow.model }, !starred)}
              className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md ${starred ? "text-ink-primary" : "text-ink-dim hover:text-ink-primary"} disabled:opacity-40`}
            >
              <Star className="h-3.5 w-3.5" fill={starred ? "currentColor" : "none"} />
            </button>
          ) : null}
        </div>
        <div className="flex items-center gap-2 px-4 pb-2">
          <span className="font-mono text-[10px] text-ink-dim">{providerName}</span>
          {acpProvider ? (
            <span className="rounded border border-subtle bg-surface px-1.5 py-0.5 text-[9px] uppercase text-ink-muted">ACP</span>
          ) : null}
        </div>
        <div className="px-4">{renderOptionControls(target)}</div>
      </div>
    );
  };

  const tIconCls = placement === "composer" ? "h-3.5 w-3.5 md:h-3 md:w-3" : "h-3 w-3";

  return (
    <>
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
          {...(placement === "composer" ? pillHoverProps : {})}
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 text-[11px] outline-none transition-colors ${
            placement === "composer"
              ? "h-10 min-w-0 max-w-[55vw] shrink md:h-8 md:max-w-[220px]"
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
          {isAcpPick ? <Bot className={`${tIconCls} shrink-0 text-ink-secondary cq-hide`} /> : null}
          {isAcpPick && pick?.model ? (
            <>
              <span className="shrink-0 font-mono cq-hide">{acpAgentLabel}&nbsp;·&nbsp;</span>
              <span className="min-w-0 truncate font-mono">{pickModelLabel}</span>
            </>
          ) : (
            <span className="min-w-0 truncate font-mono">{shortLabel}</span>
          )}
          {effortTag ? <span className="shrink-0 font-mono text-ink-dim" data-testid="trigger-effort-tag">&nbsp;· {effortTag}</span> : null}
          <ChevronDown className={`${tIconCls} shrink-0 text-ink-dim`} />
        </button>
      }
    >
      <div className={effortDrill && sheetMode ? "hidden" : ""}>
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
      </div>

      <div
        ref={scrollRef}
        onScroll={() => {
          if (!sheetModeRef.current && effortDrill) syncCardPos();
        }}
        className="max-h-80 overflow-y-auto overscroll-y-contain py-1"
        data-testid="model-picker-scroll"
      >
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
      </div>

      {effortDrill ? (
        sheetMode ? (
          <div>{renderDrillCard(effortDrill)}</div>
        ) : (
          // Floating card inside the popup's DOM (outside-press safe) but
          // position: absolute — it escapes the popup box visually and
          // anchors to the drilled row's height like a submenu.
          <div
            ref={cardRef}
            className="absolute z-10 w-[300px] rounded-md border border-strong bg-surface shadow-lg"
            style={cardPos ? { left: cardPos.left, top: cardPos.top } : { left: 0, top: 0, visibility: "hidden" }}
          >
            {renderDrillCard(effortDrill)}
          </div>
        )
      ) : null}
    </AdaptivePopover>
  {pillDrill && pillCardPos && !open
    ? createPortal(
        <div
          className="fixed z-[95] w-[300px] rounded-md border border-strong bg-surface shadow-lg"
          style={{ left: pillCardPos.left, top: pillCardPos.top, transform: pillCardPos.above ? "translateY(-100%)" : undefined }}
          onMouseEnter={() => window.clearTimeout(pillLeaveRef.current)}
          onMouseLeave={() => {
            window.clearTimeout(pillLeaveRef.current);
            pillLeaveRef.current = window.setTimeout(() => setPillDrill(null), 220);
          }}
        >
          {renderDrillCard(pillDrill)}
        </div>,
        document.body,
      )
    : null}
  </>
  );
}
