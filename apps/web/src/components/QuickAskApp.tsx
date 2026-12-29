import { randomUuid } from "../lib/uuid";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Mic, RotateCcw, SlidersHorizontal, Volume2, X } from "lucide-react";
import { api, caps, desktopLocalInstance, localInstance } from "../services/api";
import {
  DESKTOP_EVENTS,
  beginOverlayDrag,
  endOverlayDrag,
  hideQuickAsk,
  listenDesktopEvent,
  openMainSession,
  setOverlayHeight,
} from "../services/desktopApi";
import { ambientCaptureContext, ambientStopSpeech } from "../ambient/ambientBridge";
import { speakVoice, transcribeVoice } from "../services/streamExtrasApi";
import type { KlankerInstance, WorkspaceRow } from "../types/klanker";
import { mintSessionId } from "../chatBuckets";
import {
  AMBIENT_SHORTCUTS,
  ambientContextLabel,
  buildAmbientPrompt,
  sanitizeAmbientContext,
  type AmbientContext,
  type AmbientSpeechState,
  type AmbientTurnMode,
} from "../ambient/ambientState";
import { KlankerMark } from "./KlankerMark";
import { MarkdownMessage } from "./MarkdownMessage";
import { CopyButton } from "./CopyButton";
import { Select } from "./ui/Select";

const DEFAULT_PERSONA = "default";
const LS_WS = "klanker.quickask.workspace";
const LS_PERSONA = "klanker.quickask.persona";
const HISTORY_CAP = 20;

function stored(key: string): string {
  try {
    return (localStorage.getItem(key) || "").trim();
  } catch {
    return "";
  }
}

