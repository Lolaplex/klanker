import React, { Suspense, lazy, useMemo, useRef, useState } from "react";
import { TeamFaces } from "./TeamFaces";
import type { KlankerInstance, WorkspaceRow } from "../types/klanker";
import type { NeedsYouAction, NeedsYouItem } from "../services/needsYouApi";
import type {
  OverviewCard,
  OverviewCardBase,
  OverviewDateCard,
  OverviewGoalCard,
  OverviewImagesCard,
  OverviewLaterCard,
  OverviewResultCard,
  OverviewTeamCard,
  OverviewWaitingCard,
  OverviewWorkCard,
  OverviewWorkspace,
  StartPick,
} from "../services/overviewApi";
import { FINISHED, gridRows, hasOpenCard, loadHiddenStacks, orderCards, saveHiddenStacks } from "../overview";
import { isSessionUnread } from "../readState";
import { t as tr, useI18n } from "../i18n";
import { optionLabel, serverText } from "../serverText";
import "./overview.css";
import type { MainClientProfile } from "../mainClient";
import type { SpecialistScope } from "../services/api";
import { api } from "../services/api";
import { AssigneeBadge } from "./AssigneeBadge";
import { Check } from "lucide-react";

const TopicField = lazy(() => import("./TopicField").then((m) => ({ default: m.TopicField })));
const AgentsSection = lazy(() => import("./AgentsSection").then((m) => ({ default: m.AgentsSection })));

export interface OverviewProps {
  workspaces: WorkspaceRow[];
  data: OverviewWorkspace[];
  /** False until the server has answered once. */
  loaded?: boolean;
  openWorkspace: string | null;
  onOpenWorkspace: (id: string | null) => void;
  onOpenChat: (ws: string, session: string, persona?: string) => void;
  onNeedsYouAction: (item: NeedsYouItem, action: NeedsYouAction, body?: Record<string, unknown>) => void | Promise<void>;
  onLaterStart: (ws: string, id: string) => void | Promise<void>;
  onLaterRemove: (ws: string, id: string) => void | Promise<void>;
  onSetGoal: (ws: string, text: string) => void | Promise<void>;
  onNewChat: (ws: string) => void;
  onStopTeam?: (ws: string, session: string) => void | Promise<void>;
  instance?: KlankerInstance | null;
  mainClient?: MainClientProfile;
  onOpenAgent?: (ws: string, persona: string) => void;
  onEditAgent?: (id: string, scope?: SpecialistScope) => void;
  onNewAgent?: () => void;
  onOpenTeam?: (ws: string, session: string, lead: string) => void;
  startPick?: StartPick;
}

function relTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 45_000) return tr("now");
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function cardSeen(ws: string, card: OverviewCard): boolean {
  if (!card.session) return false;
  return !isSessionUnread(ws, card.session, card.at);
}

function stop(event: React.MouseEvent | React.KeyboardEvent): void {
  event.stopPropagation();
}

function countOf(card: { done: number; total: number }): string {
  return card.total ? tr("{done} of {total}", { done: card.done, total: card.total }) : "";
}

function KindHead({ card, label, fresh }: { card: OverviewCard; label: string; fresh: boolean }) {
  const mark = card.kind === "waiting"
    ? <span className="ov-dot ov-dot-waiting" />
    : card.kind === "work"
      ? <span className="ov-ring" />
      : FINISHED.has(card.kind) && fresh
        ? <span className="ov-dot ov-dot-result" />
        : null;
  const right = card.kind === "work" || card.kind === "goal"
    ? countOf(card as OverviewWorkCard | OverviewGoalCard)
    : relTime(card.at);
  return <div className="ov-kind">{mark}{label}<b>{right}</b></div>;
}

