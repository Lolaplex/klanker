import { optionLabel, serverText } from "../serverText";
import { teamEnd } from "../teamOf";
import { Bot, Copy, GitFork, Info, Paperclip, RotateCcw, User, Volume2 } from "lucide-react";
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { focusWithoutScroll, shouldSubmitOnEnter } from "../chatUi";
import { bundleOversizedMessage, makeTextAttachment, nextPastedFileName, shouldBundlePastedText } from "../longPaste";
import { api } from "../services/api";
import { sessionEventsKey } from "../services/sessionCache";
import { injectSteer, speakText } from "../services/streamExtrasApi";
import type { DelegationChip } from "../services/delegationChips";
import { fetchSWR, peekSWR, subscribeSWR } from "../services/swrCache";
import { TELEMETRY_PREF_EVENT, readAlwaysShowTelemetry } from "../telemetryPref";
import { splitThinking } from "../thinkingParse";
import { TURN_EVENT_NAME, asSteerEvent, type TurnEvent } from "../turnStream";
import type { BlockLook, PersonaPicture } from "../activity/appearance";
import { ChatMessage, ExecutionOptions, KlankerInstance, ModelPick, PendingApproval, ProviderRow, SessionEvent } from "../types/klanker";
const LazyApprovalReview = React.lazy(() => import("./ApprovalReview").then((m) => ({ default: m.ApprovalReview })));
const LazyArtifactStrip = React.lazy(() => import("./ArtifactStrip").then((m) => ({ default: m.ArtifactStrip })));
import type { CheckpointAction } from "./CheckpointCard";
const LazyTeamResult = React.lazy(() => import("./TeamResult").then((m) => ({ default: m.TeamResult })));
const LazyChatCard = React.lazy(() => import("./ChatCards").then((m) => ({ default: m.ChatCard })));
const LazyCheckpointCard = React.lazy(() => import("./CheckpointCard").then((m) => ({ default: m.CheckpointCard })));
import { CopyButton } from "./CopyButton";
import { copyText } from "../lib/clipboard";
const LazyDelegationChips = React.lazy(() => import("./DelegationChips").then((m) => ({ default: m.DelegationChips })));
const LazyHelpersInChat = React.lazy(() => import("./HelpersInChat").then((m) => ({ default: m.HelpersInChat })));
const LazyTeamChatBits = React.lazy(() => import("./TeamChatBits").then((m) => ({ default: m.TeamChatBits })));
type TeamBitProps = React.ComponentProps<typeof LazyTeamChatBits>;
const TeamBit = (props: TeamBitProps) => (
  <React.Suspense fallback={null}><LazyTeamChatBits {...props} /></React.Suspense>
);
import { MarkdownMessage } from "./MarkdownMessage";
import { PowerComposer } from "./PowerComposer";
import type { ModelPickerHostSelector } from "./ProviderModelPicker";
const LazyThinkingAccordion = React.lazy(() => import("./ThinkingAccordion").then((m) => ({ default: m.ThinkingAccordion })));
import { ToolTimeline, applyLiveTurnEvent, groupEventsByTurn, usageFromTurnEvent, type TimelineStep, type UsageStats } from "./ToolTimeline";
import { sendableFile, sendAhead, type OutAttachment } from "../pickedFile";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { t as tr, useI18n } from "../i18n";

/** Per-chat override: "" fields inherit the instance/host default. */
export interface ChatPick extends ModelPick {
  /** `/v1/model` provenance for server-loaded rows; absent for pure defaults. */
  scope?: string;
  /** Client-internal: the operator explicitly changed this chat/persona pick
   *  in this UI session, so the first minted session must pin it server-side. */
  chosen?: boolean;
}

export type ChatProviderRow = ProviderRow;

export interface TeamChatSpeaker {
  id: string;
  name?: string;
  appearance?: BlockLook;
  avatar?: PersonaPicture | null;
}

export interface TeamChatInfo {
  id: string;
  members: string[];
  lead: string;
  limit?: number;
  speakers: TeamChatSpeaker[];
}

interface OpenQuestion {
  text: string;
  options: string[];
}

interface ChatConsoleProps {
  instance: KlankerInstance;
  /** Console headline — `Workspace · Persona` for the open chat
   *  (instance.name used to render here; the console is workspace-first). */
  title?: string;
  speakerName?: string;
  messages: ChatMessage[];
  input: string;
  /** Optional chat id scopes draft writes so an unmount flush cannot leak a
   *  previous chat's text into the newly selected row. */
  chatId?: string;
  onInput: (v: string, chatId?: string) => void;
  onSendMessage: (
    msg: string,
    attachments?: OutAttachment[],
    opts?: { command?: boolean; reuseAssistant?: boolean }
  ) => void;
  onStop: () => void;
  onOpenLiveVoice?: () => void;
  isLoading: boolean;
  /** A turn on another device/channel is still running for this session. */
  remoteActive?: boolean;
  sendHold: boolean;
  streamStatus?: string | null;
  sessionLabel?: string;
  /** Explicit workspace/persona ids for power-composer and session-event
   *  wiring. When absent the legacy `title` format (`workspace · persona`)
   *  is parsed. */
  workspace?: string;
  persona?: string;
  providers?: ChatProviderRow[];
  pick?: ChatPick;
  executionOptions?: ExecutionOptions;
  onExecutionOptionsChange?: (patch: Partial<ExecutionOptions>) => void;
  helperPick?: ChatPick;
  onPickHelpers?: (p: ChatPick) => void;
  onPick?: (p: ChatPick) => void;
  /** Starred {provider,model} rows shown on top of the picker. */
  favorites?: ModelPick[];
  onStar?: (p: ModelPick, star: boolean) => void;
  /** Provider rows came from the offline cache. */
  providersStale?: boolean;
  /** Bound host offline — picker stays read-only on cached rows. */
  providersDisabled?: boolean;
  onRefreshProviders?: () => void;
  onOpenProviderSettings?: () => void;
  onOpenVoiceSettings?: () => void;
  /** Label of the remote host whose turn paused for this approval —
   *  renders the remote banner variant inside the approval card. */
  remoteApprovalLabel?: string | null;
  pending: PendingApproval | null;
  deciding: boolean;
  decideError: string | null;
  onDecide: (allow: boolean, remember?: boolean) => void;
  /** Rich workspace-aware empty state rendered instead of the fallback. */
  emptyState?: React.ReactNode;
  /** Switch and note of a temporary chat. */
  temporaryNote?: React.ReactNode;
  /** Small context strip above the transcript, with one return action. */
  /** The question of this chat that still waits for an answer. */
  openQuestion?: OpenQuestion;
  topBanner?: { title: string; action: string; onAction: () => void } | null;
  /** Open the topic session referenced by an orchestrator routing card. */
  onOpenRoutedSession?: (sessionId: string, missionId?: string, missionTitle?: string, workspace?: string, specialist?: string) => void;
  /** Inline delegation lifecycle rows for the Main-Client stream. */
  delegationRows?: DelegationChip[];
  onOpenDelegation?: (row: DelegationChip) => void;
  onCancelDelegation?: (row: DelegationChip) => void;
  onApproveDelegation?: (row: DelegationChip) => void;
  onReplyDelegation?: (row: DelegationChip) => void;
  /** FIFO approval queue position (`1/N`) for the visible row. */
  approvalQueue?: { index: number; total: number };
  /** Visible pending approvals (own session + ordered jobs) — the helper rows mark
   *  jobs waiting for the user's decision. */
  approvalRows?: PendingApproval[];
  /** Small persona mark for the thinking line. The shell owns the state. */
  thinkingMark?: React.ReactNode;
  /** Newest-message render window. Tests can lower it; production keeps the
   *  default bounded slice so long threads do not mount hundreds of bubbles. */
  visibleWindow?: number;
  /** Relay-advertised speech-to-text capability for the composer mic. */
  sttConfigured?: boolean | null;
  sttReason?: string | null;
  sttProvider?: string | null;
  sttStreaming?: boolean | null;
  /** Execution host picker forwarded into the power composer strip. */
  /** Optional host selector plumbed through to the composer model picker. */
  hostSelector?: ModelPickerHostSelector | null;
  /** Page shown instead of the transcript, above the usual composer. */
  orchestratorSurface?: React.ReactNode;
  /** What the last message started, right above the composer. */
  orchestratorNotes?: React.ReactNode;
  composerPlaceholder?: string;
  /** Team manifest and member display rows when this session is a team chat. */
  team?: TeamChatInfo;
}

