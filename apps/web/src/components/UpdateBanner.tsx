import React from "react";
import { Download, X } from "lucide-react";
import { useDesktopUpdater } from "../hooks/useDesktopUpdater.ts";

/** Compact dismissible auto-update banner (klanker#170 W21B). Runs one
 *  silent delayed startup check on mount; renders only when an update is
 *  actually available. Theme variables only — dark and light both clean. */
export const UpdateBanner: React.FC<{ startupDelayMs?: number }> = ({ startupDelayMs = 4000 }) => {
  const updater = useDesktopUpdater({ autoCheckDelayMs: startupDelayMs });
  const { info, phase, error, dismissed, install, dismiss } = updater;
  if (!info?.available || dismissed) return null;
  return (
    <div
      className="flex items-center gap-2 px-2 py-1.5 border border-accent rounded-md bg-surface"
      aria-label="Update available"
      role="status"
    >
      <Download size={13} className="shrink-0 text-ink-primary" aria-hidden />
      <div className="flex flex-col min-w-0">
        <span className="text-[11px] text-ink-primary truncate">
          Klanker {info.version} available
        </span>
        {info.body && (
          <span className="text-[10px] text-ink-dim truncate">{info.body.split("\n")[0]}</span>
        )}
        {phase === "error" && error && (
          <span className="text-[10px] text-red-500 truncate">{error}</span>
        )}
      </div>
      <button
        type="button"
        className="ml-auto shrink-0 px-2 py-0.5 rounded-md border border-accent text-[10px] uppercase tracking-wider text-ink-primary hover:bg-accent disabled:opacity-50"
        onClick={() => void install()}
        disabled={phase === "installing" || phase === "checking"}
        aria-label="Update and restart"
      >
        {phase === "installing" ? "Installing…" : "Update & Restart"}
      </button>
      <button
        type="button"
        className="shrink-0 text-ink-muted hover:text-ink-primary"
        onClick={dismiss}
        aria-label="Dismiss update notification"
      >
        <X size={13} aria-hidden />
      </button>
    </div>
  );
};
