import type { ModelPick, ProviderRow } from "./types/klanker";
import { modelDisplayLabel, modelDisplayName, providerDisplayName } from "./providerDisplay";

export interface PickRow {
  provider: string;
  model: string;
  /** display label: bare model id, or the provider name for default rows. */
  label: string;
  /** provider name — grouping key for the optional grouped view. */
  group: string;
  /** provider-level error (e.g. acp agent without a command). */
  error?: string;
  /** this row selects the provider's own default model. */
  isDefault?: boolean;
  /** manifest default model behind a provider-default pick row. */
  displayModel?: string;
  /** provider-supplied human title for the exact wire id (discovery cache
   *  v2); absent for ACP agents, manual entries and older relays. */
  modelName?: string;
}

const samePick = (a: ModelPick, b: ModelPick): boolean =>
  a.provider === b.provider && a.model === b.model;

export function isAcpProvider(provider: Pick<ProviderRow, "name" | "kind">): boolean {
  return (provider.kind || "").toLowerCase() === "acp-agent" || provider.name.toLowerCase().startsWith("acp.");
}

/** Picker readiness rule (W25b): ACP agents are always user-selectable.
 *  LLM rows with a required key disappear only when a new-enough relay
 *  explicitly reports `key_configured: false`; absent metadata on older
 *  relays keeps the row visible. */
export function pickerEligible(provider: ProviderRow): boolean {
  if (isAcpProvider(provider)) return true;
  return !(provider.key_env && provider.key_required !== false && provider.key_configured === false);
}

/** Split Klanker's own LLM harness providers from external ACP coding agents. */
export function splitProviderRows(providers: ProviderRow[]): { llmProviders: ProviderRow[]; acpProviders: ProviderRow[] } {
  const llmProviders: ProviderRow[] = [];
  const acpProviders: ProviderRow[] = [];
  for (const provider of providers) {
    if (isAcpProvider(provider)) acpProviders.push(provider);
    else llmProviders.push(provider);
  }
  return { llmProviders, acpProviders };
}

/** Provider-default rows are real selectable entities only for agents and
 *  host-resolved shims. A bare OpenAI-compatible provider name is a category,
 *  never a model. */
function providerDefaultEntity(p: ProviderRow): boolean {
  const kind = (p.kind || "").toLowerCase();
  const name = p.name.toLowerCase();
  return isAcpProvider(p) || kind === "echo" || name === "echo" || (name === "openai.default" && (p.source === "env" || !!p.url_env));
}

/** Expand provider rows into one pick row per model.
 *  Once a relay advertises `auto_discover`, model rows are exact: no
 *  discovered/manual models and no explicit manifest default means zero rows.
 *  Legacy rows without that metadata keep a provider-default row only when
 *  the manifest names a default model or the provider itself is a meaningful
 *  default entity (ACP agent, Echo, or the openai.default env shim). */
export function expandRows(providers: ProviderRow[]): PickRow[] {
  const out: PickRow[] = [];
  for (const p of providers) {
    const models = (p.models ?? []).filter((m) => m && m.trim());
    const explicitDefault = (p.model || "").trim();
    const names = p.model_names || {};
    const nameFor = (wireId: string): string | undefined => names[wireId]?.trim() || undefined;
    if (models.length === 0) {
      if (p.auto_discover !== undefined) {
        if (!explicitDefault) continue;
      } else if (!explicitDefault && !providerDefaultEntity(p)) {
        continue;
      }
      out.push({
        provider: p.name,
        model: "",
        label: explicitDefault || providerDisplayName(p.name),
        group: p.name,
        error: p.error,
        isDefault: true,
        displayModel: explicitDefault,
        modelName: explicitDefault ? nameFor(explicitDefault) : undefined,
      });
      continue;
    }
    for (const model of models) {
      out.push({
        provider: p.name,
        model,
        label: model,
        group: p.name,
        error: p.error,
        modelName: nameFor(model),
      });
    }
    if (p.auto_discover !== undefined && explicitDefault && !models.includes(explicitDefault)) {
      out.push({
        provider: p.name,
        model: explicitDefault,
        label: explicitDefault,
        group: p.name,
        error: p.error,
        modelName: nameFor(explicitDefault),
      });
    }
  }
  return out;
}

/** Flat pick list: favorites first (in stored order), then every
 *  provider/model row. Duplicate favorites are dropped from the tail so a
 *  starred row appears exactly once. While searching, matches are ranked
 *  exact → prefix → substring against model/free-id text before provider
 *  text; browsing keeps the manifest order unchanged. */
