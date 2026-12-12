import { useCallback, useEffect, useRef, useState } from "react";
import { Mic, MicOff, PhoneCall, Play, RefreshCw, Square } from "lucide-react";
import { api } from "../../services/api";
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
  capture?: { running?: boolean; kind?: string; started_at?: number; seconds?: number; error?: string | null };
}

interface MeetingStatus {
  watch_running?: boolean;
  watch_enabled_config?: boolean;
  allowlist?: string[];
  active?: Array<{ process?: string; exe?: string; name?: string } | string>;
  recent_events?: Array<Record<string, unknown>>;
}

interface MeetingEvents {
  events?: Array<Record<string, unknown>>;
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

interface InvokeResult<T> {
  provider_id?: string;
  output?: T;
}

const btn =
  "inline-flex min-h-9 items-center gap-1.5 rounded-md border border-subtle px-2.5 font-mono text-[11px] text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary disabled:opacity-40";
const card = "rounded-md border border-subtle bg-surface";
const label = "font-mono text-[10px] uppercase tracking-wider text-ink-dim";

function holderName(h: { process?: string; exe?: string; name?: string } | string): string {
  return typeof h === "string" ? h : h.process || h.exe || h.name || "unknown";
}

/** builtin.meet's tab — meeting detection + capture over the kernel's
 *  ears pack (meeting.watch/status/events, ears.capture, stt.transcribe).
 *  Every row is a capability.invoke call; unbound ears surfaces show the
 *  honest missing_capability error, never a faked state. */
export function MeetPanel({ inst, workspaceId }: MeetPanelProps) {
  const [ears, setEars] = useState<EarsStatus | null>(null);
  const [meeting, setMeeting] = useState<MeetingStatus | null>(null);
  const [events, setEvents] = useState<Array<Record<string, unknown>>>([]);
  const [capture, setCapture] = useState<CaptureStatus | null>(null);
  const [listen, setListen] = useState<ListenStatus | null>(null);
  const [deltas, setDeltas] = useState<TranscriptDelta[]>([]);
  const [transcript, setTranscript] = useState<{ path: string; text: string } | null>(null);
  const [archived, setArchived] = useState<ArchivedResult | null>(null);
  const [lastWav, setLastWav] = useState<string | null>(null);
  const [source, setSource] = useState<"loopback" | "mic">("loopback");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const mounted = useRef(true);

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
      const [e, m, ev, c, td] = await Promise.all([
        invoke<EarsStatus>("ears.status"),
        invoke<MeetingStatus>("meeting.status"),
        invoke<MeetingEvents>("meeting.events", { topic: "meeting.detected", n: 20 }),
        invoke<CaptureStatus>("ears.capture", { action: "status" }),
        invoke<MeetingEvents>("meeting.events", { topic: "transcript.delta", n: 80 }).catch(() => ({ events: [] })),
      ]);
      let ls: ListenStatus | null = null;
      try {
        ls = await invoke<ListenStatus>("stt.listen", { action: "status" });
      } catch {
        ls = null; // engine-gated verb — honest absent, not an error
      }
      if (!mounted.current) return;
      setEars(e);
      setMeeting(m);
      setEvents(ev.events ?? []);
      setCapture(c);
      setListen(ls);
      setDeltas((td.events ?? []) as TranscriptDelta[]);
      setUnavailable(null);
    } catch (e) {
      if (!mounted.current) return;
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("missing_capability") || msg.includes("no provider")) setUnavailable(msg);
      else setError(msg);
    }
  }, [inst, invoke]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const t = window.setInterval(() => void refresh(), capture?.running ? 1000 : 5000);
    return () => {
      mounted.current = false;
      window.clearInterval(t);
    };
  }, [refresh, capture?.running]);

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

  const watchRunning = meeting?.watch_running ?? ears?.watch_running ?? false;
  const capturing = capture?.running === true;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 font-mono text-[11px]" data-testid="meet-panel">
      <div className="flex items-center gap-2">
        <PhoneCall className="h-4 w-4 text-ink-secondary" />
        <span className="text-[12px] font-semibold text-ink-primary">Meet</span>
        <span className="text-[10px] text-ink-dim">detection → capture → transcript</span>
        <div className="flex-1" />
        <button type="button" className={btn} onClick={() => void refresh()} disabled={busy} aria-label="Refresh">
          <RefreshCw className="h-3 w-3" />
        </button>
      </div>

      {unavailable && (
        <div className={`${card} border-amber-500/45 px-3 py-2 text-amber-500`} role="alert">
          ears pack unavailable — {unavailable}
        </div>
      )}
      {error && (
        <div className={`${card} border-red-500/45 px-3 py-2 text-red-500`} role="alert">
          {error}
        </div>
      )}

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
            {watchRunning ? "stop watch" : "start watch"}
          </button>
        </div>
        <div className="px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className={watchRunning ? "text-accent" : "text-ink-dim"}>
              watcher {watchRunning ? "on" : "off"}
            </span>
            <span className="text-ink-dim">
              allowlist: {(meeting?.allowlist ?? []).join(", ") || "—"}
            </span>
          </div>
          <div className="mt-1.5" data-testid="meet-active-holders">
            {(meeting?.active ?? []).length === 0 ? (
              <span className="text-ink-dim">no app holding the mic right now</span>
            ) : (
              (meeting?.active ?? []).map((h, i) => (
                <span key={i} className="mr-2 inline-flex items-center gap-1 rounded-full border border-accent px-2 py-0.5 text-accent">
                  <Mic className="h-3 w-3" />
                  {holderName(h)}
                </span>
              ))
            )}
          </div>
          {events.length > 0 && (
            <div className="mt-2 border-t border-subtle pt-2">
              <span className={label}>Recent events</span>
              {events.slice(-5).reverse().map((ev, i) => (
                <div key={i} className="mt-1 flex items-center gap-2 text-ink-secondary">
                  <span className="text-ink-dim">{String(ev.ts ? new Date(Number(ev.ts) * 1000).toLocaleTimeString() : "")}</span>
                  <span>{String(ev.kind ?? "event")}</span>
                  <span className="text-ink-dim">{String(ev.process ?? "")}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className={card}>
        <div className="flex items-center justify-between border-b border-subtle px-3 py-2">
          <span className={label}>Capture</span>
          <div className="flex items-center gap-2">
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
            {capturing ? (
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
                <Square className="h-3 w-3 text-red-500" />
                stop
              </button>
            ) : (
              <button
                type="button"
                className={btn}
                disabled={busy || Boolean(unavailable)}
                data-testid="meet-capture-start"
                onClick={() => void act(() => invoke("ears.capture", { action: "start", source }))}
              >
                <Play className="h-3 w-3" />
                record
              </button>
            )}
          </div>
        </div>
        <div className="px-3 py-2">
          {capturing ? (
            <div className="flex items-center gap-2 text-accent" data-testid="meet-recording-hud">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" />
              recording {source} — {(capture?.seconds ?? 0).toFixed(1)}s
            </div>
          ) : (
            <span className="text-ink-dim">not recording{capture?.error ? ` — ${capture.error}` : ""}</span>
          )}
          {lastWav && (
            <div className="mt-2 flex items-center gap-2 border-t border-subtle pt-2">
              <span className="truncate text-ink-secondary">{lastWav}</span>
              <button
                type="button"
                className={btn}
                disabled={busy}
                data-testid="meet-transcribe"
                onClick={() =>
                  void act(async () => {
                    const res = await invoke<{ text?: string }>("stt.transcribe", { path: lastWav });
                    setTranscript({ path: lastWav, text: res?.text ?? "" });
                  })
                }
              >
                transcribe
              </button>
            </div>
          )}
        </div>
      </div>

      {(deltas.length > 0 || listen?.running) && (
        <div className={card}>
          <div className="border-b border-subtle px-3 py-2">
            <span className={label}>
              Live transcript {listen?.running ? `— listening (${listen.emitted ?? 0} deltas)` : `— ${deltas.length} deltas`}
            </span>
          </div>
          <div className="max-h-48 overflow-y-auto px-3 py-2" data-testid="meet-live-transcript">
            {deltas.length === 0 ? (
              <span className="text-ink-dim">listening…</span>
            ) : (
              deltas.map((d, i) => (
                <div key={i} className="flex gap-2 text-ink-secondary">
                  <span className="shrink-0 text-ink-dim">[{d.speaker ?? "SPEAKER"}]</span>
                  <span className={d.final ? "font-semibold" : ""}>{d.text}</span>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {transcript && (
        <div className={card}>
          <div className="flex items-center justify-between border-b border-subtle px-3 py-2">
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
                    duration_s: capture?.seconds,
                  });
                  setArchived(res);
                })
              }
            >
              archive meeting
            </button>
          </div>
          <div className="whitespace-pre-wrap break-words px-3 py-2 text-ink-secondary" data-testid="meet-transcript">
            {transcript.text || "(empty)"}
          </div>
        </div>
      )}

      {archived && (
        <div className={`${card} border-accent/40`}>
          <div className="border-b border-subtle px-3 py-2">
            <span className={label}>Archived — {archived.note}</span>
          </div>
          <div className="px-3 py-2 text-ink-secondary" data-testid="meet-archived">
            {(archived.artifacts ?? []).map((a) => (
              <div key={a.id} className="flex items-center gap-2">
                <span className="text-accent">{a.id}</span>
                <span>{a.name}</span>
                <span className="text-ink-dim">{a.size} B</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className={card}>
        <div className="border-b border-subtle px-3 py-2">
          <span className={label}>Engine</span>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 px-3 py-2 text-ink-dim">
          <span>sherpa {ears?.engine_installed ? "installed" : "absent"}</span>
          <span>kws {ears?.kws ? "ok" : "—"} ({ears?.keyword || "—"})</span>
          <span>asr.stream {ears?.asr_streaming ? "ok" : "—"}</span>
          <span>asr.offline {ears?.asr_offline ? "ok" : "—"}</span>
          <span>vad {ears?.vad ? "ok" : "—"}</span>
          <span className="truncate">models {ears?.models_dir || "unconfigured"}</span>
        </div>
      </div>
    </div>
  );
}
