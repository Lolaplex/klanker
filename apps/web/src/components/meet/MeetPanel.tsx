import { useCallback, useEffect, useRef, useState } from "react";
import { Archive, BellRing, FileText, Mic, MicOff, Play, RefreshCw, Search, Send, Square } from "lucide-react";
import { api, fetchArtifact } from "../../services/api";
import { listWorkspaceFiles } from "../../services/streamExtrasApi";
import type { ArtifactRef } from "../../types/klanker";
import type { KlankerInstance } from "../../types/klanker";

export interface MeetPanelProps {
  inst: KlankerInstance | null;
  workspaceId: string;
}

interface EarsStatus {
  engine?: boolean;
  engine_installed?: boolean;
  models_dir?: string;
  kws?: boolean;
  asr_streaming?: boolean;
  asr_offline?: boolean;
  vad?: boolean;
  keyword?: string;
  watch_enabled?: boolean;
  watch_running?: boolean;
  wake_running?: boolean;
  capture?: { running?: boolean; kind?: string; started_at?: number; seconds?: number; error?: string | null };
}

interface MeetingStatus {
  watch_running?: boolean;
  watch_enabled_config?: boolean;
  allowlist?: string[];
  active?: Array<{ process?: string; exe?: string; name?: string } | string>;
  recent_events?: Array<Record<string, unknown>>;
}

interface CaptureStatus {
  running?: boolean;
  kind?: string;
  seconds?: number;
  error?: string | null;
}

interface ListenStatus {
  running?: boolean;
  source?: string;
  emitted?: number;
  owns_capture?: boolean;
  error?: string | null;
}

interface TranscriptDelta {
  ts?: number;
  text?: string;
  speaker?: string;
  final?: boolean;
  capture_s?: number;
}

interface ArchivedResult {
  note?: string;
  wav?: string;
  artifacts?: Array<{ id?: string; name?: string; size?: number }>;
}

interface LoadedMeeting {
  path: string;
  title: string;
  audio?: string;
  duration?: string;
  speakers?: string;
  transcript: string;
}

interface InvokeResult<T> {
  provider_id?: string;
  output?: T;
}

type BoothTab = "transcript" | "summary" | "actions" | "ask";

const btn =
  "inline-flex min-h-9 items-center gap-1.5 rounded-md border border-subtle px-2.5 font-mono text-[11px] text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary disabled:opacity-40";
const card = "rounded-md border border-subtle bg-surface";
const label = "font-mono text-[10px] uppercase tracking-wider text-ink-dim";

function holderName(h: { process?: string; exe?: string; name?: string } | string): string {
  return typeof h === "string" ? h : h.process || h.exe || h.name || "unknown";
}

function fmtElapsed(s: number | undefined): string {
  const v = Math.max(0, Math.floor(s ?? 0));
  const m = Math.floor(v / 60);
  return `${m}:${String(v % 60).padStart(2, "0")}`;
}

function meetingTitle(path: string): string {
  const stem = path.split("/").pop() ?? path;
  return stem.replace(/\.md$/, "").replace(/-/g, " ");
}

/** Parse a meetings/*.md note (written by meeting.archive): title line,
 *  `- key:` metadata rows, and the `## Transcript` body. */