const ChatConsoleBase: React.FC<ChatConsoleProps> = ({
  instance,
  title,
  speakerName,
  messages,
  input,
  chatId = "",
  onInput,
  openQuestion,
  onSendMessage,
  onStop,
  onOpenLiveVoice,
  isLoading,
  remoteActive,
  sendHold,
  streamStatus,
  sessionLabel,
  workspace,
  persona,
  providers = [],
  pick,
  executionOptions,
  onExecutionOptionsChange,
  helperPick,
  onPickHelpers,
  favorites = [],
  onPick,
  onStar,
  providersStale = false,
  providersDisabled = false,
  onRefreshProviders,
  onOpenProviderSettings,
  onOpenVoiceSettings,
  remoteApprovalLabel = null,
  sttConfigured = null,
  sttReason = null,
  sttProvider = null,
  sttStreaming = null,
  hostSelector = null,
  pending,
  deciding,
  decideError,
  onDecide,
  emptyState,
  temporaryNote = null,
  topBanner = null,
  onOpenRoutedSession,
  delegationRows = [],
  onOpenDelegation,
  onCancelDelegation,
  onApproveDelegation,
  onReplyDelegation,
  approvalQueue,
  approvalRows = [],
  thinkingMark,
  visibleWindow = 80,
  orchestratorSurface,
  orchestratorNotes,
  composerPlaceholder,
  team,
}) => {
  useI18n();
  const [files, setFiles] = useState<OutAttachment[]>([]);
  const [fileProblem, setFileProblem] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const lastTopRef = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imageCacheRef = useRef(new Map<string, string>());
  const [timelineSteps, setTimelineSteps] = useState<TimelineStep[]>([]);
  const [sessionEvents, setSessionEvents] = useState<SessionEvent[]>([]);
  const [timelineScope, setTimelineScope] = useState("latest turn");
  const [usage, setUsage] = useState<UsageStats>({ tokensIn: 0, tokensOut: 0, costUsd: 0 });
  const [liveThought, setLiveThought] = useState("");
  const [steerNote, setSteerNote] = useState("");
  const [steerEvents, setSteerEvents] = useState<{ id: string; text: string }[]>([]);
  const [showJump, setShowJump] = useState(false);
  const liveQueueRef = useRef<TurnEvent[]>([]);
  const liveRafRef = useRef(0);
  const steerSeenRef = useRef(new Set<string>());
  const activeSessionRef = useRef("");
  const wasLoadingRef = useRef(false);
  const windowSize = Math.max(1, Math.floor(visibleWindow || 80));
  const [renderLimit, setRenderLimit] = useState(windowSize);
  const expandAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);

  // A start screen is read from the top; only a conversation follows its end.
  const emptyRef = useRef(true);
  emptyRef.current = messages.length === 0;
  const scrollToBottom = () => {
    const el = listRef.current;
    if (el) el.scrollTop = emptyRef.current ? 0 : el.scrollHeight;
  };

  useEffect(() => {
    if (stickRef.current) scrollToBottom();
  }, [messages, isLoading]);

  useEffect(() => {
    const el = listRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let prevH = el.clientHeight;
    const ro = new ResizeObserver(() => {
      const nextH = el.clientHeight;
      const delta = prevH - nextH;
      prevH = nextH;
      if (stickRef.current) {
        scrollToBottom();
      } else if (delta > 0) {
        el.scrollTop += delta;
      }
    });
    ro.observe(el);
    // Rows that load or grow later (jobs, timeline) must be followed too.
    for (const child of Array.from(el.children)) ro.observe(child);
    const added = new MutationObserver((changes) => {
      for (const change of changes) change.addedNodes.forEach((node) => { if (node instanceof Element) ro.observe(node); });
    });
    added.observe(el, { childList: true });
    return () => { ro.disconnect(); added.disconnect(); };
  }, [!orchestratorSurface]);

  const activeSession = sessionLabel && sessionLabel !== "new" ? sessionLabel : "";
  /** The conversation of one job: a specialist works here, nobody starts chats. */
  const jobChat = (activeSession || "").startsWith("a2a-");
  activeSessionRef.current = activeSession;
  const titleParts = (title || instance.name).split(" · ");
  const wsId = workspace || titleParts[0]?.trim() || "";
  const personaId = persona || titleParts[1]?.trim() || "default";

  useEffect(() => {
    setTimelineSteps([]);
    setTimelineScope("latest turn");
    setUsage({ tokensIn: 0, tokensOut: 0, costUsd: 0 });
    setLiveThought("");
    setSteerEvents([]);
    steerSeenRef.current.clear();
  }, [activeSession, workspace, persona, instance.id]);

  useEffect(() => {
    setRenderLimit(windowSize);
  }, [windowSize, activeSession, workspace, persona, instance.id]);

  useLayoutEffect(() => {
    const anchor = expandAnchorRef.current;
    const el = listRef.current;
    if (!anchor || !el) return;
    expandAnchorRef.current = null;
    el.scrollTop = anchor.scrollTop + (el.scrollHeight - anchor.scrollHeight);
  }, [renderLimit]);

  useEffect(() => {
    if (isLoading && !wasLoadingRef.current) {
      setTimelineSteps([]);
      setTimelineScope("latest turn");
      setUsage({ tokensIn: 0, tokensOut: 0, costUsd: 0 });
      setLiveThought("");
    }
    if (!isLoading && wasLoadingRef.current) setLiveThought("");
    wasLoadingRef.current = isLoading;
  }, [isLoading]);

  useEffect(() => {
    const flush = () => {
      liveRafRef.current = 0;
      const batch = liveQueueRef.current.splice(0);
        for (const ev of batch) {
        if (ev.type === "turn_reset" && (!ev.session || !activeSessionRef.current || ev.session === activeSessionRef.current)) {
          setTimelineSteps([]);
          setUsage({ tokensIn: 0, tokensOut: 0, costUsd: 0 });
          setLiveThought("");
          continue;
        }
        if (ev.activityOnly) continue;
        const steerEv = asSteerEvent(ev);
        if (steerEv) {
          const evSession = String(steerEv.session || "");
          const currentSession = activeSessionRef.current;
          if (!evSession || !currentSession || evSession === currentSession) {
            const key = `${evSession}\n${steerEv.text.trim()}`;
            if (!steerSeenRef.current.has(key)) {
              steerSeenRef.current.add(key);
              const text = steerEv.text.trim();
              const id = `steer-${steerSeenRef.current.size}`;
              setSteerEvents((cur) => [...cur.slice(-5), { id, text }]);
            }
          }
        }
        if (["tool_start", "tool_end", "error", "usage"].includes(ev.type)) setTimelineScope("latest turn");
        setTimelineSteps((cur) => applyLiveTurnEvent(cur, ev));
        setUsage((cur) => usageFromTurnEvent(cur, ev));
        if (ev.type === "thought" && ev.text) setLiveThought((cur) => `${cur}${ev.text}`);
      }
    };
    const listener = (event: Event) => {
      liveQueueRef.current.push((event as CustomEvent<TurnEvent>).detail);
      if (!liveRafRef.current) liveRafRef.current = requestAnimationFrame(flush);
    };
    window.addEventListener(TURN_EVENT_NAME, listener);
    return () => {
      window.removeEventListener(TURN_EVENT_NAME, listener);
      if (liveRafRef.current) cancelAnimationFrame(liveRafRef.current);
      liveRafRef.current = 0;
    };
  }, []);

  // Session trace events ride the shared SWR cache key useChatSync already
  // revalidates (turn trailers and store.changed invalidate the sessions
  // domain), so a just-finished turn's tool/llm rows land here without a
  // dedicated poll — they feed the per-message turn timelines.
  useEffect(() => {
    if (!activeSession || !wsId) {
      setSessionEvents([]);
      return;
    }
    let dead = false;
    setSessionEvents([]);
    const key = sessionEventsKey(instance.id, wsId, personaId, activeSession);
    const update = () => {
      const events = peekSWR<SessionEvent[]>(key);
      if (events && !dead) setSessionEvents(events);
    };
    update();
    const off = subscribeSWR(key, update);
    void fetchSWR(
      key,
      async () => {
        const detail = await api.sessionDetail(instance, wsId, personaId, activeSession);
        return detail ? detail.events : null;
      },
      { ttlMs: 15_000, persist: "session" }
    ).then((events) => {
      if (events && !dead) setSessionEvents(events);
    }).catch(() => {});
    return () => { dead = true; off(); };
    // Keyed by id: a health refresh swaps the instance object, not the host.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instance.id, activeSession, wsId, personaId]);

  /** Per-turn tool/usage projections keyed by assistant message ts. */
  const turnTimelines = useMemo(() => groupEventsByTurn(sessionEvents), [sessionEvents]);
  // Read only when a details popover is open, so finished bubbles stay memoized.
  const chatUsageRef = useRef<() => UsageStats | null>(() => null);
  chatUsageRef.current = () => chatUsage(messages, turnTimelines);

  useEffect(() => {
    if (!steerNote) return;
    const t = setTimeout(() => setSteerNote(""), 4000);
    return () => clearTimeout(t);
  }, [steerNote]);

  useEffect(() => {
    const focus = () => focusWithoutScroll(textareaRef.current);
    window.addEventListener("klanker:focus-composer", focus);
    return () => window.removeEventListener("klanker:focus-composer", focus);
  }, []);

  const SLASH_COMMAND = /^\/(retry|undo|compress)(\s+\d+)?$/;

  // The composer owns the live draft locally; command handlers read the DOM
  // value because the root prop intentionally lags until blur/submit.
  const teamEnded = useMemo(() => isLoading || remoteActive || openQuestion ? undefined : teamEnd(messages, team), [isLoading, remoteActive, openQuestion, messages, team]);
  const teamBox = (id: string, bubble: React.ReactElement) => team && teamEnded?.id === id && teamEnded.count > 1 ? (
    <React.Suspense fallback={bubble}>
      <LazyTeamResult team={team} workspace={wsId} count={teamEnded.count} onContinue={() => focusWithoutScroll(textareaRef.current)}>
        {bubble}
      </LazyTeamResult>
    </React.Suspense>
  ) : bubble;
  const composerText = () => textareaRef.current?.value ?? input;
  const composerInput = (v: string) => onInput(v, chatId || undefined);

  const steer = async (): Promise<boolean> => {
    const text = composerText().trim();
    if (!text || !activeSession) return false;
    try {
      await injectSteer(instance, { session: activeSession, text, workspace: wsId });
      composerInput("");
      setSteerNote("steered");
      return true;
    } catch (e) {
      setSteerNote(e instanceof Error ? e.message : "steer failed");
      return false;
    }
  };

  const steerCheckpoint = async (action: CheckpointAction): Promise<void> => {
    if (!activeSession) throw new Error("checkpoint steer unavailable: no active session");
    const { CHECKPOINT_ACTION_TEXT } = await import("./CheckpointCard");
    await injectSteer(instance, {
      session: activeSession,
      text: CHECKPOINT_ACTION_TEXT[action],
      workspace: wsId,
    });
    setSteerNote(action === "finish" ? "finishing" : "steered");
  };

  // Returns false when the send was rejected before acceptance so the
  // composer can restore the cleared draft (klanker#386).
  const handleSubmit = (e?: React.FormEvent): boolean => {
    if (e) e.preventDefault();
    const draftText = composerText();
    if (!draftText.trim() && files.length === 0) return false;
    if (isLoading) {
      if (draftText.trim()) void steer();
      return true;
    }
    if (sendHold) return false;
    stickRef.current = true;
    scrollToBottom();
    const typed = draftText.trim();
    if (files.length === 0 && typed === "/fork" && sessionLabel) {
      window.dispatchEvent(new CustomEvent("klanker:fork-session", { detail: { workspace: wsId, persona: personaId, session: sessionLabel } }));
      composerInput("");
      return true;
    }
    if (files.length === 0 && typed === "/clear") {
      window.dispatchEvent(new CustomEvent("klanker:clear-chat", { detail: { session: sessionLabel || "" } }));
      composerInput("");
      return true;
    }
    // Trace commands never become user bubbles (klanker#169 U15).
    if (files.length === 0 && SLASH_COMMAND.test(typed)) {
      onSendMessage(typed, undefined, { command: true, reuseAssistant: typed === "/retry" });
      composerInput("");
      return true;
    }
    // Relay requires non-empty text; attach-only sends carry a marker.
    const bundled = bundleOversizedMessage(typed, files.map((f) => f.name || ""));
    const outFiles = files.length ? [...files] : [];
    const outText = bundled ? bundled.message : typed;
    if (bundled) outFiles.push(bundled.attachment);
    onSendMessage(outText || `attached ${outFiles.length} file${outFiles.length === 1 ? "" : "s"}`, outFiles.length ? outFiles : undefined);
    composerInput("");
    setFiles([]);
    setFileProblem("");
    return true;
  };

  const readFile = (f: File): Promise<OutAttachment> =>
    new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => {
        const raw = String(r.result || "");
        const data = raw.includes(",") ? raw.split(",", 2)[1] : raw;
        if ((f.type || "").startsWith("image/") && f.name) imageCacheRef.current.set(f.name, raw);
        resolve({ data, mime: f.type || undefined, name: f.name });
      };
      r.onerror = () => reject(r.error);
      r.readAsDataURL(f);
    });

  const onPickFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files || []);
    e.target.value = "";
    await addFiles(picked);
  };

  const addFiles = async (picked: File[]) => {
    if (!picked.length) return;
    const checked = await Promise.all(picked.map((f) => sendableFile(f)));
    setFileProblem(checked.flatMap((c) => ("problem" in c ? [c.problem] : [])).join(" "));
    const next: OutAttachment[] = [];
    for (const c of checked) {
      if (!("file" in c)) continue;
      const { file } = c;
      next.push(sendAhead(file.size, [...files, ...next])
        ? { file, name: file.name, mime: file.type || undefined }
        : await readFile(file));
    }
    setFiles((cur) => [...cur, ...next]);
  };

  // Clipboard images/files land as attachment chips; a text-only paste
  // stays on the default textarea path (klanker#163 U08).
  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const picked = Array.from(e.clipboardData?.files || []);
    if (picked.length) {
      e.preventDefault();
      void addFiles(picked);
      return;
    }
    const pastedText = e.clipboardData?.getData("text/plain") || "";
    if (!shouldBundlePastedText(pastedText)) return;
    e.preventDefault();
    const name = nextPastedFileName(files.map((f) => f.name || ""));
    const attachment = makeTextAttachment(pastedText, name);
    setFiles((cur) => [...cur, attachment]);
  };

  const onDrop = (e: React.DragEvent<HTMLFormElement>) => {
    const picked = Array.from(e.dataTransfer?.files || []);
    if (!picked.length) return;
    e.preventDefault();
    void addFiles(picked);
  };

  const coarsePointer = useCoarsePointer();

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      !shouldSubmitOnEnter({
        key: e.key,
        shiftKey: e.shiftKey,
        composing: e.nativeEvent.isComposing,
        coarsePointer,
      })
    ) {
      return;
    }
    e.preventDefault();
    handleSubmit();
  };

  const last = messages[messages.length - 1];

  // Regenerate (klanker#163 U08): resend the user message preceding the
  // latest assistant answer. Hover control on that bubble only.
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "klanker" && (messages[i].content || messages[i].interrupted)) {
      lastAssistantIdx = i;
      break;
    }
  }
  // /retry rewinds the trace server-side and re-completes — no duplicate
  // user bubble, the answer streams into the existing bubble
  // (klanker#169 U15; the old path resent the user text as a new turn).
  const regenerate = () => {
    onSendMessage("/retry", undefined, { command: true, reuseAssistant: true });
  };
  const streamingBubble = isLoading && last?.role === "klanker";
  const displaySpeaker = speakerName || instance.name;
  const timelineTargetId = streamingBubble && last ? last.id : lastAssistantIdx >= 0 ? messages[lastAssistantIdx].id : "";
  const hiddenCount = Math.max(0, messages.length - renderLimit);
  const visibleMessages = useMemo(
    () => messages.slice(hiddenCount),
    [messages, hiddenCount]
  );
  const timelineTargetInWindow = !!timelineTargetId && visibleMessages.some((m) => m.id === timelineTargetId);
  const expandEarlier = () => {
    const el = listRef.current;
    if (el) expandAnchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
    setRenderLimit((cur) => Math.min(messages.length, cur + windowSize));
  };
  const messageOrdinals = new Map<string, number>();
  let ordinal = 0;
  for (const m of messages) {
    if ((m.content || m.interrupted) && (m.role === "user" || m.role === "klanker")) messageOrdinals.set(m.id, ++ordinal);
  }
  const forkFrom = (m: ChatMessage) => {
    const messageIndex = messageOrdinals.get(m.id) || 0;
    if (!activeSession || !messageIndex) return undefined;
    return () => window.dispatchEvent(new CustomEvent("klanker:fork-session", {
      detail: { workspace: wsId, persona: personaId, session: activeSession, message_index: messageIndex },
    }));
  };
  // The live steps exist only while this view watched the turn. The stored
  // turn takes over as soon as it knows at least as much, so a chat shows the
  // same tool calls live and when it is opened again.
  const storedTurn = isLoading || !timelineTargetId
    ? undefined
    : turnTimelines.get(messages.find((m) => m.id === timelineTargetId)?.timestamp || "");
  const toolCount = (steps: TimelineStep[]) => steps.filter((s) => s.kind !== "llm").length;
  const timelineNode = storedTurn && toolCount(storedTurn.steps) >= toolCount(timelineSteps)
    ? <ToolTimeline steps={storedTurn.steps} usage={storedTurn.usage} scopeLabel="latest turn" />
    : <ToolTimeline steps={timelineSteps} usage={usage} defaultOpen={isLoading} scopeLabel={timelineScope} />;

  const composerNode = (
    <PowerComposer
      instance={instance}
      input={input}
      onInput={composerInput}
      onSubmit={handleSubmit}
      onKeyDown={handleKeyDown}
      onPaste={onPaste}
      onPickFiles={onPickFiles}
      onDrop={onDrop}
      onSteer={steer}
      onStop={onStop}
      onOpenLiveVoice={onOpenLiveVoice}
      steerNote={steerNote}
      files={files}
      setFiles={setFiles}
      fileProblem={fileProblem}
      textareaRef={textareaRef}
      fileRef={fileRef}
      isLoading={isLoading}
      canStop={isLoading || remoteActive}
      sendHold={sendHold}
      displaySpeaker={displaySpeaker}
      placeholder={composerPlaceholder}
      session={activeSession}
      workspace={wsId}
      persona={personaId}
      usage={usage}
      providers={providers}
      favorites={favorites}
      pick={pick}
      providersStale={providersStale}
      providersDisabled={providersDisabled}
      onPick={onPick}
      onStar={onStar}
      onRefreshProviders={onRefreshProviders}
      onOpenProviderSettings={onOpenProviderSettings}
      onOpenVoiceSettings={onOpenVoiceSettings}
      pickProvider={pick?.provider}
      executionOptions={executionOptions}
      onExecutionOptionsChange={onExecutionOptionsChange}
      helperPick={helperPick}
      onPickHelpers={onPickHelpers}
      sttConfigured={sttConfigured}
      sttReason={sttReason}
      sttProvider={sttProvider}
      sttStreaming={sttStreaming}
      hostSelector={hostSelector}
    />
  );

  return (
    <div className="relative flex-1 flex flex-col bg-main overflow-hidden font-mono text-xs">
      {topBanner ? (
        <div className="border-b border-subtle bg-surface px-4 py-1.5 flex items-center justify-between text-[11px]" data-testid="top-banner">
          <span className="min-w-0 truncate text-ink-secondary">{topBanner.title}</span>
          <button
            type="button"
            onClick={topBanner.onAction}
            className="ml-3 shrink-0 rounded-md border border-subtle px-2 py-0.5 text-[10px] text-ink-secondary transition-colors hover:border-strong hover:text-ink-primary"
          >
            {topBanner.action}
          </button>
        </div>
      ) : null}
      {team ? (
        <TeamBit kind="count" line={team.members.map((id) => team.speakers.find((row) => row.id === id)?.name || id).join(", ")} />
      ) : null}
      {pending && approvalQueue && approvalQueue.total > 1 && (
        <div className="border-b border-subtle bg-surface px-3 py-1 text-center text-[10px] uppercase tracking-wider text-ink-muted">
          {tr("approval")} {approvalQueue.index} {tr("of")} {approvalQueue.total}
        </div>
      )}
      {pending && (
        <React.Suspense fallback={null}>
          <LazyApprovalReview
            pending={pending}
            deciding={deciding}
            decideError={decideError}
            remoteApprovalLabel={remoteApprovalLabel}
            onDecide={onDecide}
            instance={instance}
            workspace={wsId}
          />
        </React.Suspense>
      )}

      {orchestratorSurface ? (
        <React.Fragment>
          {orchestratorSurface}
          <div className="mx-auto flex w-full max-w-4xl shrink-0 flex-col gap-2 px-4 pt-2 empty:hidden">
            {orchestratorNotes}
            {(isLoading || (remoteActive && last?.role === "user"))
              ? <TurnStatusInline status={streamStatus} mark={thinkingMark} />
              : null}
          </div>
          {composerNode}
        </React.Fragment>
      ) : (
        <React.Fragment>
      {/* Message List */}
      <div
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          // Rows that arrive below also grow the distance; only scrolling up lets go.
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) stickRef.current = true;
          else if (el.scrollTop < lastTopRef.current) stickRef.current = false;
          lastTopRef.current = el.scrollTop;
          setShowJump(!stickRef.current && !emptyRef.current);
          if (el.scrollTop < 48 && hiddenCount > 0) expandEarlier();
        }}
        className="flex-1 overflow-y-auto overscroll-y-contain p-4 space-y-6 select-text"
      >
        <div className={messages.length === 0 ? "mx-auto flex min-h-full w-full max-w-3xl flex-col space-y-6" : "mx-auto w-full max-w-3xl space-y-6"}>
        {hiddenCount > 0 ? (
          <button
            type="button"
            onClick={expandEarlier}
            data-testid="show-earlier-messages"
            className="mx-auto block rounded-full border border-subtle bg-surface px-3 py-1.5 text-[10px] text-ink-secondary hover:bg-hover hover:text-ink-primary"
          >
            {tr("Show earlier messages ({count} hidden)", { count: hiddenCount })}
          </button>
        ) : null}
        {steerEvents.length ? (
          <div className="flex flex-col gap-1" data-testid="steer-events">
            {steerEvents.map((s) => (
              <div key={s.id} className="flex items-start gap-2 rounded-md border border-subtle bg-surface px-2.5 py-1.5 text-[11px] text-ink-secondary">
                <span className="shrink-0 pt-px text-[9px] uppercase tracking-wider text-ink-muted">{tr("steer")}</span>
                <span className="min-w-0 whitespace-pre-wrap break-words">{s.text}</span>
              </div>
            ))}
          </div>
        ) : null}
        {messages.length > 0 ? temporaryNote : null}
        {messages.length === 0 && jobChat ? (
          <p className="my-auto text-center text-[11px] text-ink-muted">{tr("The agent is starting. The conversation appears here.")}</p>
        ) : messages.length === 0 && emptyState ? (
          <div className="my-auto w-full space-y-4">{emptyState}{temporaryNote}</div>
        ) : messages.length === 0 ? (
          <div className="my-auto flex flex-col items-center justify-center text-center p-6 text-ink-dim">
            <div className="w-12 h-12 border border-subtle rounded-full flex items-center justify-center mb-3">
              <Bot className="w-6 h-6 text-ink-muted" />
            </div>
            <div className="text-ink-primary font-medium mb-1">{tr("Klanker is standby.")}</div>
            <p className="max-w-md text-[11px] text-ink-muted">
              {tr("Send a message. The reply streams back here.")}
            </p>
          </div>
        ) : (
          visibleMessages.map((m, i) => {
            const originalIndex = hiddenCount + i;
            const turn = m.role === "klanker" ? turnTimelines.get(m.timestamp) : undefined;
            return (
            <React.Fragment key={m.id}>
              {m.id === timelineTargetId ? timelineNode : turn ? (
                <ToolTimeline steps={turn.steps} usage={turn.usage} defaultOpen={false} scopeLabel="turn" />
              ) : null}
              {m.role === "klanker" && streamingBubble && m.id === last?.id && m.checkpoint ? (
                <React.Suspense fallback={null}>
                  <LazyCheckpointCard checkpoint={m.checkpoint} compactionCount={m.compaction_count} onAction={steerCheckpoint} />
                </React.Suspense>
              ) : null}
              {m.teamLine ? (
                <TeamBit kind="line" line={m.teamLine} />
              ) : m.routeCard || m.jobResults || m.resultCard ? (
                <React.Suspense fallback={null}>
                  <LazyChatCard message={m} workspace={wsId} onOpen={onOpenRoutedSession} />
                </React.Suspense>
              ) : (
              teamBox(m.id, <MessageBubble
                instance={instance}
                message={m}
                name={displaySpeaker}
                thinking={streamingBubble && m.id === last?.id && !m.content}
                streaming={streamingBubble && m.id === last?.id}
                streamStatus={streamingBubble && m.id === last?.id ? streamStatus : undefined}
                liveThought={streamingBubble && m.id === last?.id ? liveThought : ""}
                thinkingMark={streamingBubble && m.id === last?.id ? thinkingMark : undefined}
                imageFor={(name) => imageCacheRef.current.get(name) || null}
                onRegenerate={originalIndex === lastAssistantIdx && !isLoading ? regenerate : undefined}
                question={m.id === last?.id && m.role === "klanker" && !isLoading ? openQuestion : undefined}
                continueChat={m.id === last?.id && !isLoading && activeSession ? { workspace: wsId, session: activeSession } : undefined}
                onFork={forkFrom(m)}
                chatUsageRef={chatUsageRef}
                metricsFallback={turn ? {
                  elapsed_ms: turn.elapsedMs,
                  tokens_in: turn.usage.tokensIn || undefined,
                  tokens_out: turn.usage.tokensOut || undefined,
                  cost_usd: turn.usage.costUsd || undefined,
                  model: turn.usage.model || undefined,
                } : undefined}
                team={team}
                workspace={wsId}
              />)
              )}
            </React.Fragment>
            );
          })
        )}

        {messages.length > 0 ? (
          <React.Suspense fallback={null}>
            <LazyHelpersInChat instance={instance} workspace={wsId} session={activeSession} messages={messages} approvals={approvalRows} />
          </React.Suspense>
        ) : null}
        {delegationRows.length > 0 && !jobChat && (
          <React.Suspense fallback={null}>
            <LazyDelegationChips
              rows={delegationRows}
              onOpen={onOpenDelegation}
              onCancel={onCancelDelegation}
              onApprove={onApproveDelegation}
              onReply={onReplyDelegation}
              instance={instance}
              workspace={wsId}
              session={activeSession}
              messages={messages}
            />
          </React.Suspense>
        )}
        {(!timelineTargetId || !timelineTargetInWindow) && messages.length > 0 ? timelineNode : null}
        {(isLoading || (remoteActive && last?.role === "user")) && !streamingBubble && (
          <div className="flex flex-col items-start">
            <div className="flex items-center space-x-1.5 mb-1 text-[10px] text-ink-dim px-1">
              {thinkingMark ?? <Bot className="w-3 h-3 text-ink-primary" />}
              <span className="text-ink-primary font-semibold">{displaySpeaker}</span>
              <span>•</span>
              <span className="animate-pulse text-ink-primary">{tr("thinking...")}</span>
            </div>
            <div className="w-full px-1 text-ink-muted">
              <TurnStatusInline status={streamStatus} mark={thinkingMark} />
            </div>
          </div>
        )}

        </div>
      </div>

      {showJump ? (
        <button type="button" onClick={() => { stickRef.current = true; scrollToBottom(); setShowJump(false); }} className="absolute bottom-24 right-5 z-30 rounded-full border border-subtle bg-elevated px-3 py-1.5 text-[10px] text-ink-secondary shadow-lg hover:bg-hover hover:text-ink-primary">
          {tr("jump to latest")}
        </button>
      ) : null}
      {composerNode}
        </React.Fragment>
      )}
    </div>
  );
};

