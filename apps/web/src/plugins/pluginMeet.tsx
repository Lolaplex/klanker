import React from "react";

/** Meeting notes / record / transcribe / summary surface (klanker#302).
 *  Wired to the agents-ears topic contract: `meeting.detected` /
 *  `transcript.delta`. Lazy-loaded only — zero heavy deps. */

export interface TranscriptDelta {
  seq: number;
  speaker?: string;
  text: string;
  ts: number;
  final?: boolean;
}

export interface MeetingState {
  detected: boolean;
  recording: boolean;
  startedAt: number | null;
  deltas: TranscriptDelta[];
  summary: string;
}

export const INITIAL_MEETING_STATE: MeetingState = {
  detected: false,
  recording: false,
  startedAt: null,
  deltas: [],
  summary: "",
};

/** Fold a `transcript.delta` event into meeting state — pure, testable. */
export function applyTranscriptDelta(state: MeetingState, delta: TranscriptDelta): MeetingState {
  // Replace a non-final delta at the same seq, append otherwise — live
  // captioning semantics where partial hypotheses self-correct.
  const existing = state.deltas.findIndex((d) => d.seq === delta.seq);
  const deltas = existing >= 0
    ? state.deltas.map((d, i) => (i === existing ? delta : d))
    : [...state.deltas, delta];
  return { ...state, deltas };
}

/** Fold a `meeting.detected` event — pure, testable. */
export function applyMeetingDetected(state: MeetingState, detected: boolean, ts: number): MeetingState {
  if (detected && !state.detected) {
    return { ...state, detected: true, startedAt: state.startedAt ?? ts };
  }
  if (!detected) {
    return { ...state, detected: false, recording: false };
  }
  return state;
}

export function transcriptText(deltas: TranscriptDelta[]): string {
  return deltas
    .filter((d) => d.final !== false)
    .map((d) => (d.speaker ? `${d.speaker}: ${d.text}` : d.text))
    .join("\n");
}

function RecordingHud({ startedAt, paused }: { startedAt: number; paused?: boolean }) {
  const [, force] = React.useReducer((x: number) => x + 1, 0);
  React.useEffect(() => {
    const timer = window.setInterval(force, 1000);
    return () => window.clearInterval(timer);
  }, []);
  const elapsed = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const mm = String(Math.floor(elapsed / 60)).padStart(2, "0");
  const ss = String(elapsed % 60).padStart(2, "0");
  return (
    <div className="flex items-center gap-2 rounded-full border border-strong bg-main px-3 py-1" data-testid="recording-hud">
      <span className={`h-2 w-2 rounded-full ${paused ? "bg-ink-muted" : "animate-pulse bg-red-500"}`} />
      <span className="font-mono text-[11px] text-ink">{mm}:{ss}</span>
      <span className="text-[10px] uppercase tracking-wider text-ink-muted">{paused ? "paused" : "recording"}</span>
    </div>
  );
}

export default function PluginMeet({
  state = INITIAL_MEETING_STATE,
  onStartRecording,
  onStopRecording,
  onSummarize,
}: {
  state?: MeetingState;
  onStartRecording?: () => void;
  onStopRecording?: () => void;
  onSummarize?: () => void;
}) {
  const finalDeltas = state.deltas.filter((d) => d.final !== false);
  return (
    <div className="flex h-full flex-col gap-3 p-3" data-testid="plugin-meet">
      <div className="flex items-center justify-between">
        <h2 className="text-[14px] font-medium text-ink">Meetings</h2>
        {state.recording && state.startedAt != null && <RecordingHud startedAt={state.startedAt} />}
      </div>

      {!state.detected && !state.recording && (
        <div className="flex flex-col items-start gap-2 rounded-lg border border-strong bg-panel p-4" data-testid="meet-idle">
          <span className="text-[12px] text-ink-muted">
            No meeting detected. Start recording manually or wait for a calendar-detected call.
          </span>
          <button
            type="button"
            className="rounded-md border border-strong px-3 py-1 text-[12px] hover:bg-main"
            onClick={onStartRecording}
            data-testid="meet-start"
          >
            Start recording
          </button>
        </div>
      )}

      {state.recording && (
        <button
          type="button"
          className="self-start rounded-md border border-strong px-3 py-1 text-[12px] hover:bg-main"
          onClick={onStopRecording}
          data-testid="meet-stop"
        >
          Stop recording
        </button>
      )}

      {finalDeltas.length > 0 && (
        <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto rounded-lg border border-strong bg-main p-3" data-testid="meet-transcript">
          <span className="font-mono text-[10px] uppercase tracking-wider text-ink-muted">transcript</span>
          {finalDeltas.map((d) => (
            <div key={d.seq} className="flex gap-2 text-[12px]">
              {d.speaker && <span className="w-20 shrink-0 font-medium text-ink">{d.speaker}</span>}
              <span className="text-ink-muted">{d.text}</span>
            </div>
          ))}
        </div>
      )}

      {finalDeltas.length > 0 && !state.recording && (
        <button
          type="button"
          className="self-start rounded-md border border-strong px-3 py-1 text-[12px] hover:bg-main"
          onClick={onSummarize}
          data-testid="meet-summarize"
        >
          Summarize
        </button>
      )}

      {state.summary && (
        <div className="rounded-lg border border-strong bg-panel p-3" data-testid="meet-summary">
          <span className="font-mono text-[10px] uppercase tracking-wider text-ink-muted">summary</span>
          <p className="mt-1 whitespace-pre-wrap text-[12px] text-ink">{state.summary}</p>
        </div>
      )}
    </div>
  );
}
