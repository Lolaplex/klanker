import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Mic, Paperclip, Square, X } from "lucide-react";
import type { ExecutionOptions, KlankerInstance, ModelPick, ProviderRow } from "../types/klanker";
import { api } from "../services/api";
import {
  acpPrefFromExecutionOptions,
  readAcpPref,
} from "../services/turnMode";
import { listWorkspaceFiles, transcribeVoice } from "../services/streamExtrasApi";
import type { OutAttachment } from "./ChatConsole";
import type { UsageStats } from "./ToolTimeline";
import { AgentModePicker } from "./AgentModePicker";
import { ProviderModelPicker } from "./ProviderModelPicker";

export const SLASH_COMMANDS = [
  { cmd: "/retry", help: "regenerate the last answer" },
  { cmd: "/undo", help: "cover the last turn" },
  { cmd: "/compress", help: "compact older context" },
  { cmd: "/plan", help: "ask for a stepwise plan" },
  { cmd: "/fork", help: "fork this session" },
  { cmd: "/clear", help: "start a clean chat" },
];

type Mention = { kind: "file" | "memory" | "skill" | "persona"; label: string; insert: string };

export function slashMatches(input: string): typeof SLASH_COMMANDS {
  if (!input.startsWith("/") || input.includes(" ")) return [];
  const q = input.toLowerCase();
  return SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q));
}

export function mentionQuery(input: string): string | null {
  const m = /(?:^|\s)@([\w./:-]*)$/.exec(input);
  return m ? m[1] : null;
}

