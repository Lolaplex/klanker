import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, AudioLines, Mic, Paperclip, Square, X } from "lucide-react";
const VoiceRecordingBar = lazy(() => import("./VoiceRecordingBar"));
const HostPicker = lazy(() => import("./HostPicker").then((m) => ({ default: m.HostPicker })));
import type { ExecutionOptions, KlankerInstance, ModelPick, ProviderRow, AgentCommand } from "../types/klanker";
import { api } from "../services/api";
import {
  TURN_MODES,
  acpPrefFromExecutionOptions,
  readAcpPref,
  readTurnMode,
  writeTurnMode,
  type TurnMode,
} from "../services/turnMode";
import { listWorkspaceFiles } from "../services/streamExtrasApi";
import type { VoiceSessionHandle } from "../services/voiceRecorder";
import { humanSize } from "../artifacts";
import type { OutAttachment } from "../pickedFile";
import type { UsageStats } from "./ToolTimeline";
import { shouldSubmitOnEnter } from "../chatUi";
import { t as translate, useI18n } from "../i18n";
import { permissionModes } from "../acpModes";
import { AgentModePicker } from "./AgentModePicker";
import { ProviderModelPicker } from "./ProviderModelPicker";
import type { ModelPickerHostSelector } from "./ProviderModelPicker";

export const SLASH_COMMANDS = [
  { cmd: "/retry", help: "regenerate the last answer" },
  { cmd: "/undo", help: "cover the last turn" },
  { cmd: "/compress", help: "compact older context" },
  { cmd: "/plan", help: "ask for a stepwise plan" },
  { cmd: "/fork", help: "fork this session" },
  { cmd: "/clear", help: "start a clean chat" },
];

type Mention = { kind: "file" | "memory" | "skill" | "persona"; label: string; insert: string };

/** Commands that fit what is typed: klanker's own, then those of the external
 *  agent that runs the chat. klanker's win when both use one name. */
export function slashMatches(input: string, agent: readonly AgentCommand[] = []): { cmd: string; help: string; hint?: string }[] {
  if (!input.startsWith("/") || input.includes(" ")) return [];
  const q = input.toLowerCase();
  const own = new Set(SLASH_COMMANDS.map((c) => c.cmd));
  const theirs = agent
    .map((c) => ({ cmd: `/${c.name}`, help: c.description, hint: c.hint }))
    .filter((c) => !own.has(c.cmd));
  return [...SLASH_COMMANDS, ...theirs].filter((c) => c.cmd.toLowerCase().startsWith(q));
}

export function mentionQuery(input: string): string | null {
  const m = /(?:^|\s)@([\w./:-]*)$/.exec(input);
  return m ? m[1] : null;
}

function imageSrc(a: OutAttachment): string | null {
  return a.mime?.startsWith("image/") && a.data ? `data:${a.mime};base64,${a.data}` : null;
}

export const RECORDER_MIME_CANDIDATES = [
  "audio/mp4",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/aac",
  "audio/webm;codecs=opus",
  "audio/webm",
] as const;

/** iOS-first MediaRecorder MIME negotiation. */
export function chooseRecorderMimeType(
  isTypeSupported?: (mimeType: string) => boolean,
  candidates: readonly string[] = RECORDER_MIME_CANDIDATES
): string {
  if (!isTypeSupported) return "";
  for (const mime of candidates) {
    try {
      if (isTypeSupported(mime)) return mime;
    } catch {
      // WebKit can throw on unknown codec strings.
    }
  }
  return "";
}

