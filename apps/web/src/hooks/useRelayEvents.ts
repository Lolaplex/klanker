import { useEffect, useRef } from "react";
import type { KlankerInstance, ProcessStatus, RelayEvent } from "../types/klanker";
import { api } from "../services/api";

type RelayEventListener = (event: RelayEvent) => void;

const fanoutListeners = new Set<RelayEventListener>();

/** In-process fan-out for events already received by the single app-level SSE
 *  client. Hooks that need a narrow kind (for example `run.started` on the
 *  open chat) subscribe here instead of opening a second relay stream. */
export function subscribeRelayEventFanout(listener: RelayEventListener): () => void {
  fanoutListeners.add(listener);
  return () => fanoutListeners.delete(listener);
}

function publishRelayEventFanout(event: RelayEvent): void {
  for (const listener of fanoutListeners) {
    try {
      listener(event);
    } catch {
      // One consumer must never break the shared invalidation stream.
    }
  }
}

/**
 * Subscribe to the active instance's authenticated `/v1/events` SSE stream
 * over streaming fetch (so Desktop Bearer and PWA HttpOnly cookie auth work
 * identically). Reconnects with jittered exponential backoff on transient errors.
 * The latest monotonic event id is sent back as `after=` on every reconnect,
 * so the relay replay ring fills the gap instead of dropping invalidations.
 */
export function useRelayEvents(args: {
  activeInstance: KlankerInstance | null;
  status: ProcessStatus | null;
  onEvent: (event: RelayEvent) => void;
  /** Stream health signal (klanker#169 U15): true once events flow, false
   *  while backing off/reconnecting — consumers throttle their focus
   *  polling while the push channel is alive. */
  onHealth?: (healthy: boolean) => void;
}): void {
  const { activeInstance, status, onEvent, onHealth } = args;
  const cbRef = useRef(onEvent);
  cbRef.current = onEvent;
  const healthRef = useRef(onHealth);
  healthRef.current = onHealth;
  const instId = activeInstance?.id;

  useEffect(() => {
    const inst = activeInstance;
    if (!inst || status?.state !== "running") return;
    let stop = false;
    let attempt = 0;
    let timer = 0;
    let ctrl: AbortController | null = null;
    let lastEventId = 0;
    const seenEventFrames = new Set<string>();
    const seenEventOrder: string[] = [];
    const rememberEventFrame = (key: string) => {
      seenEventFrames.add(key);
      seenEventOrder.push(key);
      if (seenEventOrder.length > 1024) {
        const oldest = seenEventOrder.shift();
        if (oldest) seenEventFrames.delete(oldest);
      }
    };

    const connect = async () => {
      if (stop) return;
      ctrl = new AbortController();
      try {
        await api.openRelayEvents(
          inst,
          ctrl.signal,
          (ev) => {
            // Any syntactically valid frame proves the push channel is alive,
            // even when it is only replay overlap we deliberately suppress.
            attempt = 0;
            healthRef.current?.(true);
            const numericId = Number(ev.id || 0);
            if (Number.isFinite(numericId) && numericId > 0) {
              // Replay after a malformed/expired cursor may overlap. Dedupe
              // exact frames instead of blindly trusting the integer: after a
              // relay restart the seq space resets, and a lower-but-different
              // id is a new event that must not be swallowed.
              const frameKey = `${numericId}:${ev.kind}:${ev.ts}:${JSON.stringify(ev.payload || {})}`;
              if (numericId <= lastEventId && seenEventFrames.has(frameKey)) return;
              rememberEventFrame(frameKey);
              lastEventId = numericId;
            }
            publishRelayEventFanout(ev);
            cbRef.current(ev);
          },
          "",
          lastEventId || ""
        );
      } catch {
        // Closed by abort or transient drop; backoff below handles reconnect.
      }
      if (stop) return;
      healthRef.current?.(false);
      attempt += 1;
      const baseMs = Math.min(30_000, 1_000 * Math.pow(2, Math.min(attempt, 5)));
      const jitterMs = Math.floor(Math.random() * 600);
      timer = window.setTimeout(() => void connect(), baseMs + jitterMs);
    };

    void connect();
    return () => {
      stop = true;
      if (timer) window.clearTimeout(timer);
      ctrl?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instId, status?.state, activeInstance?.secret]);
}
