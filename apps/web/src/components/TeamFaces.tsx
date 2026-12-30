import { lookOf } from "../activity/appearance";
import { PersonaActivityAvatar } from "./PersonaActivityAvatar";

/** The figures of a team, side by side. */
export function TeamFaces({ workspace, members, size = 20 }: { workspace: string; members: string[]; size?: number }) {
  return (
    <span className="flex shrink-0 items-center" data-testid="team-faces">
      {members.slice(0, 4).map((id) => (
        <PersonaActivityAvatar
          key={id}
          workspace={workspace}
          personaId={id}
          personaName={id}
          session={`team:${id}`}
          fallbackLook={lookOf(id)}
          size={size}
          slot="sidebar"
          allowSleep={false}
        />
      ))}
      {members.length > 4 ? <span className="pl-0.5 text-[10px] text-ink-dim">+{members.length - 4}</span> : null}
    </span>
  );
}