function WaitingActions({ card, onAction }: {
  card: OverviewWaitingCard;
  onAction: OverviewProps["onNeedsYouAction"];
}) {
  const { t } = useI18n();
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState("");
  const item = card.item;
  const send = (note: string) => {
    void onAction(item, "reply", { note });
    setReplyOpen(false);
    setReplyText("");
  };
  const btn = (label: string, action: () => void, primary = false, testid = "", name = "") => (
    <button
      key={`${label}-${testid}`}
      type="button"
      data-testid={testid || undefined}
      aria-label={name || undefined}
      title={name || undefined}
      className={`ov-btn${primary ? " ov-btn-primary" : ""}${name ? " ov-btn-icon" : ""}`}
      onClick={(event) => {
        stop(event);
        action();
      }}
    >
      {label}
    </button>
  );

  if (replyOpen) {
    return (
      <div className="ov-foot" onClick={stop}>
        <input
          autoFocus
          value={replyText}
          data-testid={`overview-reply-input-${item.id}`}
          className="ov-answer-input"
          onChange={(event) => setReplyText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && replyText.trim()) send(replyText.trim());
            if (event.key === "Escape") setReplyOpen(false);
          }}
        />
        {btn(t("send"), () => replyText.trim() && send(replyText.trim()), true, `overview-reply-send-${item.id}`)}
      </div>
    );
  }

  if (item.type === "question") {
    const options = Array.isArray(item.options) ? item.options.filter((option) => option.trim()) : [];
    return (
      <div className="ov-foot">
        {options.map((option) => btn(optionLabel(option, item.text), () => send(option), true, `overview-needsyou-reply-${item.id}`))}
        {options.length ? btn("…", () => setReplyOpen(true), false, `overview-needsyou-answer-${item.id}`, t("Answer")) : btn(t("Answer"), () => setReplyOpen(true), true, `overview-needsyou-answer-${item.id}`)}
        {btn("×", () => void onAction(item, "dismiss"), false, `overview-needsyou-dismiss-${item.id}`, t("Dismiss"))}
      </div>
    );
  }
  if (item.type === "failed" || item.type === "limit") {
    return (
      <div className="ov-foot">
        {btn(item.type === "failed" ? t("Try again") : t("Continue"), () => void onAction(item, "retry"), true, `overview-needsyou-retry-${item.id}`)}
        {btn(t("Dismiss"), () => void onAction(item, "dismiss"), false, `overview-needsyou-dismiss-${item.id}`)}
      </div>
    );
  }
  if (item.approval_id || item.type === "budget") {
    return (
      <div className="ov-foot">
        {btn(item.type === "budget" ? t("Allow more") : t("Allow"), () => void onAction(item, "approve"), true, `overview-needsyou-approve-${item.id}`)}
        {btn(item.type === "budget" ? t("Stop") : t("Deny"), () => void onAction(item, "reject"), false, `overview-needsyou-reject-${item.id}`)}
      </div>
    );
  }
  return (
    <div className="ov-foot">
      {btn(t("approve"), () => void onAction(item, "approve"), true, `overview-needsyou-approve-${item.id}`)}
      {btn(t("reject"), () => void onAction(item, "reject"), false, `overview-needsyou-reject-${item.id}`)}
      {btn(t("snooze"), () => void onAction(item, "snooze"), false, `overview-needsyou-snooze-${item.id}`)}
      {btn(t("reply"), () => setReplyOpen(true), false, `overview-needsyou-reply-${item.id}`)}
    </div>
  );
}

function StepRows({ steps }: { steps: OverviewWorkCard["steps"] }) {
  return (
    <div className="ov-rowslist">
      {steps.slice(0, 3).map((step, index) => (
        <div className={`ov-step${step.state === "done" ? " ov-step-done" : ""}`} key={`${step.text}-${index}`}>
          {step.state === "now" ? <span className="ov-ring" /> : <span className={`ov-check${step.state === "done" ? " ov-check-on" : ""}`}>{step.state === "done" ? "✓" : ""}</span>}
          <span>{step.text}</span>
          {step.state === "now" ? <small>{tr("now")}</small> : null}
        </div>
      ))}
    </div>
  );
}

function GoalBody({ ws, card, edit, onSetGoal }: {
  ws: string;
  card: OverviewGoalCard;
  edit: boolean;
  onSetGoal: OverviewProps["onSetGoal"];
}) {
  const [text, setText] = useState(card.text || card.title);
  const pct = card.total > 0 ? Math.min(100, Math.round((card.done / card.total) * 100)) : 0;
  if (edit) {
    return (
      <input
        autoFocus
        className="ov-goal-edit"
        value={text}
        data-testid={`overview-goal-input-${ws}`}
        onClick={stop}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => void onSetGoal(ws, text.trim())}
        onKeyDown={(event) => {
          if (event.key === "Enter") void onSetGoal(ws, text.trim());
          if (event.key === "Escape") setText(card.text || card.title);
        }}
      />
    );
  }
  return (
    <>
      <div className="ov-title">{card.text || card.title}</div>
      {card.total ? <div className="ov-progress"><i style={{ width: `${pct}%` }} /></div> : null}
    </>
  );
}

