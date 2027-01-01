import { useMemo, useState } from "react";
import type { ChatMessage, WorkspaceRow } from "../types/klanker";
import { ArrowRightLeft } from "lucide-react";
import { useI18n } from "../i18n";
import "./overview.css";

export interface OverviewNotesProps {
  messages: ChatMessage[];
  workspaces: WorkspaceRow[];
  homeWorkspace: string;
  liveRoutes?: LiveRouteNote[];
  onOpenChat: (ws: string, session: string) => void;
  onMoveChat: (ws: string, session: string, to: string) => void | Promise<void>;
  onShowHistory: () => void;
}

export type LiveRouteNote = {
  key: string;
  workspace: string;
  label: string;
  session: string;
  action: "attach" | "create";
  ended?: "done" | "failed";
};

type RouteNote = LiveRouteNote;

function workspaceLabel(rows: WorkspaceRow[], id: string): string {
  return rows.find((row) => row.id === id)?.label || id;
}

export function newestTurnRouteNotes(messages: ChatMessage[], workspaces: WorkspaceRow[], homeWorkspace: string): RouteNote[] {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user") {
      lastUser = i;
      break;
    }
  }
  const turn = lastUser >= 0 ? messages.slice(lastUser + 1) : [];
  return turn.flatMap((message, index) => {
    const card = message.routeCard;
    if (!card?.session_id) return [];
    const workspace = card.workspace || homeWorkspace;
    return [{
      key: `${message.id}-${index}`,
      workspace,
      label: card.workspace_label || workspaceLabel(workspaces, workspace),
      session: card.session_id,
      action: card.action,
      ended: turn.find((row) => row.resultCard?.session_id === card.session_id)?.resultCard?.status,
    }];
  });
}

export function latestAnswer(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== "klanker" || message.routeCard || message.resultCard || !message.content?.trim()) continue;
    return message.content.replace(/\*\*|`+/g, "").trim();
  }
  return "";
}

const RECENT_MS = 15 * 60_000;

function isRecent(messages: ChatMessage[]): boolean {
  const at = Date.parse(messages[messages.length - 1]?.timestamp || "");
  return !Number.isFinite(at) || Date.now() - at < RECENT_MS;
}

export function OverviewNotes({ messages, workspaces, homeWorkspace, liveRoutes = [], onOpenChat, onMoveChat, onShowHistory }: OverviewNotesProps) {
  const { t } = useI18n();
  const [moveFor, setMoveFor] = useState("");
  const notes = useMemo(() => {
    const durable = newestTurnRouteNotes(messages, workspaces, homeWorkspace);
    if (!liveRoutes.length) return durable;
    const durableSessions = new Set(durable.map((note) => note.session));
    const live = liveRoutes.filter((note) => note.session && !durableSessions.has(note.session));
    return [...live, ...durable].slice(0, 6);
  }, [messages, workspaces, homeWorkspace, liveRoutes]);
  const answer = useMemo(() => latestAnswer(messages), [messages]);
  if (!notes.length && !answer) return null;
  const recent = isRecent(messages);
  // An old answer does not stay in the way; the history keeps it.
  if (!notes.length && !recent) {
    return (
      <div className="ov-notes">
        <button type="button" className="ov-history" data-testid="overview-show-history" onClick={onShowHistory}>{t("Show history")}</button>
      </div>
    );
  }

  return (
    <div className="ov-notes" data-testid="overview-notes">
      {notes.length ? (
        <div className="ov-sent" data-testid="overview-route-notes">
          {notes.map((note) => (
            <span className="ov-sent-note" key={note.key}>
              <button
                type="button"
                className="ov-sent-open"
                data-testid={`overview-note-open-${note.session}`}
                onClick={() => onOpenChat(note.workspace, note.session)}
              >
                → <b>{note.label}</b> {t(note.ended === "done" ? "finished" : note.ended ? "broke off" : note.action === "create" ? "started" : "noted")}
              </button>
              <span className="ov-move-wrap">
                <button
                  type="button"
                  className="ov-sent-move"
                  data-testid={`overview-note-move-${note.session}`}
                  aria-label={t("Move to …")}
                  title={t("Move to …")}
                  aria-expanded={moveFor === note.key}
                  onClick={() => setMoveFor(moveFor === note.key ? "" : note.key)}
                >
                  <ArrowRightLeft size={13} aria-hidden />
                </button>
                {moveFor === note.key ? (
                  <span className="ov-move-menu" data-testid={`overview-note-menu-${note.session}`}>
                    {workspaces.filter((ws) => ws.id !== note.workspace).map((ws) => (
                      <button
                        type="button"
                        key={ws.id}
                        onClick={() => {
                          setMoveFor("");
                          void onMoveChat(note.workspace, note.session, ws.id);
                        }}
                      >
                        {ws.label || ws.id}
                      </button>
                    ))}
                  </span>
                ) : null}
              </span>
            </span>
          ))}
        </div>
      ) : null}
      {answer && recent ? (
        <div className="ov-answer-note" data-testid="overview-latest-answer">
          <div className="ov-answer-text">{answer}</div>
          <button type="button" className="ov-btn" data-testid="overview-show-history" onClick={onShowHistory}>{t("Show history")}</button>
        </div>
      ) : null}
    </div>
  );
}

export default OverviewNotes;
