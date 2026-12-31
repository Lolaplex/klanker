import type { ReactNode } from "react";
import { lookOf } from "../activity/appearance";
import { t as tr } from "../i18n";
import type { TeamChatInfo } from "./ChatConsole";
import { PersonaActivityAvatar } from "./PersonaActivityAvatar";

const button = "shrink-0 rounded-md border border-subtle px-2 py-1 text-[11px] text-ink-secondary transition-colors hover:border-strong hover:text-ink-primary max-md:min-h-9 max-md:px-3";

/** The closing word of the lead: what the team came to. */
export function TeamResult({ team, workspace, count, onContinue, children }: {
  team: TeamChatInfo;
  workspace: string;
  count: number;
  onContinue: () => void;
  children: ReactNode;
}) {
  const lead = team.speakers.find((row) => row.id === team.lead);
  return (
    <div className="w-full rounded-xl border border-subtle bg-surface p-3" data-testid="team-result">
      <div className="mb-2 flex items-center gap-2 text-[11px] text-ink-dim">
        <PersonaActivityAvatar
          workspace={workspace}
          personaId={team.lead}
          personaName={lead?.name || team.lead}
          session={`team:${team.lead}`}
          fallbackLook={lead?.appearance ?? lookOf(team.lead)}
          fallbackAvatar={lead?.avatar ?? null}
          size={24}
          slot="sidebar"
          allowSleep={false}
        />
        <span className="min-w-0 truncate">{tr("Result from {name}", { name: lead?.name || team.lead })}</span>
      </div>
      {children}
      <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-ink-dim">
        <button type="button" className={button} data-testid="team-continue" onClick={onContinue}>{tr("Keep talking")}</button>
        <span>{count === 1 ? tr("1 message") : tr("{count} messages", { count })}</span>
      </div>
    </div>
  );
}
