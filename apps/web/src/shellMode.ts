import { useCallback, useEffect, useState } from "react";

export type ShellMode = "chat" | "orchestrator";

export const SHELL_MODE_STORAGE_KEY = "klanker.shell.mode";
const SHELL_MODE_EVENT = "klanker:shell-mode";

export function readShellMode(): ShellMode {
  try {
    return localStorage.getItem(SHELL_MODE_STORAGE_KEY) === "orchestrator" ? "orchestrator" : "chat";
  } catch {
    return "chat";
  }
}

export function setShellMode(mode: ShellMode): void {
  try {
    localStorage.setItem(SHELL_MODE_STORAGE_KEY, mode);
  } catch {}
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<ShellMode>(SHELL_MODE_EVENT, { detail: mode }));
  }
}

export function useShellMode(): { mode: ShellMode; setMode: (m: ShellMode) => void } {
  const [mode, setModeState] = useState<ShellMode>(() => readShellMode());

  useEffect(() => {
    const sync = () => setModeState(readShellMode());
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === SHELL_MODE_STORAGE_KEY) sync();
    };
    window.addEventListener(SHELL_MODE_EVENT, sync);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(SHELL_MODE_EVENT, sync);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const setMode = useCallback((m: ShellMode) => setShellMode(m), []);
  return { mode, setMode };
}