function LaterRows({ ws, card, all, onStart, onRemove, instance }: {
  ws: string;
  card: OverviewLaterCard;
  all: boolean;
  onStart: OverviewProps["onLaterStart"];
  onRemove: OverviewProps["onLaterRemove"];
  instance: OverviewProps["instance"];
}) {
  const rows = all ? card.items : card.items.slice(0, 3);
  return (
    <div className="ov-rowslist">
      {rows.map((item) => (
        <div className="ov-later-row" key={item.id}>
          <span>{item.title}</span>
          <AssigneeBadge instance={instance} who={item.who} className="border-white/20 text-white/70" />
          <span className="ov-later-actions">
            <button type="button" className="ov-mini-btn" aria-label={`${tr("Start")}: ${item.title}`} data-testid={`overview-later-start-${item.id}`} onClick={(event) => { stop(event); void onStart(ws, item.id); }}>▷</button>
            {all ? <button type="button" className="ov-mini-btn" aria-label={`${tr("Delete")}: ${item.title}`} data-testid={`overview-later-remove-${item.id}`} onClick={(event) => { stop(event); void onRemove(ws, item.id); }}>×</button> : null}
          </span>
        </div>
      ))}
    </div>
  );
}

async function stopTeamCard(props: Pick<OverviewProps, "instance" | "onStopTeam">, ws: string, card: OverviewTeamCard): Promise<void> {
  if (!card.session) return;
  if (props.onStopTeam) {
    await props.onStopTeam(ws, card.session);
    return;
  }
  if (!props.instance) return;
  const run = (await api.getActiveRun(props.instance, { workspace: ws, session: card.session }))?.run;
  if (run) await api.stopRun(props.instance, run);
}

/** One light per helper at work, behind the text of the card. */
function HelperLights({ card, count }: { card: string; count: number }) {
  const nodes = useMemo(
    () => Array.from({ length: count }, (_, i) => ({ id: `${card}:${i}`, state: "running" as const, label: "" })),
    [card, count],
  );
  return (
    <div className="ov-lights" aria-hidden="true">
      <Suspense fallback={null}><TopicField nodes={nodes} label="" className="h-full" /></Suspense>
    </div>
  );
}

