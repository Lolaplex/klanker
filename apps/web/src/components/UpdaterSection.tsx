import React from "react";
import { isDesktopRuntime } from "../services/desktopApi.ts";
import { useDesktopUpdater } from "../hooks/useDesktopUpdater.ts";
import { useI18n } from "../i18n.ts";

/** Settings → Host & Desktop "Updates" section (klanker#170 W21B).
 *  Renders only inside the Tauri desktop shell — browser/relay web users
 *  update through their own channel, not the app bundler. */
export const UpdaterSection: React.FC = () => {
  const { t } = useI18n();
  const { info, currentVersion, phase, error, check, install } = useDesktopUpdater();
  if (!isDesktopRuntime()) return null;

  const availableVersion = info?.available ? info.version ?? "" : "";
  const isDevBuild = currentVersion === "0.0.1";
  const status =
    phase === "checking"
      ? t("updateChecking")
      : phase === "installing"
        ? t("updateInstalling")
        : phase === "error"
          ? error || t("updateFailed")
          : availableVersion
            ? `${t("updateVersionAvailable", { version: availableVersion })}${availableVersion.includes("-") ? " (canary)" : ""}`
            : isDevBuild
              ? t("updateDevBuild")
              : info
                ? t("updateUpToDate")
                : t("updateNotChecked");

  return (
    <div className="border border-subtle rounded-md p-3" data-testid="updates-card">
      <div className="text-[10px] text-ink-muted uppercase tracking-wider mb-1">{t("updatesTitle")}</div>
      <div className="flex items-center gap-2">
        {currentVersion && (
          <span className="text-[10px] text-ink-dim">
            {t("updateCurrentPrefix")} v{currentVersion}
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
          {phase === "checking" ? t("updateChecking") : t("updateCheckBtn")}
        </button>
        {info?.available && (
          <button
            type="button"
            onClick={() => void install()}
            disabled={phase === "installing" || phase === "checking"}
            className="inline-flex min-h-7 items-center rounded-md border border-accent bg-surface px-2.5 py-1 text-[11px] text-ink-primary transition-colors hover:bg-accent disabled:opacity-50"
          >
            {phase === "installing" ? t("updateInstalling") : t("updateInstallBtn")}
          </button>
        )}
      </div>
    </div>
  );
};
