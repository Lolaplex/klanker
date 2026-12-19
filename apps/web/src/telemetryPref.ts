/** "Always show message telemetry" preference (klanker#386).
 *  Persisted in localStorage; components re-render through the change event. */

export const TELEMETRY_PREF_KEY = "klanker.alwaysShowTelemetry";
export const TELEMETRY_PREF_EVENT = "klanker:telemetry-pref-changed";

export function readAlwaysShowTelemetry(): boolean {
  try {
    return localStorage.getItem(TELEMETRY_PREF_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeAlwaysShowTelemetry(enabled: boolean): void {
  try {
    localStorage.setItem(TELEMETRY_PREF_KEY, enabled ? "1" : "0");
  } catch {
    /* storage unavailable — the in-memory event still propagates */
  }
  window.dispatchEvent(new CustomEvent(TELEMETRY_PREF_EVENT, { detail: { enabled } }));
}
