import { X } from "lucide-react";
import { VoicePanel } from "./VoicePanel";

interface LiveVoiceOverlayProps {
  voiceSupported: boolean;
  voiceEnabled: boolean;
  onToggleVoice?: () => void;
  sttConfigured: boolean | null;
  sttReason?: string | null;
  onOpenSettings?: () => void;
  onClose: () => void;
}

/** Live voice is an overlay sheet above the Main-Klanker stream, never a
 *  navigation tab or competing primary surface. */
export function LiveVoiceOverlay(props: LiveVoiceOverlayProps) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/65 p-0 md:items-center md:p-6" data-testid="live-voice-overlay" role="dialog" aria-modal="true" aria-label="Live voice">
      <button type="button" aria-label="Dismiss live voice" className="absolute inset-0 cursor-default" onClick={props.onClose} />
      <section className="relative flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl border border-subtle bg-main shadow-2xl md:rounded-2xl">
        <header className="flex h-12 shrink-0 items-center justify-between border-b border-subtle px-3">
          <div className="min-w-0">
            <div className="truncate text-[12px] font-semibold text-ink-primary">Live voice</div>
            <div className="truncate text-[10px] text-ink-dim">overlay on the Main-Klanker stream</div>
          </div>
          <button type="button" aria-label="Close live voice" data-testid="live-voice-close" onClick={props.onClose} className="flex h-9 w-9 items-center justify-center rounded-md text-ink-dim hover:bg-hover hover:text-ink-primary">
            <X className="h-4 w-4" />
          </button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <VoicePanel
            voiceSupported={props.voiceSupported}
            voiceEnabled={props.voiceEnabled}
            onToggleVoice={props.onToggleVoice}
            sttConfigured={props.sttConfigured}
            sttReason={props.sttReason}
            onOpenSettings={props.onOpenSettings}
          />
        </div>
      </section>
    </div>
  );
}

export default LiveVoiceOverlay;
