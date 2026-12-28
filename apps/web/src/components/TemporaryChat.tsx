import { MessageCircleDashed } from "lucide-react";
import { t as tr } from "../i18n";

/** The switch in an empty chat, and the reminder once it has started. */
export function TemporaryChat({ on, agent, onChange }: {
  on: boolean;
  /** An external agent keeps files of its own, which we cannot delete. */
  agent: string;
  onChange?: (on: boolean) => void;
}) {
  const note = agent
    ? tr("Klanker keeps nothing and deletes this chat when you leave it. {agent} is a program of its own and may keep its own copy.", { agent })
    : tr("Nothing is kept or remembered. This chat is deleted when you leave it.");
  return (
    <div className="flex flex-col items-center gap-1.5 text-center" data-testid="temporary-chat">
      {onChange ? (
        <button
          type="button"
          role="switch"
          aria-checked={on}
          data-testid="temporary-chat-switch"
          onClick={() => onChange(!on)}
          className={`flex min-h-8 items-center gap-1.5 rounded-full border px-3 text-[11px] transition-colors max-md:min-h-11 max-md:text-[13px] ${
            on
              ? "border-ink-primary bg-surface-active text-ink-primary"
              : "border-subtle bg-surface text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
          }`}
        >
          <MessageCircleDashed className="h-3.5 w-3.5 shrink-0" />
          {tr("Temporary chat")}
        </button>
      ) : null}
      {on ? <p className="max-w-md text-[11px] text-ink-muted max-md:text-[12px]">{note}</p> : null}
    </div>
  );
}
