import React from "react";
import { Download, X } from "lucide-react";
import { useDesktopUpdater } from "../hooks/useDesktopUpdater.ts";
import { useI18n } from "../i18n.ts";

/** Compact dismissible auto-update banner (klanker#170 W21B). Runs one
 *  silent delayed startup check on mount; renders only when an update is
 *  actually available. Theme variables only — dark and light both clean. */
export const UpdateBanner: React.FC<{ startupDelayMs?: number; hidden?: boolean }> = ({ startupDelayMs = 4000, hidden = false }) => {
  const { t } = useI18n();
  const updater = useDesktopUpdater({ autoCheckDelayMs: startupDelayMs });
  const { info, phase, error, dismissed, install, dismiss } = updater;
  if (hidden || !info?.available || dismissed) return null;
  // Channel marker: canary builds are numeric-prerelease (`0.3.0-16`),
  // anything else is a stable tag. `0.0.1` never arrives — dev builds are
  // not on a channel (check_for_updates refuses offers for them).
  const version = info.version ?? "";
  const channel = version.includes("-") ? "canary" : null;
  return (
    <div
      className="flex items-center gap-2 px-2 py-1.5 border border-accent rounded-md bg-surface"
      aria-label={t("updateAvailableAria")}
      role="status"
    >
      <Download size={13} className="shrink-0 text-ink-primary" aria-hidden />
      <div className="flex flex-col min-w-0">
        <span className="text-[11px] text-ink-primary truncate">
          {t("updateKlankerAvailable", { version })}
          {channel && <span className="ml-1 text-ink-dim">({channel})</span>}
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
        {phase === "installing" ? t("updateInstalling") : t("updateBannerBtn")}
      </button>
      <button
        type="button"
        className="shrink-0 text-ink-muted hover:text-ink-primary"
        onClick={dismiss}
        aria-label={t("updateDismissAria")}
      >
        <X size={13} aria-hidden />
      </button>
    </div>
  );
};