function CardBody({ ws, card, deck, goalEdit, props }: {
  ws: string;
  card: OverviewCard;
  deck: boolean;
  goalEdit: boolean;
  props: Pick<OverviewProps, "onNeedsYouAction" | "onLaterStart" | "onLaterRemove" | "onSetGoal" | "onOpenChat" | "onStopTeam" | "instance">;
}) {
  const { t } = useI18n();
  const [teamError, setTeamError] = useState("");
  if (card.kind === "waiting") {
    const item = card.item;
    return (
      <>
        <div className="ov-title">{item.title || card.title}</div>
        {item.text ? <div className="ov-sub">{serverText(item.text)}</div> : null}
        <WaitingActions card={card} onAction={props.onNeedsYouAction} />
      </>
    );
  }
  if (card.kind === "work") {
    return (
      <>
        <div className="ov-title">{card.title}</div>
        <StepRows steps={card.steps || []} />
        {card.helpers ? <div className="ov-sub">{t("{count} helpers", { count: card.helpers })}</div> : null}
        {(card.helpers || 0) > 1 ? <HelperLights card={card.session || ""} count={card.helpers || 0} /> : null}
      </>
    );
  }
  if (card.kind === "result") {
    const row = card as OverviewResultCard;
    return (
      <>
        <div className="ov-title">{row.text || row.title}</div>
        <div className="ov-stats">
          <span className="ov-chip"><i className="ov-added" style={{ fontStyle: "normal" }}>+{row.added}</i> <i className="ov-removed" style={{ fontStyle: "normal" }}>−{row.removed}</i></span>
          <span className="ov-chip">{t("{count} files", { count: row.file_count })}</span>
        </div>
        {row.files?.length ? <div className="ov-files">{row.files.slice(0, 3).map((file) => <span className="ov-file" key={file}>{file}</span>)}</div> : null}
      </>
    );
  }
  if (card.kind === "images") {
    const row = card as OverviewImagesCard;
    return (
      <>
        <div className="ov-title">{row.title}</div>
        <div className="ov-pics">
          {row.images.slice(0, 3).map((src, index) => <span className="ov-pic" key={`${src}-${index}`}><img src={src} alt="" /></span>)}
        </div>
      </>
    );
  }
  if (card.kind === "answer") {
    return (
      <>
        <div className="ov-title">{card.title}</div>
        <div className="ov-quote">{card.text}</div>
      </>
    );
  }
  if (card.kind === "goal") return <GoalBody ws={ws} card={card} edit={goalEdit} onSetGoal={props.onSetGoal} />;
  if (card.kind === "date") {
    const row = card as OverviewDateCard;
    const date = new Date(row.when);
    const valid = Number.isFinite(date.getTime());
    return (
      <div className="ov-date">
        <div className="ov-datebox"><small>{valid ? date.toLocaleString([], { month: "short" }) : ""}</small><b>{valid ? date.getDate() : "—"}</b></div>
        <div style={{ minWidth: 0 }}>
          <div className="ov-title">{row.title}</div>
          <div className="ov-sub">{valid ? date.toLocaleString([], { hour: "2-digit", minute: "2-digit", weekday: "short" }) : row.when}</div>
        </div>
      </div>
    );
  }
  if (card.kind === "later") {
    return (
      <>
        <div className="ov-title">{card.count === 1 ? t("1 idea ready") : t("{count} ideas ready", { count: card.count })}</div>
        <LaterRows ws={ws} card={card} all={deck} onStart={props.onLaterStart} onRemove={props.onLaterRemove} instance={props.instance} />
      </>
    );
  }
  if (card.kind === "team") {
    const row = card as OverviewTeamCard;
    return (
      <>
        {row.members?.length ? <TeamFaces workspace={ws} members={row.members} size={24} /> : null}
        <div className="ov-title">{row.title}</div>
        <div className="ov-rowslist">
          {(row.messages || []).slice(-2).map((message, index) => (
            <div className="ov-sub" key={`${message.name}-${index}`}><b>{message.name}</b> {message.text}</div>
          ))}
        </div>
        <div className="ov-foot">
          <span className="ov-chip">{row.count === 1 ? t("1 message") : t("{count} messages", { count: row.count })}</span>
          <button type="button" className="ov-btn ov-btn-primary" data-testid={`team-card-read-${card.key}`} onClick={(event) => { stop(event); if (row.session) props.onOpenChat(ws, row.session, row.persona); }}>{t("Read along")}</button>
          <button type="button" className="ov-btn" data-testid={`team-card-stop-${card.key}`} onClick={(event) => { stop(event); setTeamError(""); void stopTeamCard(props, ws, row).catch((error) => setTeamError(error instanceof Error ? error.message : String(error))); }}>{t("Stop")}</button>
        </div>
        {teamError ? <div className="ov-sub" role="alert">{teamError}</div> : null}
      </>
    );
  }
  return <div className="ov-title">{(card as OverviewCardBase).title}</div>;
}

function cardLabel(card: OverviewCard, t: (key: string) => string): string {
  if (card.kind === "waiting") return t("Waiting");
  if (card.kind === "work") return t("Work");
  if (card.kind === "result") return t("Result");
  if (card.kind === "images") return t("Pictures");
  if (card.kind === "answer") return t("Answer");
  if (card.kind === "goal") return t("Goal");
  if (card.kind === "date") return t("Date");
  if (card.kind === "later") return t("Later");
  if (card.kind === "team") return t("Team");
  return (card as OverviewCardBase).kind;
}

function CardView({ ws, card, deck, slide, props }: {
  ws: string;
  card: OverviewCard;
  deck: boolean;
  slide: "" | "next" | "prev";
  props: OverviewProps;
}) {
  const { t } = useI18n();
  const [goalEdit, setGoalEdit] = useState(false);
  const fresh = !cardSeen(ws, card);
  const open = () => {
    if (deck && card.kind === "goal") {
      setGoalEdit(true);
      return;
    }
    if (card.kind === "goal" || card.kind === "later" || !card.session) props.onOpenWorkspace(ws);
    else props.onOpenChat(ws, card.session, card.persona);
  };
  return (
    <div
      role="button"
      tabIndex={-1}
      data-testid={`overview-card-${card.key}`}
      className={`ov-card ov-front${card.kind === "waiting" ? " ov-card-waiting" : ""}${slide ? ` ov-slide-${slide}` : ""}${deck && card.kind === "later" ? " ov-deck-lateral" : ""}`}
      onClick={open}
    >
      <KindHead card={card} label={cardLabel(card, t)} fresh={fresh} />
      <CardBody ws={ws} card={card} deck={deck} goalEdit={goalEdit} props={props} />
    </div>
  );
}

