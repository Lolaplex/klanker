/**
 * Resumable chat turn stream (mobile-safe).
 *
 * A phone that backgrounds the PWA, locks the screen or switches network
 * kills the SSE fetch ("Load failed", "network error") or silently
 * suspends it, while the relay keeps running the turn (agents-relay#64).
 * Instead of turning a transport failure into an "Error executing turn"
 * bubble, the client re-attaches to the same run via `/v1/runs/stream`
 * (which replays the buffered events from the start) and keeps
 * streaming. Only real turn failures (a server `error` event, a non-
 * transport HTTP status on the initial POST) surface as errors.
 */

import { t } from "./i18n";

export type TurnEvent = {
  type: "turn_reset" | (string & {});
  text?: string;
  run?: string;
  session?: string;
  user_id?: string;
  returncode?: number;
  id?: string;
  approval_id?: string;
  status?: string;
  tool?: string;
  args_preview?: string;
  ok?: boolean;
  duration_ms?: number;
  result_preview?: string;
  error?: string;
  tokens_in?: number;
  tokens_out?: number;
  est_cost_usd?: number;
  cost_usd?: number;
  model?: string;
  tier?: "fast" | "agent" | "deep" | string | number;
  mode?: string;
  /** Team speaker claim on live stream frames. */
  persona?: string;
  /** Older relay frames nest message metadata on custom speaker frames. */
  metadata?: unknown;
  round?: number;
  position?: number;
  quantum?: number;
  stall_score?: number;
  progress_rounds?: number;
  before_tokens?: number;
  after_tokens?: number;
  messages_compacted?: number;
  /** Artifact frames (klanker#219): single ref on "artifact", lists on
   *  "artifacts"/"tool_end"/"trailer". Untrusted wire shape — narrow
   *  through artifactsFromTurnEvent. */
  artifact?: unknown;
  artifacts?: unknown;
  /** Set when a frame is published again for the activity machine.
   *  The chat and the cache already applied the original frame. */
  activityOnly?: boolean;
};

export const TURN_EVENT_NAME = "klanker:turn-event";

export type CheckpointTelemetry = {
  round: number;
  quantum: number;
  stall_score: number;
  progress_rounds: number;
  status: string;
};

export type CompactionTelemetry = {
  tier: number;
  before_tokens: number;
  after_tokens: number;
  messages_compacted: number;
};

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Narrow one LoopGovernor checkpoint frame. Malformed frames stay invisible. */
export function checkpointFromTurnEvent(ev: TurnEvent): CheckpointTelemetry | null {
  if (ev.type !== "checkpoint") return null;
  const round = finiteNumber(ev.round);
  if (round === null) return null;
  return {
    round,
    quantum: finiteNumber(ev.quantum) ?? 0,
    stall_score: finiteNumber(ev.stall_score) ?? 0,
    progress_rounds: finiteNumber(ev.progress_rounds) ?? 0,
    status: typeof ev.status === "string" ? ev.status : "",
  };
}

/** Narrow one context-compaction frame. */
export function compactionFromTurnEvent(ev: TurnEvent): CompactionTelemetry | null {
  if (ev.type !== "compaction") return null;
  const before = finiteNumber(ev.before_tokens);
  const after = finiteNumber(ev.after_tokens);
  const compacted = finiteNumber(ev.messages_compacted);
  if (before === null && after === null && compacted === null) return null;
  return {
    tier: finiteNumber(ev.tier) ?? 0,
    before_tokens: before ?? 0,
    after_tokens: after ?? 0,
    messages_compacted: compacted ?? 0,
  };
}

function sameCheckpoint(a: CheckpointTelemetry | undefined, b: CheckpointTelemetry): boolean {
  return !!a
    && a.round === b.round
    && a.quantum === b.quantum
    && a.stall_score === b.stall_score
    && a.progress_rounds === b.progress_rounds
    && a.status === b.status;
}

/** Apply governor telemetry to exactly one assistant-message object.
 *  Returning the same object for a repeated checkpoint lets memoized message
 *  rendering skip the update; unrelated messages are never cloned. */
