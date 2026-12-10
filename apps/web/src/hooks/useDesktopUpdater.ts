import { useCallback, useEffect, useRef, useState } from "react";
import {
  checkForUpdates,
  getAppVersion,
  installUpdate,
  isDesktopRuntime,
  type DesktopUpdateInfo,
} from "../services/desktopApi.ts";

export type UpdaterPhase = "idle" | "checking" | "installing" | "error";

export interface DesktopUpdaterState {
  info: DesktopUpdateInfo | null;
  /** Installed bundle version — resolved locally on mount, never waits on a
   *  network check. Empty until the bridge answers. */
  currentVersion: string;
  phase: UpdaterPhase;
  error: string;
  dismissed: boolean;
  check: () => Promise<DesktopUpdateInfo | null>;
  install: () => Promise<void>;
  dismiss: () => void;
}

const errText = (e: unknown): string =>
  typeof e === "string" ? e : (e as { message?: string })?.message || "update failed";

/** Desktop auto-updater state (klanker#170 W21B). Outside Tauri every
 *  check resolves to null — the UI simply never surfaces. With
 *  `autoCheckDelayMs` a single silent startup check fires after the delay
 *  so cold start never blocks on the update probe. */
export function useDesktopUpdater(opts?: { autoCheckDelayMs?: number }): DesktopUpdaterState {
  const [info, setInfo] = useState<DesktopUpdateInfo | null>(null);
  const [localVersion, setLocalVersion] = useState("");
  const [phase, setPhase] = useState<UpdaterPhase>("idle");
  const [error, setError] = useState("");
  const [dismissed, setDismissed] = useState(false);
  const fired = useRef(false);

  useEffect(() => {
    void getAppVersion().then((v) => setLocalVersion(v || ""));
  }, []);

  const check = useCallback(async (): Promise<DesktopUpdateInfo | null> => {
    setPhase("checking");
    setError("");
    try {
      const r = await checkForUpdates();
      setInfo(r);
      if (r?.current_version) setLocalVersion(r.current_version);
      setPhase("idle");
      return r;
    } catch (e) {
      setPhase("error");
      setError(errText(e));
      return null;
    }
  }, []);

  const install = useCallback(async (): Promise<void> => {
    setPhase("installing");
    setError("");
    try {
      await installUpdate();
      setPhase("idle");
    } catch (e) {
      setPhase("error");
      setError(errText(e));
    }
  }, []);

  const delay = opts?.autoCheckDelayMs;
  useEffect(() => {
    if (delay == null || fired.current) return;
    if (!isDesktopRuntime()) return;
    fired.current = true;
    const t = setTimeout(() => void check(), delay);
    return () => clearTimeout(t);
  }, [delay, check]);

  return {
    info,
    currentVersion: info?.current_version || localVersion,
    phase,
    error,
    dismissed,
    check,
    install,
    dismiss: useCallback(() => setDismissed(true), []),
  };
}