function WorkspaceStack({ ws, cards, onHide, props }: {
  ws: WorkspaceRow;
  cards: OverviewCard[];
  onHide: () => void;
  props: OverviewProps;
}) {
  const { t } = useI18n();
  const [index, setIndex] = useState(0);
  const [slide, setSlide] = useState<"" | "next" | "prev">("");
  const touchX = useRef<number | null>(null);
  const swallowClick = useRef(false);
  const bounded = Math.min(index, cards.length - 1);
  const card = cards[bounded];
  const name = ws.label || ws.id;
  const turn = (direction: 1 | -1) => {
    if (cards.length < 2) return;
    setSlide(direction > 0 ? "next" : "prev");
    setIndex((current) => (current + direction + cards.length) % cards.length);
  };
  return (
    <section
      className="ov-stack"
      data-testid={`overview-stack-${ws.id}`}
      tabIndex={0}
      onKeyDown={(event) => {
        if ((event.target as HTMLElement).closest("input, textarea, select, [contenteditable='true']")) return;
        if (event.key === "ArrowRight") {
          event.preventDefault();
          turn(1);
        } else if (event.key === "ArrowLeft") {
          event.preventDefault();
          turn(-1);
        }
      }}
    >
      <h3>
        <button type="button" className="ov-name" data-testid={`overview-name-${ws.id}`} onClick={() => props.onOpenWorkspace(ws.id)}>{name}</button>
        {cards.length > 1 ? (
          <button type="button" className="ov-count" data-testid={`overview-count-${ws.id}`} onClick={() => turn(1)}>{cards.length}</button>
        ) : null}
        <button type="button" className="ov-hide" data-testid={`overview-hide-${ws.id}`} aria-label={`${t("Hide")}: ${name}`} title={t("Hide")} onClick={onHide}>×</button>
      </h3>
      <div
        className="ov-pile"
        onClickCapture={(event) => {
          if (!swallowClick.current) return;
          swallowClick.current = false;
          event.preventDefault();
          event.stopPropagation();
        }}
        onPointerDown={(event) => { touchX.current = event.clientX; }}
        onPointerUp={(event) => {
          if (touchX.current === null) return;
          const dx = event.clientX - touchX.current;
          touchX.current = null;
          if (Math.abs(dx) >= 42) {
            swallowClick.current = true;
            turn(dx < 0 ? 1 : -1);
          }
        }}
      >
        <CardView key={`${card.key}:${bounded}`} ws={ws.id} card={card} deck={false} slide={slide} props={props} />
        <div className="ov-edges" data-testid={`overview-edges-${ws.id}`} onClick={() => turn(1)}>
          {cards.length > 1 ? <div className="ov-edge" /> : null}
          {cards.length > 2 ? <div className="ov-edge" /> : null}
        </div>
      </div>
    </section>
  );
}

function OpenWorkspace({ ws, row, cards, props }: {
  ws: WorkspaceRow | undefined;
  row: OverviewWorkspace | undefined;
  cards: OverviewCard[];
  props: OverviewProps;
}) {
  const { t } = useI18n();
  const id = ws?.id || row?.id || "";
  const name = ws?.label || ws?.id || row?.name || id;
  return (
    <div className="ov-open" data-testid={`overview-open-${id}`}>
      <h1 className="ov-open-head">
        <span className="ov-open-title">{name}</span>
        <i className="ov-open-spacer" />
        <button type="button" className="ov-btn ov-btn-primary" data-testid={`overview-new-chat-${id}`} onClick={() => props.onNewChat(id)}>{t("New chat")}</button>
        <button type="button" className="ov-btn" data-testid={`overview-stack-up-${id}`} onClick={() => props.onOpenWorkspace(null)}>{t("Stack up")}</button>
      </h1>
      {cards.length ? (
        <div className="ov-deck" data-testid={`overview-deck-${id}`}>
          {cards.map((card) => <CardView key={card.key} ws={id} card={card} deck slide="" props={props} />)}
        </div>
      ) : (
        <div className="ov-empty-panel" data-testid={`overview-empty-${id}`}>
          <span className="ov-nothing-icon" aria-hidden="true"><Check className="h-4 w-4" /></span>
          <div className="ov-nothing-copy">
            <div className="ov-nothing-title">{t("Nothing open")}</div>
            <p className="ov-nothing-sub">{t("Start a new chat or type below.")}</p>
          </div>
        </div>
      )}
      <Suspense fallback={null}>
        <AgentsSection
          instance={props.instance}
          workspace={id}
          workspaces={props.workspaces}
          mainClient={props.mainClient}
          onOpenAgent={props.onOpenAgent}
          onEditAgent={props.onEditAgent}
          onNewAgent={props.onNewAgent}
          onOpenTeam={props.onOpenTeam}
          startPick={props.startPick}
        />
      </Suspense>
    </div>
  );
}

