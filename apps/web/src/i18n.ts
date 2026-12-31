import { useCallback, useEffect, useState } from "react";

/** Display language preference (Dumbo-compatible): "auto" follows the OS/browser
 *  locale (`de*` -> German, everything else -> English), "en" and "de" force a
 *  locale. Persisted to localStorage["klanker.language"] and applied to
 *  `<html lang>`. Non-English dictionaries are lazy-loaded so the main entry
 *  bundle stays within budget. */

export type SupportedLanguage = "en" | "de";
export type LanguageSetting = "auto" | "en" | "de";

const LS_KEY = "klanker.language";

export const enTranslations = {
  // Common
  save: "Save",
  saving: "saving…",
  savedClose: "saved — close when you're done",
  cancel: "Cancel",
  apply: "apply",
  active: "Active",
  noInstanceSelected: "no instance selected.",

  // Primary navigation
  navChat: "Chat",
  navOverview: "Overview",
  navPlugins: "Plugins",
  wsRename: "Rename",
  wsSettings: "Workspace settings",
  wsShareInvite: "Share / Invite",
  wsDeleteLeave: "Delete / Leave",
  wsDeleteLeaveHome: "Delete / Leave (move Home first)",
  wsSwitch: "Switch workspace",

  // Settings dialog & tabs
  settingsTitle: "SETTINGS",
  settingsSectionsAria: "settings sections",
  tabProviders: "AI & Agents",
  tabProfile: "Account",
  tabDevices: "Devices",
  tabHost: "App",
  tabNotifications: "Notifications",
  tabArchive: "Archive",

  // Settings → Preferences & Notifications
  preferencesTitle: "Preferences",
  preferencesBlurb: "Client-only appearance and chat display choices. These do not change the host or replication topology.",
  themeTitle: "Theme",
  themeDark: "Dark",
  themeLight: "White",
  themeSystem: "System",
  themeBlurb: "Dark is the klanker default — White inverts the same monochrome slots, System follows the OS.",
  languageTitle: "Language",
  languageAuto: "System (Auto)",
  languageEn: "English",
  languageDe: "Deutsch",
  languageBlurb: "Display language for chat, navigation, and settings.",
  alwaysTelemetryLabel: "Always show message telemetry",
  alwaysTelemetryBlurb: "Off: model, duration, tokens and cost hide behind the ⓘ hover action and the right-click menu.",
  browserReadAloudLabel: "Browser read-aloud (experimental)",
  notificationsTitle: "Notifications",
  notificationsBlurb: "Delivery channels, event categories, and quiet hours.",

  // Settings → Host & Desktop
  thisDeviceTitle: "This device",
  hostNameLabel: "Host name",
  hostNamePlaceholder: "how paired devices see this machine",
  desktopAdvancedSummary: "Desktop & advanced",
  startTitle: "Start",
  showStartSteps: "Show the start steps again",
  showStartStepsBlurb: "This shows the start steps from the first page.",
  capabilitySetupTitle: "Capability setup",
  desktopTitle: "Desktop",
  launchOnLogin: "Launch klanker on login",
  hubModeLabel: "Let other devices connect",
  restartKlanker: "Restart Klanker",
  restartDone: "Klanker was restarted",
  restartFailed: "Restart failed",
  restarting: "restarting…",
  quickAskOverlay: "Quick-Ask overlay",
  globalHotkey: "Global hotkey",
  hotkeyNotActive: "Hotkey not active",
  changeShortcut: "Change shortcut",
  quickAskBlurb: "Live-registers without restart. When Quick-Ask is off, the same hotkey raises the main window composer.",
  loadingDevices: "loading devices…",

  // Updater
  updatesTitle: "Updates",
  updateChecking: "Checking…",
  updateInstalling: "Installing…",
  updateFailed: "Update failed",
  updateDevBuild: "dev build — updates come from local rebuilds, not a channel",
  updateUpToDate: "Up to date",
  updateNotChecked: "Not checked yet",
  updateCheckBtn: "Check for updates",
  updateInstallBtn: "Install & Restart",
  updateBannerBtn: "Update & Restart",
  webUpdateReady: "A new version is ready.",
  webUpdateReload: "Reload",
  updateAvailableAria: "Update available",
  updateDismissAria: "Dismiss update notification",
  updateCurrentPrefix: "current",
  updateVersionAvailable: "Version v{version} available",
  updateKlankerAvailable: "Klanker v{version} available",

  // Composer
  composerPlaceholder: "Message {speaker}...",
  composerSend: "Send",
  composerSendAria: "Send message",
  composerStop: "Stop (Ctrl/⌘ .)",
  composerStopAria: "Stop current turn",
  composerSteer: "Steer turn",
  composerAttach: "Attach files",
  composerLiveVoice: "Live voice",
  composerLiveVoiceAria: "Open live voice",
  composerVoiceInput: "Voice input",
  composerStopDictation: "Stop — finish dictation",
  composerListening: "listening — click the mic again to finish",
  composerSttNotConfigured: "Speech-to-text is not configured",
  composerVoiceSetup: "Set up",
  composerVoiceStarting: "Starting microphone…",
  composerVoiceCancel: "Cancel recording",
  composerVoiceDone: "Done",
  composerVoiceLive: "Live",
  composerVoiceTranscribing: "Transcribing…",
  composerMicUnavailable: "Microphone unavailable",
  composerMicRequiresHttps: "Microphone requires a secure HTTPS connection",
  composerMicDenied: "Microphone access blocked — allow it in browser settings",
  composerVoiceFailed: "Voice transcription failed",
  composerVoiceNoAudio: "No audio captured",
  composerVoiceNoSpeech: "No speech recognized",
  composerVoiceTimeout: "Transcription timed out",
} as const;