export function PowerComposer(props: {
  instance: KlankerInstance;
  input: string;
  onInput: (v: string) => void;
  onSubmit: (e?: React.FormEvent) => boolean | Promise<boolean> | void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  onPickFiles: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onDrop: (e: React.DragEvent<HTMLFormElement>) => void;
  onSteer: () => Promise<boolean | void>;
  onStop?: () => void;
  onOpenLiveVoice?: () => void;
  steerNote?: string;
  executionOptions?: ExecutionOptions;
  onExecutionOptionsChange?: (patch: Partial<ExecutionOptions>) => void;
  helperPick?: ModelPick;
  onPickHelpers?: (p: ModelPick) => void;
  files: OutAttachment[];
  /** Why a picked file was not attached. */
  fileProblem?: string;
  setFiles: React.Dispatch<React.SetStateAction<OutAttachment[]>>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  /** Centered start surface: tall input, no docked bar padding. */
  fileRef: React.RefObject<HTMLInputElement | null>;
  isLoading: boolean;
  /** Also true for a turn this window only watches (reload, other device). */
  canStop?: boolean;
  sendHold: boolean;
  displaySpeaker: string;
  /** Explicit composer placeholder; the speaker default stays unchanged. */
  placeholder?: string;
  session: string;
  workspace: string;
  persona: string;
  usage?: UsageStats;
  providers?: ProviderRow[];
  favorites?: ModelPick[];
  pick?: ModelPick;
  providersStale?: boolean;
  providersDisabled?: boolean;
  onPick?: (p: ModelPick) => void;
  onStar?: (p: ModelPick, star: boolean) => void;
  onRefreshProviders?: () => void;
  onOpenProviderSettings?: () => void;
  onOpenVoiceSettings?: () => void;
  pickProvider?: string;
  /** Honest relay STT capability; null/undefined means unknown on old relays. */
  sttConfigured?: boolean | null;
  sttReason?: string | null;
  sttProvider?: string | null;
  sttStreaming?: boolean | null;
  /** Execution host picker rendered into the composer strip. */
  /** Optional host selector forwarded to the model picker. */
  hostSelector?: ModelPickerHostSelector | null;
}) {
  const {
    instance, input: externalInput, onInput, onSubmit, onKeyDown, onPaste, onPickFiles, onDrop,
    files, fileProblem, setFiles, textareaRef, fileRef, isLoading, canStop = isLoading, sendHold, displaySpeaker,
    placeholder, session, workspace, persona, providers = [], pickProvider, onSteer, onStop, onOpenLiveVoice, steerNote,
    executionOptions, onExecutionOptionsChange, helperPick, onPickHelpers,
    favorites = [], pick, providersStale = false, providersDisabled = false,
    onPick, onStar, onRefreshProviders, onOpenProviderSettings, onOpenVoiceSettings,
    sttConfigured = null, sttReason = null, sttProvider = null, sttStreaming = null, hostSelector = null,
  } = props;
  const { t } = useI18n();
  const [dragOver, setDragOver] = useState(false);
  const dragDepthRef = useRef(0);
  const touchTapRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const recentSendAtRef = useRef(0);
  // Live draft stays local. The root only sees it on blur, unmount/chat
  // switch, submit, or an explicit programmatic insertion — never per key.
  const [draft, setDraft] = useState(externalInput);
  const draftRef = useRef(externalInput);
  const syncedInputRef = useRef(externalInput);
  const onInputRef = useRef(onInput);
  onInputRef.current = onInput;
  const setDraftValue = useCallback((value: string, syncParent = false) => {
    draftRef.current = value;
    setDraft(value);
    if (syncParent && value !== syncedInputRef.current) {
      syncedInputRef.current = value;
      onInputRef.current(value);
    }
  }, []);
  const flushDraft = useCallback(() => {
    const value = draftRef.current;
    if (value === syncedInputRef.current) return;
    syncedInputRef.current = value;
    onInputRef.current(value);
  }, []);
  useEffect(() => {
    if (externalInput === syncedInputRef.current) return;
    syncedInputRef.current = externalInput;
    draftRef.current = externalInput;
    setDraft(externalInput);
  }, [externalInput]);
  useEffect(() => () => flushDraft(), [flushDraft]);
  const input = draft;
  const [menuIndex, setMenuIndex] = useState(0);
  const [mentions, setMentions] = useState<Mention[]>([]);
  const [recElapsed, setRecElapsed] = useState(0);
  const recStartRef = useRef(0);
  const mentionReqRef = useRef(0);
  const resizeRafRef = useRef(0);
  const autosizeRef = useRef({ text: externalInput, height: 0 });
  const [voicePhase, setVoicePhase] = useState<"idle" | "requesting" | "recording" | "transcribing">("idle");
  const [voiceLevels, setVoiceLevels] = useState<number[]>(() => Array(12).fill(0.15));
  const [voiceNotice, setVoiceNotice] = useState<{ text: string; showSetup?: boolean; tone?: "info" | "error" } | null>(null);
  const voiceHandleRef = useRef<VoiceSessionHandle | null>(null);
  const voiceStartAbortRef = useRef<AbortController | null>(null);
  const voiceBaseDraftRef = useRef("");
  const voicePhaseRef = useRef(voicePhase);

  useEffect(() => {
    if (sttConfigured === true && voiceNotice?.showSetup) setVoiceNotice(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sttConfigured]);

  useEffect(() => () => {
    voiceStartAbortRef.current?.abort();
    voiceHandleRef.current?.cancel();
  }, []);

  useEffect(() => {
    if (voicePhase !== "recording") return;
    recStartRef.current = Date.now();
    setRecElapsed(0);
    const t = window.setInterval(() => setRecElapsed((Date.now() - recStartRef.current) / 1000), 250);
    return () => window.clearInterval(t);
  }, [voicePhase]);
  const agentCommands = providers.find((row) => row.name === (pick?.provider || pickProvider))?.commands;
  const slashes = useMemo(() => slashMatches(input, agentCommands), [agentCommands, input]);
  const mquery = useMemo(() => mentionQuery(input), [input]);
  const activeProvider = pick?.provider || pickProvider || "";
  const isAcp = activeProvider.toLowerCase().startsWith("acp.");
  const providerRow = useMemo(() => providers.find((p) => p.name === activeProvider), [providers, activeProvider]);
  const modes = useMemo(() => providerRow?.modes || [], [providerRow]);
  // klanker#257/#258: agent mode is the composer's icon-only control; thinking
  // and speed moved into the model picker's drill-in. Everything writes through
  // the controlled server-pick executionOptions path — retired localStorage
  // prefs are read once here only as the uncontrolled legacy display seed.
  const legacyAcpPref = isAcp && executionOptions === undefined ? readAcpPref(activeProvider) : {};
  const serverAcpPref = isAcp && executionOptions !== undefined ? acpPrefFromExecutionOptions(executionOptions) : {};
  const effectiveMode = serverAcpPref.mode || legacyAcpPref.mode || providerRow?.mode || modes[0] || "";
  const setAgentMode = (mode: string) => {
    onExecutionOptionsChange?.({ acp_mode: mode });
  };
  const [plainMode, setPlainMode] = useState<TurnMode>(() => readTurnMode());
  const setPlainModePersisted = (mode: string) => {
    const next = mode === "ask" || mode === "auto" || mode === "bypass" ? mode : "auto";
    writeTurnMode(next);
    setPlainMode(next);
  };

  // Textarea autosize is batched into one animation frame per input burst.
  useEffect(() => {
    if (resizeRafRef.current) cancelAnimationFrame(resizeRafRef.current);
    resizeRafRef.current = requestAnimationFrame(() => {
      resizeRafRef.current = 0;
      const el = textareaRef.current;
      if (!el) return;
      const last = autosizeRef.current;
      // Mono-spaced input: same-length edits cannot change line count, and
      // growth can be measured without resetting the box. Only shrinkage
      // needs the zero-height probe; single-line typing then writes nothing.
      const shrinking = input.length < last.text.length;
      const replaced = input.length === last.text.length && input !== last.text;
      if (shrinking || replaced) el.style.height = "0px";
      const measured = el.scrollHeight;
      const next = Math.min(measured, 140);
      if (shrinking || replaced || next !== last.height) el.style.height = `${next}px`;
      autosizeRef.current = { text: input, height: next };
      const overflow = measured > 140;
      // 1-line input: pans die on the touch-none composer. Overflowing draft:
      // the textarea implements its own pan-y scroll, ancestor none doesn't block it.
      const nextOverflow = overflow ? "auto" : "hidden";
      const nextTouch = overflow ? "pan-y" : "manipulation";
      if (el.style.overflowY !== nextOverflow) el.style.overflowY = nextOverflow;
      if (el.style.touchAction !== nextTouch) el.style.touchAction = nextTouch;
    });
    return () => {
      if (resizeRafRef.current) cancelAnimationFrame(resizeRafRef.current);
      resizeRafRef.current = 0;
    };
  }, [input, textareaRef]);

  useEffect(() => {
    const insertMention = (event: Event) => {
      const detail = ((event as CustomEvent<Record<string, unknown>>).detail || {}) as Record<string, unknown>;
      const raw = typeof detail.mention === "string"
        ? detail.mention
        : typeof detail.path === "string"
          ? `@${detail.path}`
          : "";
      if (!raw.trim()) return;
      const mention = raw.trim().startsWith("@") ? raw.trim() : `@${raw.trim()}`;
      const cur = draftRef.current;
      setDraftValue(`${cur}${cur.endsWith(" ") || !cur ? "" : " "}${mention} `, true);
      window.setTimeout(() => textareaRef.current?.focus(), 0);
    };
    window.addEventListener("klanker:insert-mention", insertMention);
    const setText = (event: Event) => {
      const detail = ((event as CustomEvent<Record<string, unknown>>).detail || {}) as Record<string, unknown>;
      const text = typeof detail.text === "string" ? detail.text : "";
      if (!text.trim()) return;
      setDraftValue(text, true);
      window.setTimeout(() => textareaRef.current?.focus(), 0);
    };
    window.addEventListener("klanker:composer-set", setText);
    return () => {
      window.removeEventListener("klanker:insert-mention", insertMention);
      window.removeEventListener("klanker:composer-set", setText);
    };
  }, [setDraftValue, textareaRef]);

  // Mention autocomplete is backend work: debounce bursts and ignore every
  // response except the newest request id.
  useEffect(() => {
    if (mquery === null) {
      mentionReqRef.current += 1;
      setMentions([]);
      return;
    }
    const reqId = ++mentionReqRef.current;
    const q = mquery.toLowerCase();
    const timer = window.setTimeout(() => {
      void Promise.allSettled([
        listWorkspaceFiles(instance, workspace),
        api.listMemory(instance, workspace, mquery),
        api.listSkills(instance, workspace),
        api.listPersonas(instance, workspace),
      ]).then(([filesR, memR, skillR, personaR]) => {
        if (reqId !== mentionReqRef.current) return;
        const out: Mention[] = [];
        if (filesR.status === "fulfilled") {
          for (const f of filesR.value) {
            if (!q || f.path.toLowerCase().includes(q)) out.push({ kind: "file", label: f.path, insert: `@${f.path}` });
          }
        }
        if (memR.status === "fulfilled") {
          for (const m of memR.value) out.push({ kind: "memory", label: m.path, insert: `@memory:${m.path}` });
        }
        if (skillR.status === "fulfilled") {
          for (const s of skillR.value) {
            if (!q || s.name.toLowerCase().includes(q)) out.push({ kind: "skill", label: s.name, insert: `@skill:${s.name}` });
          }
        }
        if (personaR.status === "fulfilled") {
          for (const row of personaR.value) {
            if (row.id === persona || row.accepts_messages === false) continue;
            const label = row.name || row.id;
            if (!q || row.id.toLowerCase().includes(q) || label.toLowerCase().includes(q)) {
              out.unshift({ kind: "persona", label, insert: `@${row.id}` });
            }
          }
        }
        setMentions(out.slice(0, 8));
      });
    }, 200);
    return () => {
      window.clearTimeout(timer);
      if (mentionReqRef.current === reqId) mentionReqRef.current += 1;
    };
  }, [instance, workspace, persona, mquery]);

  const chooseSlash = (cmd: string) => {
    // A space keeps the menu closed and leaves room for what the command takes.
    const takesText = cmd === "/compress" || slashes.some((c) => c.cmd === cmd && c.hint);
    setDraftValue(takesText ? `${cmd} ` : cmd, true);
    setMenuIndex(0);
    textareaRef.current?.focus();
  };

  const chooseMention = (m: Mention) => {
    setDraftValue(input.replace(/(?:^|\s)@([\w./:-]*)$/, (all) => `${all.startsWith(" ") ? " " : ""}${m.insert} `), true);
    setMentions([]);
    textareaRef.current?.focus();
  };

  const keyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const rows = slashes.length ? slashes : mentions;
    // A command that is already complete is sent, not chosen once more.
    const complete = e.key === "Enter" && slashes[Math.min(menuIndex, slashes.length - 1)]?.cmd === input;
    if (!complete && rows.length && (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === "Tab" || e.key === "Escape")) {
      if (e.key === "Escape") {
        setMentions([]);
        setDraftValue(input.startsWith("/") && !input.includes(" ") ? "" : input, true);
        e.preventDefault();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        setMenuIndex((i) => (i + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
        e.preventDefault();
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && (slashes.length || mentions.length)) {
        const row = rows[Math.min(menuIndex, rows.length - 1)] as { cmd?: string } | Mention;
        if ("cmd" in row && row.cmd) chooseSlash(row.cmd);
        else chooseMention(row as Mention);
        e.preventDefault();
        return;
      }
    }
    // Enter must run through the exact same submit() path as clicking Send:
    // delegating to the parent's onKeyDown used to bypass the local draft
    // clear, leaving the sent text sitting in the composer (klanker#386).
    const coarseAtKeydown = typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(pointer: coarse)").matches
      : false;
    if (shouldSubmitOnEnter({
      key: e.key,
      shiftKey: e.shiftKey,
      composing: e.nativeEvent.isComposing,
      coarsePointer: coarseAtKeydown,
    })) {
      e.preventDefault();
      submit(e);
      return;
    }
    onKeyDown(e);
  };

  const steer = async (): Promise<boolean> => {
    if (!input.trim() || !session) return false;
    const result = await onSteer();
    return result !== false;
  };

  const submit = (e?: React.FormEvent, fromTouchTap = false) => {
    const now = Date.now();
    if (!fromTouchTap && now - recentSendAtRef.current < 350) {
      e?.preventDefault();
      return;
    }
    if (isLoading) {
      e?.preventDefault();
      if (!input.trim() || !session) return;
      if (fromTouchTap) recentSendAtRef.current = now;
      void steer().then((ok) => {
        if (ok) setDraftValue("", true);
      });
      return;
    }
    const hadSendableDraft = !!input.trim() || files.length > 0;
    if (!hadSendableDraft || sendHold) {
      e?.preventDefault();
      return;
    }
    if (fromTouchTap) recentSendAtRef.current = now;
    const prevDraft = draftRef.current;
    const result = onSubmit(e) as unknown;
    // The root input often never changed while typing, so the local draft is
    // the only reliable thing to clear after a synchronous send consumes it.
    if (!sendHold && hadSendableDraft) setDraftValue("", true);
    // A send rejected before acceptance (or a promise failing the same way)
    // restores the cleared draft — unless the user already typed new text.
    const restore = () => {
      if (hadSendableDraft && draftRef.current === "") setDraftValue(prevDraft, true);
    };
    if (result && typeof (result as Promise<boolean>).then === "function") {
      void (result as Promise<boolean>).then((accepted) => {
        if (accepted === false) restore();
      }).catch(restore);
    } else if (result === false) {
      restore();
    }
  };

  const startVoice = async () => {
    if (voicePhaseRef.current !== "idle") return;
    setVoiceNotice(null);
    if (sttConfigured === false) {
      setVoiceNotice({ text: t("composerSttNotConfigured"), showSetup: true, tone: "info" });
      return;
    }
    if (!window.isSecureContext) {
      setVoiceNotice({ text: t("composerMicRequiresHttps"), tone: "error" });
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setVoiceNotice({ text: t("composerMicUnavailable"), tone: "error" });
      return;
    }
    voicePhaseRef.current = "requesting";
    setVoicePhase("requesting");
    voiceBaseDraftRef.current = draftRef.current;
    const startAbort = new AbortController();
    voiceStartAbortRef.current = startAbort;
    // Unlock AudioContext synchronously inside the tap gesture (required on iOS Safari).
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    let preAudioCtx: AudioContext | null = null;
    if (AC) {
      try {
        preAudioCtx = new AC();
        if (preAudioCtx.state === "suspended") void preAudioCtx.resume().catch(() => {});
      } catch {
        preAudioCtx = null;
      }
    }
    void import("./VoiceRecordingBar");
    try {
      const { startVoiceSession, joinTranscript } = await import("../services/voiceRecorder");
      const handedCtx = preAudioCtx;
      preAudioCtx = null;
      const handle = await startVoiceSession({
        instance,
        streaming: Boolean(sttStreaming),
        chooseMimeType: chooseRecorderMimeType,
        audioContext: handedCtx,
        callbacks: {
          onLevels: setVoiceLevels,
          onLiveText: (spoken) => setDraftValue(joinTranscript(voiceBaseDraftRef.current, spoken), true),
          onPhase: (p) => {
            voicePhaseRef.current = p;
            setVoicePhase(p);
            if (p === "idle") voiceHandleRef.current = null;
          },
          onDone: (finalText) => {
            setDraftValue(joinTranscript(voiceBaseDraftRef.current, finalText), true);
            setVoiceNotice(null);
            voiceHandleRef.current = null;
          },
          onError: ({ message, unavailable, code }) => {
            voiceHandleRef.current = null;
            voicePhaseRef.current = "idle";
            setVoicePhase("idle");
            const text = unavailable
              ? t("composerSttNotConfigured")
              : code === "no_audio"
                ? t("composerVoiceNoAudio")
                : code === "no_speech"
                  ? t("composerVoiceNoSpeech")
                  : code === "timeout"
                    ? t("composerVoiceTimeout")
                    : message || t("composerVoiceFailed");
            setVoiceNotice({
              text,
              showSetup: Boolean(unavailable),
              tone: unavailable ? "info" : "error",
            });
          },
        },
      }, startAbort.signal);
      if (startAbort.signal.aborted) {
        handle.cancel();
        return;
      }
      voiceHandleRef.current = handle;
    } catch (err) {
      if (preAudioCtx) {
        try { void preAudioCtx.close().catch(() => {}); } catch {}
      }
      if (!startAbort.signal.aborted) {
        const denied = err instanceof DOMException && (err.name === "NotAllowedError" || err.name === "PermissionDeniedError");
        setVoiceNotice({
          text: denied ? t("composerMicDenied") : t("composerMicUnavailable"),
          tone: "error",
        });
      }
      voicePhaseRef.current = "idle";
      setVoicePhase("idle");
    } finally {
      if (voiceStartAbortRef.current === startAbort) voiceStartAbortRef.current = null;
    }
  };

  const stopVoice = () => {
    voiceHandleRef.current?.finish();
  };

  const cancelVoice = () => {
    const wasTranscribing = voicePhaseRef.current === "transcribing";
    voiceStartAbortRef.current?.abort();
    voiceStartAbortRef.current = null;
    voiceHandleRef.current?.cancel();
    voiceHandleRef.current = null;
    // Cancel while recording discards audio and restores the pre-recording draft.
    // Cancel while transcribing only aborts the slow tail and keeps text already streamed in.
    if (!wasTranscribing) setDraftValue(voiceBaseDraftRef.current, true);
    voicePhaseRef.current = "idle";
    setVoicePhase("idle");
    setVoiceLevels(Array(12).fill(0.15));
  };

  const hasDraft = !!input.trim() || files.length > 0;
  const sendButton = canStop && !input.trim() ? (
    <button
      type="button"
      onClick={onStop}
      disabled={!onStop}
      aria-label={t("composerStopAria")}
      title={t("composerStop")}
      className="inline-flex h-10 w-10 shrink-0 md:h-8 md:w-8 items-center justify-center rounded-full bg-accent text-accent-ink transition-all hover:bg-accent-hover disabled:opacity-40"
    >
      <Square className="h-3.5 w-3.5 fill-current" />
    </button>
  ) : isLoading ? (
    <button
      type="submit"
      onMouseDown={(e) => { e.preventDefault(); }}
      onPointerDown={(e) => {
        if (e.pointerType === "touch" || e.pointerType === "pen") {
          touchTapRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
        } else if (e.button === 0) {
          e.preventDefault();
        }
      }}
      onPointerUp={(e) => {
        const start = touchTapRef.current;
        touchTapRef.current = null;
        if (!start || start.id !== e.pointerId) return;
        if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 14) return;
        if (!isLoading && sendHold) return;
        e.preventDefault();
        submit(e as unknown as React.FormEvent, true);
      }}
      onPointerCancel={() => { touchTapRef.current = null; }}
      aria-label={t("composerSteer")}
      title={t("composerSteer")}
      className="inline-flex h-10 w-10 shrink-0 md:h-8 md:w-8 items-center justify-center rounded-full bg-accent text-accent-ink transition-all hover:bg-accent-hover"
    >
      <ArrowUp className="h-4 w-4" />
    </button>
  ) : hasDraft ? (
    <button
      type="submit"
      disabled={sendHold}
      onMouseDown={(e) => { e.preventDefault(); }}
      onPointerDown={(e) => {
        if (e.pointerType === "touch" || e.pointerType === "pen") {
          touchTapRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
        } else if (e.button === 0) {
          e.preventDefault();
        }
      }}
      onPointerUp={(e) => {
        const start = touchTapRef.current;
        touchTapRef.current = null;
        if (!start || start.id !== e.pointerId) return;
        if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 14) return;
        if (!isLoading && sendHold) return;
        e.preventDefault();
        submit(e as unknown as React.FormEvent, true);
      }}
      onPointerCancel={() => { touchTapRef.current = null; }}
      aria-label={t("composerSendAria")}
      title={t("composerSend")}
      className="inline-flex h-10 w-10 shrink-0 md:h-8 md:w-8 items-center justify-center rounded-full bg-accent text-accent-ink transition-all hover:bg-accent-hover disabled:bg-hover disabled:text-ink-dim"
    >
      <ArrowUp className="h-4 w-4" />
    </button>
  ) : (
    <button
      type="button"
      disabled
      aria-label={t("composerSendAria")}
      title={t("composerSend")}
      className="inline-flex h-10 w-10 shrink-0 md:h-8 md:w-8 cursor-default items-center justify-center rounded-full border border-subtle bg-hover/70 text-ink-dim/60"
    >
      <ArrowUp className="h-4 w-4" />
    </button>
  );

  return (
    <div className="composer touch-none px-3 pt-3 bg-main md:min-h-[73px] md:p-3 md:flex md:items-center">
      <form
        onSubmit={submit}
        onDragEnter={(e) => {
          if (e.dataTransfer?.types?.includes("Files")) {
            e.preventDefault();
            dragDepthRef.current += 1;
            setDragOver(true);
          }
        }}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
        }}
        onDragLeave={() => {
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) setDragOver(false);
        }}
        onDrop={(e) => {
          dragDepthRef.current = 0;
          setDragOver(false);
          onDrop(e);
        }}
        className={`mx-auto flex w-full max-w-3xl flex-col min-h-12 rounded-xl border bg-elevated transition-colors focus-within:border-strong ${dragOver ? "border-accent" : "border-subtle"}`}
      >
        {fileProblem ? <p role="alert" className="px-3 pt-2 text-[11px] text-danger">{fileProblem}</p> : null}
        {files.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-2.5 pt-2">
            {files.map((f, i) => {
              const img = imageSrc(f);
              return (
                <span key={`${f.name}-${i}`} className="inline-flex items-center gap-1.5 pl-1.5 pr-1 py-1 bg-hover border border-subtle rounded-md text-[11px] text-ink-secondary">
                  {img ? <img src={img} alt={f.name || "image attachment"} className="h-9 w-9 rounded border border-subtle object-cover" /> : <Paperclip className="w-3.5 h-3.5 shrink-0" />}
                  <span className="max-w-[160px] truncate">{f.name || "file"}</span>
                  {f.file ? <span className="text-ink-dim">{humanSize(f.file.size)}</span> : null}
                  <button type="button" onClick={() => setFiles((cur) => cur.filter((_, j) => j !== i))} className="inline-flex h-8 w-8 min-h-0 min-w-0 items-center justify-center rounded-md hover:bg-hover hover:text-ink-primary md:h-5 md:w-5" aria-label={`Remove ${f.name || "attachment"}`}>
                    <X className="w-3.5 h-3.5" />
                  </button>
                </span>
              );
            })}
          </div>
        )}
        <div className="relative flex min-h-[46px] items-stretch">
          {(slashes.length > 0 || mentions.length > 0) && (
            <div className="absolute bottom-full left-2 z-20 mb-1 max-h-56 min-w-56 max-w-[calc(100%-1rem)] overflow-y-auto rounded-md border border-strong bg-elevated shadow-lg" data-testid="composer-popup">
              {slashes.map((c, i) => (
                <button key={c.cmd} type="button" onMouseDown={(e) => { e.preventDefault(); chooseSlash(c.cmd); }} className={`flex w-full items-center gap-2 px-3 py-2 text-left text-[11px] ${i === menuIndex ? "bg-hover text-ink-primary" : "text-ink-secondary"}`}>
                  <span className="shrink-0 font-semibold">{c.cmd}</span><span className="min-w-0 truncate text-ink-muted">{[c.hint, translate(c.help)].filter(Boolean).join(" · ")}</span>
                </button>
              ))}
              {mentions.map((m, i) => (
                <button key={`${m.kind}:${m.label}`} type="button" onMouseDown={(e) => { e.preventDefault(); chooseMention(m); }} className={`flex w-full items-center gap-2 px-3 py-2 text-left text-[11px] ${i === menuIndex ? "bg-hover text-ink-primary" : "text-ink-secondary"}`}>
                  <span className={`uppercase text-[9px] ${m.kind === "persona" ? "rounded-full border border-accent px-1 text-accent" : "text-ink-muted"}`} data-mention-kind={m.kind}>{m.kind === "persona" ? t("agent") : m.kind}</span><span className="truncate">{m.label}</span>
                </button>
              ))}
            </div>
          )}
          <input ref={fileRef} type="file" multiple className="hidden" onChange={onPickFiles} />
          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            onChange={(e) => { setDraftValue(e.target.value); setMenuIndex(0); }}
            onBlur={flushDraft}
            onKeyDown={keyDown}
            onPaste={onPaste}
            placeholder={placeholder || t("composerPlaceholder", { speaker: displaySpeaker })}
            className="w-full min-w-0 flex-1 resize-none overflow-hidden border-0 bg-transparent font-mono leading-snug text-ink-primary outline-none placeholder-ink-dim self-center px-3.5 py-3 text-sm"
          />
        </div>
        {voiceNotice ? (
          <div data-testid="composer-voice-notice" role="status" className="flex items-center justify-between gap-2 border-t border-subtle px-3 py-1.5 text-[11px]">
            <span
              title={voiceNotice.showSetup && sttReason ? sttReason : undefined}
              className={voiceNotice.tone === "error" ? "min-w-0 leading-snug text-danger" : "min-w-0 leading-snug text-ink-secondary"}
            >
              {voiceNotice.text}
            </span>
            <span className="inline-flex shrink-0 items-center gap-1">
              {voiceNotice.showSetup && (onOpenVoiceSettings || onOpenProviderSettings) ? (
                <button
                  type="button"
                  data-testid="composer-voice-setup"
                  onClick={() => { setVoiceNotice(null); (onOpenVoiceSettings ?? onOpenProviderSettings)?.(); }}
                  className="shrink-0 rounded-md border border-strong bg-surface px-2.5 py-1 text-[11px] font-medium text-ink-primary transition-colors hover:bg-hover"
                >
                  {t("composerVoiceSetup")}
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setVoiceNotice(null)}
                aria-label={t("Close")}
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-dim hover:bg-hover hover:text-ink-primary"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </span>
          </div>
        ) : null}
        {/* One row at every width, collapsing by the strip's own width via
            container queries (composer-strip), not the viewport. Left: what
            runs the turn (agent mode, model). Right: inputs and
            send. Everything except the model picker is a bare icon. */}
        {voicePhase !== "idle" ? (
          <Suspense fallback={null}>
            <VoiceRecordingBar
              phase={voicePhase}
              levels={voiceLevels}
              elapsed={recElapsed}
              streaming={Boolean(sttStreaming)}
              provider={sttProvider}
              onStop={stopVoice}
              onCancel={cancelVoice}
            />
          </Suspense>
        ) : (
        <div className="composer-strip flex min-w-0 items-center gap-1.5 border-t border-subtle px-2.5 pb-2 pt-1 text-[10px] text-ink-muted">
          {isAcp && modes.length ? (
            <AgentModePicker
              modes={permissionModes(modes)}
              value={effectiveMode}
              disabled={providersDisabled}
              onChange={setAgentMode}
            />
          ) : !isAcp ? (
            <AgentModePicker
              modes={permissionModes(TURN_MODES)}
              value={plainMode}
              disabled={providersDisabled}
              onChange={setPlainModePersisted}
            />
          ) : null}
          <ProviderModelPicker
            placement="composer"
            providers={providers}
            favorites={favorites}
            pick={pick ?? { provider: pickProvider || "", model: "" }}
            stale={providersStale}
            disabled={providersDisabled}
            onPick={onPick ?? (() => {})}
            onStar={onStar ?? (() => {})}
            onRefresh={onRefreshProviders}
            onOpenSettings={onOpenProviderSettings}
            onExecutionOptionsChange={onExecutionOptionsChange}
            helperPick={helperPick}
            onPickHelpers={onPickHelpers}
            hostSelector={hostSelector}
          />
          {hostSelector ? (
            <Suspense fallback={null}>
              <HostPicker
                rows={hostSelector.rows}
                binding={hostSelector.binding}
                switching={hostSelector.switching}
                note={hostSelector.note}
                onSwitch={hostSelector.onSwitch}
                placement="composer"
              />
            </Suspense>
          ) : null}
          <div className="ml-auto flex min-w-0 shrink-0 items-center justify-end gap-1.5">
            {steerNote ? (
              <span className="min-w-0 max-w-28 truncate text-[10px] text-ink-muted md:max-w-40" title={steerNote}>{steerNote}</span>
            ) : null}
            <button type="button" onClick={() => fileRef.current?.click()} title={t("composerAttach")} aria-label={t("composerAttach")} className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-ink-muted transition-colors hover:bg-hover hover:text-ink-primary md:h-7 md:w-7">
              <Paperclip className="h-4 w-4 md:h-3.5 md:w-3.5" />
            </button>
            {onOpenLiveVoice ? (
              <button
                type="button"
                onClick={onOpenLiveVoice}
                aria-label={t("composerLiveVoiceAria")}
                title={t("composerLiveVoice")}
                data-testid="composer-live-voice"
                className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-ink-muted transition-colors hover:bg-hover hover:text-ink-primary md:h-8 md:w-8"
              >
                <AudioLines className="h-4 w-4 md:h-3.5 md:w-3.5" />
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => void startVoice()}
              aria-label={t("composerVoiceInput")}
              aria-disabled={sttConfigured === false}
              title={sttConfigured === false ? (sttReason || t("composerSttNotConfigured")) : t("composerVoiceInput")}
              className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition-colors md:h-8 md:w-8 ${sttConfigured === false ? "text-ink-dim/50 hover:bg-hover hover:text-ink-secondary" : "text-ink-muted hover:bg-hover hover:text-ink-primary"}`}
            >
              <Mic className="h-4 w-4 md:h-3.5 md:w-3.5" />
            </button>
            {sendButton}
          </div>
        </div>
        )}
      </form>
    </div>
  );
}
