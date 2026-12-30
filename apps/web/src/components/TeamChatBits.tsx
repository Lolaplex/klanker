import { Bot } from "lucide-react";
import { useI18n } from "../i18n";
import type { BlockLook, PersonaPicture } from "../activity/appearance";
import { PersonaActivityAvatar } from "./PersonaActivityAvatar";

export interface TeamSpeakerRow {
  id: string;
  name?: string;
  appearance?: BlockLook;
  avatar?: PersonaPicture | null;
}

/** Small lazy team-chat chrome: who is in it, quiet handoff, speaker face. */
export function TeamChatBits({ kind, line = "", workspace = "", speakerId = "", speaker }: {
  kind: "count" | "line" | "face";
  line?: string;
  workspace?: string;
  speakerId?: string;
  speaker?: TeamSpeakerRow;
}) {
  useI18n();
  if (kind === "count") {
    return (
      <div className="border-b border-subtle px-4 py-1 text-right text-[10px] text-ink-dim" data-testid="team-chat-title">
        {line}
      </div>
    );
  }
  if (kind === "line") {
    return <div data-team-line className="px-1 text-center text-[10px] text-ink-dim">{line}</div>;
  }
  if (!speakerId) return <Bot className="h-3 w-3 text-ink-primary" />;
  return (
    <span data-team-speaker-face={speakerId} className="inline-flex h-4 w-4 items-center justify-center">
      <PersonaActivityAvatar
        workspace={workspace}
        personaId={speakerId}
        personaName={speaker?.name || speakerId}
        session=""
        size={16}
        allowSleep={false}
        fallbackLook={speaker?.appearance}
        fallbackAvatar={speaker?.avatar}
      />
    </span>
  );
}

export default TeamChatBits;
