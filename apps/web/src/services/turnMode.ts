export type ReasoningLevel = "auto" | "off" | "low" | "medium" | "high";
export type AcpPref = { mode?: string; thought_level?: string; speed?: string };

const LEGACY_TURN_MODE_STORAGE_KEY = "klanker.turnMode";
const TURN_MODE_MIGRATED_STORAGE_KEY = "klanker.turnMode.migrated";
export const REASONING_STORAGE_KEY = "klanker.reasoning";
export const ACP_PREFS_STORAGE_KEY = "klanker.acpPrefs";

/**
 * One-time boot cleanup for the retired composer turn-mode picker. Routing is
 * permanently `auto`; the legacy value is inert after removal and is never read.
 */
export function migrateLegacyTurnMode(storage: Storage = localStorage): boolean {
  try {
    if (storage.getItem(TURN_MODE_MIGRATED_STORAGE_KEY)) return false;
    storage.removeItem(LEGACY_TURN_MODE_STORAGE_KEY);
    storage.setItem(TURN_MODE_MIGRATED_STORAGE_KEY, "1");
    return true;
  } catch {
    return false;
  }
}

export function readReasoningLevel(): ReasoningLevel {
  try {
    const raw = window.localStorage.getItem(REASONING_STORAGE_KEY);
    return raw === "off" || raw === "low" || raw === "medium" || raw === "high" || raw === "auto" ? raw : "auto";
  } catch {
    return "auto";
  }
}

export function writeReasoningLevel(level: ReasoningLevel): void {
  try {
    window.localStorage.setItem(REASONING_STORAGE_KEY, level);
  } catch {}
}

export function readAcpPrefs(): Record<string, AcpPref> {
  try {
    const raw = JSON.parse(window.localStorage.getItem(ACP_PREFS_STORAGE_KEY) || "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, AcpPref> : {};
  } catch {
    return {};
  }
}

export function readAcpPref(provider: string): AcpPref {
  return readAcpPrefs()[provider] || {};
}

export function writeAcpPref(provider: string, patch: AcpPref): AcpPref {
  const prefs = readAcpPrefs();
  const next = { ...(prefs[provider] || {}), ...patch };
  for (const k of Object.keys(next) as (keyof AcpPref)[]) if (!next[k]) delete next[k];
  prefs[provider] = next;
  try {
    window.localStorage.setItem(ACP_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {}
  return next;
}
