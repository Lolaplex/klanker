/** Opt-in web startup marks for the cold/warm boot benchmark path. */

declare global {
  interface Window {
    __KLANKER_STARTUP_MARKS__?: Record<string, number>;
  }
}

export function startupTraceEnabled(): boolean {
  try {
    if (new URLSearchParams(window.location.search).get("startup_trace") === "1") return true;
    return localStorage.getItem("klanker.startupTrace") === "1";
  } catch {
    return false;
  }
}

export function startupMark(mark: string): void {
  if (!startupTraceEnabled()) return;
  const at = performance.now();
  window.__KLANKER_STARTUP_MARKS__ = window.__KLANKER_STARTUP_MARKS__ || {};
  if (window.__KLANKER_STARTUP_MARKS__[mark] !== undefined) return;
  window.__KLANKER_STARTUP_MARKS__[mark] = at;
  console.info(`[startup-trace] ${mark} +${at.toFixed(1)}ms`);
}