function store(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface HistoryTurn {
  question: string;
  answer: string;
  error?: string | null;
}

export function QuickAskApp() {
  const [inst, setInst] = useState<KlankerInstance>(() => (caps.spawn ? desktopLocalInstance() : localInstance()));
  const [workspaces, setWorkspaces] = useState<WorkspaceRow[]>([]);
  const [personas, setPersonas] = useState<{ id: string; name?: string; role?: string }[]>([]);
  const [workspace, setWorkspace] = useState("");
  const [persona, setPersona] = useState(DEFAULT_PERSONA);
  const [session, setSession] = useState("");
  const [input, setInput] = useState("");
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState("");
  const [history, setHistory] = useState<HistoryTurn[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [context, setContext] = useState<AmbientContext | null>(null);
  const [targetsOpen, setTargetsOpen] = useState(false);
  const [speech, setSpeech] = useState<AmbientSpeechState>("idle");
  const [dictationNote, setDictationNote] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const activeRunRef = useRef("");
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recorderStreamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const speechGenRef = useRef(0);

  const focusInput = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  const resizeInput = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, []);

  useEffect(() => {
    resizeInput();
  }, [input, resizeInput]);

  // The window is non-resizable: the document is content-sized and reports
  // its height to the shell, which clamps it into [108, 640] (dumbo parity).
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const report = () => void setOverlayHeight(Math.ceil(root.getBoundingClientRect().height));
    report();
    const observer = new ResizeObserver(report);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  // Keep the tail of the continuum visible as it grows.
  useEffect(() => {
    const el = transcriptRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [question, answer, history, status, error]);

  // --- ambient speech -------------------------------------------------------

  const stopSpeaking = useCallback(() => {
    speechGenRef.current += 1;
    const el = audioRef.current;
    if (el) {
      try { el.pause(); } catch { /* already stopped */ }
      audioRef.current = null;
    }
    try {
      if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    } catch { /* no synthesis engine */ }
    void ambientStopSpeech();
    setSpeech((cur) => (cur === "speaking" ? "idle" : cur));
  }, []);

  const readAloud = useCallback(async () => {
    if (speech === "speaking") {
      stopSpeaking();
      return;
    }
    const selection = (() => {
      try { return (window.getSelection()?.toString() || "").trim(); } catch { return ""; }
    })();
    const lastAnswer = answer.trim() || (history.length ? history[history.length - 1].answer.trim() : "");
    const text = selection || lastAnswer;
    if (!text) return;
    const gen = speechGenRef.current + 1;
    speechGenRef.current = gen;
    setSpeech("speaking");
    const finish = () => {
      if (speechGenRef.current === gen) setSpeech("idle");
    };
    try {
      const blob = await speakVoice(inst, text).catch(() => null);
      if (speechGenRef.current !== gen) return;
      if (blob) {
        const url = URL.createObjectURL(blob);
        const el = new Audio(url);
        audioRef.current = el;
        el.onended = () => {
          URL.revokeObjectURL(url);
          if (audioRef.current === el) audioRef.current = null;
          finish();
        };
        await el.play().catch(() => {});
        return;
      }
      if ("speechSynthesis" in window) {
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.onend = finish;
        utterance.onerror = finish;
        window.speechSynthesis.speak(utterance);
        return;
      }
      setSpeech("idle");
    } catch {
      finish();
    }
  }, [speech, stopSpeaking, inst, answer, history]);

  // --- ambient dictation ----------------------------------------------------

  const stopRecorderStream = useCallback(() => {
    const stream = recorderStreamRef.current;
    recorderStreamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch { /* already stopped */ }
      }
    }
  }, []);

  const stopDictation = useCallback(() => {
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder && recorder.state !== "inactive") {
      try { recorder.stop(); } catch { /* already stopped */ }
    } else {
      stopRecorderStream();
    }
  }, [stopRecorderStream]);

  const toggleDictation = useCallback(async () => {
    if (speech === "dictating") {
      stopDictation();
      return;
    }
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder !== "function") {
      setDictationNote("dictation unavailable here");
      return;
    }
    setDictationNote(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recorderStreamRef.current = stream;
      chunksRef.current = [];
      const recorder = new MediaRecorder(stream);
      recorderRef.current = recorder;
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        const chunks = chunksRef.current;
        chunksRef.current = [];
        stopRecorderStream();
        setSpeech((cur) => (cur === "dictating" ? "idle" : cur));
        if (!chunks.length) return;
        const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
        void (async () => {
          const result = await transcribeVoice(inst, blob).catch((e) => ({ ok: false as const, unavailable: false, error: errorText(e) }));
          if (!result.ok) {
            setDictationNote(result.unavailable ? "dictation unavailable on this host" : result.error || "transcription failed");
            return;
          }
          const text = (result.text || "").trim();
          if (!text) return;
          setInput((cur) => `${cur}${cur && !cur.endsWith(" ") ? " " : ""}${text}`);
          focusInput();
        })();
      };
      recorder.start();
      setSpeech("dictating");
    } catch (e) {
      stopRecorderStream();
      setDictationNote(errorText(e));
    }
  }, [speech, stopDictation, stopRecorderStream, inst, focusInput]);

  // --- context capture: strictly on explicit summon --------------------------

  const captureAmbientContext = useCallback(() => {
    void ambientCaptureContext().then((raw) => {
      if (!raw) return;
      const clean = sanitizeAmbientContext({
        selectionText: raw.selectionText || raw.selection_text,
        windowTitle: raw.windowTitle || raw.window_title,
        sourceApp: raw.sourceApp || raw.source_app,
      });
      if (clean) setContext(clean);
    });
  }, []);

  useEffect(() => {
    focusInput();
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listenDesktopEvent(DESKTOP_EVENTS.quickAskOpen, () => {
      captureAmbientContext();
      window.setTimeout(focusInput, 0);
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [focusInput, captureAmbientContext]);

  const loadPersonas = useCallback(async (active: KlankerInstance, ws: string, preferred = "") => {
    try {
      const rows = await api.listPersonas(active, ws);
      const next = rows.length ? rows : [{ id: DEFAULT_PERSONA }];
      setPersonas(next);
      const pick = next.find((p) => p.id === preferred)?.id || next.find((p) => p.id === DEFAULT_PERSONA)?.id || next[0].id;
      setPersona(pick);
    } catch {
      setPersonas([{ id: DEFAULT_PERSONA }]);
      setPersona(DEFAULT_PERSONA);
    }
  }, []);

  useEffect(() => {
    let dead = false;
    const boot = async () => {
      let active = inst;
      try {
        if (caps.spawn) {
          const booted = await api.desktopBootstrap();
          active = booted.instance;
          if (dead) return;
          setInst(active);
        }
        const rows = await api.listWorkspaces(active);
        if (dead) return;
        setWorkspaces(rows);
        const preferred = stored(LS_WS);
        const ws = rows.find((w) => w.id === preferred)?.id || rows[0]?.id || "";
        setWorkspace(ws);
        if (ws) await loadPersonas(active, ws, stored(LS_PERSONA));
        else {
          setPersonas([]);
          setPersona("");
        }
      } catch (e) {
        if (!dead) setError(errorText(e));
      }
    };
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    let bootStarted = false;
    const startBoot = () => {
      if (bootStarted) return;
      bootStarted = true;
      void boot();
    };
    if (caps.spawn) {
      // Boot immediately: the first open event can fire before this lazy chunk
      // has mounted its listener. The event remains a backup trigger.
      void listenDesktopEvent(DESKTOP_EVENTS.quickAskOpen, startBoot).then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      });
    }
    startBoot();
    captureAmbientContext();
    return () => {
      dead = true;
      cancelled = true;
      unlisten?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const resetConversation = useCallback(() => {
    activeRunRef.current = "";
    setSession("");
    setQuestion("");
    setAnswer("");
    setHistory([]);
    setStatus(null);
    setError(null);
    setStreaming(false);
  }, []);

  const chooseWorkspace = (id: string) => {
    setWorkspace(id);
    store(LS_WS, id);
    resetConversation();
    setInput("");
    void loadPersonas(inst, id);
  };

  const choosePersona = (id: string) => {
    setPersona(id);
    store(LS_PERSONA, id);
    resetConversation();
  };

  const submit = async (mode: AmbientTurnMode = "short") => {
    const text = input.trim();
    if (!text || streaming || !workspace) return;
    const prompt = buildAmbientPrompt(text, mode, context);
    const targetSession = session || mintSessionId();
    const run = randomUuid().replace(/-/g, "");
    activeRunRef.current = run;
    if (question) {
      setHistory((cur) => [...cur.slice(-(HISTORY_CAP - 1)), { question, answer, error }]);
    }
    setSession(targetSession);
    setQuestion(text);
    setInput("");
    setAnswer("");
    setStatus(null);
    setError(null);
    setStreaming(true);
    try {
      for await (const ev of api.streamChat(inst, {
        text: prompt,
        run,
        session: targetSession,
        workspace: workspace || undefined,
        persona: persona || undefined,
        turn_mode: "auto",
      })) {
        if (activeRunRef.current !== run) return;
        if (ev.type === "delta" && ev.text) {
          setAnswer((cur) => cur + ev.text);
        } else if (ev.type === "status" && ev.text) {
          setStatus(ev.text);
        } else if (ev.type === "error") {
          setError(ev.text || "turn failed");
        } else if (ev.type === "trailer") {
          if (ev.session) setSession(ev.session);
          if (ev.returncode && ev.returncode !== 0) setError(`turn exited ${ev.returncode}`);
        }
      }
    } catch (e) {
      if (activeRunRef.current === run) setError(errorText(e));
    } finally {
      if (activeRunRef.current === run) {
        activeRunRef.current = "";
        setStreaming(false);
        setStatus(null);
      }
    }
  };

  const newConversation = () => {
    resetConversation();
    setInput("");
    focusInput();
  };

  const openInMain = () => {
    if (!session || !workspace) return;
    void openMainSession({ workspace, persona, session });
  };

  // Global ambient shortcuts: Escape stops speech first, then clears/hides;
  // Ctrl+Shift+Space toggles dictation, Alt+Shift+S toggles read-aloud.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === " " && event.ctrlKey && event.shiftKey) {
        event.preventDefault();
        void toggleDictation();
        return;
      }
      if ((event.key === "S" || event.key === "s") && event.altKey && event.shiftKey) {
        event.preventDefault();
        void readAloud();
        return;
      }
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (speech === "speaking") stopSpeaking();
      else if (speech === "dictating") stopDictation();
      else if (input) setInput("");
      else void hideQuickAsk();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [input, speech, stopSpeaking, stopDictation, toggleDictation, readAloud]);

  const hasTranscript = !!(question || answer || error || history.length);
  const busyLabel = streaming ? status || "thinking…" : null;

  const renderTurn = (q: string, a: string, err: string | null | undefined, key: string, live: boolean) => (
    <div key={key} className="space-y-4">
      {q && (
        <div>
          <div className="mb-1 text-[10px] uppercase tracking-wider text-ink-dim">you</div>
          <div className="whitespace-pre-wrap text-[13px] leading-relaxed text-ink-primary">{q}</div>
        </div>
      )}
      <div>
        <div className="mb-1 flex items-center gap-2 text-[10px] uppercase tracking-wider text-ink-dim">
          <span>klanker</span>
          {live && busyLabel && <span className="normal-case tracking-normal text-ink-muted">{busyLabel}</span>}
        </div>
        {a ? (
          <MarkdownMessage text={a} />
        ) : err ? null : live ? (
          <div className="text-[13px] text-ink-muted">{busyLabel || "thinking…"}</div>
        ) : null}
        {err && <div className="mt-2 text-[12px] text-danger">{err}</div>}
      </div>
    </div>
  );

  return (
    <div ref={rootRef} className="w-screen overflow-hidden bg-main text-ink-primary">
      <div data-testid="ambient-pill" className="flex flex-col overflow-hidden rounded-2xl border border-subtle bg-surface shadow-2xl">
        <div
          data-tauri-drag-region
          className="flex h-12 shrink-0 cursor-grab items-center gap-2 border-b border-subtle px-3"
          onPointerDown={() => void beginOverlayDrag()}
          onPointerUp={() => void endOverlayDrag()}
        >
          <div data-tauri-drag-region className="flex min-w-0 items-center gap-2">
            <KlankerMark size={18} />
            <span data-tauri-drag-region className="text-[10px] uppercase tracking-[0.18em] text-ink-muted">quick ask</span>
          </div>
          <div className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-2">
            {targetsOpen && (
              <>
                <div className="w-28 max-w-32">
                  <Select
                    value={workspace}
                    onChange={chooseWorkspace}
                    options={workspaces.map((w) => ({ value: w.id, label: w.label || w.id }))}
                    ariaLabel="Workspace"
                    variant="compact"
                  />
                </div>
                <div className="w-28 max-w-32">
                  <Select
                    value={persona}
                    onChange={choosePersona}
                    options={personas.map((p) => ({ value: p.id, label: p.name || p.id }))}
                    ariaLabel="Klanker"
                    variant="compact"
                  />
                </div>
              </>
            )}
            <button
              type="button"
              onClick={() => setTargetsOpen((v) => !v)}
              className="inline-flex h-8 items-center gap-1 rounded-md border border-subtle bg-elevated px-2 text-[11px] text-ink-secondary hover:border-strong hover:text-ink-primary"
              aria-label="Toggle target selector"
              aria-expanded={targetsOpen}
              title={`${workspace || "workspace"} · ${persona || "klanker"}`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={openInMain}
              disabled={!session}
              className="inline-flex h-8 items-center gap-1 rounded-md border border-subtle bg-elevated px-2 text-[11px] text-ink-secondary hover:border-strong hover:text-ink-primary disabled:opacity-40"
              aria-label="Open in main"
            >
              <ArrowUpRight className="h-3.5 w-3.5" />
              Open in main
            </button>
            <button
              type="button"
              onClick={() => void hideQuickAsk()}
              className="inline-flex h-8 items-center gap-1 rounded-md border border-subtle bg-elevated px-2 text-[11px] text-ink-muted hover:border-strong hover:text-ink-primary"
              aria-label="Close quick ask"
              title="Esc"
            >
              <X className="h-3.5 w-3.5" />
              Esc
            </button>
          </div>
        </div>

        {context && (
          <div className="flex shrink-0 items-center gap-2 border-b border-subtle px-3 py-1.5">
            <span
              data-testid="ambient-context-pill"
              className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-subtle bg-elevated px-2.5 py-1 text-[10px] text-ink-secondary"
              title={context.selectionText || context.windowTitle || "attached context"}
            >
              <span className="min-w-0 truncate">{ambientContextLabel(context)}</span>
              <button
                type="button"
                onClick={() => setContext(null)}
                aria-label="Dismiss attached context"
                className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full text-ink-dim hover:text-ink-primary"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </span>
          </div>
        )}

        <div ref={transcriptRef} className="max-h-[420px] scroll-smooth overflow-y-auto px-5 py-4">
          {hasTranscript ? (
            <div className="space-y-4">
              {history.map((turn, i) => renderTurn(turn.question, turn.answer, turn.error, `h${i}`, false))}
              {(question || answer || error) ? renderTurn(question, answer, error, "live", true) : null}
              {!streaming && (answer || session) && (
                <div className="flex items-center gap-2 border-t border-subtle pt-3">
                  <CopyButton text={answer} label="Copy answer" borderless />
                  <button
                    type="button"
                    onClick={openInMain}
                    disabled={!session}
                    className="inline-flex h-8 items-center gap-1 rounded-md border border-subtle bg-elevated px-2.5 text-[11px] text-ink-secondary hover:border-strong hover:text-ink-primary disabled:opacity-40"
                  >
                    <ArrowUpRight className="h-3.5 w-3.5" />
                    Open in full app
                  </button>
                  <button
                    type="button"
                    onClick={newConversation}
                    className="inline-flex h-8 items-center gap-1 rounded-md border border-subtle bg-elevated px-2.5 text-[11px] text-ink-secondary hover:border-strong hover:text-ink-primary"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    New
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="flex min-h-16 items-center justify-center">
              <div className="text-center">
                <div className="text-[13px] text-ink-secondary">Ask klanker anything.</div>
                <div className="mt-1 text-[11px] text-ink-dim">enter short · shift+enter detailed · esc close</div>
                {error && <div className="mt-2 text-[11px] text-danger">{error}</div>}
              </div>
            </div>
          )}
        </div>

        <form
          className="shrink-0 border-t border-subtle p-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit("short");
          }}
        >
          <div className="flex items-end gap-2">
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void submit(e.shiftKey ? "detailed" : "short");
                }
              }}
              rows={1}
              placeholder={workspace ? "Ask klanker…" : "Resolving workspace…"}
              aria-label="Quick ask prompt"
              disabled={!workspace}
              className="max-h-32 min-w-0 flex-1 resize-none rounded-md border border-subtle bg-elevated px-3 py-2 text-[13px] text-ink-primary outline-none placeholder:text-ink-dim hover:border-strong focus:border-strong"
            />
            <button
              type="button"
              onClick={() => void toggleDictation()}
              aria-label={speech === "dictating" ? "Stop dictation" : "Start dictation"}
              aria-pressed={speech === "dictating"}
              title={`Dictate (${AMBIENT_SHORTCUTS.dictate})`}
              className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border transition-colors ${
                speech === "dictating"
                  ? "border-strong bg-active text-ink-primary"
                  : "border-subtle bg-elevated text-ink-secondary hover:border-strong hover:text-ink-primary"
              }`}
            >
              <Mic className={`h-4 w-4 ${speech === "dictating" ? "animate-pulse" : ""}`} />
            </button>
            <button
              type="button"
              onClick={() => void readAloud()}
              aria-label={speech === "speaking" ? "Stop reading aloud" : "Read aloud"}
              aria-pressed={speech === "speaking"}
              title={`Read aloud (${AMBIENT_SHORTCUTS.readAloud})`}
              className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border transition-colors ${
                speech === "speaking"
                  ? "border-strong bg-active text-ink-primary"
                  : "border-subtle bg-elevated text-ink-secondary hover:border-strong hover:text-ink-primary"
              }`}
            >
              <Volume2 className={`h-4 w-4 ${speech === "speaking" ? "animate-pulse" : ""}`} />
            </button>
          </div>
          {dictationNote && <div className="mt-1.5 px-1 text-[10px] text-ink-dim">{dictationNote}</div>}
        </form>
      </div>
    </div>
  );
}
