import { Mic, Settings, Volume2, VolumeX } from "lucide-react";

interface VoicePanelProps {
  /** Relay advertises the voice capability (agents-voice wired). */
  voiceSupported: boolean;
  voiceEnabled: boolean;
  onToggleVoice?: () => void;
  /** STT configuration state reported by the relay capabilities endpoint. */
  sttConfigured: boolean | null;
  sttReason?: string | null;
  onOpenSettings?: () => void;
}

/** MAIN-3 Voice surface. Read-aloud and speech-to-text state the relay
 *  already exposes today — no invented backend: every row reflects a live
 *  capability bit and the controls wire the existing shell voice path. */
export function VoicePanel({
  voiceSupported,
  voiceEnabled,
  onToggleVoice,
  sttConfigured,
  sttReason,
  onOpenSettings,
}: VoicePanelProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-testid="voice-panel">
      <div className="mx-auto flex w-full max-w-xl flex-col gap-4 px-4 py-6">
        <header>
          <h1 className="text-sm font-semibold text-ink-primary">Voice &amp; speech</h1>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-dim">
            Read assistant replies aloud or inspect speech-to-text readiness. Dictation
            itself stays in the composer microphone control.
          </p>
        </header>

        <section className="rounded-lg border border-subtle bg-surface p-3" aria-label="Read aloud">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              {voiceEnabled ? <Volume2 className="h-4 w-4 shrink-0 text-accent" /> : <VolumeX className="h-4 w-4 shrink-0 text-ink-dim" />}
              <div className="min-w-0">
                <div className="text-[12px] font-medium text-ink-primary">Read replies aloud</div>
                <div className="text-[10px] text-ink-dim">
                  {!voiceSupported
                    ? "not available on this relay"
                    : voiceEnabled
                      ? "on — assistant replies are spoken"
                      : "off"}
                </div>
              </div>
            </div>
            <button
              type="button"
              data-testid="voice-toggle"
              disabled={!voiceSupported || !onToggleVoice}
              onClick={() => onToggleVoice?.()}
              aria-pressed={voiceEnabled}
              className="flex h-8 shrink-0 items-center rounded-md border border-subtle px-3 font-mono text-[11px] text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary disabled:opacity-40"
            >
              {voiceEnabled ? "Disable" : "Enable"}
            </button>
          </div>
        </section>

        <section className="rounded-lg border border-subtle bg-surface p-3" aria-label="Speech to text">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <Mic className={`h-4 w-4 shrink-0 ${sttConfigured ? "text-accent" : "text-ink-dim"}`} />
              <div className="min-w-0">
                <div className="text-[12px] font-medium text-ink-primary">Speech to text</div>
                <div className="text-[10px] text-ink-dim" data-testid="voice-stt-state">
                  {sttConfigured === null
                    ? "relay does not report STT state"
                    : sttConfigured
                      ? "configured — dictate from the composer"
                      : sttReason || "not configured on this relay"}
                </div>
              </div>
            </div>
            {onOpenSettings ? (
              <button
                type="button"
                data-testid="voice-open-settings"
                onClick={onOpenSettings}
                className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-subtle px-3 font-mono text-[11px] text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary"
              >
                <Settings className="h-3.5 w-3.5" /> App settings
              </button>
            ) : null}
          </div>
        </section>
      </div>
    </div>
  );
}

export default VoicePanel;
