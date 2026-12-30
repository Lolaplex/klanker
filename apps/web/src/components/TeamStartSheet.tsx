import { useEffect, useState } from "react";
import { Plus, X } from "lucide-react";
import { lookOf } from "../activity/appearance";
import { t as tr, useI18n } from "../i18n";
import type { TeamManifest } from "../types/klanker";
import { PersonaActivityAvatar } from "./PersonaActivityAvatar";
import { TeamFaces } from "./TeamFaces";
import { surfaceInputClass, surfaceBtnPrimaryClass } from "./SurfaceShell";

export interface TeamOrder {
  text: string;
  members: string[];
  how: string;
  limit: number;
  saveAs: string;
  teamId?: string;
}

interface AgentRow {
  id: string;
  name?: string;
  accepts_messages?: boolean;
  team?: TeamManifest;
}

export function TeamStartSheet(props: {
  workspace: string;
  workspaceLabel: string;
  agents: AgentRow[];
  onClose: () => void;
  onNewAgent: () => void;
  onStart: (order: TeamOrder) => Promise<void>;
}) {
  useI18n();
  const [text, setText] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [teamId, setTeamId] = useState<string | undefined>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [how, setHow] = useState("");
  const [limit, setLimit] = useState("12");
  const [saveAs, setSaveAs] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const savedTeams = props.agents.filter((agent) => !!agent.team && Array.isArray(agent.team.members));
  const agents = props.agents.filter((agent) => !agent.team && agent.accepts_messages !== false);
  const savedTeam = savedTeams.find((team) => team.id === teamId);
  const oneMember = members.length === 1;
  const settingsAllowed = !savedTeam && !oneMember;
  const goDisabled = busy || !text.trim() || oneMember;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) props.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, props]);

  const toggleAgent = (id: string) => {
    setError("");
    setTeamId(undefined);
    setMembers((current) => {
      if (current.includes(id)) return current.filter((member) => member !== id);
      if (current.length >= 6) return current;
      return [...current, id];
    });
  };

  const chooseTeam = (id: string) => {
    setError("");
    setMembers([]);
    setTeamId(id);
  };

  const start = async () => {
    if (goDisabled) return;
    const orderMembers = savedTeam?.team ? [...savedTeam.team.members] : [...members];
    const parsed = Number.parseInt(limit, 10);
    const bounded = Number.isNaN(parsed) ? 12 : Math.min(50, Math.max(2, parsed));
    const order: TeamOrder = {
      text: text.trim(),
      members: orderMembers,
      how: how.trim(),
      limit: bounded,
      saveAs: orderMembers.length >= 2 ? saveAs.trim() : "",
    };
    if (savedTeam) order.teamId = savedTeam.id;
    setBusy(true);
    setError("");
    try {
      await props.onStart(order);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-stretch justify-center bg-black/45 md:items-center md:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={tr("New team chat")}
    >
      <div className="flex h-[100dvh] w-full flex-col overflow-hidden bg-surface pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] font-mono text-ink-primary shadow-2xl md:h-auto md:max-h-[90vh] md:max-w-lg md:rounded-xl md:border md:border-subtle">
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-subtle px-4 pb-3 pt-[calc(0.75rem+env(safe-area-inset-top))] md:pt-3">
          <div className="min-w-0">
            <h1 className="text-[14px] font-semibold text-ink-primary">{tr("New team chat")}</h1>
            <div className="mt-0.5 truncate text-[11px] text-ink-dim">{props.workspaceLabel}</div>
          </div>
          <button
            type="button"
            aria-label={tr("Close")}
            disabled={busy}
            onClick={props.onClose}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-ink-dim transition-colors hover:bg-hover hover:text-ink-primary disabled:opacity-50 md:h-8 md:w-8"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-4">
          <section className="flex flex-col gap-2">
            <h2 className="text-[16px] font-semibold text-ink-primary">{tr("What is it about?")}</h2>
            <textarea
              autoFocus
              data-testid="team-start-text"
              rows={3}
              value={text}
              onChange={(event) => setText(event.target.value)}
              aria-label={tr("What is it about?")}
              className={`${surfaceInputClass} max-md:text-[16px] min-h-20 w-full resize-y`}
            />
          </section>

          <section className="mt-5 flex flex-col gap-2">
            <h2 className="text-[16px] font-semibold text-ink-primary">{tr("Who takes part?")}</h2>
            {savedTeams.length ? (
              <div className="flex gap-2 overflow-x-auto pb-1">
                {savedTeams.map((team) => {
                  const selected = team.id === teamId;
                  return (
                    <button
                      key={team.id}
                      type="button"
                      data-testid={`team-start-saved-${team.id}`}
                      aria-pressed={selected}
                      onClick={() => chooseTeam(team.id)}
                      className={`flex shrink-0 items-center gap-2 rounded-md border px-2 py-1.5 text-[11px] transition-colors ${selected ? "border-strong bg-surface-active text-ink-primary" : "border-subtle text-ink-secondary hover:border-strong"}`}
                    >
                      <TeamFaces workspace={props.workspace} members={team.team?.members || []} size={18} />
                      <span className="max-w-28 truncate">{team.name || team.id}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}
            <div className="grid grid-cols-4 gap-2">
              {agents.map((agent) => {
                const selected = members.includes(agent.id);
                const lead = members[0] === agent.id;
                return (
                  <button
                    key={agent.id}
                    type="button"
                    data-testid={`team-start-agent-${agent.id}`}
                    aria-pressed={selected}
                    onClick={() => toggleAgent(agent.id)}
                    className={`relative flex min-h-24 flex-col items-center justify-center gap-2 rounded-lg border px-1 py-2 transition-colors ${selected ? "border-strong bg-surface-active" : "border-subtle opacity-60 hover:border-strong hover:opacity-100"}`}
                  >
                    {lead ? (
                      <span className="absolute -top-1.5 right-1.5 rounded-full bg-ink-primary px-1.5 py-0.5 text-[9px] font-semibold leading-none text-main">
                        {tr("leads")}
                      </span>
                    ) : null}
                    <PersonaActivityAvatar
                      workspace={props.workspace}
                      personaId={agent.id}
                      personaName={agent.name || agent.id}
                      session={`team:${agent.id}`}
                      fallbackLook={lookOf(agent.id)}
                      size={44}
                      slot="sidebar"
                      allowSleep={false}
                    />
                    <span className="w-full truncate text-center text-[12px] text-ink-primary">{agent.name || agent.id}</span>
                  </button>
                );
              })}
              <button
                type="button"
                data-testid="team-start-new-agent"
                onClick={props.onNewAgent}
                className="flex min-h-24 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-subtle px-1 py-2 text-ink-dim transition-colors hover:border-strong hover:text-ink-primary"
              >
                <Plus className="h-5 w-5" />
                <span className="text-[10px]">{tr("New")}</span>
              </button>
            </div>
            {!teamId && members.length === 0 ? (
              <p className="text-[11px] text-ink-dim">{tr("Tap nobody and Klanker puts the team together.")}</p>
            ) : null}
            {!teamId && oneMember ? <p className="text-[11px] text-ink-dim">{tr("A team needs at least two.")}</p> : null}
          </section>

          {error ? <div role="alert" className="mt-4 text-[11px] text-red-500">{error}</div> : null}

          <button
            type="button"
            data-testid="team-start-go"
            disabled={goDisabled}
            onClick={() => void start()}
            className={`${surfaceBtnPrimaryClass} mt-5 h-10 w-full justify-center`}
          >
            {tr("Go")}
          </button>

          {settingsAllowed ? <button
            type="button"
            data-testid="team-start-settings"
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen((open) => !open)}
            className="mt-2 flex h-9 w-full items-center justify-center rounded-md text-[11px] text-ink-dim transition-colors hover:bg-hover hover:text-ink-primary"
          >
            {tr("Settings")}
          </button> : null}
          {settingsOpen && settingsAllowed ? (
            <div className="flex flex-col gap-3 border-t border-subtle pt-3">
              <label className="flex flex-col gap-1">
                <span className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("How should they work together?")}</span>
                <textarea
                  data-testid="team-start-how"
                  rows={3}
                  value={how}
                  onChange={(event) => setHow(event.target.value)}
                  aria-label={tr("How should they work together?")}
                  className={`${surfaceInputClass} max-md:text-[16px] w-full resize-y`}
                />
              </label>
              {members.length ? <>
              <label className="flex flex-col gap-1">
                <span className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("The lead checks the progress after so many messages")}</span>
                <input
                  data-testid="team-start-limit"
                  type="number"
                  min={2}
                  max={50}
                  value={limit}
                  onChange={(event) => setLimit(event.target.value)}
                  aria-label={tr("The lead checks the progress after so many messages")}
                  className={`${surfaceInputClass} max-md:text-[16px] w-full`}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{tr("Save as a team named")}</span>
                <input
                  data-testid="team-start-save"
                  value={saveAs}
                  onChange={(event) => setSaveAs(event.target.value)}
                  aria-label={tr("Save as a team named")}
                  className={`${surfaceInputClass} max-md:text-[16px] w-full`}
                />
              </label>
              </> : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
