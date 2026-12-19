import React from "react";

/** DAW-lite record/edit/export surface (klanker#308) — `media.audio.record`
 *  / `media.audio.edit`, timeline trim markers, export to workspace blobs.
 *  Lazy-loaded only. */

export interface AudioClip {
  clip_id: string;
  name: string;
  duration_ms: number;
  sample_rate?: number;
  blob_digest?: string;
}

export interface TrimMarkers {
  in_ms: number;
  out_ms: number;
}

export function clampTrim(markers: TrimMarkers, durationMs: number): TrimMarkers {
  const inMs = Math.max(0, Math.min(markers.in_ms, durationMs));
  const outMs = Math.max(inMs, Math.min(markers.out_ms, durationMs));
  return { in_ms: inMs, out_ms: outMs };
}

export function trimDuration(markers: TrimMarkers): number {
  return Math.max(0, markers.out_ms - markers.in_ms);
}

export function formatMs(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const mm = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const ss = String(totalSec % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

export default function PluginAudioBooth({
  clips,
  activeClip,
  recording = false,
  onRecord,
  onStopRecord,
  onTrim,
  onExport,
}: {
  clips: AudioClip[];
  activeClip?: string;
  recording?: boolean;
  onRecord?: () => void;
  onStopRecord?: () => void;
  onTrim?: (clipId: string, markers: TrimMarkers) => void;
  onExport?: (clipId: string, markers: TrimMarkers) => void;
}) {
  const active = clips.find((c) => c.clip_id === activeClip) ?? clips[0] ?? null;
  const [markers, setMarkers] = React.useState<TrimMarkers>(() => ({
    in_ms: 0,
    out_ms: active?.duration_ms ?? 0,
  }));

  React.useEffect(() => {
    if (active) setMarkers({ in_ms: 0, out_ms: active.duration_ms });
  }, [active?.clip_id]); // eslint-disable-line react-hooks/exhaustive-deps

  const pct = (ms: number) => (active && active.duration_ms > 0 ? (ms / active.duration_ms) * 100 : 0);

  return (
    <div className="flex h-full flex-col gap-3 p-3" data-testid="plugin-audio-booth">
      <div className="flex items-center justify-between">
        <h2 className="text-[14px] font-medium text-ink">Audio Booth</h2>
        {recording ? (
          <button
            type="button"
            className="flex items-center gap-2 rounded-md border border-strong px-3 py-1 text-[12px] hover:bg-panel"
            onClick={onStopRecord}
            data-testid="booth-stop"
          >
            <span className="h-2 w-2 animate-pulse rounded-full bg-red-500" />
            stop
          </button>
        ) : (
          <button
            type="button"
            className="rounded-md border border-strong px-3 py-1 text-[12px] hover:bg-panel"
            onClick={onRecord}
            data-testid="booth-record"
          >
            record
          </button>
        )}
      </div>

      <div className="flex flex-col gap-1" data-testid="booth-clips">
        {clips.map((clip) => (
          <div
            key={clip.clip_id}
            className={`flex items-center justify-between rounded-md border px-3 py-1.5 ${
              active?.clip_id === clip.clip_id ? "border-ink bg-panel" : "border-strong bg-main"
            }`}
            data-clip={clip.clip_id}
          >
            <span className="truncate text-[12px] text-ink">{clip.name}</span>
            <span className="font-mono text-[10px] text-ink-muted">{formatMs(clip.duration_ms)}</span>
          </div>
        ))}
        {clips.length === 0 && (
          <span className="text-[12px] text-ink-muted">no clips yet — hit record</span>
        )}
      </div>

      {active && (
        <div className="flex flex-col gap-2" data-testid="booth-timeline">
          <span className="font-mono text-[10px] uppercase tracking-wider text-ink-muted">
            timeline · {active.name}
          </span>
          <div className="relative h-10 overflow-hidden rounded-md border border-strong bg-main">
            {/* selection region between the trim markers */}
            <div
              className="absolute top-0 h-full bg-panel"
              style={{ left: `${pct(markers.in_ms)}%`, width: `${pct(markers.out_ms) - pct(markers.in_ms)}%` }}
              data-testid="trim-region"
            />
            <div
              className="absolute top-0 h-full w-0.5 bg-ink"
              style={{ left: `${pct(markers.in_ms)}%` }}
              data-testid="trim-in"
            />
            <div
              className="absolute top-0 h-full w-0.5 bg-ink"
              style={{ left: `${pct(markers.out_ms)}%` }}
              data-testid="trim-out"
            />
          </div>
          <div className="flex items-center gap-2 font-mono text-[10px] text-ink-muted">
            <label>
              in{" "}
              <input
                type="number"
                className="w-16 rounded-sm border border-strong bg-panel px-1"
                value={markers.in_ms}
                onChange={(e) => {
                  const next = clampTrim({ ...markers, in_ms: Number(e.target.value) || 0 }, active.duration_ms);
                  setMarkers(next);
                  onTrim?.(active.clip_id, next);
                }}
                data-testid="trim-in-input"
              />
            </label>
            <label>
              out{" "}
              <input
                type="number"
                className="w-16 rounded-sm border border-strong bg-panel px-1"
                value={markers.out_ms}
                onChange={(e) => {
                  const next = clampTrim({ ...markers, out_ms: Number(e.target.value) || 0 }, active.duration_ms);
                  setMarkers(next);
                  onTrim?.(active.clip_id, next);
                }}
                data-testid="trim-out-input"
              />
            </label>
            <span data-testid="trim-duration">selection {formatMs(trimDuration(markers))}</span>
          </div>
          <button
            type="button"
            className="self-start rounded-md border border-strong px-3 py-1 text-[12px] hover:bg-panel"
            onClick={() => onExport?.(active.clip_id, markers)}
            data-testid="booth-export"
          >
            export to workspace blobs
          </button>
        </div>
      )}
    </div>
  );
}