function imageSrc(a: OutAttachment): string | null {
  return a.mime?.startsWith("image/") && a.data ? `data:${a.mime};base64,${a.data}` : null;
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
  onSubmit: (e?: React.FormEvent) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  onPickFiles: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onDrop: (e: React.DragEvent<HTMLFormElement>) => void;
  onSteer: () => Promise<void>;
  onStop?: () => void;
  steerNote?: string;
  executionOptions?: ExecutionOptions;
  onExecutionOptionsChange?: (patch: Partial<ExecutionOptions>) => void;
  files: OutAttachment[];
  setFiles: React.Dispatch<React.SetStateAction<OutAttachment[]>>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  fileRef: React.RefObject<HTMLInputElement | null>;
  isLoading: boolean;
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
}) {
  const {
    instance, input, onInput, onSubmit, onKeyDown, onPaste, onPickFiles, onDrop,
    files, setFiles, textareaRef, fileRef, isLoading, sendHold, displaySpeaker,
    session, workspace, persona, providers = [], pickProvider, onSteer, onStop, steerNote,
    executionOptions, onExecutionOptionsChange,
    favorites = [], pick, providersStale = false, providersDisabled = false,
    onPick, onStar, onRefreshProviders, onOpenProviderSettings,
  } = props;
  const [dragOver, setDragOver] = useState(false);
  const dragDepthRef = useRef(0);
  const inputRef = useRef(input);
  const onInputRef = useRef(onInput);
  inputRef.current = input;
  onInputRef.current = onInput;
  const [menuIndex, setMenuIndex] = useState(0);
  const [mentions, setMentions] = useState<Mention[]>([]);
  const [note, setNote] = useState("");
  const [recording, setRecording] = useState(false);
  const [recElapsed, setRecElapsed] = useState(0);
  const recStartRef = useRef(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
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
  const slashes = useMemo(() => slashMatches(input), [input]);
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
      const cur = inputRef.current;
      onInputRef.current(`${cur}${cur.endsWith(" ") || !cur ? "" : " "}${mention} `);
      window.setTimeout(() => textareaRef.current?.focus(), 0);
    };
    window.addEventListener("klanker:insert-mention", insertMention);
    const setText = (event: Event) => {
      const detail = ((event as CustomEvent<Record<string, unknown>>).detail || {}) as Record<string, unknown>;
      const text = typeof detail.text === "string" ? detail.text : "";
      if (!text.trim()) return;
      onInputRef.current(text);
      window.setTimeout(() => textareaRef.current?.focus(), 0);
    };
    window.addEventListener("klanker:composer-set", setText);
    return () => {
      window.removeEventListener("klanker:insert-mention", insertMention);
      window.removeEventListener("klanker:composer-set", setText);
    };
  }, [textareaRef]);

  useEffect(() => {
    if (mquery === null) {
      setMentions([]);
      return;
    }
    let dead = false;
    const q = mquery.toLowerCase();
    void Promise.allSettled([
      listWorkspaceFiles(instance, workspace),
      api.listMemory(instance, workspace, mquery),
      api.listSkills(instance, workspace),
      api.listPersonas(instance, workspace),
    ]).then(([filesR, memR, skillR, personaR]) => {
      if (dead) return;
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
    return () => { dead = true; };
  }, [instance, workspace, persona, mquery]);

  const chooseSlash = (cmd: string) => {
    onInput(cmd === "/compress" ? "/compress " : cmd);
    setMenuIndex(0);
    textareaRef.current?.focus();
  };

  const chooseMention = (m: Mention) => {
    onInput(input.replace(/(?:^|\s)@([\w./:-]*)$/, (all) => `${all.startsWith(" ") ? " " : ""}${m.insert} `));
    setMentions([]);
    textareaRef.current?.focus();
  };

  const keyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const rows = slashes.length ? slashes : mentions;
    if (rows.length && (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === "Tab" || e.key === "Escape")) {
      if (e.key === "Escape") {
        setMentions([]);
        onInput(input.startsWith("/") && !input.includes(" ") ? "" : input);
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
    onKeyDown(e);
  };

  const steer = async () => {
    if (!input.trim() || !session) return;
    await onSteer();
  };

  const submit = (e?: React.FormEvent) => {
    if (isLoading) {
      e?.preventDefault();
      void steer();
      return;
    }
    onSubmit(e);
  };

  const startRecording = async () => {
    const Ctor = speechRecognitionCtor();
    // The configured STT lane wins; live dictation is only the unset path.
    if (Ctor && voiceLane === "sr") {
      // Live lane: interim results stream straight into the composer — no
      // audio upload, no backend transcription round-trip.
      try {
        const rec = new Ctor();
        rec.lang = navigator.language || "en-US";
        rec.continuous = true;
        rec.interimResults = true;
        dictateBaseRef.current = inputRef.current;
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
          onInputRef.current(`${base}${sep}${tail}`);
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
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rec = new MediaRecorder(stream);
      chunksRef.current = [];
      rec.ondataavailable = (ev) => { if (ev.data.size) chunksRef.current.push(ev.data); };
      rec.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunksRef.current, { type: rec.mimeType || "audio/webm" });
        void transcribeVoice(instance, blob).then((r) => {
          if (r.ok) {
            setLane("backend");
            onInput(`${input}${input.endsWith(" ") || !input ? "" : " "}${r.text}`);
          } else {
            if (r.unavailable) setLane("sr");
            setNote(r.unavailable ? "voice transcription unavailable" : r.error);
          }
        });
      };
      recorderRef.current = rec;
      rec.start();
      setRecording(true);
      setNote("recording…");
    } catch {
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
      onInputRef.current(`${base}${sep}${dictatedRef.current}`);
      recognitionRef.current = null;
      setRecording(false);
      setNote("");
      return;
    }
    recorderRef.current?.stop();
    recorderRef.current = null;
    setRecording(false);
    setNote("");
  };

  const hasDraft = !!input.trim() || files.length > 0;
  const sendButton = isLoading && !input.trim() ? (
    <button
      type="button"
      onClick={onStop}
      disabled={!onStop}
      aria-label="Stop current turn"
      title="Stop (Ctrl/⌘ .)"
      className="inline-flex h-10 w-10 shrink-0 md:h-8 md:w-8 items-center justify-center rounded-full bg-accent text-accent-ink transition-all hover:bg-accent-hover disabled:opacity-40"
    >
      <Square className="h-3.5 w-3.5 fill-current" />
    </button>
  ) : isLoading ? (
    <button
      type="submit"
      aria-label="Steer turn"
      title="Steer turn"
      className="inline-flex h-10 w-10 shrink-0 md:h-8 md:w-8 items-center justify-center rounded-full bg-accent text-accent-ink transition-all hover:bg-accent-hover"
    >
      <ArrowUp className="h-4 w-4" />
    </button>
  ) : hasDraft ? (
    <button
      type="submit"
      disabled={sendHold}
      aria-label="Send message"
      title="Send"
      className="inline-flex h-10 w-10 shrink-0 md:h-8 md:w-8 items-center justify-center rounded-full bg-accent text-accent-ink transition-all hover:bg-accent-hover disabled:bg-hover disabled:text-ink-dim"
    >
      <ArrowUp className="h-4 w-4" />
    </button>
  ) : (
    <button
      type="button"
      disabled
      aria-label="Send message"
      title="Send"
      className="inline-flex h-10 w-10 shrink-0 md:h-8 md:w-8 cursor-default items-center justify-center rounded-full border border-subtle bg-hover/70 text-ink-dim/60"
    >
      <ArrowUp className="h-4 w-4" />
    </button>
  );

  return (
    <div className="composer touch-none px-3 pt-3 bg-main border-t border-subtle md:min-h-[73px] md:p-3 md:flex md:items-center">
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
        {files.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-2.5 pt-2">
            {files.map((f, i) => {
              const img = imageSrc(f);
              return (
                <span key={`${f.name}-${i}`} className="inline-flex items-center gap-1.5 pl-1.5 pr-1 py-1 bg-hover border border-subtle rounded-md text-[11px] text-ink-secondary">
                  {img ? <img src={img} alt={f.name || "image attachment"} className="h-9 w-9 rounded border border-subtle object-cover" /> : <Paperclip className="w-3.5 h-3.5 shrink-0" />}
                  <span className="max-w-[160px] truncate">{f.name || "file"}</span>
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
            <div className="absolute bottom-full left-2 z-20 mb-1 max-h-56 min-w-56 overflow-y-auto rounded-md border border-strong bg-elevated shadow-lg" data-testid="composer-popup">
              {slashes.map((c, i) => (
                <button key={c.cmd} type="button" onMouseDown={(e) => { e.preventDefault(); chooseSlash(c.cmd); }} className={`flex w-full items-center gap-2 px-3 py-2 text-left text-[11px] ${i === menuIndex ? "bg-hover text-ink-primary" : "text-ink-secondary"}`}>
                  <span className="font-semibold">{c.cmd}</span><span className="text-ink-muted">{c.help}</span>
                </button>
              ))}
              {mentions.map((m, i) => (
                <button key={`${m.kind}:${m.label}`} type="button" onMouseDown={(e) => { e.preventDefault(); chooseMention(m); }} className={`flex w-full items-center gap-2 px-3 py-2 text-left text-[11px] ${i === menuIndex ? "bg-hover text-ink-primary" : "text-ink-secondary"}`}>
                  <span className="uppercase text-[9px] text-ink-muted">{m.kind}</span><span className="truncate">{m.label}</span>
                </button>
              ))}
            </div>
          )}
          <input ref={fileRef} type="file" multiple className="hidden" onChange={onPickFiles} />
          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            onChange={(e) => { onInput(e.target.value); setMenuIndex(0); }}
            onKeyDown={keyDown}
            onPaste={onPaste}
            placeholder={`Message ${displaySpeaker}...`}
            className="w-full min-w-0 flex-1 resize-none self-center overflow-hidden border-0 bg-transparent px-3.5 py-3 font-mono text-sm leading-snug text-ink-primary outline-none placeholder-ink-dim"
          />
        </div>
        {/* One row at every width, collapsing by the strip's own width via
            container queries (composer-strip), not the viewport: attach, the
            icon-only agent-mode control and the model picker sit on the left,
            mic/send pin right — identical on phone and cramped desktop. */}
        <div className="composer-strip flex items-center gap-1.5 border-t border-subtle px-2.5 pb-2 pt-1 text-[10px] text-ink-muted">
          <button type="button" onClick={() => fileRef.current?.click()} title="Attach files" aria-label="Attach files" className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-ink-muted transition-colors hover:bg-hover hover:text-ink-primary md:h-7 md:w-7">
            <Paperclip className="h-4 w-4 md:h-3.5 md:w-3.5" />
          </button>
          {isAcp && modes.length ? (
            <AgentModePicker
              modes={modes}
              value={effectiveMode}
              disabled={providersDisabled}
              onChange={setAgentMode}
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
          />
          <div className="ml-auto flex items-center justify-end gap-1.5">
            {recording ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-red-500/50 px-2 py-0.5 text-[10px] text-red-500" data-testid="composer-recording" title="listening — click the mic again to finish">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" />
                {Math.floor(recElapsed / 60)}:{String(Math.floor(recElapsed) % 60).padStart(2, "0")}
              </span>
            ) : note || steerNote ? (
              <span className="hidden min-w-0 max-w-40 truncate text-[10px] text-ink-muted md:inline" title={note || steerNote}>{note || steerNote}</span>
            ) : null}
            <button type="button" onClick={recording ? stopRecording : () => void startRecording()} className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-hover hover:text-ink-primary md:h-8 md:w-8 ${recording ? "bg-red-500/15 text-red-500" : "text-ink-muted"}`} aria-label="Voice input" title={recording ? "Stop — finish dictation" : voiceLane === "backend" ? "Voice input — transcribe (configured STT lane)" : "Voice input — live dictation"}>
              <Mic className={`h-4 w-4 md:h-3.5 md:w-3.5 ${recording ? "animate-pulse" : ""}`} />
            </button>
            {sendButton}
          </div>
        </div>
      </form>
    </div>
  );
}