function parseMeetingNote(path: string, content: string): LoadedMeeting {
  const lines = content.split("\n");
  const title = (lines.find((l) => l.startsWith("# ")) ?? "").replace(/^#\s*/, "") || meetingTitle(path);
  const meta: Record<string, string> = {};
  for (const l of lines) {
    const m = /^- ([\w ]+):\s*(.*)$/.exec(l);
    if (m) meta[m[1].trim().toLowerCase()] = m[2].trim();
  }
  const ti = lines.findIndex((l) => l.trim().toLowerCase() === "## transcript");
  const transcript = ti >= 0 ? lines.slice(ti + 1).join("\n").trim() : "";
  return { path, title, audio: meta["audio"], duration: meta["duration"], speakers: meta["speakers"], transcript };
}

/** builtin.meet's booth — recording, live transcript, archive, and the
 *  past-meetings shelf over the kernel's ears pack. Every row is a
 *  capability.invoke call; unbound ears surfaces show the honest
 *  missing_capability error, never a faked state. */
export function MeetPanel({ inst, workspaceId }: MeetPanelProps) {
  const [ears, setEars] = useState<EarsStatus | null>(null);
  const [meeting, setMeeting] = useState<MeetingStatus | null>(null);
  const [events, setEvents] = useState<Array<Record<string, unknown>>>([]);
  const [wakeEvents, setWakeEvents] = useState<Array<Record<string, unknown>>>([]);
  const [capture, setCapture] = useState<CaptureStatus | null>(null);
  const [listen, setListen] = useState<ListenStatus | null>(null);
  const [wake, setWake] = useState<{ running?: boolean } | null>(null);
  const [deltas, setDeltas] = useState<TranscriptDelta[]>([]);
  const [transcript, setTranscript] = useState<{ path: string; text: string } | null>(null);
  const [archived, setArchived] = useState<ArchivedResult | null>(null);
  const [lastWav, setLastWav] = useState<string | null>(null);
  const [past, setPast] = useState<Array<{ path: string; name: string }>>([]);
  const [pastFilter, setPastFilter] = useState("");
  const [loaded, setLoaded] = useState<LoadedMeeting | null>(null);
  const [tab, setTab] = useState<BoothTab>("transcript");
  const [askText, setAskText] = useState("");
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [source, setSource] = useState<"loopback" | "mic">("loopback");
  const [meetTitle, setMeetTitle] = useState("");
  const [railW, setRailW] = useState(() => {
    try { return Math.min(420, Math.max(180, Number(localStorage.getItem("klanker:meet-rail-w")) || 230)); }
    catch { return 230; }
  });
  const railDragRef = useRef<{ startX: number; startW: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const mounted = useRef(true);
  const audioRef = useRef<string | null>(null);

  const onRailDragStart = (e: React.PointerEvent) => {
    e.preventDefault();
    let cur = railW;
    railDragRef.current = { startX: e.clientX, startW: railW };
    const move = (ev: PointerEvent) => {
      if (!railDragRef.current) return;
      // rail sits right of the handle: dragging left grows it
      cur = Math.min(420, Math.max(180, railDragRef.current.startW + (railDragRef.current.startX - ev.clientX)));
      setRailW(cur);
    };
    const up = () => {
      if (railDragRef.current) {
        try { localStorage.setItem("klanker:meet-rail-w", String(Math.round(cur))); } catch { /* storage optional */ }
      }
      railDragRef.current = null;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const invoke = useCallback(
    async <T,>(cap: string, params: Record<string, unknown> = {}): Promise<T> => {
      if (!inst) throw new Error("no instance");
      const res = await api.abiCall<InvokeResult<T>>(
        inst,
        "capability.invoke",
        { capability_id: cap, params },
        { workspace_id: workspaceId }
      );
      return (res?.output ?? (res as unknown as T)) as T;
    },
    [inst, workspaceId]
  );

  const refresh = useCallback(async () => {
    if (!inst) return;
    try {
      const [e, m, ev, c, td, wk, files] = await Promise.all([
        invoke<EarsStatus>("ears.status"),
        invoke<MeetingStatus>("meeting.status"),
        invoke<{ events?: Array<Record<string, unknown>> }>("meeting.events", { topic: "meeting.detected", n: 20 }),
        invoke<CaptureStatus>("ears.capture", { action: "status" }),
        invoke<{ events?: Array<Record<string, unknown>> }>("meeting.events", { topic: "transcript.delta", n: 80 }).catch(() => ({ events: [] })),
        invoke<{ events?: Array<Record<string, unknown>> }>("meeting.events", { topic: "wake.detected", n: 20 }).catch(() => ({ events: [] })),
        listWorkspaceFiles(inst, workspaceId, "meetings").catch(() => []),
      ]);
      let ls: ListenStatus | null = null;
      let ws: { running?: boolean } | null = null;
      try {
        ls = await invoke<ListenStatus>("stt.listen", { action: "status" });
      } catch {
        ls = null; // engine-gated verb — honest absent, not an error
      }
      try {
        ws = await invoke<{ running?: boolean }>("ears.wake", { action: "status" });
      } catch {
        ws = null;
      }
      if (!mounted.current) return;
      setEars(e);
      setMeeting(m);
      setEvents(ev.events ?? []);
      setCapture(c);
      setListen(ls);
      setWake(ws);
      setDeltas((td.events ?? []) as TranscriptDelta[]);
      setWakeEvents(wk.events ?? []);
      setPast(files.filter((f) => f.path.endsWith(".md")).map((f) => ({ path: f.path, name: meetingTitle(f.path) })).reverse());
      setUnavailable(null);
    } catch (e) {
      if (!mounted.current) return;
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("missing_capability") || msg.includes("no provider")) setUnavailable(msg);
      else setError(msg);
    }
  }, [inst, invoke, workspaceId]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const t = window.setInterval(() => void refresh(), capture?.running ? 1000 : 5000);
    return () => {
      mounted.current = false;
      window.clearInterval(t);
    };
  }, [refresh, capture?.running]);

  useEffect(() => () => {
    if (audioRef.current) URL.revokeObjectURL(audioRef.current);
  }, []);

  const act = useCallback(
    async (fn: () => Promise<unknown>) => {
      setBusy(true);
      setError(null);
      try {
        await fn();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
        void refresh();
      }
    },
    [refresh]
  );

  const loadMeeting = useCallback(
    (path: string) =>
      act(async () => {
        const res = await invoke<{ content?: string }>("files.read", { path, limit: 20000 });
        const note = parseMeetingNote(path, res?.content ?? "");
        setLoaded(note);
        setTranscript(null);
        setTab("transcript");
        setArchived(null);
      }),
    [act, invoke]
  );

  const playArtifact = useCallback(
    (id: string, name: string) =>
      act(async () => {
        if (!inst) return;
        const ref: ArtifactRef = { id, name, url: `/v1/workspaces/${workspaceId}/artifacts/${id}` };
        const res = await fetchArtifact(inst, ref);
        const blob = await res.blob();
        if (audioRef.current) URL.revokeObjectURL(audioRef.current);
        const url = URL.createObjectURL(blob);
        audioRef.current = url;
        setAudioUrl(url);
      }),
    [act, inst, workspaceId]
  );

  /** Route a prompt into the chat composer — the honest path for
   *  summary/actions/ask until a dedicated meeting-turn lane exists. */
  const sendToChat = useCallback((text: string) => {
    window.dispatchEvent(new CustomEvent("klanker:composer-set", { detail: { text } }));
    window.dispatchEvent(new Event("klanker:focus-composer"));
  }, []);

  const contextLine = useCallback(() => {
    if (loaded) return `@${loaded.path}`;
    if (archived?.note) return `@${archived.note}`;
    return "";
  }, [loaded, archived]);

  const inlineTranscript = useCallback(() => {
    const t = transcript?.text || loaded?.transcript || "";
    return t.slice(0, 6000);
  }, [transcript, loaded]);

  const watchRunning = meeting?.watch_running ?? ears?.watch_running ?? false;
  const capturing = capture?.running === true;
  const wakeRunning = wake?.running ?? false;

  const tabDefs: Array<{ id: BoothTab; label: string }> = [
    { id: "transcript", label: "Transcript" },
    { id: "summary", label: "Summary" },
    { id: "actions", label: "Action Items" },
    { id: "ask", label: "Ask Questions" },
  ];

  const llmCard = (prompt: string | null, cta: string) => (
    <div className={`${card} px-3 py-3`}>
      <p className="text-ink-secondary">
        No dedicated meeting-turn lane yet — the honest path is the chat session: the prompt lands in the composer
        with the meeting attached, and the model answers over it.
      </p>
      {prompt ? (
        <button type="button" className={`${btn} mt-2`} onClick={() => sendToChat(prompt)} data-testid="meet-send-chat">
          <Send className="h-3 w-3" /> {cta}
        </button>
      ) : (
        <p className="mt-2 text-ink-dim">load or finish a meeting first</p>
      )}
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3 font-mono text-[11px]" data-testid="meet-panel">
      {/* ── header ─────────────────────────────────────────── */}
      <div className="flex items-center gap-2">
        <BellRing className="h-4 w-4 text-ink-secondary" />
        <span className="text-[12px] font-semibold text-ink-primary">Meet</span>
        <span className="text-[10px] text-ink-dim">booth — detect → record → transcribe</span>
        {capturing && (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-red-500/50 px-2 py-0.5 text-red-500" data-testid="meet-rec-badge">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" />
            REC {fmtElapsed(capture?.seconds)}
          </span>
        )}
        {listen?.running && <span className="rounded-full border border-accent px-2 py-0.5 text-accent">live transcribe</span>}
        {wakeRunning && <span className="rounded-full border border-accent/60 px-2 py-0.5 text-accent">wake armed</span>}
        <div className="flex-1" />
        <button type="button" className={btn} onClick={() => void refresh()} disabled={busy} aria-label="Refresh">
          <RefreshCw className="h-3 w-3" />
        </button>
      </div>

      {unavailable && (
        <div className={`${card} mt-3 border-amber-500/45 px-3 py-2 text-amber-500`} role="alert">
          ears pack unavailable — {unavailable}
        </div>
      )}
      {error && (
        <div className={`${card} mt-3 border-red-500/45 px-3 py-2 text-red-500`} role="alert">
          {error}
        </div>
      )}

      <div className="mt-3 flex flex-col gap-3 lg:min-h-0 lg:flex-1 lg:flex-row">
        {/* ── booth (left) ─────────────────────────────────── */}
        <div className="flex min-w-0 flex-col gap-3 lg:min-h-0 lg:flex-1">
          {/* recording bar */}
          <div className={card}>
            <div className="flex flex-wrap items-center gap-2 px-3 py-2">
              {capturing ? (
                <>
                  <button
                    type="button"
                    className={btn}
                    disabled={busy}
                    data-testid="meet-capture-stop"
                    onClick={() =>
                      void act(async () => {
                        const res = await invoke<{ ok?: boolean; workspace_path?: string; seconds?: number }>(
                          "ears.capture",
                          { action: "stop" }
                        );
                        if (res?.workspace_path) setLastWav(res.workspace_path);
                      })
                    }
                  >
                    <Square className="h-3 w-3 fill-red-500 text-red-500" /> stop
                  </button>
                  <span className="inline-flex items-center gap-1.5 text-red-500" data-testid="meet-recording-hud">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" />
                    recording {source} — {(capture?.seconds ?? 0).toFixed(1)}s
                  </span>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className={btn}
                    disabled={busy || Boolean(unavailable)}
                    data-testid="meet-capture-start"
                    onClick={() => void act(() => invoke("ears.capture", { action: "start", source }))}
                  >
                    <Play className="h-3 w-3" /> record
                  </button>
                  <select
                    value={source}
                    onChange={(e) => setSource(e.target.value as "loopback" | "mic")}
                    disabled={capturing || busy}
                    className="rounded-md border border-subtle bg-surface px-1.5 py-1 font-mono text-[10px] text-ink-secondary"
                    aria-label="Capture source"
                  >
                    <option value="loopback">loopback (system mix)</option>
                    <option value="mic">mic</option>
                  </select>
                  <input
                    value={meetTitle}
                    onChange={(e) => setMeetTitle(e.target.value)}
                    placeholder="meeting name…"
                    aria-label="Meeting name"
                    className="w-36 rounded-md border border-subtle bg-surface px-2 py-1 font-mono text-[10px] text-ink-primary outline-none placeholder-ink-dim focus:border-strong"
                    data-testid="meet-title-input"
                  />
                  <span className="text-ink-dim">not recording{capture?.error ? ` — ${capture.error}` : ""}</span>
                </>
              )}
              <div className="flex-1" />
              <button
                type="button"
                className={btn}
                disabled={busy || Boolean(unavailable)}
                data-testid="meet-listen-toggle"
                title="Live transcript lane (streaming ASR → transcript.delta)"
                onClick={() =>
                  void act(() =>
                    invoke("stt.listen", { action: listen?.running ? "stop" : "start", source })
                  )
                }
              >
                <Mic className={`h-3 w-3 ${listen?.running ? "text-accent" : ""}`} />
                {listen?.running ? "stop live" : "live transcribe"}
              </button>
            </div>
            {(lastWav || audioUrl) && (
              <div className="flex flex-wrap items-center gap-2 border-t border-subtle px-3 py-2">
                {audioUrl ? (
                  <audio controls src={audioUrl} className="h-7 w-full max-w-md" data-testid="meet-player" />
                ) : (
                  <span className="truncate text-ink-secondary">{lastWav}</span>
                )}
                {lastWav && (
                  <button
                    type="button"
                    className={btn}
                    disabled={busy}
                    data-testid="meet-transcribe"
                    onClick={() =>
                      void act(async () => {
                        const res = await invoke<{ text?: string }>("stt.transcribe", { path: lastWav });
                        setTranscript({ path: lastWav, text: res?.text ?? "" });
                        setLoaded(null);
                        setTab("transcript");
                      })
                    }
                  >
                    transcribe
                  </button>
                )}
              </div>
            )}
          </div>

          {/* tabs */}
          <div className={`${card} flex flex-col lg:min-h-0 lg:flex-1`}>
            <div className="flex items-center gap-1 overflow-x-auto border-b border-subtle px-2 pt-1.5">
              {tabDefs.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  data-testid={`meet-tab-${t.id}`}
                  className={`shrink-0 whitespace-nowrap rounded-t-md border-b-2 px-3 pb-1.5 pt-1 text-[11px] transition-colors ${
                    tab === t.id
                      ? "border-accent text-ink-primary"
                      : "border-transparent text-ink-dim hover:text-ink-secondary"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <div className="p-3 lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
              {tab === "transcript" && (
                <>
                  {deltas.length > 0 || listen?.running ? (
                    <div data-testid="meet-live-transcript">
                      <span className={label}>
                        Live {listen?.running ? `— ${listen.emitted ?? 0} deltas` : `— ${deltas.length} deltas`}
                      </span>
                      <div className="mt-1.5 space-y-1">
                        {deltas.length === 0 ? (
                          <span className="text-ink-dim">listening…</span>
                        ) : (
                          deltas.map((d, i) => (
                            <div key={i} className="flex gap-2 text-ink-secondary">
                              <span className="shrink-0 text-accent">[{d.speaker ?? "SPEAKER"}]</span>
                              <span className={d.final ? "font-semibold" : ""}>{d.text}</span>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  ) : loaded ? (
                    <div data-testid="meet-transcript">
                      <div className="mb-2 flex items-center justify-between">
                        <span className={label}>{loaded.title}</span>
                        {loaded.duration && <span className="text-ink-dim">{loaded.duration}</span>}
                      </div>
                      {loaded.speakers && <div className="mb-2 text-ink-dim">speakers: {loaded.speakers}</div>}
                      <div className="whitespace-pre-wrap break-words text-ink-secondary">
                        {loaded.transcript || "(empty transcript)"}
                      </div>
                    </div>
                  ) : transcript ? (
                    <div data-testid="meet-transcript">
                      <div className="mb-2 flex items-center justify-between">
                        <span className={label}>Transcript — {transcript.path}</span>
                        <button
                          type="button"
                          className={btn}
                          disabled={busy}
                          data-testid="meet-archive"
                          onClick={() =>
                            void act(async () => {
                              const res = await invoke<ArchivedResult>("meeting.archive", {
                                wav: transcript.path,
                                transcript: transcript.text,
                                title: meetTitle || undefined,
                                duration_s: capture?.seconds,
                              });
                              setArchived(res);
                              const wavArt = (res?.artifacts ?? []).find((a) => (a.name ?? "").endsWith(".wav"));
                              if (wavArt?.id) void playArtifact(wavArt.id, wavArt.name ?? "meeting.wav");
                            })
                          }
                        >
                          <Archive className="h-3 w-3" /> archive meeting
                        </button>
                      </div>
                      <div className="whitespace-pre-wrap break-words text-ink-secondary">
                        {transcript.text || "(empty)"}
                      </div>
                      {archived && (
                        <div className="mt-2 border-t border-subtle pt-2" data-testid="meet-archived">
                          <span className={label}>Archived — {archived.note}</span>
                          {(archived.artifacts ?? []).map((a) => (
                            <div key={a.id} className="mt-1 flex items-center gap-2 text-ink-secondary">
                              <span className="text-accent">{a.id}</span>
                              <span>{a.name}</span>
                              <span className="text-ink-dim">{a.size} B</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="flex h-full items-center justify-center text-ink-dim">
                      record or pick a past meeting — the transcript lands here
                    </div>
                  )}
                </>
              )}
              {tab === "summary" &&
                llmCard(
                  contextLine() || inlineTranscript()
                    ? `${contextLine() ? `${contextLine()} ` : ""}summarize this meeting — key points, decisions, open questions.${
                        contextLine() ? "" : `\n\n${inlineTranscript()}`
                      }`
                    : null,
                  "summarize in chat"
                )}
              {tab === "actions" &&
                llmCard(
                  contextLine() || inlineTranscript()
                    ? `${contextLine() ? `${contextLine()} ` : ""}extract action items — owner, task, deadline if stated.${
                        contextLine() ? "" : `\n\n${inlineTranscript()}`
                      }`
                    : null,
                  "extract actions in chat"
                )}
              {tab === "ask" && (
                <div className="flex h-full flex-col gap-2">
                  {llmCard(
                    null,
                    ""
                  )}
                  <div className="flex items-center gap-2">
                    <input
                      value={askText}
                      onChange={(e) => setAskText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && askText.trim() && (contextLine() || inlineTranscript())) {
                          sendToChat(
                            `${contextLine() ? `${contextLine()} ` : ""}${askText.trim()}${
                              contextLine() ? "" : `\n\n${inlineTranscript()}`
                            }`
                          );
                          setAskText("");
                        }
                      }}
                      placeholder={contextLine() || inlineTranscript() ? "ask about this meeting…" : "load a meeting first"}
                      disabled={!contextLine() && !inlineTranscript()}
                      className="min-w-0 flex-1 rounded-md border border-subtle bg-surface px-2.5 py-1.5 font-mono text-[11px] text-ink-primary outline-none placeholder-ink-dim focus:border-strong"
                      data-testid="meet-ask-input"
                    />
                    <button
                      type="button"
                      className={btn}
                      disabled={!askText.trim() || (!contextLine() && !inlineTranscript())}
                      data-testid="meet-ask-send"
                      onClick={() => {
                        sendToChat(
                          `${contextLine() ? `${contextLine()} ` : ""}${askText.trim()}${
                            contextLine() ? "" : `\n\n${inlineTranscript()}`
                          }`
                        );
                        setAskText("");
                      }}
                    >
                      <Send className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* ── rail (right) — drag handle resizes, width persists ── */}
        <div
          className="hidden w-1.5 shrink-0 cursor-col-resize rounded-full bg-subtle transition-colors hover:bg-accent lg:block"
          onPointerDown={onRailDragStart}
          data-testid="meet-rail-resize"
          role="separator"
          aria-orientation="vertical"
          title="drag to resize"
        />
        <div
          className="flex flex-col gap-3 lg:min-h-0 lg:shrink-0 lg:w-[var(--meet-rail)]"
          style={{ "--meet-rail": `${railW}px` } as React.CSSProperties}
        >
          {/* past meetings */}
          <div className={`${card} flex flex-col lg:min-h-0 lg:flex-1`}>
            <div className="flex items-center justify-between border-b border-subtle px-3 py-2">
              <span className={label}>Past Meetings ({past.length})</span>
              <FileText className="h-3 w-3 text-ink-dim" />
            </div>
            <div className="border-b border-subtle px-2 py-1.5">
              <div className="flex items-center gap-1.5">
                <Search className="h-3 w-3 text-ink-dim" />
                <input
                  value={pastFilter}
                  onChange={(e) => setPastFilter(e.target.value)}
                  placeholder="search"
                  className="min-w-0 flex-1 bg-transparent font-mono text-[10px] text-ink-primary outline-none placeholder-ink-dim"
                  data-testid="meet-past-search"
                />
              </div>
            </div>
            <div className="max-h-72 overflow-y-auto lg:max-h-none lg:min-h-0 lg:flex-1" data-testid="meet-past-list">
              {past.filter((p) => !pastFilter || p.name.toLowerCase().includes(pastFilter.toLowerCase())).length === 0 ? (
                <div className="px-3 py-3 text-ink-dim">no archived meetings</div>
              ) : (
                past
                  .filter((p) => !pastFilter || p.name.toLowerCase().includes(pastFilter.toLowerCase()))
                  .map((p) => (
                    <button
                      key={p.path}
                      type="button"
                      onClick={() => void loadMeeting(p.path)}
                      className={`flex w-full flex-col gap-0.5 border-b border-subtle px-3 py-2 text-left transition-colors hover:bg-hover ${
                        loaded?.path === p.path ? "bg-hover" : ""
                      }`}
                    >
                      <span className="truncate text-ink-primary">{p.name}</span>
                      <span className="truncate text-[10px] text-ink-dim">{p.path}</span>
                    </button>
                  ))
              )}
            </div>
          </div>

          {/* detection */}
          <div className={card}>
            <div className="flex items-center justify-between border-b border-subtle px-3 py-2">
              <span className={label}>Detection</span>
              <button
                type="button"
                className={btn}
                disabled={busy || Boolean(unavailable)}
                data-testid="meet-watch-toggle"
                onClick={() =>
                  void act(() => invoke("meeting.watch", { action: watchRunning ? "stop" : "start" }))
                }
              >
                {watchRunning ? <MicOff className="h-3 w-3" /> : <Mic className="h-3 w-3" />}
                {watchRunning ? "stop" : "watch"}
              </button>
            </div>
            <div className="px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className={watchRunning ? "text-accent" : "text-ink-dim"}>
                  watcher {watchRunning ? "on" : "off"}
                </span>
                <span className="truncate text-ink-dim">
                  allowlist: {(meeting?.allowlist ?? []).join(", ") || "—"}
                </span>
              </div>
              <div className="mt-1.5" data-testid="meet-active-holders">
                {(meeting?.active ?? []).length === 0 ? (
                  <span className="text-ink-dim">no app holding the mic</span>
                ) : (
                  (meeting?.active ?? []).map((h, i) => (
                    <span key={i} className="mr-1.5 inline-flex items-center gap-1 rounded-full border border-accent px-2 py-0.5 text-accent">
                      <Mic className="h-3 w-3" />
                      {holderName(h)}
                    </span>
                  ))
                )}
              </div>
              {events.length > 0 && (
                <div className="mt-2 border-t border-subtle pt-2">
                  {events.slice(-3).reverse().map((ev, i) => (
                    <div key={i} className="mt-1 flex items-center gap-2 text-ink-secondary">
                      <span className="text-ink-dim">{String(ev.ts ? new Date(Number(ev.ts) * 1000).toLocaleTimeString() : "")}</span>
                      <span>{String(ev.kind ?? "event")}</span>
                      <span className="text-ink-dim">{String(ev.process ?? "")}</span>
                    </div>
                  ))}
                </div>
              )}
              {/* wake-word lane — live arm/disarm only; keyword setup is
                  agents-ears config, not a panel concern. */}
              <div className="mt-2 flex items-center gap-2 border-t border-subtle pt-2">
                <span className={label}>wake</span>
                <span className={wakeRunning ? "text-accent" : "text-ink-dim"}>{wakeRunning ? "armed" : "off"}</span>
                <span className="min-w-0 flex-1 truncate text-ink-dim" title={ears?.keyword || ""}>
                  {ears?.keyword || "—"}
                </span>
                <button
                  type="button"
                  className={btn}
                  disabled={busy || Boolean(unavailable)}
                  data-testid="meet-wake-toggle"
                  onClick={() =>
                    void act(async () => {
                      const res = await invoke<{ running?: boolean }>("ears.wake", {
                        action: wakeRunning ? "stop" : "start",
                        source: "mic",
                      });
                      setWake(res ?? null);
                    })
                  }
                >
                  {wakeRunning ? "disarm" : "arm"}
                </button>
              </div>
              {wakeEvents.length > 0 && (
                <div className="mt-1.5" data-testid="meet-wake-events">
                  {wakeEvents.slice(-2).reverse().map((ev, i) => (
                    <div key={i} className="mt-0.5 flex items-center gap-2 text-ink-secondary">
                      <span className="text-ink-dim">
                        {String(ev.ts ? new Date(Number(ev.ts) * 1000).toLocaleTimeString() : "")}
                      </span>
                      <span className="text-accent">wake</span>
                      <span className="text-ink-dim">{String(ev.keyword ?? ev.word ?? "")}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* engine */}
          <div className={card}>
            <div className="border-b border-subtle px-3 py-2">
              <span className={label}>Engine</span>
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-1 px-3 py-2 text-ink-dim">
              <span>sherpa {ears?.engine_installed ? "installed" : "absent"}</span>
              <span>kws {ears?.kws ? "ok" : "—"}</span>
              <span>asr.s {ears?.asr_streaming ? "ok" : "—"}</span>
              <span>asr.o {ears?.asr_offline ? "ok" : "—"}</span>
              <span>vad {ears?.vad ? "ok" : "—"}</span>
            </div>
            <div className="truncate border-t border-subtle px-3 py-1.5 text-[10px] text-ink-dim">
              {ears?.models_dir || "models unconfigured"}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
