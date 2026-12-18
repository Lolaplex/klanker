import type { ExecutionOptions } from "../types/klanker";
import { readModelEffort } from "../modelEffort";

export type ReasoningLevel = "auto" | "off" | "low" | "medium" | "high";
export type TurnMode = "ask" | "plan" | "auto" | "bypass";
export const TURN_MODES: TurnMode[] = ["ask", "plan", "auto", "bypass"];
export type AcpPref = { mode?: string; thought_level?: string; speed?: string };

const LEGACY_TURN_MODE_STORAGE_KEY = "klanker.turnMode";
const TURN_MODE_MIGRATED_STORAGE_KEY = "klanker.turnMode.migrated";
export const REASONING_STORAGE_KEY = "klanker.reasoning";
export const ACP_PREFS_STORAGE_KEY = "klanker.acpPrefs";
export const UNBOUNDED_STORAGE_KEY = "klanker.unbounded";

/**
 * One-time boot cleanup for the retired routing-picker generation of this
 * storage key. The canonical execution-policy picker reuses the key afterwards.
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

/** Canonical execution-policy mode for plain LLM turns. This key was once
 *  used by the retired routing picker; `migrateLegacyTurnMode` runs before the
 *  composer boots and clears exactly that legacy value generation. */
export function readTurnMode(storage?: Storage): TurnMode {
  try {
    const store = storage || window.localStorage;
    const raw = (store.getItem(LEGACY_TURN_MODE_STORAGE_KEY) || "").trim().toLowerCase();
    return raw === "ask" || raw === "plan" || raw === "auto" || raw === "bypass" ? raw : "auto";
  } catch {
    return "auto";
  }
}

export function writeTurnMode(mode: TurnMode, storage?: Storage): void {
  try {
    (storage || window.localStorage).setItem(LEGACY_TURN_MODE_STORAGE_KEY, mode);
  } catch {}
}

export function readUnbounded(storage?: Storage): boolean {
  try {
    return ((storage || window.localStorage).getItem(UNBOUNDED_STORAGE_KEY) || "").trim().toLowerCase() === "1";
  } catch {
    return false;
  }
}

export function writeUnbounded(enabled: boolean, storage?: Storage): void {
  try {
    const store = storage || window.localStorage;
    if (enabled) store.setItem(UNBOUNDED_STORAGE_KEY, "1");
    else store.removeItem(UNBOUNDED_STORAGE_KEY);
    if (!storage && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("klanker:unbounded-changed", { detail: enabled }));
    }
  } catch {}
}

/** Project the persisted Durcharbeiten opt-in onto a turn POST body. The wire
 *  key stays absent when disabled so older relays receive byte-identical
 *  bounded requests. */
export function applyUnboundedPayload<T extends object>(body: T, storage?: Storage): T & { unbounded?: true } {
  return readUnbounded(storage) ? { ...body, unbounded: true } : body;
}

export function readReasoningLevel(): ReasoningLevel {
  try {
    const raw = window.localStorage.getItem(REASONING_STORAGE_KEY);
    return raw === "off" || raw === "low" || raw === "medium" || raw === "high" || raw === "auto" ? raw : "auto";
  } catch {
    return "auto";
  }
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

const EXECUTION_OPTION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REASONING_LEVELS = new Set(["off", "low", "medium", "high"]);

/** Drop empty/invalid execution-option keys before state or wire writes. */
export function cleanExecutionOptions(raw: unknown): ExecutionOptions {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const row = raw as Record<string, unknown>;
  const out: ExecutionOptions = {};
  const reasoning = typeof row.reasoning === "string" ? row.reasoning.trim() : "";
  if (REASONING_LEVELS.has(reasoning)) out.reasoning = reasoning;
  for (const key of ["acp_mode", "thought_level", "speed"] as const) {
    const value = typeof row[key] === "string" ? row[key].trim() : "";
    if (value && EXECUTION_OPTION_RE.test(value)) out[key] = value;
  }
  return out;
}

/** Merge one partial option patch; empty/auto values delete that override. */
export function mergeExecutionOptions(base: ExecutionOptions | undefined, patch: Partial<ExecutionOptions>): ExecutionOptions {
  const merged: Record<string, string> = { ...(base || {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || value === null || value === "" || value === "auto") delete merged[key];
    else merged[key] = String(value);
  }
  return cleanExecutionOptions(merged);
}

export function executionOptionsFromAcpPref(pref: AcpPref): ExecutionOptions {
  return cleanExecutionOptions({
    acp_mode: pref.mode,
    thought_level: pref.thought_level,
    speed: pref.speed,
  });
}

export function acpPrefFromExecutionOptions(options: ExecutionOptions | undefined): AcpPref {
  const clean = cleanExecutionOptions(options);
  return {
    mode: clean.acp_mode,
    thought_level: clean.thought_level,
    speed: clean.speed,
  };
}

function validLegacyOption(value: unknown): string {
  return typeof value === "string" && EXECUTION_OPTION_RE.test(value.trim()) ? value.trim() : "";
}

/** One-shot compatibility seed from retired localStorage caches.
 *
 * This function is read-only by design. It seeds older relays that omit the
 * `options` field, plus legacy userless session/workspace/env fallbacks whose
 * empty objects predate structured options. A new server's exact session/user
 * row — even `{}` — is authoritative and must not resurrect stale local state.
 */
export function legacyExecutionOptionsForPick(provider: string, model: string, pickKey = ""): ExecutionOptions {
  const out: ExecutionOptions = {};
  if (!provider) return out;
  if (provider.startsWith("acp.")) {
    const pref = readAcpPref(provider);
    Object.assign(out, executionOptionsFromAcpPref(pref));
    if (pickKey) {
      try {
        const raw = JSON.parse(window.localStorage.getItem(`klanker.acp-mode.${pickKey}`) || "null");
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          const row = raw as Record<string, unknown>;
          if (String(row.provider || "") === provider) {
            const mode = validLegacyOption(row.mode);
            if (mode) out.acp_mode = mode;
          }
        }
      } catch {}
    }
    return cleanExecutionOptions(out);
  }
  const remembered = readModelEffort(`${provider}:${model}`);
  const level = remembered || readReasoningLevel();
  if (REASONING_LEVELS.has(level)) out.reasoning = level;
  return cleanExecutionOptions(out);
}