export function applyTurnTelemetry<T extends { checkpoint?: CheckpointTelemetry; compaction_count?: number }>(
  message: T,
  ev: TurnEvent,
): T {
  const checkpoint = checkpointFromTurnEvent(ev);
  if (checkpoint) {
    return sameCheckpoint(message.checkpoint, checkpoint) ? message : { ...message, checkpoint };
  }
  if (compactionFromTurnEvent(ev)) {
    return { ...message, compaction_count: (message.compaction_count || 0) + 1 };
  }
  return message;
}

/** Speaker persona carried by a live team frame, or "" when the frame is
 *  unattributed. String ids win; object claims accept their stable id/name. */
export function turnEventPersona(ev: TurnEvent): string {
  const read = (value: unknown): string => {
    if (typeof value === "string") return value.trim();
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const row = value as Record<string, unknown>;
      return String(row.id ?? row.persona ?? row.name ?? "").trim();
    }
    return "";
  };
  const direct = read(ev.persona);
  if (direct) return direct;
  const metadata = ev.metadata && typeof ev.metadata === "object" && !Array.isArray(ev.metadata)
    ? ev.metadata as Record<string, unknown>
    : undefined;
  return read(metadata?.persona);
}

export type SteerTurnEvent = TurnEvent & { type: "steer"; text: string };

/** Narrow the relay's typed mid-turn steer frame. Unknown/malformed frames
 *  stay invisible instead of painting empty confirmation chrome. */
export function asSteerEvent(ev: TurnEvent): SteerTurnEvent | null {
  return ev.type === "steer" && typeof ev.text === "string" && ev.text.trim()
    ? (ev as SteerTurnEvent)
    : null;
}

/** Side-channel for UI-only trace affordances. App.tsx stays backward
 * compatible while ChatConsole can observe the typed U13 frames passing
 * through the resumable transport. */
export function publishTurnEvent(ev: TurnEvent): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<TurnEvent>(TURN_EVENT_NAME, { detail: ev }));
}

/** The server reported the turn itself failed (SSE `error` event). */
export class TurnError extends Error {}

/** The client lost the stream (stall, background resume, early EOF). */
export class StreamLost extends Error {}

const STATUS_RE = /^(\d{3})(?::|$)/;

/** HTTP status carried by api.ts stream errors ("502: ..."), else null. */
export function httpStatusOf(e: unknown): number | null {
  const msg = e instanceof Error ? e.message : String(e ?? "");
  const m = STATUS_RE.exec(msg.trim());
  return m ? Number(m[1]) : null;
}

export type LeaseConflict = { runId: string | null };

function errorPayload(e: unknown): Record<string, unknown> | null {
  const payload = (e as { payload?: unknown } | null)?.payload;
  return payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
}

/** A 409 lease/busy rejection is not a failed turn: another run already owns
 *  the session. Extract the relay's active run id when it disclosed one. */
export function leaseConflictOf(e: unknown): LeaseConflict | null {
  if (httpStatusOf(e) !== 409) return null;
  const payload = errorPayload(e);
  const msg = `${e instanceof Error ? e.message : String(e)} ${String(payload?.error || "")}`.toLowerCase();
  if (!msg.includes("lease_held") && !msg.includes("busy") && !msg.includes("active run")) return null;
  const raw = payload?.active_run_id ?? payload?.run_id ?? payload?.run;
  return { runId: typeof raw === "string" && raw ? raw : null };
}

/** Transport-level failure: the turn may well still be running. */
export function isTransportError(e: unknown, reattaching = false): boolean {
  if (e instanceof TurnError) return false;
  if (e instanceof StreamLost) return true;
  const status = httpStatusOf(e);
  if (status === null) return true; // TypeError "Load failed" / "Failed to fetch" / abort
  // A gateway hiccup while re-attaching is retryable; on the initial POST
  // a status means the turn was rejected (or never started).
  return reattaching && status >= 500;
}

/** Lets the UI force a re-attach (e.g. on visibility regain). */
export class Kicker {
  private reject: ((e: Error) => void) | null = null;

  arm(): Promise<never> {
    return new Promise<never>((_, reject) => {
      this.reject = reject;
    });
  }

  kick(reason = "stream resumed after background"): void {
    const r = this.reject;
    this.reject = null;
    r?.(new StreamLost(reason));
  }

  disarm(): void {
    this.reject = null;
  }
}

