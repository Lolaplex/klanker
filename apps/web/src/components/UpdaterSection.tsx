import React from "react";
import { isDesktopRuntime } from "../services/desktopApi.ts";
import { useDesktopUpdater } from "../hooks/useDesktopUpdater.ts";

/** Settings → Host & Desktop "Updates" section (klanker#170 W21B).
 *  Renders only inside the Tauri desktop shell — browser/relay web users
 *  update through their own channel, not the app bundler. */
export const UpdaterSection: React.FC = () => {
  const { info, currentVersion, phase, error, check, install } = useDesktopUpdater();
  if (!isDesktopRuntime()) return null;

  const availableVersion = info?.available ? info.version ?? "" : "";
  const isDevBuild = currentVersion === "0.0.1";
  const status =
    phase === "checking"
      ? "Checking…"
      : phase === "installing"
        ? "Installing…"
        : phase === "error"
          ? error || "Update failed"
          : availableVersion
            ? `Version v${availableVersion} available${availableVersion.includes("-") ? " (canary)" : ""}`
            : isDevBuild
              ? "dev build — updates come from local rebuilds, not a channel"
              : info
                ? "Up to date"
                : "Not checked yet";

  return (
    <div className="border border-subtle rounded-md p-3" data-testid="updates-card">
      <div className="text-[10px] text-ink-muted uppercase tracking-wider mb-1">Updates</div>
      <div className="flex items-center gap-2">
        {currentVersion && (
          <span className="text-[10px] text-ink-dim">
            current v{currentVersion}
            {currentVersion === "0.0.1" ? " (dev)" : currentVersion.includes("-") ? " (canary)" : ""}
          </span>
        )}
        <span
          className={`text-[10px] ${phase === "error" ? "text-red-500" : info?.available ? "text-ink-primary" : "text-ink-dim"}`}
          aria-label="Update status"
        >
          {status}
        </span>
        <button
          type="button"
          onClick={() => void check()}
          disabled={phase === "checking" || phase === "installing"}
          className="ml-auto inline-flex min-h-7 items-center rounded-md border border-subtle bg-surface px-2.5 py-1 text-[11px] text-ink-secondary transition-colors hover:border-strong hover:bg-elevated hover:text-ink-primary disabled:opacity-50"
        >
          {phase === "checking" ? "Checking…" : "Check for updates"}
        </button>
        {info?.available && (
          <button
            type="button"
            onClick={() => void install()}
            disabled={phase === "installing" || phase === "checking"}
            className="inline-flex min-h-7 items-center rounded-md border border-accent bg-surface px-2.5 py-1 text-[11px] text-ink-primary transition-colors hover:bg-accent disabled:opacity-50"
          >
            {phase === "installing" ? "Installing…" : "Install & Restart"}
          </button>
        )}
      </div>
    </div>
  );
};
