import { useEffect, useRef, useState } from "react";
import type { KlankerInstance } from "../types/klanker";
import { fetchVoiceConfig, updateVoiceConfig, type VoiceConfigResponse } from "../services/voiceConfigApi";
import { useI18n } from "../i18n";
import { Switch } from "./ui/Switch";
import { inputClass, labelClass } from "./ui/inputClass";

type Notice = { text: string; error?: boolean } | null;

const STT_PROVIDER_VALUES = ["", "groq", "openai", "eureka", "local-whisper", "faster-whisper"];
const TTS_PROVIDER_VALUES = ["", "groq", "openai", "azure", "local"];
const STT_LANGUAGE_VALUES = ["de-en", "de", "en", "auto"];
const STT_KEY_PROVIDERS = ["groq", "openai"] as const;

type SttKeyProvider = (typeof STT_KEY_PROVIDERS)[number];

function cleanChoice(value: string | undefined, allowed: string[]): string {
  const clean = (value || "").trim();
  return allowed.includes(clean) ? clean : "";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function syncDrafts(
  next: VoiceConfigResponse,
  apply: {
    setConfig: (value: VoiceConfigResponse) => void;
    setSttProvider: (value: string) => void;
    setSttLanguage: (value: string) => void;
    setEurekaUrl: (value: string) => void;
    setTtsProvider: (value: string) => void;
  }
): void {
  apply.setConfig(next);
  apply.setSttProvider(cleanChoice(next.stt.provider, STT_PROVIDER_VALUES));
  apply.setSttLanguage(cleanChoice(next.stt.language, STT_LANGUAGE_VALUES) || "de-en");
  apply.setEurekaUrl(next.stt.eureka_url || "");
  apply.setTtsProvider(cleanChoice(next.tts.provider, TTS_PROVIDER_VALUES));
}

export function VoiceSettingsTab({
  instance,
  voiceEnabled,
  onToggleVoice,
  onChanged,
}: {
  instance?: KlankerInstance | null;
  voiceEnabled?: boolean;
  onToggleVoice?: () => void;
  onChanged?: () => void;
}) {
  const { t } = useI18n();
  const [config, setConfig] = useState<VoiceConfigResponse | null>(null);
  const [loading, setLoading] = useState(Boolean(instance));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sttProvider, setSttProvider] = useState("");
  const [sttLanguage, setSttLanguage] = useState("de-en");
  const [eurekaUrl, setEurekaUrl] = useState("");
  const [sttApiKey, setSttApiKey] = useState("");
  const [autoKeyProvider, setAutoKeyProvider] = useState<SttKeyProvider>("groq");
  const [ttsProvider, setTtsProvider] = useState("");
  const [sttBusy, setSttBusy] = useState(false);
  const [keyBusy, setKeyBusy] = useState(false);
  const [ttsBusy, setTtsBusy] = useState(false);
  const [sttNotice, setSttNotice] = useState<Notice>(null);
  const [ttsNotice, setTtsNotice] = useState<Notice>(null);
  const sttNoticeTimer = useRef<number | null>(null);
  const ttsNoticeTimer = useRef<number | null>(null);

  const applyConfig = (next: VoiceConfigResponse) => {
    syncDrafts(next, { setConfig, setSttProvider, setSttLanguage, setEurekaUrl, setTtsProvider });
  };

  useEffect(() => {
    if (!instance) {
      setConfig(null);
      setLoading(false);
      setLoadError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    fetchVoiceConfig(instance)
      .then((next) => {
        if (!cancelled) applyConfig(next);
      })
      .catch((error) => {
        if (!cancelled) setLoadError(errorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [instance]);

  useEffect(() => {
    return () => {
      if (sttNoticeTimer.current !== null) window.clearTimeout(sttNoticeTimer.current);
      if (ttsNoticeTimer.current !== null) window.clearTimeout(ttsNoticeTimer.current);
    };
  }, []);

  const showSttNotice = (text: string, error = false) => {
    if (sttNoticeTimer.current !== null) window.clearTimeout(sttNoticeTimer.current);
    setSttNotice({ text, error });
    if (!error) {
      sttNoticeTimer.current = window.setTimeout(() => setSttNotice(null), 2400);
    }
  };

  const showTtsNotice = (text: string, error = false) => {
    if (ttsNoticeTimer.current !== null) window.clearTimeout(ttsNoticeTimer.current);
    setTtsNotice({ text, error });
    if (!error) {
      ttsNoticeTimer.current = window.setTimeout(() => setTtsNotice(null), 2400);
    }
  };

  const stt = config?.stt;
  const tts = config?.tts;
  const sttKeys = stt?.keys || {};
  const sttKeyTarget: SttKeyProvider = sttProvider === "groq" || sttProvider === "openai" ? sttProvider : autoKeyProvider;
  const showSttKeyRow = sttProvider === "" || sttProvider === "groq" || sttProvider === "openai";
  const sttKeySaved = Boolean(sttKeys[sttKeyTarget]);
  const controlsDisabled = !instance || loading || !config;

  const saveStt = async () => {
    if (!instance || sttBusy) return;
    setSttBusy(true);
    setSttNotice(null);
    try {
      const sttBody: Record<string, unknown> = {
        provider: sttProvider,
        language: sttLanguage,
      };
      if (sttProvider === "eureka") sttBody.eureka_url = eurekaUrl.trim();
      const next = await updateVoiceConfig(instance, { stt: sttBody });
      setConfig(next);
      showSttNotice(t("Saved"));
      onChanged?.();
    } catch (error) {
      showSttNotice(errorMessage(error), true);
    } finally {
      setSttBusy(false);
    }
  };

  const saveSttApiKey = async () => {
    const key = sttApiKey.trim();
    if (!instance || !key || keyBusy) return;
    setKeyBusy(true);
    setSttNotice(null);
    try {
      const next = await updateVoiceConfig(instance, {
        stt: { api_key_provider: sttKeyTarget, api_key: key },
      });
      setConfig(next);
      setSttApiKey("");
      showSttNotice(t("API key saved"));
      onChanged?.();
    } catch (error) {
      showSttNotice(errorMessage(error), true);
    } finally {
      setKeyBusy(false);
    }
  };

  const clearSttApiKey = async () => {
    if (!instance || keyBusy) return;
    setKeyBusy(true);
    setSttNotice(null);
    try {
      const next = await updateVoiceConfig(instance, {
        stt: { api_key_provider: sttKeyTarget, clear_api_key: true },
      });
      setConfig(next);
      setSttApiKey("");
      showSttNotice(t("API key cleared"));
      onChanged?.();
    } catch (error) {
      showSttNotice(errorMessage(error), true);
    } finally {
      setKeyBusy(false);
    }
  };

  const saveTtsProvider = async (provider: string) => {
    setTtsProvider(provider);
    if (!instance || ttsBusy) return;
    setTtsBusy(true);
    setTtsNotice(null);
    try {
      const next = await updateVoiceConfig(instance, { tts: { provider } });
      setConfig(next);
      showTtsNotice(t("Saved"));
      onChanged?.();
    } catch (error) {
      showTtsNotice(errorMessage(error), true);
    } finally {
      setTtsBusy(false);
    }
  };

  const providerLabel = (provider: string): string => {
    if (provider === "") return t("Auto");
    if (provider === "groq") return t("Groq (Whisper)");
    if (provider === "openai") return t("OpenAI (Whisper)");
    if (provider === "eureka") return t("Eureka");
    if (provider === "local-whisper") return t("Local Whisper");
    if (provider === "faster-whisper") return t("Faster Whisper");
    if (provider === "azure") return t("Azure");
    if (provider === "local") return t("Local");
    return provider;
  };

  const ttsProviderLabel = (provider: string): string => {
    if (provider === "groq") return t("Groq");
    if (provider === "openai") return t("OpenAI");
    return providerLabel(provider);
  };

  if (!instance) {
    return <p className="text-[10px] text-ink-dim">{t("noInstanceSelected")}</p>;
  }

  return (
    <div className="space-y-4" data-testid="voice-settings-tab">
      <section className="border border-subtle rounded-md bg-surface p-3 space-y-3" data-testid="settings-stt-section">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-[11px] font-semibold text-ink-primary">{t("Speech to text (STT)")}</h3>
            <p className="mt-0.5 text-[10px] text-ink-dim">
              {t("Choose how microphone audio is transcribed on this host.")}
            </p>
          </div>
          <span
            data-testid="stt-status-pill"
            className={`inline-flex max-w-full items-center rounded-md border px-2 py-1 text-[10px] ${
              stt?.ready ? "border-success/50 text-success" : "border-strong text-ink-muted"
            }`}
            title={stt?.ready ? stt.active_provider : stt?.reason || undefined}
          >
            <span className="truncate">
              {stt?.ready ? t("Ready") : t("Not configured")}
              {stt?.ready && stt.active_provider ? ` · ${stt.active_provider}` : ""}
              {!stt?.ready && stt?.reason ? ` · ${stt.reason}` : ""}
            </span>
          </span>
        </div>

        {loading ? <p className="text-[10px] text-ink-dim">{t("Loading voice configuration…")}</p> : null}
        {loadError ? <p className="text-[10px] text-danger">{loadError}</p> : null}

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className={labelClass}>{t("Provider")}</span>
            <select
              data-testid="stt-provider-select"
              value={sttProvider}
              disabled={controlsDisabled || sttBusy}
              onChange={(event) => {
                const next = event.target.value;
                setSttProvider(next);
                setSttApiKey("");
                if (next === "groq" || next === "openai") setAutoKeyProvider(next);
              }}
              className={inputClass}
            >
              {STT_PROVIDER_VALUES.map((provider) => (
                <option key={provider || "auto"} value={provider}>
                  {providerLabel(provider)}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1">
            <span className={labelClass}>{t("Language")}</span>
            <select
              data-testid="stt-language-select"
              value={sttLanguage}
              disabled={controlsDisabled || sttBusy}
              onChange={(event) => setSttLanguage(event.target.value)}
              className={inputClass}
            >
              <option value="de-en">{t("German + English")}</option>
              <option value="de">{t("German")}</option>
              <option value="en">{t("English")}</option>
              <option value="auto">{t("Auto")}</option>
            </select>
          </label>
        </div>

        {showSttKeyRow ? (
          <div className="space-y-2 rounded-md border border-subtle bg-elevated p-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className={labelClass}>{t("API key")}</span>
              {sttKeySaved ? (
                <span className="rounded-md border border-success/50 px-1.5 py-0.5 text-[10px] text-success">
                  {t("Saved")}
                </span>
              ) : null}
            </div>
            {sttProvider === "" ? (
              <div className="flex flex-wrap gap-1" aria-label={t("API key provider")}>
                {STT_KEY_PROVIDERS.map((provider) => (
                  <button
                    key={provider}
                    type="button"
                    aria-pressed={autoKeyProvider === provider}
                    onClick={() => {
                      setAutoKeyProvider(provider);
                      setSttApiKey("");
                    }}
                    className={`inline-flex min-h-7 items-center gap-1.5 rounded-md border px-2 py-1 text-[10px] ${
                      autoKeyProvider === provider
                        ? "border-strong bg-surface text-ink-primary"
                        : "border-subtle bg-surface text-ink-dim hover:border-strong hover:text-ink-primary"
                    }`}
                  >
                    <span>{provider === "groq" ? t("Groq") : t("OpenAI")}</span>
                    <span className={sttKeys[provider] ? "text-success" : "text-ink-dim"}>
                      {sttKeys[provider] ? t("Saved") : t("No key")}
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                data-testid="stt-api-key-input"
                type="password"
                value={sttApiKey}
                disabled={controlsDisabled || keyBusy}
                onChange={(event) => setSttApiKey(event.target.value)}
                placeholder={t("Paste API key…")}
                autoComplete="off"
                className={inputClass}
              />
              <div className="flex shrink-0 gap-2">
                <button
                  type="button"
                  data-testid="stt-api-key-save"
                  disabled={controlsDisabled || keyBusy || !sttApiKey.trim()}
                  onClick={() => void saveSttApiKey()}
                  className="inline-flex min-h-9 items-center rounded-md border border-subtle bg-surface px-3 py-1.5 text-[11px] text-ink-secondary hover:border-strong hover:text-ink-primary disabled:opacity-50"
                >
                  {keyBusy ? t("saving") : t("Save key")}
                </button>
                {sttKeySaved ? (
                  <button
                    type="button"
                    data-testid="stt-api-key-clear"
                    disabled={controlsDisabled || keyBusy}
                    onClick={() => void clearSttApiKey()}
                    className="inline-flex min-h-9 items-center rounded-md border border-subtle bg-surface px-3 py-1.5 text-[11px] text-ink-secondary hover:border-strong hover:text-ink-primary disabled:opacity-50"
                  >
                    {t("Clear")}
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}

        {sttProvider === "eureka" ? (
          <label className="flex flex-col gap-1">
            <span className={labelClass}>{t("Eureka URL")}</span>
            <input
              data-testid="stt-eureka-url-input"
              value={eurekaUrl}
              disabled={controlsDisabled || sttBusy}
              onChange={(event) => setEurekaUrl(event.target.value)}
              placeholder={t("http://127.0.0.1:8787")}
              className={inputClass}
            />
          </label>
        ) : null}

        <div className="flex flex-wrap items-center justify-end gap-2">
          {sttNotice ? (
            <span className={`mr-auto text-[10px] ${sttNotice.error ? "text-danger" : "text-success"}`}>{sttNotice.text}</span>
          ) : null}
          <button
            type="button"
            data-testid="stt-save-btn"
            disabled={controlsDisabled || sttBusy}
            onClick={() => void saveStt()}
            className="inline-flex min-h-9 items-center rounded-md bg-accent px-4 py-1.5 text-[11px] font-semibold text-accent-ink hover:bg-accent-hover disabled:opacity-50"
          >
            {sttBusy ? t("saving") : t("save")}
          </button>
        </div>
      </section>

      <section className="border border-subtle rounded-md bg-surface p-3 space-y-3" data-testid="settings-tts-section">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-[11px] font-semibold text-ink-primary">{t("Read aloud (TTS)")}</h3>
            <p className="mt-0.5 text-[10px] text-ink-dim">
              {t("Browser read-aloud and the server-side speech provider.")}
            </p>
          </div>
          <span
            className={`inline-flex max-w-full items-center rounded-md border px-2 py-1 text-[10px] ${
              tts?.ready ? "border-success/50 text-success" : "border-strong text-ink-muted"
            }`}
            title={tts?.ready ? `${tts.provider} ${tts.model} ${tts.voice}` : tts?.reason || undefined}
          >
            <span className="truncate">
              {tts?.ready ? t("Ready") : t("Not configured")}
              {tts?.ready && tts.provider ? ` · ${tts.provider}` : ""}
              {!tts?.ready && tts?.reason ? ` · ${tts.reason}` : ""}
            </span>
          </span>
        </div>

        {onToggleVoice ? (
          <div className="rounded-md border border-subtle bg-elevated p-2.5">
            <label className="inline-flex min-h-9 items-center gap-2 text-[11px] text-ink-secondary cursor-pointer">
              <Switch checked={!!voiceEnabled} onCheckedChange={() => onToggleVoice()} ariaLabel={t("browserReadAloudLabel")} />
              {t("browserReadAloudLabel")}
            </label>
            <p className="mt-1 text-[10px] text-ink-dim">
              {t("Uses the browser speech engine on this device.")}
            </p>
          </div>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className={labelClass}>{t("Server TTS provider")}</span>
            <select
              data-testid="tts-provider-select"
              value={ttsProvider}
              disabled={controlsDisabled || ttsBusy}
              onChange={(event) => void saveTtsProvider(event.target.value)}
              className={inputClass}
            >
              {TTS_PROVIDER_VALUES.map((provider) => (
                <option key={provider || "auto"} value={provider}>
                  {ttsProviderLabel(provider)}
                </option>
              ))}
            </select>
          </label>
          <div className="rounded-md border border-subtle bg-elevated p-2.5">
            <div className={labelClass}>{t("Active server voice")}</div>
            <div className="mt-1 text-[11px] text-ink-secondary">
              {tts?.ready
                ? `${tts.provider || t("Auto")}${tts.model ? ` · ${tts.model}` : ""}${tts.voice ? ` · ${tts.voice}` : ""}`
                : t("No server voice configured")}
            </div>
          </div>
        </div>

        {ttsNotice ? (
          <p className={`text-[10px] ${ttsNotice.error ? "text-danger" : "text-success"}`}>{ttsNotice.text}</p>
        ) : null}
      </section>
    </div>
  );
}
