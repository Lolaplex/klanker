import { useEffect, useRef, useState } from "react";
import type { ChatMessage, KlankerInstance } from "../types/klanker";
import { api } from "../services/api";
import type { ChatBucket, DeskChat, TurnBusy } from "../chatBuckets";
import { busyForChat, clipTitle, mapChat } from "../chatBuckets";
import { attachSessionArtifacts, eventsToMessages, mergeMessages } from "../chatSync";
import { fetchSWR, onSWRInvalidation, peekSWR, subscribeSWR } from "../services/swrCache";
import { sessionEventsKey } from "../services/sessionCache";
import { httpStatusOf, publishTurnEvent } from "../turnStream";
import { subscribeRelayEventFanout } from "./useRelayEvents";

/** Trace rows that say whether a turn is still open. */
const TURN_EVENT_TYPES = new Set(["message", "tool_call", "file_edit"]);

/**
 * Session history sync for the open chat: reconcile against server trace
 * events on open + visibility regain, attach the relay SSE fan-out while a
 * foreign turn runs (klanker#92), and a cheap tail-ts poll (12s, 2s while
 * remote-active) that only pulls events when the tail actually moved.
 */
export function useChatSync(args: {
  activeInstance: KlankerInstance | null;
  openChat: DeskChat | null;
  selKey: string;
  selWs: string;
  selPersona: string;
  setChats: React.Dispatch<React.SetStateAction<Record<string, ChatBucket>>>;
  turnBusyRef: React.MutableRefObject<Record<string, TurnBusy>>;
  evCache: React.MutableRefObject<Map<string, ChatMessage[]>>;
  setSessionTitles: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  /** Status line scoped per busyKey (ws::session) — parallel turns must
   *  not overwrite each other's progress. */
  setStreamStatus: (key: string, s: string | null) => void;
}): { remoteActive: boolean; remoteActiveRef: React.MutableRefObject<boolean> } {
  const {
    activeInstance, openChat, selKey, selWs, selPersona,
    setChats, turnBusyRef, evCache, setSessionTitles, setStreamStatus,
  } = args;
  const [remoteActive, setRemoteActive] = useState(false);
  const remoteActiveRef = useRef(false);
  /** Session-detail top-level artifacts keyed by events cache key. The SWR
   *  cache shape stays the plain events array (sidebar prefetch shares it),
   *  so the detail fetcher parks the artifact list here for processEvents. */
  const detailArtifactsRef = useRef<Map<string, unknown>>(new Map());

  // Session history: reconcile the open chat with server trace events when it
  // is opened and whenever the app regains visibility. Stranded optimistic
  // bubbles (dead mobile streams) heal here; prefetched events (sidebar
  // titles) serve as the cache; failures stay retryable.
  useEffect(() => {
    const inst = activeInstance;
    const chat = openChat;
    if (!inst || !chat || !chat.session) return;
    if (!selWs || !selPersona) return;
    const ws = selWs;
    const persona = selPersona;
    const key = selKey;
    const chatId = chat.id;
    const session = chat.session;
    const ck = `${ws} ${persona} ${session}`;
    remoteActiveRef.current = false;
    setRemoteActive(false);
    const apply = (restored: ChatMessage[]) => {
      setChats((prev) =>
        mapChat(prev, key, chatId, (item) => {
          if (busyForChat(turnBusyRef.current, chatId)) return item;
          const next = mergeMessages(item.messages, restored);
          return next === item.messages ? item : { ...item, messages: next };
        })
      );
      const first = restored.find((m) => m.role === "user")?.content;
      if (first) setSessionTitles((prev) => (prev[ck] ? prev : { ...prev, [ck]: clipTitle(first) }));
    };
    const eventsKey = sessionEventsKey(inst.id, ws, persona, session);
    let streamedTurnEnd = false;
    // /v1/runs/active is authoritative. The trace heuristic alone races a
    // just-registered run whose first trace row has not landed yet, and a
    // quiet long-running turn may emit no trace rows for minutes.
    let authoritativeActive = false;
    let authoritativeSince = 0;
    let ignoreTraceActive = false;
    const clearRemoteActive = () => {
      ignoreTraceActive = true;
      authoritativeActive = false;
      remoteActiveRef.current = false;
      setRemoteActive(false);
    };
    const confirmNoActiveRun = async () => {
      if (!authoritativeActive) return;
      try {
        const active = await api.getActiveRun(inst, { workspace: ws, persona, session });
        if (!active) clearRemoteActive();
      } catch {
        clearRemoteActive();
      }
    };
    const processEvents = (events: NonNullable<Awaited<ReturnType<typeof api.sessionEvents>>>) => {
      // A foreign turn is in flight when the newest trace event is anything
      // but an assistant message (user msg awaiting reply, tool_call, …) and
      // is recent. Stale tails don't pretend a dead turn still runs.
      // Bookkeeping rows (route.decided, memory_context, llm_call, …) land
      // after the answer too and must not reopen a finished turn.
      const lastEv = [...events].reverse().find((ev) => TURN_EVENT_TYPES.has(String(ev.type)));
      const lastTs = lastEv ? Date.parse(String(lastEv.ts || "")) : NaN;
      const settled =
        !lastEv || (lastEv.type === "message" && lastEv.metadata?.role === "assistant");
      if (
        authoritativeActive &&
        settled &&
        Number.isFinite(lastTs) &&
        lastTs >= authoritativeSince - 1_000
      ) {
        authoritativeActive = false;
      }
      const active = authoritativeActive || (!ignoreTraceActive && !settled && Number.isFinite(lastTs) && Date.now() - lastTs < 120_000);
      const wasRemote = remoteActiveRef.current;
      remoteActiveRef.current = active;
      setRemoteActive(active);
      if (!wasRemote && active) streamedTurnEnd = false;
      if (
        wasRemote &&
        !active &&
        settled &&
        !streamedTurnEnd &&
        lastEv?.type === "message" &&
        lastEv.metadata?.role === "assistant"
      ) {
        publishTurnEvent({ type: "trailer", session, returncode: 0, activityOnly: true });
      }
      maybeAttach();
      const restored = attachSessionArtifacts(eventsToMessages(events), detailArtifactsRef.current.get(eventsKey));
      evCache.current.set(ck, restored);
      apply(restored);
    };
    const offCache = subscribeSWR(eventsKey, () => {
      const events = peekSWR<NonNullable<Awaited<ReturnType<typeof api.sessionEvents>>>>(eventsKey);
      if (events) processEvents(events);
    });
    const run = async (force = false) => {
      const cached = evCache.current.get(ck);
      if (cached && chat.messages.length === 0) {
        apply(cached);
      }
      let events: NonNullable<Awaited<ReturnType<typeof api.sessionEvents>>> | null = null;
      try {
        events = await fetchSWR(
          sessionEventsKey(inst.id, ws, persona, session),
          async () => {
            const detail = await api.sessionDetail(inst, ws, persona, session);
            if (!detail) throw new Error("session_detail_unavailable");
            if (detail.artifacts) detailArtifactsRef.current.set(eventsKey, detail.artifacts);
            return detail.events;
          },
          { ttlMs: 15_000, persist: "session", force }
        );
      } catch {
        events = null;
      }
      if (events) processEvents(events);
    };
    // Multi-device resume: server-side active state is authoritative. If a
    // phone started the turn and the PC opens the same session, attach the
    // live run immediately; otherwise pull the persisted transcript now.
    const resumeOrReconcile = (force = false) => {
      if (busyForChat(turnBusyRef.current, chatId)) {
        void run(force);
        return;
      }
      void api.getActiveRun(inst, { workspace: ws, persona, session })
        .then((active) => {
          attachUnavailable = false;
          // Always pull the persisted transcript too: an attach stream only
          // replays the current run, not the session history before it.
          void run(true);
          if (active) {
            ignoreTraceActive = false;
            authoritativeActive = true;
            const startedAt = Number((active as { started_at?: unknown }).started_at || 0);
            authoritativeSince = Number.isFinite(startedAt) && startedAt > 0 ? startedAt * 1000 : Date.now();
            remoteActiveRef.current = true;
            setRemoteActive(true);
            maybeAttach(active.run_id || active.run || active.active_run_id || undefined);
          } else {
            const hadAuth = authoritativeActive;
            authoritativeActive = false;
            if (hadAuth && remoteActiveRef.current) clearRemoteActive();
          }
        })
        .catch(() => {
          if (authoritativeActive && remoteActiveRef.current) clearRemoteActive();
          void run(force);
        });
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") resumeOrReconcile(true);
    };
    // klanker#184: a sync `store.changed` (or a turn trailer) invalidates
    // the sessions domain — revalidate the open chat now instead of waiting
    // for the tail-ts poll, which never sees store-only sync writes at all.
    // Invalidation events fire only on invalidations (never on cache writes),
    // so this cannot feed back into itself; bursts collapse onto the shared
    // in-flight revalidation promise inside fetchSWR.
    const offInvalidation = onSWRInvalidation((iev) => {
      if ((iev.target === "domain:sessions" || iev.target === eventsKey) && !busyForChat(turnBusyRef.current, chatId)) {
        void run(true);
      }
    });
    // klanker#92: while a foreign turn runs on this relay, attach its SSE fan-out
    // and stream deltas into a transient bubble; the trailer drops it and the
    // trace reconcile converges to server truth. A 404 (old relay, or the run
    // belongs to another channel's turn store) just falls back to the poll.
    let attachLive = false;
    let attachUnavailable = false;
    const remoteBubbleId = `remote_${chatId}`;
    const dropRemoteBubble = () => {
      setChats((prev) =>
        mapChat(prev, key, chatId, (item) => ({
          ...item,
          messages: item.messages.filter((m) => m.id !== remoteBubbleId),
        }))
      );
    };
    const updateRemoteBubble = (update: (message: ChatMessage) => ChatMessage) => {
      setChats((prev) =>
        mapChat(prev, key, chatId, (item) => {
          const idx = item.messages.findIndex((m) => m.id === remoteBubbleId);
          if (idx >= 0) {
            const ms = [...item.messages];
            ms[idx] = update(ms[idx]);
            return { ...item, messages: ms };
          }
          return {
            ...item,
            messages: [
              ...item.messages,
              update({
                id: remoteBubbleId,
                role: "klanker",
                content: "",
                timestamp: new Date().toISOString(),
                streaming: true,
              }),
            ],
          };
        })
      );
    };
    const dropOrMarkRemoteBubble = (errMsg: string) => {
      setChats((prev) =>
        mapChat(prev, key, chatId, (item) => {
          const idx = item.messages.findIndex((m) => m.id === remoteBubbleId);
          if (idx < 0) return item;
          const bubble = item.messages[idx];
          if (!bubble.content) {
            return { ...item, messages: item.messages.filter((m) => m.id !== remoteBubbleId) };
          }
          const ms = [...item.messages];
          ms[idx] = { ...bubble, streaming: false, streamError: errMsg || "Stream interrupted" };
          return { ...item, messages: ms };
        })
      );
    };
    const maybeAttach = (runId?: string) => {
      if (!remoteActiveRef.current || attachLive || attachUnavailable) return;
      attachLive = true;
      let ended = false;
      let endType = "";
      let endError = "";
      (async () => {
        try {
          for await (const ev of api.attachRun(inst, { run: runId || undefined, workspace: ws, persona, session })) {
            if (!remoteActiveRef.current) break;
            // The local turn already publishes. This copy is for the
            // activity machine on a turn this client is only watching.
            // Chat and cache listeners skip activityOnly frames.
            publishTurnEvent({ ...ev, session: ev.session || session, activityOnly: true });
            if (ev.type === "delta" && ev.text) {
              const text = ev.text;
              updateRemoteBubble((m) => ({ ...m, content: m.content + text }));
            } else if (ev.type === "thought" && ev.text) {
              const text = ev.text;
              updateRemoteBubble((m) => ({ ...m, thinking: (m.thinking || "") + text }));
            } else if (ev.type === "status" && ev.text) {
              setStreamStatus(`${ws}::${session}`, ev.text);
            } else if (ev.type === "trailer" || ev.type === "error" || ev.type === "run_canceled") {
              ended = true;
              endType = ev.type;
              const row = ev as { error?: unknown; text?: unknown; meta?: Record<string, unknown> };
              endError = typeof row.error === "string" && row.error.trim()
                ? row.error.trim()
                : typeof row.text === "string" && row.text.trim()
                  ? row.text.trim()
                  : typeof row.meta?.error === "string" ? row.meta.error.trim() : "";
              streamedTurnEnd = true;
              break;
            }
          }
        } catch (e) {
          // Old relay without /v1/runs/stream, or the run ended between the
          // active probe and attach. Do not tight-loop a permanent 404.
          attachUnavailable = true;
          const status = httpStatusOf(e);
          const message = e instanceof Error ? e.message : String(e);
          if (status === 404 || (status === null && /load failed|failed to fetch|network|abort/i.test(message))) {
            await confirmNoActiveRun();
          }
        }
        attachLive = false;
        if (endType === "error") dropOrMarkRemoteBubble(endError || "Stream interrupted");
        else dropRemoteBubble();
        setStreamStatus(`${ws}::${session}`, null);
        // A stream that closes without a trailer is not re-attached at once:
        // the run may be gone, and an instant retry would spin and flicker.
        if (!ended) attachUnavailable = true;
        if (ended || remoteActiveRef.current) void run(true);
      })();
    };
    // A foreign device starting a turn in this exact session is a live-attach
    // signal, not merely a sidebar invalidation. Probe the authoritative
    // active-run endpoint immediately; resumeOrReconcile then attaches the
    // run stream and reconciles the persisted transcript in parallel.
    const offRunStarted = subscribeRelayEventFanout((ev) => {
      if (ev.kind !== "run.started") return;
      const payload = ev.payload || {};
      const evWs = String(payload.workspace ?? payload.ws_id ?? ev.workspace ?? "").trim();
      const evSession = String(payload.session ?? payload.session_id ?? "").trim();
      const evPersona = String(payload.persona ?? "").trim();
      if (!evSession || evSession !== session) return;
      if (evWs && evWs !== ws) return;
      if (evPersona && evPersona !== persona) return;
      if (busyForChat(turnBusyRef.current, chatId)) return;
      resumeOrReconcile(true);
    });
    resumeOrReconcile();
    document.addEventListener("visibilitychange", onVisible);
    // Cheap sync: one raw JSONL line per tick; the heavy events pull only runs
    // when the session's newest trace ts actually moved (turns from other
    // devices/channels land without a reload). While a foreign turn is live
    // the tick tightens to 2s: tool_call + user/assistant message records are
    // appended to the trace as the turn runs, so watching devices see its
    // progress and the reply ~2s after it lands instead of up to 12s late.
    let lastTs = "";
    let pollTimer = 0;
    const tickPoll = () => {
      pollTimer = window.setTimeout(
        () => {
          const rearm = () => tickPoll();
          if (
            document.visibilityState !== "visible" ||
            busyForChat(turnBusyRef.current, chatId)
          ) {
            rearm();
            return;
          }
          void api
            .sessionTailTs(inst, ws, session)
            .then((ts) => {
              if (ts) {
                if (!lastTs) lastTs = ts;
                else if (ts !== lastTs) {
                  lastTs = ts;
                  void run(true);
                }
              }
            })
            .finally(rearm);
        },
        remoteActiveRef.current ? 2_000 : 12_000
      );
    };
    tickPoll();
    return () => {
      offCache();
      offInvalidation();
      offRunStarted();
      document.removeEventListener("visibilitychange", onVisible);
      window.clearTimeout(pollTimer);
      remoteActiveRef.current = false;
      setRemoteActive(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeInstance, openChat?.id, openChat?.session, selWs, selPersona]);

  return { remoteActive, remoteActiveRef };
}