export function pickerRows(
  providers: ProviderRow[],
  favorites: ModelPick[],
  filter = ""
): { favorites: PickRow[]; rows: PickRow[] } {
  const q = filter.trim().toLowerCase();
  const matchScore = (r: PickRow): number => {
    if (!q) return 0;
    const provider = r.provider.toLowerCase();
    const displayProvider = providerDisplayName(r.provider).toLowerCase();
    const model = r.model.toLowerCase();
    const displayModel = modelDisplayName(r.displayModel || r.model, r.provider).primary.toLowerCase();
    // The name users actually see — the provider-supplied title when one
    // exists, else the prettified fallback. Search matches it alongside the
    // raw id so typing either the wire id or the human name finds the row.
    const displayLabel = modelDisplayLabel(r.displayModel || r.model, r.modelName).toLowerCase();
    const label = r.label.toLowerCase();
    const freeId = `${r.provider}:${r.model}`.toLowerCase();
    if (freeId === q) return 0;
    if (model === q || displayModel === q || displayLabel === q || (!model && label === q)) return 1;
    if (provider === q || displayProvider === q) return 2;
    if (model.startsWith(q) || displayModel.startsWith(q) || displayLabel.startsWith(q)) return 3;
    if (provider.startsWith(q) || displayProvider.startsWith(q)) return 4;
    if (freeId.startsWith(q) || label.startsWith(q)) return 5;
    if (model.includes(q) || displayModel.includes(q) || displayLabel.includes(q)) return 6;
    if (provider.includes(q) || displayProvider.includes(q)) return 7;
    if (freeId.includes(q) || label.includes(q)) return 8;
    return Number.POSITIVE_INFINITY;
  };
  const ranked = <T extends PickRow>(rows: T[]): T[] => {
    if (!q) return rows;
    return rows
      .map((row, index) => ({ row, index, score: matchScore(row) }))
      .filter((entry) => Number.isFinite(entry.score))
      .sort((a, b) => a.score - b.score || a.index - b.index)
      .map((entry) => entry.row);
  };
  const match = (r: PickRow) => Number.isFinite(matchScore(r));
  const favSet = new Set(favorites.map((f) => `${f.provider} ${f.model}`));
  const ineligible = new Set(providers.filter((p) => !pickerEligible(p)).map((p) => p.name));
  const eligibleProviders = providers.filter(pickerEligible);
  const expanded = expandRows(eligibleProviders);
  const byPick = new Map<string, PickRow>();
  for (const r of expanded) byPick.set(`${r.provider} ${r.model}`, r);
  const favoritesOut: PickRow[] = [];
  for (const f of favorites) {
    if (ineligible.has(f.provider)) continue;
    const row = byPick.get(`${f.provider} ${f.model}`) ?? {
      provider: f.provider,
      model: f.model,
      label: f.model || providerDisplayName(f.provider),
      group: f.provider,
    };
    if (match(row)) favoritesOut.push(row);
  }
  const rows = expanded.filter(
    (r) => !favSet.has(`${r.provider} ${r.model}`) && match(r)
  );
  return { favorites: ranked(favoritesOut), rows: ranked(rows) };
}

/** Group flat rows by provider for the browsing view. */
export function groupRows(rows: PickRow[]): { provider: string; error?: string; rows: PickRow[] }[] {
  const groups = new Map<string, { provider: string; error?: string; rows: PickRow[] }>();
  for (const r of rows) {
    let g = groups.get(r.group);
    if (!g) {
      g = { provider: r.group, error: r.error, rows: [] };
      groups.set(r.group, g);
    }
    g.rows.push(r);
  }
  return [...groups.values()].filter((group) => group.rows.length > 0);
}

/** Free-id input: "provider:model" is explicit; a bare model id binds to
 *  `fallbackProvider` when given, else the single provider in `providers`
 *  when unambiguous, else the raw text as provider (provider-default row).
 *  "provider:" alone = that provider's default model. */
export function parseFreeId(
  text: string,
  providers: ProviderRow[],
  fallbackProvider = ""
): ModelPick | null {
  const raw = text.trim();
  if (!raw) return null;
  if (raw.includes(":")) {
    const [provider, ...rest] = raw.split(":");
    const p = provider.trim();
    if (!p) return null;
    return { provider: p, model: rest.join(":").trim() };
  }
  if (providers.some((p) => p.name === raw)) return { provider: raw, model: "" };
  if (fallbackProvider) return { provider: fallbackProvider, model: raw };
  const owners = providers.filter((p) => (p.models ?? []).includes(raw));
  if (owners.length === 1) return { provider: owners[0].name, model: raw };
  return { provider: "", model: raw };
}

export function picksEqual(a: ModelPick | null | undefined, b: ModelPick | null | undefined): boolean {
  return (a?.provider || "") === (b?.provider || "") && (a?.model || "") === (b?.model || "");
}

export function isStarred(row: PickRow, favorites: ModelPick[]): boolean {
  return favorites.some((f) => samePick(f, row));
}