export type ResumableOpts = {
  open: () => AsyncIterable<TurnEvent>;
  reattach: (runId?: string | null) => AsyncIterable<TurnEvent>;
  /** delta/status/trailer events (attach/start are swallowed). */
  onEvent: (ev: TurnEvent) => void;
  /** Called before a re-attach replay: drop the partial reply. */
  onReset: () => void;
  onStatus: (s: string | null) => void;
  /** Initial POST lost the lease race; the client should restore its draft
   *  and drop the optimistic bubble while we attach the owning run. */
  onLeaseConflict?: () => void;
  idleMs: number;
  maxReattach: number;
  kicker?: Kicker;
  waitVisible?: () => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  /** The user pressed stop: the closing stream is the end, not a lost line. */
  stopped?: () => boolean;
  /** Asked before each re-attach. A clear "no" ends the wait at once; a
   *  failing question counts as one more lost attempt. */
  stillRunning?: () => Promise<boolean>;
};

/** A re-attach answers with its first frame right away; a longer silence
 *  means the line is dead, not that the model is thinking. */
const REATTACH_FIRST_MS = 10_000;

/** "done" = trailer seen; "detached" = run no longer attachable (or
 *  retries exhausted): the caller reconciles from session history. */
export type ResumableResult = "done" | "detached" | "stopped";

async function consume(source: AsyncIterable<TurnEvent>, o: ResumableOpts, firstMs = o.idleMs): Promise<ResumableResult> {
  const it = source[Symbol.asyncIterator]();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let waitMs = firstMs;
  try {
    for (;;) {
      const racers: Promise<IteratorResult<TurnEvent>>[] = [
        it.next(),
        new Promise<never>((_, reject) => {
          idleTimer = setTimeout(
            () => reject(new StreamLost(`stream stalled (no events for ${Math.round(waitMs / 1000)}s)`)),
            waitMs
          );
        }),
      ];
      if (o.kicker) racers.push(o.kicker.arm());
      const next = await Promise.race(racers);
      clearTimeout(idleTimer);
      waitMs = o.idleMs;
      if (next.done) throw new StreamLost("stream ended before the turn finished");
      const ev = next.value;
      if (!ev || ev.type === "attach" || ev.type === "start") continue;
      if (ev.type === "error") {
        publishTurnEvent(ev);
        o.onEvent(ev);
        throw new TurnError(ev.text || "turn failed");
      }
      if (ev.type === "run_canceled") return "stopped";
      if (ev.type === "run_orphaned") return "detached"; // its process is gone
      publishTurnEvent(ev);
      o.onEvent(ev);
      if (ev.type === "trailer" || ev.type === "queued") return "done";
    }
  } finally {
    clearTimeout(idleTimer);
    o.kicker?.disarm();
    // Best effort: release the dead reader; never await a hung fetch.
    try {
      void it.return?.();
    } catch {
      /* ignore */
    }
  }
}

export async function runResumableTurn(o: ResumableOpts): Promise<ResumableResult> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let source = o.open();
  let attempts = 0;
  for (;;) {
    try {
      const end = await consume(source, o, attempts > 0 ? Math.min(REATTACH_FIRST_MS, o.idleMs) : o.idleMs);
      if (attempts > 0) o.onStatus(null);
      return end;
    } catch (e) {
      if (o.stopped?.()) return "stopped";
      const reattaching = attempts > 0;
      if (!reattaching) {
        const lease = leaseConflictOf(e);
        if (lease) {
          attempts += 1;
          o.onStatus(t("Live reply running on server — reattaching…"));
          o.onLeaseConflict?.();
          o.onReset();
          source = o.reattach(lease.runId);
          continue;
        }
      }
      if (reattaching && httpStatusOf(e) === 404) return "detached"; // run ended / reaped
      if (!isTransportError(e, reattaching)) throw e;
      if (attempts >= o.maxReattach) return "detached";
      attempts += 1;
      o.onStatus(t("connection lost — reattaching…"));
      if (o.waitVisible) await o.waitVisible();
      await sleep(Math.min(8_000, 1_000 * 2 ** (attempts - 1)));
      if (o.stopped?.()) return "stopped";
      if (o.stillRunning) {
        const running = await Promise.race([
          o.stillRunning().catch(() => null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), REATTACH_FIRST_MS)),
        ]);
        if (o.stopped?.()) return "stopped";
        if (running === false) return "detached";
      }
      o.onReset();
      source = o.reattach();
    }
  }
}
