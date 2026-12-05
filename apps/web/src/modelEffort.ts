/**
 * Effort-suffixed model families (klanker W23): ACP agents like devin expose
 * one base model in several reasoning-effort variants
 * (`swe-2-1-low` / `swe-2-1-medium` / `swe-2-1-high`). The wire model id must
 * stay exact — grouping is display-only and purely client-side.
 */

export const EFFORT_SUFFIXES = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "lightning",
] as const;

export type EffortSuffix = (typeof EFFORT_SUFFIXES)[number];

/** Split `swe-2-1-high` into `{ base: "swe-2-1", effort: "high" }`.
 *  Returns null when the model id does not end in a known effort suffix. */
export function splitEffortSuffix(model: string): { base: string; effort: EffortSuffix } | null {
  const m = /^(.*)-([a-z]+)$/.exec(model.trim().toLowerCase());
  if (!m) return null;
  const suffix = m[2] as EffortSuffix;
  if (!(EFFORT_SUFFIXES as readonly string[]).includes(suffix)) return null;
  const base = model.trim().slice(0, model.trim().length - suffix.length - 1);
  if (!base) return null;
  return { base, effort: suffix };
}

export function effortLabel(effort: string): string {
  if (!effort) return "";
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

export interface EffortFamilyRow<T> {
  type: "row";
  row: T;
}

export interface EffortFamilyGroup<T> {
  type: "family";
  provider: string;
  base: string;
  /** variants in original list order, exact wire model ids preserved */
  variants: { row: T; model: string; effort: EffortSuffix }[];
}

export type EffortFamilyEntry<T> = EffortFamilyRow<T> | EffortFamilyGroup<T>;

interface EffortRowLike {
  provider: string;
  model: string;
}

/** Collapse rows that share provider + effort-stripped base into one family
 *  entry — but only when 2+ variants of the same base exist. Singles and
 *  non-suffixed rows pass through in original order, never dropped. */
export function groupEffortFamilies<T extends EffortRowLike>(rows: T[]): EffortFamilyEntry<T>[] {
  const byKey = new Map<string, { provider: string; base: string; variants: { row: T; model: string; effort: EffortSuffix; index: number }[] }>();
  rows.forEach((row, index) => {
    const split = splitEffortSuffix(row.model);
    if (!split) return;
    const key = `${row.provider}::${split.base}`;
    const bucket = byKey.get(key) || { provider: row.provider, base: split.base, variants: [] };
    bucket.variants.push({ row, model: row.model, effort: split.effort, index });
    byKey.set(key, bucket);
  });
  const familyKeys = new Set<string>();
  for (const [key, bucket] of byKey) {
    if (bucket.variants.length >= 2) familyKeys.add(key);
  }
  const out: EffortFamilyEntry<T>[] = [];
  const emittedFamily = new Set<string>();
  for (const row of rows) {
    const split = splitEffortSuffix(row.model);
    const key = split ? `${row.provider}::${split.base}` : "";
    if (split && familyKeys.has(key)) {
      if (emittedFamily.has(key)) continue;
      emittedFamily.add(key);
      const bucket = byKey.get(key)!;
      out.push({
        type: "family",
        provider: row.provider,
        base: split.base,
        variants: bucket.variants
          .sort((a, b) => a.index - b.index)
          .map(({ row: r, model, effort }) => ({ row: r, model, effort })),
      });
    } else {
      out.push({ type: "row", row });
    }
  }
  return out;
}

/** Pick the default variant of a family: the currently selected model when it
 *  is part of the family, else `medium` when present, else the first variant. */
export function defaultFamilyModel<T extends EffortRowLike>(
  family: EffortFamilyGroup<T>,
  currentModel: string | undefined,
): string {
  if (currentModel && family.variants.some((v) => v.model === currentModel)) return currentModel;
  const medium = family.variants.find((v) => v.effort === "medium");
  if (medium) return medium.model;
  return family.variants[0]?.model || "";
}

/**
 * Per-model effort memory (W25): one JSON map keyed `provider:base` for ACP
 * effort families and `provider:model` for standard LLM rows, holding the
 * last effort/reasoning level the user picked for exactly that model. When a
 * value is present it wins over the global `klanker.reasoning` key — the
 * picker restores it into the global key on activation because the wire
 * protocol only carries one reasoning level per turn.
 */
export const MODEL_EFFORT_STORAGE_KEY = "klanker.modelEffort";

export function readModelEffortMap(): Record<string, string> {
  try {
    const raw = JSON.parse(window.localStorage.getItem(MODEL_EFFORT_STORAGE_KEY) || "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function readModelEffort(key: string): string {
  return readModelEffortMap()[key] || "";
}

export function writeModelEffort(key: string, effort: string): void {
  const map = readModelEffortMap();
  if (effort) map[key] = effort;
  else delete map[key];
  try {
    window.localStorage.setItem(MODEL_EFFORT_STORAGE_KEY, JSON.stringify(map));
  } catch {}
}

