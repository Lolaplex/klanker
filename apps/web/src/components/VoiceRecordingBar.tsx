import { Check, Loader2, X } from "lucide-react";
import { useI18n } from "../i18n";

export function VoiceRecordingBar(props: {
  phase: "requesting" | "recording" | "transcribing";
  levels: number[];
  elapsed: number;
  streaming: boolean;
  provider?: string | null;
  onStop: () => void;
  onCancel: () => void;
}) {
  const { phase, levels, elapsed, streaming, provider, onStop, onCancel } = props;
  const { t } = useI18n();

  if (phase === "requesting") {
    return (
      <div data-testid="composer-voice-requesting" className="flex min-w-0 items-center justify-between gap-2 border-t border-subtle px-2.5 py-2 text-[11px] text-ink-secondary">
        <button
          type="button"
          data-testid="composer-voice-cancel"
          aria-label={t("composerVoiceCancel")}
          onClick={onCancel}
          className="inline-flex h-10 w-10 md:h-8 md:w-8 shrink-0 items-center justify-center rounded-full border border-subtle text-ink-secondary hover:bg-hover hover:text-ink-primary"
        >
          <X className="h-3.5 w-3.5" />
        </button>
        <span>{t("composerVoiceStarting")}</span>
        <span className="w-10 md:w-8" aria-hidden="true" />
      </div>
    );
  }

  if (phase === "transcribing") {
    return (
      <div data-testid="composer-transcribing-bar" className="flex min-w-0 items-center justify-between gap-2 border-t border-subtle px-2.5 py-2 text-[11px] text-ink-secondary">
        <button
          type="button"
          data-testid="composer-voice-cancel"
          aria-label={t("composerVoiceCancel")}
          onClick={onCancel}
          className="inline-flex h-10 w-10 md:h-8 md:w-8 shrink-0 items-center justify-center rounded-full border border-subtle text-ink-secondary hover:bg-hover hover:text-ink-primary"
        >
          <X className="h-3.5 w-3.5" />
        </button>
        <span className="inline-flex items-center gap-2">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t("composerVoiceTranscribing")}
        </span>
        <span className="w-10 md:w-8" aria-hidden="true" />
      </div>
    );
  }

  return (
    <div data-testid="composer-recording-bar" className="flex min-w-0 items-center gap-2 border-t border-subtle px-2.5 py-1.5 text-[11px]">
      <button
        type="button"
        data-testid="composer-voice-cancel"
        aria-label={t("composerVoiceCancel")}
        onClick={onCancel}
        className="inline-flex h-10 w-10 md:h-8 md:w-8 shrink-0 items-center justify-center rounded-full border border-subtle text-ink-secondary hover:bg-hover hover:text-ink-primary"
      >
        <X className="h-3.5 w-3.5" />
      </button>
      <span className="flex min-w-0 flex-1 items-center justify-center gap-2.5">
        <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-red-500" />
        <span data-testid="composer-voice-meter" aria-hidden="true" className="flex h-5 items-center gap-[2px]">
          {levels.map((lvl, idx) => (
            <span
              key={idx}
              style={{ height: `${Math.round(Math.max(0.14, Math.min(1, lvl)) * 18)}px` }}
              className="w-[2.5px] rounded-full bg-ink-primary/80 transition-[height] duration-75"
            />
          ))}
        </span>
        <span data-testid="composer-recording" className="font-mono text-[11px] tabular-nums text-ink-primary">
          {Math.floor(elapsed / 60)}:{String(Math.floor(elapsed) % 60).padStart(2, "0")}
        </span>
        {streaming ? (
          <span title={provider || undefined} className="inline-flex rounded-full border border-subtle px-1.5 py-0.5 text-[9px] uppercase tracking-wide text-ink-muted">
            {t("composerVoiceLive")}
          </span>
        ) : null}
      </span>
      <button
        type="button"
        data-testid="composer-voice-stop"
        aria-label={t("composerStopDictation")}
        onClick={onStop}
        className="h-10 md:h-8 shrink-0 inline-flex items-center gap-1.5 rounded-full bg-accent px-3 md:px-2.5 text-[11px] font-medium text-accent-ink transition-colors hover:bg-accent-hover"
      >
        <Check className="h-3.5 w-3.5" />
        <span>{t("composerVoiceDone")}</span>
      </button>
    </div>
  );
}

export default VoiceRecordingBar;
