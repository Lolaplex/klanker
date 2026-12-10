/**
 * Desktop-only Tauri bridge for the quick-ask overlay, its configurable
 * global hotkey, and the startup splash. Kept out of services/api.ts so the
 * relay API surface stays host-agnostic.
 */

export interface QuickAskConfig {
  enabled: boolean;
  shortcut: string;
  registered?: boolean;
  registered_shortcut?: string | null;
  registration_error?: string | null;
}

export interface OpenMainSessionPayload {
  workspace?: string;
  persona?: string;
  session?: string;
}

/** Native event names shared by the Rust shell, quick-ask window, and the
 *  main-window bridge. Centralized because these strings are a cross-process
 *  contract, not UI copy. */
export const DESKTOP_EVENTS = {
  quickAskOpen: "klanker:quick-ask-open",
  focusComposer: "klanker:focus-composer",
  openSession: "klanker:open-session",
} as const;

type TauriInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
type TauriListen = (
  name: string,
  cb: (event: { payload?: unknown }) => void
) => Promise<() => void>;

function tauriCore(): { invoke?: TauriInvoke } | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as { __TAURI__?: { core?: { invoke?: TauriInvoke } } }).__TAURI__?.core;
}

function tauriEvents(): { listen?: TauriListen } | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as { __TAURI__?: { event?: { listen?: TauriListen } } }).__TAURI__?.event;
}

export function isDesktopRuntime(): boolean {
  return typeof tauriCore()?.invoke === "function";
}

function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const call = tauriCore()?.invoke;
  if (!call) return Promise.reject(new Error("not a tauri host"));
  return call(cmd, args) as Promise<T>;
}

/** Cheap input-shape gate only. The Rust command remains the authority —
 *  it parses with the same global-shortcut implementation that registers it. */
export function quickAskShortcutFormatError(shortcut: string): string | null {
  const trimmed = shortcut.trim();
  if (!trimmed) return "hotkey is empty";
  if (!trimmed.includes("+")) return "use a modifier plus a key, e.g. Alt+Space";
  if (trimmed.startsWith("+") || trimmed.endsWith("+") || trimmed.includes("++")) {
    return "hotkey has an empty key or modifier";
  }
  return null;
}

export async function getQuickAskConfig(): Promise<QuickAskConfig> {
  return invoke<QuickAskConfig>("get_quick_ask_config");
}

export async function setQuickAskConfig(enabled: boolean, shortcut: string): Promise<QuickAskConfig> {
  return invoke<QuickAskConfig>("set_quick_ask_config", { enabled, shortcut });
}

export async function hideQuickAsk(): Promise<void> {
  if (!isDesktopRuntime()) return;
  await invoke<void>("hide_quick_ask");
}

/** Overlay self-resize: report the measured content height; the shell clamps
 *  to [108, 640] logical and refits the window in the work area. */
export async function setOverlayHeight(height: number): Promise<void> {
  if (!isDesktopRuntime()) return;
  await invoke<void>("set_overlay_height", { height });
}

/** Pointer down on the drag handle, right before the OS drag starts:
 *  suppresses blur-hide and clears the moved flag. */
export async function beginOverlayDrag(): Promise<void> {
  if (!isDesktopRuntime()) return;
  await invoke<void>("begin_overlay_drag");
}

/** Pointer up on the drag handle: finishes the drag (persists the anchor if
 *  the window moved) and refocuses. */
export async function endOverlayDrag(): Promise<void> {
  if (!isDesktopRuntime()) return;
  await invoke<void>("end_overlay_drag");
}

export async function openMainSession(payload: OpenMainSessionPayload): Promise<void> {
  if (!isDesktopRuntime()) return;
  await invoke<void>("open_main_session", {
    workspace: payload.workspace || undefined,
    persona: payload.persona || undefined,
    session: payload.session || undefined,
  });
}

export async function closeSplash(): Promise<void> {
  if (!isDesktopRuntime()) return;
  await invoke<void>("close_splash");
}

/** Subscribe to a desktop broadcast event. Resolves to a safe no-op outside
 *  Tauri so quick-ask tests and browser dev rendering need no branch noise. */
export async function listenDesktopEvent(
  name: string,
  cb: (event: { payload?: unknown }) => void
): Promise<() => void> {
  const listen = tauriEvents()?.listen;
  if (!listen) return () => {};
  return listen(name, cb);
}

/** Mirror of the Rust `UpdateInfo` in src-tauri/src/updater.rs. */
export interface DesktopUpdateInfo {
  available: boolean;
  current_version: string;
  version?: string | null;
  date?: string | null;
  body?: string | null;
}

/** Installed bundle version — local read, no network. `null` outside Tauri. */
export async function getAppVersion(): Promise<string | null> {
  if (!isDesktopRuntime()) return null;
  return invoke<string>("app_version");
}

/** Check for desktop app updates. Resolves to `null` outside Tauri (browser
 *  dev, relay-only web) so callers need no runtime branch of their own. */
export async function checkForUpdates(): Promise<DesktopUpdateInfo | null> {
  if (!isDesktopRuntime()) return null;
  return invoke<DesktopUpdateInfo>("check_for_updates");
}

/** Download, install and restart into the pending update. No-op outside
 *  Tauri; errors from the Rust side propagate as rejections. */
export async function installUpdate(): Promise<void> {
  if (!isDesktopRuntime()) return;
  await invoke<void>("install_update");
}

/** Native OS folder picker (klanker#175). Resolves to the chosen path, or
 *  `null` when cancelled — and always `null` outside Tauri so browser/PWA
 *  callers fall back to a manual path input. */
export async function pickFolder(): Promise<string | null> {
  if (!isDesktopRuntime()) return null;
  return invoke<string | null>("pick_folder");
}

/** Push RGBA pixels into the desktop tray icon. Browser/dev hosts are a
 *  no-op; the Rust command remains the validation authority. */
export async function setTrayIcon(rgba: Uint8Array, width: number, height: number): Promise<void> {
  if (!isDesktopRuntime()) return;
  await invoke<void>("set_tray_icon", { rgba: Array.from(rgba), width, height });
}


/** Open an http(s) URL in the user's default OS browser when running inside
 *  the Tauri desktop shell. Returns false outside Tauri so callers can let
 *  standard `<a target="_blank">` navigation proceed. */
export async function openExternalUrl(url: string): Promise<boolean> {
  if (!isDesktopRuntime()) return false;
  const trimmed = (url || "").trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    await invoke("open_external_url", { url: trimmed });
    return true;
  } catch {
    return false;
  }
}