export function Overview(props: OverviewProps) {
  const { t } = useI18n();
  const [hidden, setHidden] = useState(loadHiddenStacks);
  const hide = (ids: string[]) => {
    setHidden(ids);
    saveHiddenStacks(ids);
  };
  const dataById = useMemo(() => new Map(props.data.map((row) => [row.id, row])), [props.data]);
  const cardsOf = (ws: WorkspaceRow) => orderCards(dataById.get(ws.id)?.cards || [], (card) => cardSeen(ws.id, card));

  if (props.openWorkspace) {
    const ws = props.workspaces.find((row) => row.id === props.openWorkspace);
    const row = props.openWorkspace ? dataById.get(props.openWorkspace) : undefined;
    const cards = orderCards(row?.cards || [], (card) => cardSeen(props.openWorkspace || "", card));
    return (
      <div className="ov-root" data-testid="overview">
        <OpenWorkspace ws={ws} row={row} cards={cards} props={props} />
      </div>
    );
  }

  const stacks = props.workspaces
    .filter((ws) => !hidden.includes(ws.id))
    .map((ws) => ({ ws, cards: cardsOf(ws) }))
    .filter(({ ws, cards }) => hasOpenCard(cards, (card) => cardSeen(ws.id, card)));
  const hiddenRows = props.workspaces.filter((ws) => hidden.includes(ws.id));
  const split = gridRows(stacks.length, 4);
  const rows: (typeof stacks)[] = [];
  let at = 0;
  for (const size of split) {
    rows.push(stacks.slice(at, at + size));
    at += size;
  }

  return (
    <div className="ov-root" data-testid="overview">
      <div className="ov-rows" data-testid="overview-rows">
        {rows.map((row, rowIndex) => (
          <div className={`ov-row ov-row-${row.length}`} key={rowIndex}>
            {row.map(({ ws, cards }) => (
              <WorkspaceStack key={ws.id} ws={ws} cards={cards} onHide={() => hide([...hidden, ws.id])} props={props} />
            ))}
          </div>
        ))}
        {!stacks.length && props.loaded !== false ? (
          <section className="ov-nothing" data-testid="overview-nothing-open">
            <div className="ov-nothing-head">
              <span className="ov-nothing-icon" aria-hidden="true"><Check className="h-4 w-4" /></span>
              <div className="ov-nothing-copy">
                <h2 className="ov-nothing-title">{t("Nothing open")}</h2>
                <p className="ov-nothing-sub">{t("Open tasks, approvals, and replies from your workspaces show up here.")}</p>
              </div>
            </div>
            {props.workspaces.length ? (
              <div className="ov-nothing-workspaces" data-testid="overview-empty-workspaces">
                {props.workspaces.map((ws) => (
                  <button
                    key={ws.id}
                    type="button"
                    className="ov-nothing-ws"
                    data-testid={`overview-empty-ws-${ws.id}`}
                    onClick={() => props.onOpenWorkspace(ws.id)}
                  >
                    {ws.label || ws.id}
                  </button>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}
        {hiddenRows.length ? (
          <div className="ov-hidden" data-testid="overview-hidden">
            <span>{t("Hidden")}</span>
            {hiddenRows.map((ws) => (
              <button
                key={ws.id}
                type="button"
                className="ov-btn"
                data-testid={`overview-unhide-${ws.id}`}
                aria-label={`${t("Show again")}: ${ws.label || ws.id}`}
                title={t("Show again")}
                onClick={() => hide(hidden.filter((id) => id !== ws.id))}
              >
                {cardsOf(ws).some((card) => card.kind === "waiting") ? <span className="ov-dot ov-dot-waiting" /> : null}
                {ws.label || ws.id}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export default Overview;
