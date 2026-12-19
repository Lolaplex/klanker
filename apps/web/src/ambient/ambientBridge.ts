/** Ambient Mode desktop bridge (klanker#363). Lives inside the lazy
 *  quick-ask chunk on purpose: the main entry bundle never pays for it. */

type TauriInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

function tauriInvoke(): TauriInvoke | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as { __TAURI__?: { core?: { invoke?: TauriInvoke } } }).__TAURI__?.core?.invoke;
}

export interface AmbientContextPayload {
  selectionText?: string;
  selection_text?: string;
  windowTitle?: string;
  window_title?: string;
  sourceApp?: string;
  source_app?: string;
}

export interface AmbientShortcutPayload {
  togglePill?: string;
  toggle_pill?: string;
  dictate?: string;
  readAloud?: string;
  read_aloud?: string;
}

/** Capture selection/window context from the OS — invoked strictly when the
 *  user explicitly summons the pill, never in the background. Null outside
 *  Tauri or when nothing is selected. */
export async function ambientCaptureContext(): Promise<AmbientContextPayload | null> {
  const invoke = tauriInvoke();
  if (!invoke) return null;
  try {
    return (await invoke("ambient_capture_context")) as AmbientContextPayload | null;
  } catch {
    return null;
  }
}

export async function getAmbientShortcuts(): Promise<AmbientShortcutPayload | null> {
  const invoke = tauriInvoke();
  if (!invoke) return null;
  try {
    return (await invoke("ambient_shortcuts")) as AmbientShortcutPayload;
  } catch {
    return null;
  }
}

export async function ambientStopSpeech(): Promise<void> {
  const invoke = tauriInvoke();
  if (!invoke) return;
  try {
    await invoke("ambient_stop_speech");
  } catch {
    /* speech stop is best-effort — the web layer stops its own audio first */
  }
}