export type TranslationKey = keyof typeof enTranslations | (string & {});
type TranslationVars = Record<string, string | number>;

let deCache: Partial<Record<TranslationKey, string>> | null = null;
let dePromise: Promise<void> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((fn) => fn());
}

export function ensureLanguageLoaded(lang: SupportedLanguage): Promise<void> {
  if (lang !== "de" || deCache) return Promise.resolve();
  if (!dePromise) {
    dePromise = import("./i18n-de")
      .then((mod) => {
        deCache = mod.deTranslations;
        notify();
      })
      .catch(() => {
        dePromise = null;
      });
  }
  return dePromise;
}

export function getSystemLanguage(): SupportedLanguage {
  try {
    if (typeof navigator !== "undefined" && navigator.language?.toLowerCase().startsWith("de")) {
      return "de";
    }
  } catch {}
  return "en";
}

export function readLanguagePreference(): LanguageSetting {
  try {
    const v = localStorage.getItem(LS_KEY);
    if (v === "auto" || v === "en" || v === "de") return v;
  } catch {}
  return "auto";
}

export function resolveLanguage(pref: LanguageSetting): SupportedLanguage {
  return pref === "auto" ? getSystemLanguage() : pref;
}

export function activeLang(): SupportedLanguage {
  return resolveLanguage(readLanguagePreference());
}

export function localeTag(lang: SupportedLanguage = activeLang()): string {
  return lang === "de" ? "de-DE" : "en-US";
}

export function applyResolvedLanguage(lang: SupportedLanguage): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = lang;
}

export function setLanguagePreference(pref: LanguageSetting): void {
  try {
    localStorage.setItem(LS_KEY, pref);
  } catch {}
  const resolved = resolveLanguage(pref);
  applyResolvedLanguage(resolved);
  if (resolved === "de" && !deCache) {
    void ensureLanguageLoaded("de");
  }
  notify();
}

function translationArgs(
  fallbackOrVars?: string | TranslationVars,
  vars?: TranslationVars,
): { fallback?: string; vars?: TranslationVars } {
  return typeof fallbackOrVars === "string"
    ? { fallback: fallbackOrVars, vars }
    : { vars: fallbackOrVars };
}

export function formatTranslation(
  lang: SupportedLanguage,
  key: TranslationKey,
  fallbackOrVars?: string | TranslationVars,
  maybeVars?: TranslationVars,
): string {
  const { fallback, vars } = translationArgs(fallbackOrVars, maybeVars);
  const defaultText = (enTranslations as Partial<Record<TranslationKey, string>>)[key] ?? fallback ?? key;
  const translated = lang === "de" && deCache ? deCache[key] : undefined;
  let text: string = translated ?? defaultText;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}

export function t(
  key: TranslationKey,
  fallbackOrVars?: string | TranslationVars,
  vars?: TranslationVars,
): string {
  return formatTranslation(activeLang(), key, fallbackOrVars, vars);
}

/** React hook: live language preference + resolved locale + `t()`. */
export function useI18n(): {
  preference: LanguageSetting;
  language: SupportedLanguage;
  locale: string;
  setPreference: (p: LanguageSetting) => void;
  t: (
    key: TranslationKey,
    fallbackOrVars?: string | TranslationVars,
    vars?: TranslationVars,
  ) => string;
} {
  const [preference, setPref] = useState<LanguageSetting>(() => readLanguagePreference());
  const [language, setLang] = useState<SupportedLanguage>(() => resolveLanguage(readLanguagePreference()));
  const [, setTick] = useState(0);

  useEffect(() => {
    const sync = () => {
      const p = readLanguagePreference();
      const resolved = resolveLanguage(p);
      setPref(p);
      setLang(resolved);
      if (resolved === "de" && !deCache) void ensureLanguageLoaded("de");
      setTick((n) => n + 1);
    };
    listeners.add(sync);
    if (language === "de" && !deCache) void ensureLanguageLoaded("de");
    const onStorage = (e: StorageEvent) => {
      if (e.key === LS_KEY) sync();
    };
    const onLangChange = () => {
      if (readLanguagePreference() === "auto") {
        const next = getSystemLanguage();
        applyResolvedLanguage(next);
        if (next === "de" && !deCache) void ensureLanguageLoaded("de");
        sync();
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("storage", onStorage);
      window.addEventListener("languagechange", onLangChange);
    }
    return () => {
      listeners.delete(sync);
      if (typeof window !== "undefined") {
        window.removeEventListener("storage", onStorage);
        window.removeEventListener("languagechange", onLangChange);
      }
    };
  }, [language]);

  const setPreference = useCallback((p: LanguageSetting) => setLanguagePreference(p), []);
  const translate = useCallback(
    (key: TranslationKey, fallbackOrVars?: string | TranslationVars, vars?: TranslationVars) =>
      formatTranslation(language, key, fallbackOrVars, vars),
    [language],
  );
  return { preference, language, locale: localeTag(language), setPreference, t: translate };
}

/** Bootstrap before React mounts so `<html lang>` is accurate on first paint. */
export function bootstrapLanguage(): void {
  const lang = resolveLanguage(readLanguagePreference());
  applyResolvedLanguage(lang);
  if (lang === "de") void ensureLanguageLoaded("de");
}
