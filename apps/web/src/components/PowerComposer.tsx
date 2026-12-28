import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, AudioLines, Mic, Paperclip, Square, X } from "lucide-react";
import type { ExecutionOptions, KlankerInstance, ModelPick, ProviderRow, AgentCommand } from "../types/klanker";
import { api } from "../services/api";
import {
  TURN_MODES,
  acpPrefFromExecutionOptions,
  readAcpPref,
  readTurnMode,
  readUnbounded,
  writeTurnMode,
  writeUnbounded,
  type TurnMode,
} from "../services/turnMode";
import { listWorkspaceFiles, transcribeVoice } from "../services/streamExtrasApi";
import { humanSize } from "../artifacts";
import type { OutAttachment } from "../pickedFile";
import type { UsageStats } from "./ToolTimeline";
import { shouldSubmitOnEnter } from "../chatUi";
import { t as translate, useI18n } from "../i18n";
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

/** Minimal Web Speech API surface — SpeechRecognition lives behind a
 *  webkit prefix and isn't in lib.dom yet, so the shape is declared here. */
interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: {
    resultIndex: number;
    results: { length: number; [i: number]: { isFinal: boolean; [j: number]: { transcript: string } } };
  }) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

function speechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  const w = window as unknown as Record<string, unknown>;
  const ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return typeof ctor === "function" ? (ctor as new () => SpeechRecognitionLike) : null;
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
  hero?: boolean;
  fileRef: React.RefObject<HTMLInputElement | null>;
  isLoading: boolean;
  /** Also true for a turn this window only watches (reload, other device). */
  canStop?: boolean;
  sendHold: boolean;
  displaySpeaker: string;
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
  pickProvider?: string;
  /** Honest relay STT capability; null/undefined means unknown on old relays. */
  sttConfigured?: boolean | null;
  sttReason?: string | null;
  /** Execution host picker rendered into the composer strip. */
  /** Optional host selector forwarded to the model picker. */
  hostSelector?: ModelPickerHostSelector | null;
}) {
  const {
    instance, input: externalInput, onInput, onSubmit, onKeyDown, onPaste, onPickFiles, onDrop,
    files, fileProblem, setFiles, textareaRef, fileRef, isLoading, canStop = isLoading, sendHold, displaySpeaker,
    session, workspace, persona, providers = [], pickProvider, onSteer, onStop, onOpenLiveVoice, steerNote,
    executionOptions, onExecutionOptionsChange, helperPick, onPickHelpers,
    favorites = [], pick, providersStale = false, providersDisabled = false,
    onPick, onStar, onRefreshProviders, onOpenProviderSettings,
    sttConfigured = null, sttReason = null, hero = false, hostSelector = null,
  } = props;
  const { t, locale } = useI18n();
  const [dragOver, setDragOver] = useState(false);
  const dragDepthRef = useRef(0);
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
  const [note, setNote] = useState("");
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [recElapsed, setRecElapsed] = useState(0);
  const recStartRef = useRef(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recorderStreamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const mentionReqRef = useRef(0);
  const resizeRafRef = useRef(0);
  const autosizeRef = useRef({ text: externalInput, height: 0 });
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const srStopRef = useRef(false);
  const dictateBaseRef = useRef("");
  const dictatedRef = useRef("");
  // Voice lane: the configured backend STT (voice.transcribe) always wins;
  // live browser dictation is only the unset-path fallback. Resolved once
  // per mount via capability.resolve, then persisted so a later unset flips
  // it back without re-probing every click.
  const [voiceLane, setVoiceLane] = useState<"unknown" | "backend" | "sr">(() => {
    try { return (localStorage.getItem("klanker:voice-lane") as "backend" | "sr" | null) ?? "unknown"; }
    catch { return "unknown"; }
  });
  const setLane = (lane: "backend" | "sr") => {
    setVoiceLane(lane);
    try { localStorage.setItem("klanker:voice-lane", lane); } catch { /* storage optional */ }
  };
  useEffect(() => {
    let dead = false;
    void api.abiCall<{ status?: string }>(
      instance,
      "capability.resolve",
      { capability_id: "voice.transcribe" },
      { workspace_id: workspace }
    ).then((r) => {
      if (dead) return;
      setLane(r?.status === "ok" ? "backend" : "sr");
    }).catch(() => { /* probe failure keeps last-known lane */ });
    return () => { dead = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instance, workspace]);

  useEffect(() => {
    if (!recording) return;
    recStartRef.current = Date.now();
    setRecElapsed(0);
    const t = window.setInterval(() => setRecElapsed((Date.now() - recStartRef.current) / 1000), 250);
    return () => window.clearInterval(t);
  }, [recording]);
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
  const [unbounded, setUnbounded] = useState<boolean>(() => readUnbounded());
  const setUnboundedPersisted = (enabled: boolean) => {
    writeUnbounded(enabled);
    setUnbounded(enabled);
  };
  useEffect(() => {
    const sync = () => setUnbounded(readUnbounded());
    window.addEventListener("klanker:unbounded-changed", sync);
    return () => window.removeEventListener("klanker:unbounded-changed", sync);
  }, []);
  const setPlainModePersisted = (mode: string) => {
    const next = mode === "ask" || mode === "plan" || mode === "auto" || mode === "bypass" ? mode : "auto";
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
    if (!note) return;
    const t = setTimeout(() => setNote(""), 4000);
    return () => clearTimeout(t);
  }, [note]);

  useEffect(() => () => {
    if (recognitionRef.current) { srStopRef.current = true; recognitionRef.current.stop(); }
    recorderRef.current?.stop();
  }, []);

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

  const submit = (e?: React.FormEvent) => {
    if (isLoading) {
      e?.preventDefault();
      void steer().then((ok) => {
        if (ok) setDraftValue("", true);
      });
      return;
    }
    const hadSendableDraft = !!input.trim() || files.length > 0;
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

  const stopRecorderStream = useCallback(() => {
    const stream = recorderStreamRef.current;
    recorderStreamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch { /* already stopped */ }
      }
    }
  }, []);

  useEffect(() => () => {
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec && rec.state !== "inactive") {
      try { rec.stop(); } catch { /* cleanup continues below */ }
    }
    stopRecorderStream();
  }, [stopRecorderStream]);

  const startRecording = async () => {
    const Ctor = speechRecognitionCtor();
    // The configured STT lane wins; live dictation is only the unset path.
    if (Ctor && voiceLane === "sr") {
      // Live lane: interim results stream straight into the composer — no
      // audio upload, no backend transcription round-trip.
      try {
        const rec = new Ctor();
        rec.lang = locale;
        rec.continuous = true;
        rec.interimResults = true;
        dictateBaseRef.current = draftRef.current;
        dictatedRef.current = "";
        srStopRef.current = false;
        rec.onresult = (ev) => {
          let interim = "";
          for (let i = ev.resultIndex; i < ev.results.length; i++) {
            const r = ev.results[i];
            if (r.isFinal) dictatedRef.current += (dictatedRef.current ? " " : "") + r[0].transcript.trim();
            else interim += r[0].transcript;
          }
          const base = dictateBaseRef.current;
          const sep = base && !base.endsWith(" ") ? " " : "";
          const tail = dictatedRef.current + (interim ? (dictatedRef.current ? " " : "") + interim : "");
          setDraftValue(`${base}${sep}${tail}`, true);
        };
        rec.onerror = (ev) => {
          if (ev.error && ev.error !== "no-speech" && ev.error !== "aborted") setNote(`speech: ${ev.error}`);
        };
        rec.onend = () => {
          // The recognizer ends on a silence gap; keep dictating until the
          // mic button is pressed again.
          if (!srStopRef.current) {
            try { rec.start(); return; } catch { /* fall through */ }
          }
          recognitionRef.current = null;
          setRecording(false);
          setNote("");
        };
        recognitionRef.current = rec;
        rec.start();
        setRecording(true);
        setNote("listening…");
        return;
      } catch {
        recognitionRef.current = null;
      }
    }
    if (sttConfigured === false) {
      setNote("Spracheingabe ist auf diesem Host nicht konfiguriert — Tastatur-Diktat nutzen oder STT in Einstellungen aktivieren.");
      return;
    }
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setNote("microphone unavailable");
      return;
    }
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const chosenMime = chooseRecorderMimeType(
        typeof MediaRecorder.isTypeSupported === "function" ? (mime) => MediaRecorder.isTypeSupported(mime) : undefined
      );
      const rec = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
      chunksRef.current = [];
      recorderStreamRef.current = stream;
      rec.ondataavailable = (ev) => { if (ev.data.size) chunksRef.current.push(ev.data); };
      rec.onerror = () => {
        recorderRef.current = null;
        stopRecorderStream();
        setRecording(false);
        setTranscribing(false);
        setNote("Aufnahme fehlgeschlagen");
      };
      rec.onstop = () => {
        const actualType = chunksRef.current.find((chunk) => chunk.type)?.type || rec.mimeType || chosenMime || "";
        const blob = new Blob(chunksRef.current, { type: actualType });
        chunksRef.current = [];
        recorderRef.current = null;
        stopRecorderStream();
        setRecording(false);
        setTranscribing(true);
        setNote("Transkribiere...");
        void transcribeVoice(instance, blob).then((r) => {
          if (r.ok) {
            setLane("backend");
            const cur = draftRef.current;
            setDraftValue(`${cur}${cur.endsWith(" ") || !cur ? "" : " "}${r.text}`, true);
            setNote("");
          } else {
            if (r.unavailable) setLane("sr");
            setNote(r.unavailable ? "voice transcription unavailable" : r.error);
          }
        }).catch((e) => {
          setNote(e instanceof Error ? e.message : "voice transcription failed");
        }).finally(() => {
          setTranscribing(false);
        });
      };
      recorderRef.current = rec;
      rec.start();
      setRecording(true);
      setNote("recording…");
    } catch {
      if (stream) {
        for (const track of stream.getTracks()) {
          try { track.stop(); } catch { /* already stopped */ }
        }
      }
      recorderRef.current = null;
      recorderStreamRef.current = null;
      setRecording(false);
      setNote("microphone unavailable");
    }
  };

  const stopRecording = () => {
    if (recognitionRef.current) {
      // Commit only finalized segments — the trailing interim is dropped.
      srStopRef.current = true;
      recognitionRef.current.stop();
      const base = dictateBaseRef.current;
      const sep = base && !base.endsWith(" ") ? " " : "";
      setDraftValue(`${base}${sep}${dictatedRef.current}`, true);
      recognitionRef.current = null;
      setRecording(false);
      setNote("");
      return;
    }
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec && rec.state !== "inactive") {
      try {
        rec.stop();
      } catch {
        stopRecorderStream();
        setRecording(false);
        setTranscribing(false);
      }
    } else {
      stopRecorderStream();
      setRecording(false);
    }
  };

  const hasDraft = !!input.trim() || files.length > 0;
  const sttBlocked = sttConfigured === false && voiceLane !== "sr";
  const micTitle = sttBlocked
    ? sttReason || "Spracheingabe ist auf diesem Host nicht konfiguriert"
    : transcribing
      ? "Transkribiere..."
      : t("composerVoiceInput");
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
    <div className={hero ? "touch-none bg-main" : "composer touch-none px-3 pt-3 bg-main md:min-h-[73px] md:p-3 md:flex md:items-center"}>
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
                  <span className={`uppercase text-[9px] ${m.kind === "persona" ? "rounded-full border border-accent px-1 text-accent" : "text-ink-muted"}`} data-mention-kind={m.kind}>{m.kind === "persona" ? "specialist" : m.kind}</span><span className="truncate">{m.label}</span>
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
            placeholder={t("composerPlaceholder", { speaker: displaySpeaker })}
            className={`w-full min-w-0 flex-1 resize-none overflow-hidden border-0 bg-transparent font-mono leading-snug text-ink-primary outline-none placeholder-ink-dim ${hero ? "min-h-20 px-4 py-3.5 text-sm" : "self-center px-3.5 py-3 text-sm"}`}
          />
        </div>
        {/* One row at every width, collapsing by the strip's own width via
            container queries (composer-strip), not the viewport. Left: what
            runs the turn (agent mode, model). Right: inputs and
            send. Everything except the model picker is a bare icon. */}
        <div className="composer-strip flex min-w-0 items-center gap-1.5 border-t border-subtle px-2.5 pb-2 pt-1 text-[10px] text-ink-muted">
          {isAcp && modes.length ? (
            <AgentModePicker
              modes={modes}
              value={effectiveMode}
              disabled={providersDisabled}
              onChange={setAgentMode}
              unbounded={unbounded}
              onUnboundedChange={setUnboundedPersisted}
            />
          ) : !isAcp ? (
            <AgentModePicker
              modes={TURN_MODES}
              value={plainMode}
              disabled={providersDisabled}
              onChange={setPlainModePersisted}
              unbounded={unbounded}
              onUnboundedChange={setUnboundedPersisted}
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
          <div className="ml-auto flex min-w-0 shrink-0 items-center justify-end gap-1.5">
            {recording ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-red-500/50 px-2 py-0.5 text-[10px] text-red-500" data-testid="composer-recording" title={t("composerListening")}>
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" />
                {Math.floor(recElapsed / 60)}:{String(Math.floor(recElapsed) % 60).padStart(2, "0")}
              </span>
            ) : note || steerNote ? (
              <span className="min-w-0 max-w-28 truncate text-[10px] text-ink-muted md:max-w-40" title={note || steerNote}>{note || steerNote}</span>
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
              onClick={recording ? stopRecording : () => void startRecording()}
              aria-label={t("composerVoiceInput")}
              aria-disabled={sttBlocked && !recording}
              title={recording ? t("composerStopDictation") : micTitle}
              className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition-colors md:h-8 md:w-8 ${recording ? "bg-red-500/15 text-red-500" : sttBlocked ? "cursor-not-allowed text-ink-dim/50" : "text-ink-muted hover:bg-hover hover:text-ink-primary"}`}
            >
              <Mic className={`h-4 w-4 md:h-3.5 md:w-3.5 ${recording || transcribing ? "animate-pulse" : ""}`} />
            </button>
            {sendButton}
          </div>
        </div>
      </form>
    </div>
  );
}