export const ChatConsole = React.memo(ChatConsoleBase);

export function TurnStatusInline({ status, mark }: { status?: string | null; mark?: React.ReactNode }) {
  useI18n();
  return (
    <div className="flex min-w-0 items-center gap-2 text-[11px] text-ink-secondary" data-testid="turn-start-status">
      {mark ?? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ink-muted animate-pulse" />}
      <span className="shrink-0 text-ink-muted">{status || tr("Thinking…")}</span>
    </div>
  );
}

/** Per-turn metrics shape the context menu falls back to when the message
 *  row itself lost its client-side usage fields (server sync/reload). */
export type MessageMetricsFallback = {
  elapsed_ms?: number;
  tokens_in?: number;
  tokens_out?: number;
  cost_usd?: number;
  model?: string;
};

export type MessageTelemetry = {
  elapsed_ms?: number;
  tokens_in?: number;
  tokens_out?: number;
  cost_usd?: number;
  model?: string;
};

/** Stable per-turn telemetry for the details popover: the message's own
 *  fields win, the session-trace fallback fills anything the row lacks.
 *  Null when the turn carries no telemetry at all (klanker#386). */
export function messageTelemetry(m: ChatMessage, fallback?: MessageMetricsFallback): MessageTelemetry | null {
  const out: MessageTelemetry = {
    elapsed_ms: m.elapsed_ms ?? fallback?.elapsed_ms,
    tokens_in: m.tokens_in ?? fallback?.tokens_in,
    tokens_out: m.tokens_out ?? fallback?.tokens_out,
    cost_usd: m.cost_usd ?? fallback?.cost_usd,
    model: m.model ?? fallback?.model,
  };
  if (out.elapsed_ms === undefined && out.tokens_in === undefined
    && out.tokens_out === undefined && out.cost_usd === undefined && !out.model) return null;
  return out;
}

/** What the whole chat used so far. Null when no answer reported anything:
 *  some subscriptions never do, and a zero would be a wrong claim. */
export function chatUsage(messages: ChatMessage[], turns: Map<string, { usage: UsageStats }>): UsageStats | null {
  const sum: UsageStats = { tokensIn: 0, tokensOut: 0, costUsd: 0 };
  for (const m of messages) {
    if (m.role !== "klanker") continue;
    const turn = turns.get(m.timestamp)?.usage;
    sum.tokensIn += m.tokens_in ?? turn?.tokensIn ?? 0;
    sum.tokensOut += m.tokens_out ?? turn?.tokensOut ?? 0;
    sum.costUsd += m.cost_usd ?? turn?.costUsd ?? 0;
  }
  return sum.tokensIn || sum.tokensOut || sum.costUsd ? sum : null;
}

export function formatTelemetryDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

export function formatTelemetryCost(cost: number): string {
  return `$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)}`;
}

/** Compact per-turn metrics for the right-click menu: latency, tokens,
 *  cost joined with dots — null when the turn carries none. The message's
 *  own fields win; `fallback` (aggregated from session trace events for
 *  the turn this message closes) fills anything the row itself lacks. */
export function formatMessageMetrics(m: ChatMessage, fallback?: MessageMetricsFallback): string | null {
  const parts: string[] = [];
  const elapsed = m.elapsed_ms ?? fallback?.elapsed_ms;
  const tokensIn = m.tokens_in ?? fallback?.tokens_in;
  const tokensOut = m.tokens_out ?? fallback?.tokens_out;
  const cost = m.cost_usd ?? fallback?.cost_usd;
  if (elapsed) parts.push(`${Math.round(elapsed)}ms`);
  const totalTok = (tokensIn || 0) + (tokensOut || 0);
  if (totalTok > 0) parts.push(totalTok >= 1000 ? `${(totalTok / 1000).toFixed(1)}k tok` : `${totalTok} tok`);
  if (cost && cost > 0) parts.push(`$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)}`);
  return parts.length ? parts.join(" · ") : null;
}

/** Why an answer broke off. On the last one a button goes on; after a usage
 *  limit the server does it by itself when the limit is over. */
function InterruptedNote({ instance, message, chat }: { instance: KlankerInstance; message: ChatMessage; chat?: { workspace?: string; session: string } }) {
  const [resumeAt, setResumeAt] = useState(0);
  const limit = message.interrupted === "limit";
  const session = chat?.session || "";
  const workspace = chat?.workspace;
  useEffect(() => {
    if (!limit || !session) return;
    let gone = false;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The answer ends in the browser a moment before the server notes the wait.
    const ask = () => void api.continueAt(instance, { workspace, session }).then((at) => {
      if (gone) return;
      setResumeAt(at);
      if (!at && ++tries < 3) timer = setTimeout(ask, 1500);
    }).catch(() => {});
    ask();
    return () => { gone = true; clearTimeout(timer); };
  }, [instance, limit, session, workspace]);
  const button = "flex min-h-8 items-center rounded-md border border-strong px-3 text-ink-primary hover:bg-hover [@media(hover:none)]:min-h-11";
  return (
    <div className={`${message.content ? "mt-2 " : ""}text-[11px] text-ink-muted`} data-testid="turn-interrupted">
      {tr(message.interrupted === "stopped" ? "Stopped."
        : message.interrupted === "restart" ? "Interrupted by a restart."
          : limit ? "The usage limit is reached." : "The answer broke off.")}
      {resumeAt && chat ? (
        <span data-testid="continues-at"> {tr("Continues by itself at {time}.", { time: new Date(resumeAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) })}</span>
      ) : null}
      {message.reason ? <div className="break-words">{message.reason}</div> : null}
      {chat ? (
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" data-testid="continue-turn" className={`${button} bg-elevated`}
            onClick={() => window.dispatchEvent(new CustomEvent<string>("klanker:openui-action", { detail: tr("Continue") }))}>
            {limit ? tr("Continue now") : tr("Continue")}
          </button>
          {resumeAt ? (
            <button type="button" data-testid="continue-not" className={button}
              onClick={() => void api.continueAt(instance, { workspace, session }, true).then(setResumeAt).catch(() => {})}>
              {tr("Not by itself")}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

interface MessageBubbleProps {
  instance: KlankerInstance;
  message: ChatMessage;
  name: string;
  thinking: boolean;
  /** This bubble is the live-streaming one — think timer keeps ticking. */
  streaming?: boolean;
  /** Live turn status ("searching…", tool names) — rendered inside the
   *  streaming bubble itself: as the indicator while content is empty,
   *  as a subtle activity line under streaming markdown (klanker#169
   *  U15 — the empty-bubble gate used to hide this entirely). */
  streamStatus?: string | null;
  liveThought?: string;
  thinkingMark?: React.ReactNode;
  imageFor?: (name: string) => string | null;
  /** Latest assistant answer only: hover control resends the preceding
   *  user message (klanker#163 U08). */
  onRegenerate?: () => void;
  /** Last message only: the chat a broken-off answer can go on in. */
  continueChat?: { workspace?: string; session: string };
  question?: OpenQuestion;
  onFork?: () => void;
  /** Turn usage aggregated from session trace events — fills the metrics
   *  line when the message row lost its client-side usage fields. */
  metricsFallback?: MessageMetricsFallback;
  chatUsageRef?: React.RefObject<() => UsageStats | null>;
  team?: TeamChatInfo;
  workspace?: string;
}

/** Allocation-free render oracle for the bounded-window tests. A total-only
 *  counter avoids retaining message ids while proving whether memoized old
 *  bubbles actually re-entered React's render pass. */
export const chatBubbleRenderStats = { renders: 0 };

function sameMetrics(a?: MessageMetricsFallback, b?: MessageMetricsFallback): boolean {
  if (!a || !b) return a === b;
  return a.elapsed_ms === b.elapsed_ms
    && a.tokens_in === b.tokens_in
    && a.tokens_out === b.tokens_out
    && a.cost_usd === b.cost_usd;
}

function messageBubblePropsEqual(prev: MessageBubbleProps, next: MessageBubbleProps): boolean {
  return prev.instance === next.instance
    && prev.message === next.message
    && prev.name === next.name
    && prev.thinking === next.thinking
    && prev.streaming === next.streaming
    && prev.streamStatus === next.streamStatus
    && prev.liveThought === next.liveThought
    && prev.thinkingMark === next.thinkingMark
    && !!prev.onRegenerate === !!next.onRegenerate
    && prev.question?.text === next.question?.text
    && prev.question?.options.join("\n") === next.question?.options.join("\n")
    && prev.continueChat?.session === next.continueChat?.session
    && prev.continueChat?.workspace === next.continueChat?.workspace
    && !!prev.onFork === !!next.onFork
    && prev.team === next.team
    && prev.workspace === next.workspace
    && sameMetrics(prev.metricsFallback, next.metricsFallback);
}

/** Below the last answer the window would open under the edge of the chat. */
function showWhole(node: HTMLElement | null): void {
  node?.scrollIntoView?.({ block: "nearest" });
}

export const MessageBubble = React.memo(function MessageBubble({
  instance,
  message,
  name,
  thinking,
  streaming = false,
  streamStatus = null,
  liveThought = "",
  thinkingMark,
  imageFor,
  onRegenerate,
  continueChat,
  question,
  onFork,
  metricsFallback,
  chatUsageRef,
  team,
  workspace = "",
}: MessageBubbleProps) {
  useI18n();
  chatBubbleRenderStats.renders += 1;
  const mine = message.role === "user";
  const teamSpeakerId = !mine && team ? message.persona || team.lead : "";
  const teamSpeaker = teamSpeakerId ? team?.speakers.find((row) => row.id === teamSpeakerId) : undefined;
  const speakerLabel = mine
    ? (message.actor?.displayName || message.actor?.username || tr("USER"))
    : teamSpeaker?.name || (teamSpeakerId || name);
  const [speaking, setSpeaking] = useState(false);
  const [telemetryOpen, setTelemetryOpen] = useState(false);
  const [alwaysTelemetry, setAlwaysTelemetry] = useState(readAlwaysShowTelemetry);
  useEffect(() => {
    const sync = () => setAlwaysTelemetry(readAlwaysShowTelemetry());
    window.addEventListener(TELEMETRY_PREF_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(TELEMETRY_PREF_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  const telemetry = !mine ? messageTelemetry(message, metricsFallback) : null;
  const { openMenu } = useContextMenu();
  // <think> extraction: reasoning sits in a collapsible accordion above
  // the answer body; while streaming an unclosed trailing tag counts too.
  const thinkSplit = !mine && message.content ? splitThinking(message.content) : null;
  const spokenText = mine ? message.content : thinkSplit ? thinkSplit.body : message.content;
  const speak = async () => {
    if (!spokenText.trim() || speaking) return;
    setSpeaking(true);
    try {
      await speakText(instance, spokenText);
    } finally {
      setSpeaking(false);
    }
  };
  const copyMarkdown = () => {
    void copyText(message.content || "");
  };
  const openMessageMenu = (e: React.MouseEvent) => {
    const items: ContextMenuItem[] = [
      { id: "copy-markdown", label: tr("Copy Markdown"), icon: <Copy className="h-3.5 w-3.5" />, disabled: !message.content, onSelect: copyMarkdown },
      { id: "fork-from-here", label: tr("Fork from here"), icon: <GitFork className="h-3.5 w-3.5" />, disabled: !onFork, onSelect: () => onFork?.() },
      { id: "regenerate", label: tr("Regenerate"), icon: <RotateCcw className="h-3.5 w-3.5" />, disabled: !onRegenerate, onSelect: () => onRegenerate?.() },
      { id: "read-aloud", label: tr("Read aloud"), icon: <Volume2 className="h-3.5 w-3.5" />, disabled: !spokenText.trim(), onSelect: () => void speak() },
    ];
    const metricsLabel = !mine ? formatMessageMetrics(message, metricsFallback) : null;
    if (telemetry) {
      items.push({ id: "sep-metrics", separator: true });
      items.push({
        id: "message-details",
        label: `${tr("Message details")}${metricsLabel ? ` — ${metricsLabel}` : ""}`,
        icon: <Info className="h-3.5 w-3.5" />,
        onSelect: () => setTelemetryOpen(true),
      });
    }
    openMenu(e, items);
  };
  return (
    <div data-testid="chat-message" data-message-id={message.id} onContextMenu={openMessageMenu} className={`group flex w-full ${mine ? "justify-end" : "justify-start"}`}>
      <div className={`flex min-w-0 flex-col ${mine ? "max-w-[78%] items-end" : "w-full max-w-full items-start"}`}>
        <div className={`mb-1 flex select-none items-center space-x-1.5 px-1 ${mine ? "text-[10px] text-ink-dim" : "text-[11px] text-ink-secondary"}`}>
          {mine ? (
            <>
              <span>{speakerLabel}</span>
              <User className="h-3 w-3" />
            </>
          ) : (
            <>
              {team ? (
                <TeamBit kind="face" workspace={workspace} speakerId={teamSpeakerId || "unknown"} speaker={teamSpeaker} />
              ) : (
                <Bot className="h-3 w-3 text-ink-primary" />
              )}
              <span className="font-semibold text-ink-primary">{speakerLabel}</span>
            </>
          )}
          <span>•</span>
          <span>{new Date(message.timestamp).toLocaleTimeString()}</span>
          {(message.content || onRegenerate || onFork || telemetry) ? (
            <div data-testid="message-actions" className={`relative ml-1 inline-flex shrink-0 items-center gap-0.5 rounded-md border border-subtle bg-surface px-0.5 opacity-100 transition-opacity ${telemetryOpen ? "" : "md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100"}`}>
              {message.content ? (
                <CopyButton
                  text={message.content}
                  label={tr("Copy message")}
                  borderless
                  className="!h-6 !w-6 text-ink-dim [@media(hover:none)]:!h-8 [@media(hover:none)]:!w-8"
                />
              ) : null}
              {onRegenerate ? (
                <button
                  type="button"
                  onClick={onRegenerate}
                  title={tr("Regenerate — resend the previous user message")}
                  aria-label={tr("Regenerate response")}
                  className="inline-flex h-6 w-6 items-center justify-center rounded text-ink-dim hover:bg-hover hover:text-ink-primary [@media(hover:none)]:h-8 [@media(hover:none)]:w-8"
                >
                  <RotateCcw className="w-3 h-3" />
                </button>
              ) : null}
              {onFork ? (
                <button
                  type="button"
                  onClick={onFork}
                  title={tr("Fork from here")}
                  aria-label={tr("Fork from here")}
                  className="inline-flex h-6 w-6 items-center justify-center rounded text-ink-dim hover:bg-hover hover:text-ink-primary [@media(hover:none)]:h-8 [@media(hover:none)]:w-8"
                >
                  <GitFork className="w-3 h-3" />
                </button>
              ) : null}
              {spokenText.trim() ? (
                <button
                  type="button"
                  onClick={() => void speak()}
                  disabled={speaking}
                  title={tr("Speak message")}
                  aria-label={tr("Speak message")}
                  className="inline-flex h-6 w-6 items-center justify-center rounded text-ink-dim hover:bg-hover hover:text-ink-primary disabled:opacity-40 [@media(hover:none)]:h-8 [@media(hover:none)]:w-8"
                >
                  <Volume2 className={`w-3 h-3 ${speaking ? "animate-pulse" : ""}`} />
                </button>
              ) : null}
              {telemetry ? (
                <button
                  type="button"
                  onClick={() => setTelemetryOpen((v) => !v)}
                  title={tr("Message details")}
                  aria-label={tr("Message details")}
                  aria-expanded={telemetryOpen}
                  className="inline-flex h-6 w-6 items-center justify-center rounded text-ink-dim hover:bg-hover hover:text-ink-primary [@media(hover:none)]:h-8 [@media(hover:none)]:w-8"
                >
                  <Info className="w-3 h-3" />
                </button>
              ) : null}
              {telemetry && telemetryOpen ? (
                <div
                  data-testid="message-telemetry-popover"
                  ref={showWhole}
                  className="absolute left-0 top-full z-40 mt-1 w-52 rounded-md border border-strong bg-elevated p-2.5 text-left shadow-lg"
                >
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-[9px] uppercase tracking-wider text-ink-muted">{tr("Message details")}</span>
                    <button
                      type="button"
                      onClick={() => setTelemetryOpen(false)}
                      aria-label={tr("Close message details")}
                      className="inline-flex h-4 w-4 items-center justify-center rounded text-ink-dim hover:bg-hover hover:text-ink-primary"
                    >
                      ×
                    </button>
                  </div>
                  <dl className="space-y-1 text-[10px]">
                    {telemetry.model ? (
                      <div className="flex items-baseline justify-between gap-2">
                        <dt className="text-ink-muted">{tr("Model")}</dt>
                        <dd className="truncate text-ink-primary" title={telemetry.model}>{telemetry.model}</dd>
                      </div>
                    ) : null}
                    {telemetry.elapsed_ms !== undefined ? (
                      <div className="flex items-baseline justify-between gap-2">
                        <dt className="text-ink-muted">{tr("Duration")}</dt>
                        <dd className="text-ink-primary">{formatTelemetryDuration(telemetry.elapsed_ms)}</dd>
                      </div>
                    ) : null}
                    {(telemetry.tokens_in !== undefined || telemetry.tokens_out !== undefined) ? (
                      <div className="flex items-baseline justify-between gap-2">
                        <dt className="text-ink-muted">{tr("Tokens")}</dt>
                        <dd className="text-ink-primary">{tr("{tokensIn} in / {tokensOut} out", { tokensIn: telemetry.tokens_in ?? 0, tokensOut: telemetry.tokens_out ?? 0 })}</dd>
                      </div>
                    ) : null}
                    {telemetry.cost_usd !== undefined && telemetry.cost_usd > 0 ? (
                      <div className="flex items-baseline justify-between gap-2">
                        <dt className="text-ink-muted">{tr("Cost")}</dt>
                        <dd className="text-ink-primary">{formatTelemetryCost(telemetry.cost_usd)}</dd>
                      </div>
                    ) : null}
                    {(() => {
                      const total = chatUsageRef?.current?.();
                      return total ? (
                        <div className="flex items-baseline justify-between gap-2" data-testid="chat-usage">
                          <dt className="text-ink-muted">{tr("Whole chat")}</dt>
                          <dd className="text-ink-primary">
                            {tr("{tokensIn} in / {tokensOut} out", { tokensIn: total.tokensIn, tokensOut: total.tokensOut })}
                            {total.costUsd > 0 ? ` · ${formatTelemetryCost(total.costUsd)}` : ""}
                          </dd>
                        </div>
                      ) : null;
                    })()}
                  </dl>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
        <div
          className={`min-w-0 leading-relaxed select-text ${
            mine
              ? "max-w-full rounded-2xl border border-subtle bg-elevated px-3.5 py-2.5 text-ink-primary"
              : "w-full px-1 text-ink-primary"
          }`}
        >
          {message.attachments?.length ? (
            <div className="mb-2 flex flex-wrap gap-1.5">
              {message.attachments.map((name, i) => (
                <span
                  key={`${name}-${i}`}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-hover border border-subtle rounded-md text-[10px] text-ink-secondary"
                >
                  {imageFor?.(name) ? <img src={imageFor(name) || ""} alt={name} className="h-8 w-8 rounded border border-subtle object-cover" /> : <Paperclip className="w-3 h-3 shrink-0" />}
                  <span className="max-w-[180px] truncate">{name}</span>
                </span>
              ))}
            </div>
          ) : null}
          {thinkSplit?.thinking || message.thinking || liveThought ? (
            <React.Suspense fallback={null}>
              <LazyThinkingAccordion thinking={[thinkSplit?.thinking, message.thinking, liveThought].filter(Boolean).join(String.fromCharCode(10))} streaming={streaming && (thinkSplit?.thinkingOpen || !!liveThought)} />
            </React.Suspense>
          ) : null}
          {message.error ? (
            <div className="rounded-md border border-danger/50 bg-main px-2.5 py-2 text-[12px] leading-relaxed text-danger" data-testid="turn-error-message">
              {message.content}
              {message.ownerOffline ? (
                <button
                  type="button"
                  data-testid="take-over-here"
                  onClick={() => window.dispatchEvent(new CustomEvent("klanker:take-over", { detail: { message: message.id } }))}
                  className="mt-2 flex min-h-8 items-center rounded-md border border-strong bg-elevated px-3 text-ink-primary hover:bg-hover [@media(hover:none)]:min-h-11"
                >
                  {tr("Continue here")}
                </button>
              ) : null}
            </div>
          ) : message.interrupted && !message.content ? null : streaming && !message.content ? (
            <TurnStatusInline status={streamStatus} mark={thinkingMark} />
          ) : message.role === "klanker" && message.content ? (
            thinkSplit?.thinking && !thinkSplit.body && thinkSplit.thinkingOpen ? null : (
              <MarkdownMessage text={serverText(thinkSplit ? thinkSplit.body : message.content)} isStreaming={streaming} />
            )
          ) : (
            <div className="whitespace-pre-wrap break-words font-sans text-[14px] leading-[1.65]">
              {serverText(message.content) || (thinking ? streamStatus || tr("Thinking…") : "")}
            </div>
          )}
          {message.streamError ? (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-danger/50 bg-main px-2.5 py-1.5 text-[11px] leading-snug text-danger" data-testid="turn-stream-error">
              <span className="min-w-0 flex-1 break-words">{message.streamError}</span>
              {onRegenerate ? (
                <button
                  type="button"
                  data-testid="turn-stream-retry"
                  onClick={onRegenerate}
                  className="shrink-0 rounded-md border border-danger/50 px-2 py-0.5 text-[10px] text-danger transition-colors hover:bg-hover"
                >
                  {tr("Retry")}
                </button>
              ) : null}
            </div>
          ) : null}
          {question?.options.length ? (
            <div className="mt-2 flex flex-wrap gap-2" data-testid="question-options">
              {question.options.map((option) => (
                <button key={option} type="button" className="flex min-h-8 items-center rounded-md border border-strong bg-elevated px-3 text-[11px] text-ink-primary hover:bg-hover [@media(hover:none)]:min-h-11"
                  onClick={() => window.dispatchEvent(new CustomEvent<string>("klanker:openui-action", { detail: option }))}>
                  {optionLabel(option, question.text)}
                </button>
              ))}
            </div>
          ) : null}
          {message.interrupted ? (
            <InterruptedNote instance={instance} message={message} chat={continueChat} />
          ) : null}
          {message.artifacts?.length ? (
            <React.Suspense fallback={null}>
              <LazyArtifactStrip instance={instance} artifacts={message.artifacts} />
            </React.Suspense>
          ) : null}
          {streaming && message.content && streamStatus ? (
            <div className="mt-2 flex items-center gap-1.5 text-[10px] text-ink-dim animate-pulse">
              <span className="w-1.5 h-1.5 bg-accent rounded-full animate-ping shrink-0" />
              <span className="truncate">{streamStatus}</span>
            </div>
          ) : null}
        </div>
        {!mine && telemetry && alwaysTelemetry ? (
          <div data-testid="message-telemetry-inline" className="mt-1 flex select-none items-center gap-2 px-1 text-[10px] text-ink-muted">
            {telemetry.model ? <span className="truncate" title={telemetry.model}>{telemetry.model}</span> : null}
            {telemetry.elapsed_ms !== undefined ? <span>{formatTelemetryDuration(telemetry.elapsed_ms)}</span> : null}
            {(telemetry.tokens_in !== undefined || telemetry.tokens_out !== undefined) ? (
              <span>{tr("{tokensIn} in / {tokensOut} out", { tokensIn: telemetry.tokens_in ?? 0, tokensOut: telemetry.tokens_out ?? 0 })}</span>
            ) : null}
            {telemetry.cost_usd !== undefined && telemetry.cost_usd > 0 ? <span>{formatTelemetryCost(telemetry.cost_usd)}</span> : null}
          </div>
        ) : null}
        {message.reactions?.length ? (
          <div className="mt-1 flex flex-wrap gap-1 px-1" data-testid="message-reactions">
            {message.reactions.map((reaction, index) => (
              <span
                key={`${reaction.emoji}-${index}`}
                title={reaction.actors?.length ? reaction.actors.join(", ") : tr("aggregate reaction count")}
                className="inline-flex select-none items-center gap-1 rounded-full border border-subtle bg-surface px-1.5 py-px text-[10px] text-ink-secondary"
              >
                <span>{reaction.emoji}</span>
                {((reaction.actors?.length ?? 0) > 1 || (typeof reaction.count === "number" && reaction.count > 1)) ? (
                  <span>{typeof reaction.count === "number" && reaction.count > 1 ? reaction.count : reaction.actors?.length}</span>
                ) : null}
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}, messageBubblePropsEqual);

function useCoarsePointer(): boolean {
  const [coarse, setCoarse] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(pointer: coarse)").matches
      : false
  );

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(pointer: coarse)");
    const onChange = () => setCoarse(query.matches);
    onChange();
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  return coarse;
}
