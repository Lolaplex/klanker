import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ChatMessage,
  KlankerInstance,
  ProcessStatus,
  WorkspaceHosts,
  WorkspaceRow,
  WsInboxPersona,
} from "../types/klanker";
import { api, caps, isMounted, localRelayBaseUrl, serializePersonaRowsForStorage, type SidebarBootstrap } from "../services/api";
import type { PersonaRow, SessionRow } from "../components/KlankerList";
import type { ChatBucket } from "../chatBuckets";
import { LS_TITLES, clipTitle } from "../chatBuckets";
import { eventsToMessages } from "../chatSync";
import { dedupeWorkspaces, sessionHostPill } from "../wsTree";
import { fetchSWR, invalidateSWR, peekSWR, subscribeSWR, swrKey, writeSWR } from "../services/swrCache";
import { sessionEventsKey, sessionListKey, type SidebarSession } from "../services/sessionCache";
import { noteServerFace } from "../activity/appearance";

function hydratePersonaFaces(ws: string, rows: PersonaRow[]): void {
  for (const p of rows) {
    if (p.appearance || p.avatar) noteServerFace(ws, p.id, p.appearance, p.avatar ?? null);
  }
}

/** Cached title key — `${ws} ${persona} ${session}` (klanker#150). */
const titleKey = (ws: string, persona: string, session: string) => `${ws} ${persona} ${session}`;

const SIDEBAR_UNSUPPORTED_STORAGE = "klanker.sidebar_bootstrap_unsupported";
const sidebarUnsupportedFallback = new Set<string>();

function sidebarInstanceUrl(inst: KlankerInstance): string {
  const explicit = inst.endpoint?.base_url || inst.base_url || "";
  if (explicit) return explicit.replace(/\/+$/, "");
  const origin = typeof window !== "undefined" && window.location?.origin ? window.location.origin.replace(/\/+$/, "") : "local";
  if (isMounted(inst)) return `${caps.spawn ? localRelayBaseUrl() : origin}/v1/remote/${encodeURIComponent(inst.id)}`;
  if (inst.kind === "local" && caps.spawn) return localRelayBaseUrl();
  return origin;
}

function readSidebarUnsupported(): Record<string, boolean> {
  try {
    const raw = window.sessionStorage.getItem(SIDEBAR_UNSUPPORTED_STORAGE);
    const parsed = raw ? JSON.parse(raw) as Record<string, boolean> : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function sidebarEndpointSupported(inst: KlankerInstance): boolean {
  const key = sidebarInstanceUrl(inst);
  if (sidebarUnsupportedFallback.has(key)) return false;
  return readSidebarUnsupported()[key] !== true;
}

function markSidebarEndpointUnsupported(inst: KlankerInstance): void {
  const key = sidebarInstanceUrl(inst);
  try {
    const rows = readSidebarUnsupported();
    rows[key] = true;
    window.sessionStorage.setItem(SIDEBAR_UNSUPPORTED_STORAGE, JSON.stringify(rows));
  } catch {
    sidebarUnsupportedFallback.add(key);
  }
}

export function applySavedWorkspaceRow(rows: WorkspaceRow[], saved: WorkspaceRow): WorkspaceRow[] {
  const exclusiveHome = saved.is_home === true;
  return rows.map((row) => (
    row.id === saved.id ? { ...row, ...saved } : exclusiveHome ? { ...row, is_home: false } : row
  ));
}

/**
 * Sidebar workspace/persona/session tree for the primary endpoint (local
 * `klanker serve` / browser origin — it fronts every local+synced+shared
 * workspace, so there is no per-instance split). Lazy persona + session +
 * hosts + inbox loaders, prefetch of session titles, and the row mappers
 * KlankerList renders.
 */
export function useSidebarTree(args: {
  activeInstance: KlankerInstance | null;
  status: ProcessStatus | null;
  chats: Record<string, ChatBucket>;
  setSelWs: React.Dispatch<React.SetStateAction<string>>;
  setWsNote: (note: string | null) => void;
  evCache: React.MutableRefObject<Map<string, ChatMessage[]>>;
  onResetApprovals: () => void;
  /** Live SSE stream health (klanker#169 U15): while healthy, focus /
   *  visibility regains skip the personas re-pull entirely — events
   *  already drive updates; the relaxed interval stays as the backstop. */
  sseHealthy?: boolean;
  /** Currently selected workspace — always refresh-scoped even when its
   *  details were never expanded. */
  selWs?: string;
}): {
  workspaces: WorkspaceRow[];
  workspacesLoaded: boolean;
  workspacesLoading: boolean;
  setWorkspaces: (rows: WorkspaceRow[]) => void;
  personaCounts: Record<string, Record<string, WsInboxPersona>>;
  workspaceInboxCounts: Record<string, number>;
  wsHosts: Record<string, WorkspaceHosts>;
  setWsHosts: React.Dispatch<React.SetStateAction<Record<string, WorkspaceHosts>>>;
  treePersonas: Record<string, PersonaRow[]>;
  setTreePersonas: React.Dispatch<React.SetStateAction<Record<string, PersonaRow[]>>>;
  serverSessions: Record<string, SidebarSession[]>;
  setServerSessions: React.Dispatch<React.SetStateAction<Record<string, SidebarSession[]>>>;
  sessionTitles: Record<string, string>;
  setSessionTitles: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  sessionsLoadingByPersona: Record<string, boolean>;
  expandWs: (ws: string) => void;
  expandPersona: (ws: string, persona: string) => void;
  refreshWorkspaces: () => void;
  refreshPersonas: (ws?: string, opts?: { force?: boolean }) => void;
  refreshSessions: (ws?: string, persona?: string) => void;
  refreshInbox: (ws?: string) => void;
  refreshHosts: (ws?: string) => void;
  wsHostsOf: (ws: string) => WorkspaceHosts | undefined;
  personasOf: (ws: string) => PersonaRow[] | undefined;
  sessionRowsOf: (ws: string, persona: string) => SessionRow[] | undefined;
  prefetchSession: (ws: string, persona: string, session: string) => void;
} {
  const { activeInstance, status, chats, setSelWs, setWsNote, evCache, onResetApprovals, sseHealthy = false, selWs = "" } = args;
  const [workspaces, setWorkspaceRowsState] = useState<WorkspaceRow[]>([]);
  const [workspacesLoaded, setWorkspacesLoaded] = useState(false);
  const [wsHosts, setWsHosts] = useState<Record<string, WorkspaceHosts>>({});
  const [treePersonas, setTreePersonas] = useState<Record<string, PersonaRow[]>>({});
  const [personaCounts, setPersonaCounts] = useState<Record<string, Record<string, WsInboxPersona>>>({});
  const [workspaceInboxCounts, setWorkspaceInboxCounts] = useState<Record<string, number>>({});
  const [serverSessions, setServerSessions] = useState<Record<string, SidebarSession[]>>({});
  const [sessionsLoadingByPersona, setSessionsLoadingByPersona] = useState<Record<string, boolean>>({});
  // Session titles keyed "ws persona session": prefetched eagerly, cached in localStorage.
  const [sessionTitles, setSessionTitles] = useState<Record<string, string>>(() => {
    try {
      return JSON.parse(localStorage.getItem(LS_TITLES) || "{}") as Record<string, string>;
    } catch {
      return {};
    }
  });
  const titleFetches = useRef(new Set<string>());
  // Sessions proven absent by a 404 stay absent until a fresh session list
  // names them again (or cache invalidation brings a new row). This stops the
  // permanent 15s retry storm for deleted/foreign trace ids.
  const missingSessionsRef = useRef(new Set<string>());
  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  const wsHostsRef = useRef(wsHosts);
  wsHostsRef.current = wsHosts;
  const personaCountsRef = useRef(personaCounts);
  personaCountsRef.current = personaCounts;
  const treePersonasRef = useRef(treePersonas);
  treePersonasRef.current = treePersonas;
  const serverSessionsRef = useRef(serverSessions);
  serverSessionsRef.current = serverSessions;
  const sessionLoadInflightRef = useRef(new Map<string, number>());
  const bootstrapInflightRef = useRef(new Map<string, Promise<SidebarBootstrap | null>>());
  const bootstrapHydratedAtRef = useRef(new Map<string, number>());
  const bootstrapSessionLanesRef = useRef(new Map<string, Set<string>>());
  const activePriorityRunRef = useRef<{ key: string; generation: number; promise: Promise<void> } | null>(null);
  const activePriorityGenerationRef = useRef(0);
  const selWsRef = useRef(selWs);
  selWsRef.current = selWs;
  const sseHealthyRef = useRef(sseHealthy);
  sseHealthyRef.current = sseHealthy;
  const instId = activeInstance?.id;
  const instIdRef = useRef(instId);
  instIdRef.current = instId;

  const setWorkspaces = useCallback((rows: WorkspaceRow[]) => {
    setWorkspaceRowsState(rows);
    const currentInstId = instIdRef.current;
    if (!currentInstId) return;
    writeSWR(swrKey(currentInstId, "_root", "workspaces"), rows, { persist: "local" });
  }, []);

  const subscribeCache = <T,>(key: string, apply: (rows: T) => void) => {
    if (!sessionSubscriptions.current.has(key)) {
      sessionSubscriptions.current.set(key, subscribeSWR(key, () => {
        const rows = peekSWR<T>(key);
        if (rows !== undefined) apply(rows);
      }));
    }
  };

  const applyPersonaRows = (ws: string, rows: PersonaRow[]) => {
    hydratePersonaFaces(ws, rows);
    setTreePersonas((prev) => ({ ...prev, [ws]: rows }));
  };

  const inboxAttentionTotal = (rows: Record<string, WsInboxPersona>): number =>
    Object.values(rows).reduce((n, c) => n + (c.unread ?? c.open ?? 0) + (c.running ?? 0), 0);

  const applyInboxCounts = (ws: string, value: number | Record<string, WsInboxPersona>) => {
    const rows = typeof value === "number" ? {} : value;
    const total = typeof value === "number" ? value : inboxAttentionTotal(rows);
    setPersonaCounts((prev) => ({ ...prev, [ws]: rows }));
    setWorkspaceInboxCounts((prev) => ({ ...prev, [ws]: total }));
  };

  const loadWorkspacePersonas = (inst: KlankerInstance, ws: string): Promise<PersonaRow[]> => {
    const personasKey = swrKey(inst.id, ws, "personas");
    const cached = peekSWR<PersonaRow[]>(personasKey);
    if (cached) applyPersonaRows(ws, cached);
    subscribeCache<PersonaRow[]>(personasKey, (rows) => applyPersonaRows(ws, rows));
    return fetchSWR(personasKey, () => api.listPersonas(inst, ws), { ttlMs: 30_000, persist: "local", serialize: serializePersonaRowsForStorage })
      .then((rows) => {
        applyPersonaRows(ws, rows);
        return rows;
      })
      .catch(() => {
        setTreePersonas((prev) => (prev[ws] ? prev : { ...prev, [ws]: [] }));
        return [];
      });
  };

  // Member devices + presence (sync badge, bound-host pills) and per-persona
  // handoff counts — the local relay's operator surface fronts them for
  // every workspace it serves. Older relays 404 cleanly to "absent".
  const loadWorkspaceHosts = (inst: KlankerInstance, ws: string): void => {
    if (wsHostsRef.current[ws]) return;
    const hostsKey = swrKey(inst.id, ws, "hosts");
    subscribeCache<WorkspaceHosts>(hostsKey, (h) => setWsHosts((prev) => ({ ...prev, [ws]: h })));
    const cachedHosts = peekSWR<WorkspaceHosts>(hostsKey);
    if (cachedHosts) setWsHosts((prev) => (prev[ws] ? prev : { ...prev, [ws]: cachedHosts }));
    void fetchSWR(hostsKey, () => api.fetchWorkspaceHosts(ws), { ttlMs: 15_000, persist: "session" })
      .then((h) => setWsHosts((prev) => (prev[ws] ? prev : { ...prev, [ws]: h })))
      .catch(() => {});
  };

  const loadWorkspaceInbox = (inst: KlankerInstance, ws: string): void => {
    if (personaCountsRef.current[ws]) return;
    const inboxKey = swrKey(inst.id, ws, "inbox");
    subscribeCache<number | Record<string, WsInboxPersona> | null>(inboxKey, (rows) => {
      if (rows !== null) applyInboxCounts(ws, rows);
    });
    void fetchSWR(inboxKey, async () => (await api.wsInbox(inst, ws))?.personas ?? null, { ttlMs: 15_000, persist: "session" })
      .then((rows) => {
        if (rows) applyInboxCounts(ws, rows);
      })
      .catch(() => {});
  };

  const bootstrapLaneKey = (inst: KlankerInstance, ws: string): string => `${inst.id}:${ws}`;

  const bootstrapLaneFresh = (inst: KlankerInstance, ws: string): boolean => {
    const ts = bootstrapHydratedAtRef.current.get(bootstrapLaneKey(inst, ws)) || 0;
    return ts > 0 && Date.now() - ts < 15_000;
  };

  const fetchSidebarBootstrap = (inst: KlankerInstance, ws: string): Promise<SidebarBootstrap | null> => {
    if (!sidebarEndpointSupported(inst)) return Promise.resolve(null);
    const lane = `${inst.id}:${ws || "_auto"}`;
    const inflight = bootstrapInflightRef.current.get(lane);
    if (inflight) return inflight;
    const promise = api.sidebarBootstrap(inst, ws || undefined)
      .then((boot) => {
        if (boot === null) markSidebarEndpointUnsupported(inst);
        return boot;
      })
      .catch(() => null)
      .finally(() => {
        if (bootstrapInflightRef.current.get(lane) === promise) bootstrapInflightRef.current.delete(lane);
      });
    bootstrapInflightRef.current.set(lane, promise);
    return promise;
  };

  const afterSidebarBootstrap = (inst: KlankerInstance, task: (boot: SidebarBootstrap | null) => void): void => {
    const lane = `${inst.id}:${selWsRef.current || "_auto"}`;
    const pending = bootstrapInflightRef.current.get(lane);
    if (!pending) {
      task(null);
      return;
    }
    void pending.then(task, () => task(null));
  };

  const ingestSidebarBootstrap = (inst: KlankerInstance, boot: SidebarBootstrap, preferredWs = ""): string | null => {
    const rows = dedupeWorkspaces(boot.workspaces);
    const requested = preferredWs.trim();
    const activeWs = (boot.active_workspace || requested || selWsRef.current || rows[0]?.id || "").trim();
    if (requested && activeWs !== requested) return null;
    if (requested && selWsRef.current && selWsRef.current !== requested) return null;
    if (!requested && selWsRef.current && activeWs !== selWsRef.current) return null;
    const workspacesKey = swrKey(inst.id, "_root", "workspaces");
    writeSWR(workspacesKey, rows, { persist: "local" });
    setWorkspaceRowsState(rows);
    setWorkspacesLoaded(true);
    setSelWs((cur) => cur || activeWs || rows[0]?.id || "");
    if (!activeWs) return null;

    const personasKey = swrKey(inst.id, activeWs, "personas");
    writeSWR(personasKey, boot.personas, { persist: "local", serialize: serializePersonaRowsForStorage });
    applyPersonaRows(activeWs, boot.personas);

    const personaIds = [...new Set([...boot.personas.map((p) => p.id), ...Object.keys(boot.sessions_by_persona)])];
    for (const persona of personaIds) {
      const hydrated = new Set((boot.sessions_by_persona[persona] || []).map((row) => row.id));
      bootstrapSessionLanesRef.current.set(`${inst.id}:${activeWs} ${persona}`, hydrated);
    }
    for (const persona of personaIds) {
      if (!persona) continue;
      const laneKey = `${activeWs} ${persona}`;
      const sessionRows = boot.sessions_by_persona[persona] || [];
      writeSWR(sessionListKey(inst.id, activeWs, persona), sessionRows, { persist: "local" });
      sessionLoadInflightRef.current.delete(laneKey);
      setSessionsLoadingByPersona((prev) => {
        if (!prev[laneKey]) return prev;
        const out = { ...prev };
        delete out[laneKey];
        return out;
      });
      applySessionList(activeWs, persona, sessionRows);
    }

    for (const [ws, hosts] of Object.entries(boot.hosts_by_workspace)) {
      writeSWR(swrKey(inst.id, ws, "hosts"), hosts, { persist: "session" });
      setWsHosts((prev) => ({ ...prev, [ws]: hosts }));
    }
    for (const [ws, counts] of Object.entries(boot.inbox_counts)) {
      writeSWR(swrKey(inst.id, ws, "inbox"), counts, { persist: "session" });
      applyInboxCounts(ws, counts);
    }
    bootstrapHydratedAtRef.current.set(bootstrapLaneKey(inst, activeWs), Date.now());
    return activeWs;
  };

  const ensureActivePriority = (ws: string, inst: KlankerInstance, forceNewGeneration = false): Promise<void> => {
    const key = `${inst.id}:${ws}`;
    const current = activePriorityRunRef.current;
    if (!forceNewGeneration && current?.key === key) return current.promise;
    const generation = activePriorityGenerationRef.current + 1;
    activePriorityGenerationRef.current = generation;
    const promise = (async () => {
      const current = () => {
        const latest = activePriorityRunRef.current;
        return !!latest && latest.generation === generation && latest.key === key;
      };
      let bootstrapped = bootstrapLaneFresh(inst, ws);
      if (!bootstrapped) {
        const boot = await fetchSidebarBootstrap(inst, ws);
        if (!current()) return;
        if (boot) bootstrapped = ingestSidebarBootstrap(inst, boot, ws) === ws;
      }
      if (!current() || bootstrapped) return;
      const rows = await loadWorkspacePersonas(inst, ws);
      if (!current()) return;
      await Promise.allSettled(rows.slice(0, 20).map((persona) => expandPersona(ws, persona.id)));
    })();
    activePriorityRunRef.current = { key, generation, promise };
    return promise;
  };

  const schedulePhase2 = (task: () => void): void => {
    const run = activePriorityRunRef.current;
    if (!run) {
      task();
      return;
    }
    const settle = () => {
      const latest = activePriorityRunRef.current;
      if (latest && latest.generation !== run.generation) {
        schedulePhase2(task);
        return;
      }
      task();
    };
    void run.promise.then(settle, settle);
  };

  const expandWs = (ws: string) => {
    const inst = activeInstance;
    if (!inst) return;
    if (ws === selWsRef.current) {
      void ensureActivePriority(ws, inst);
    } else {
      // The chats of a workspace are those of all its agents.
      schedulePhase2(() => void loadWorkspacePersonas(inst, ws).then((rows) => rows.forEach((row) => void expandPersona(ws, row.id))));
    }
    schedulePhase2(() => {
      loadWorkspaceHosts(inst, ws);
      loadWorkspaceInbox(inst, ws);
    });
  };
  const expandWsRef = useRef(expandWs);
  expandWsRef.current = expandWs;

  useEffect(() => {
    const inst = activeInstance;
    if (!inst || status?.state !== "running" || !selWs) return;
    const key = `${inst.id}:${selWs}`;
    void ensureActivePriority(selWs, inst, activePriorityRunRef.current?.key !== key);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instId, status?.state, selWs]);

  // Workspace list for the primary endpoint — dedupe keeps a shared/synced
  // ws to exactly one top-level row however many devices serve it.
  useEffect(() => {
    onResetApprovals();
    setWsNote(null);
    const inst = activeInstance;
    if (!inst) {
      setWorkspaceRowsState([]);
      setWorkspacesLoaded(false);
      return;
    }
    // Hydrate the SWR cache before status flips to "running" so the sidebar
    // paints on frame 1; rows are only cleared when the instance itself is
    // gone or holds no cache entry.
    const workspacesKey = swrKey(inst.id, "_root", "workspaces");
    const prime = peekSWR<WorkspaceRow[]>(workspacesKey);
    if (prime) {
      setWorkspaceRowsState(prime);
      setSelWs((cur) => cur || prime[0]?.id || "");
    } else {
      setWorkspaceRowsState([]);
    }
    setWorkspacesLoaded(false);
    if (status?.state !== "running") return;
    let stop = false;
    void (async () => {
      try {
        const applyRows = (rows: WorkspaceRow[]) => {
          if (stop) return;
          setWorkspaceRowsState(rows);
          setSelWs((cur) => cur || rows[0]?.id || "");
        };
        subscribeCache<WorkspaceRow[]>(workspacesKey, applyRows);
        const cached = peekSWR<WorkspaceRow[]>(workspacesKey);
        if (cached) applyRows(cached);
        const requestedWs = selWsRef.current;
        const boot = await fetchSidebarBootstrap(inst, requestedWs);
        if (stop) return;
        if (boot) {
          if (requestedWs && selWsRef.current !== requestedWs) return;
          const activeWs = ingestSidebarBootstrap(inst, boot, requestedWs);
          if (activeWs) {
            const key = `${inst.id}:${activeWs}`;
            void ensureActivePriority(activeWs, inst, activePriorityRunRef.current?.key !== key);
            return;
          }
        }
        const rows = await fetchSWR(workspacesKey, async () => dedupeWorkspaces(await api.listWorkspaces(inst)), { ttlMs: 30_000, persist: "local" });
        applyRows(rows);
        if (!stop) setWorkspacesLoaded(true);
        const preferredWs = selWsRef.current || rows[0]?.id || "";
        if (preferredWs) {
          const key = `${inst.id}:${preferredWs}`;
          void ensureActivePriority(preferredWs, inst, activePriorityRunRef.current?.key !== key);
        }
        // Cloud-count boot prefetch: synced/shared workspaces otherwise show
        // only sync_hosts.length until each row is clicked. Hosts are cheap
        // and power the sync badge + bound-host pills, so prefetch them for
        // every non-local workspace after active sessions have landed (#169).
        for (const ws of rows) {
          if (stop) break;
          if (!ws.sync_policy || ws.sync_policy === "local") continue;
          schedulePhase2(() => {
            if (stop || wsHostsRef.current[ws.id]) return;
            const hostsKey = swrKey(inst.id, ws.id, "hosts");
            subscribeCache<WorkspaceHosts>(hostsKey, (h) => {
              if (!stop) setWsHosts((prev) => ({ ...prev, [ws.id]: h }));
            });
            const cachedHosts = peekSWR<WorkspaceHosts>(hostsKey);
            if (cachedHosts) setWsHosts((prev) => (prev[ws.id] ? prev : { ...prev, [ws.id]: cachedHosts }));
            void fetchSWR(hostsKey, () => api.fetchWorkspaceHosts(ws.id), { ttlMs: 15_000, persist: "session" })
              .then((h) => {
                if (!stop) setWsHosts((prev) => (prev[ws.id] ? prev : { ...prev, [ws.id]: h }));
              })
              .catch(() => {});
          });
        }
        // No eager expandWs for every row (klanker#169 U15): 3 requests
        // per workspace fired even for collapsed rows. Details lazy-load
        // via KlankerList expand/selection; the selected row is expanded
        // by KlankerList's mount effect.
      } catch (e) {
        if (!stop) setWsNote(`workspaces: ${e instanceof Error ? e.message : e}`);
      }
    })();
    return () => {
      stop = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instId, status?.state]);

  // Persona rows are not a permanent cache: remote edits (routines,
  // other clients) must surface. Re-pull on tab visibility, window focus,
  // and every 30s while visible — hosts/inbox refresh once loaded.
  useEffect(() => {
    const inst = activeInstance;
    if (!inst || status?.state !== "running") return;
    // Scope: only workspaces whose details are loaded (expanded at least
    // once) plus the selected one — collapsed rows stay lazy (klanker#169).
    const refresh = () => {
      for (const ws of workspacesRef.current) {
        const loaded = !!treePersonasRef.current[ws.id];
        if (!loaded && ws.id !== selWsRef.current) continue;
        const pull = () => {
          void api
            .listPersonas(inst, ws.id)
            .then((rows) => {
              hydratePersonaFaces(ws.id, rows);
              setTreePersonas((prev) => ({ ...prev, [ws.id]: rows }));
            })
            .catch(() => {});
          if (wsHostsRef.current[ws.id]) {
            void api
              .fetchWorkspaceHosts(ws.id)
              .then((h) => setWsHosts((prev) => ({ ...prev, [ws.id]: h })))
              .catch(() => {});
          }
          if (personaCountsRef.current[ws.id]) {
            void api
              .wsInbox(inst, ws.id)
              .then((r) => {
                if (r) applyInboxCounts(ws.id, r.personas);
              })
              .catch(() => {});
          }
        };
        if (ws.id === selWsRef.current) pull();
        else schedulePhase2(pull);
      }
    };
    const onVisible = () => {
      if (!document.hidden && !sseHealthyRef.current) refresh();
    };
    const onFocus = () => {
      if (!sseHealthyRef.current) refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => {
      if (!document.hidden) refresh();
    }, sseHealthy ? 120_000 : 30_000);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instId, status?.state, sseHealthy]);

  const sessionSubscriptions = useRef(new Map<string, () => void>());
  const sessionRetryTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const subs = sessionSubscriptions.current;
    const retries = sessionRetryTimers.current;
    return () => {
      for (const timer of retries) clearTimeout(timer);
      retries.clear();
      for (const off of subs.values()) off();
      subs.clear();
    };
  }, [instId]);

  const beginInitialSessionLoad = (key: string) => {
    const next = (sessionLoadInflightRef.current.get(key) ?? 0) + 1;
    sessionLoadInflightRef.current.set(key, next);
    if (next === 1) setSessionsLoadingByPersona((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  };

  const endInitialSessionLoad = (key: string) => {
    const next = (sessionLoadInflightRef.current.get(key) ?? 0) - 1;
    if (next > 0) {
      sessionLoadInflightRef.current.set(key, next);
      return;
    }
    sessionLoadInflightRef.current.delete(key);
    setSessionsLoadingByPersona((prev) => {
      if (!prev[key]) return prev;
      const out = { ...prev };
      delete out[key];
      return out;
    });
  };

  const applySessionList = (ws: string, persona: string, rows: SidebarSession[]) => {
    const key = `${ws} ${persona}`;
    const list = rows.filter((s) => s.id);
    setServerSessions((prev) => ({ ...prev, [key]: list }));
    // Seed titles delivered by the relay (list endpoint computes the
    // first-user-message title server-side); only rows without one get
    // the per-session events prefetch.
    const seeded = list.filter((s) => s.title);
    if (seeded.length) {
      setSessionTitles((prev) => {
        const next = { ...prev };
        for (const s of seeded) {
          const ck = titleKey(ws, persona, s.id);
          if (!next[ck]) next[ck] = clipTitle(s.title!);
        }
        return next;
      });
    }
    // A fresh list is authoritative existence evidence: clear negative rows
    // for sessions it contains before deciding what needs detail prefetch.
    for (const s of list) missingSessionsRef.current.delete(titleKey(ws, persona, s.id));
    const inst = activeInstance;
    if (!inst) return;
    const bootstrapHydrated = bootstrapSessionLanesRef.current.get(`${inst.id}:${key}`);
    for (const s of list) {
      const ck = titleKey(ws, persona, s.id);
      if (bootstrapHydrated?.has(s.id)) continue;
      if (s.title || sessionTitles[ck] || evCache.current.has(ck) || titleFetches.current.has(ck) || missingSessionsRef.current.has(ck)) continue;
      titleFetches.current.add(ck);
      void fetchSWR(sessionEventsKey(inst.id, ws, persona, s.id), () => api.sessionEventsStrict(inst, ws, persona, s.id), { ttlMs: 15_000, persist: "session" })
        .then((events) => {
          if (!events) return;
          const msgs = eventsToMessages(events);
          evCache.current.set(ck, msgs);
          const first = msgs.find((m) => m.role === "user")?.content;
          if (first) setSessionTitles((prev) => (prev[ck] ? prev : { ...prev, [ck]: clipTitle(first) }));
        })
        .catch((e) => {
          if (/^404(?:\D|$)/.test(e instanceof Error ? e.message : String(e))) missingSessionsRef.current.add(ck);
        })
        .finally(() => titleFetches.current.delete(ck));
    }
  };

  const expandPersona = (ws: string, persona: string, attempt = 0): Promise<void> => {
    const inst = activeInstance;
    if (!inst) return Promise.resolve();
    const key = `${ws} ${persona}`;
    const cacheKey = sessionListKey(inst.id, ws, persona);
    if (!sessionSubscriptions.current.has(cacheKey)) {
      sessionSubscriptions.current.set(cacheKey, subscribeSWR(cacheKey, () => {
        const rows = peekSWR<SidebarSession[]>(cacheKey);
        if (rows) applySessionList(ws, persona, rows);
      }));
    }
    const cached = peekSWR<SidebarSession[]>(cacheKey);
    if (cached) applySessionList(ws, persona, cached);
    const trackInitialLoad = cached === undefined && serverSessionsRef.current[key] === undefined;
    if (trackInitialLoad) beginInitialSessionLoad(key);
    return fetchSWR(cacheKey, () => api.listSessions(inst, ws, persona), { ttlMs: 15_000, persist: "local" })
      .then((rows) => applySessionList(ws, persona, rows))
      .catch(() => {
        // Unknown is not empty: ask again, for example while the server starts.
        if (attempt >= 5) return;
        const timer = setTimeout(() => {
          sessionRetryTimers.current.delete(timer);
          void expandPersona(ws, persona, attempt + 1);
        }, 2000 * (attempt + 1));
        sessionRetryTimers.current.add(timer);
      })
      .finally(() => {
        if (trackInitialLoad) endInitialSessionLoad(key);
      });
  };

  useEffect(() => {
    if (!selWs || status?.state !== "running") return;
    const rows = treePersonas[selWs];
    if (!rows?.length) return;
    for (const persona of rows.slice(0, 20)) expandPersona(selWs, persona.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instId, status?.state, selWs, treePersonas]);

  // Cached personas + sessions hydrate before "running" too — the sidebar
  // and the cached last chat appear together on frame 1, refreshed later
  // by the live fetchers once the relay answers.
  useEffect(() => {
    const inst = activeInstance;
    if (!inst || !selWs) return;
    const personasKey = swrKey(inst.id, selWs, "personas");
    const cached = peekSWR<PersonaRow[]>(personasKey);
    if (!cached) return;
    hydratePersonaFaces(selWs, cached);
    setTreePersonas((prev) => (prev[selWs] ? prev : { ...prev, [selWs]: cached }));
    for (const persona of cached.slice(0, 20)) {
      const rows = peekSWR<SidebarSession[]>(sessionListKey(inst.id, selWs, persona.id));
      if (rows) applySessionList(selWs, persona.id, rows);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instId, selWs]);

  const prefetchSession = (ws: string, persona: string, session: string) => {
    const inst = activeInstance;
    if (!inst || !session) return;
    const ck = titleKey(ws, persona, session);
    if (missingSessionsRef.current.has(ck)) return;
    void fetchSWR(sessionEventsKey(inst.id, ws, persona, session), () => api.sessionEventsStrict(inst, ws, persona, session), { ttlMs: 15_000, persist: "session" })
      .then((events) => {
        if (events) evCache.current.set(ck, eventsToMessages(events));
      })
      .catch((e) => {
        if (/^404(?:\D|$)/.test(e instanceof Error ? e.message : String(e))) missingSessionsRef.current.add(ck);
      });
  };

  const wsHostsOf = (ws: string): WorkspaceHosts | undefined => wsHostsRef.current[ws];

  const personasOf = (ws: string): PersonaRow[] | undefined => {
    const rows = treePersonas[ws];
    if (!rows) return undefined;
    const counts = personaCounts[ws];
    if (!counts) return rows;
    return rows.map((p) => {
      const c = counts[p.id];
      // Unread = open handoffs plus running ones (the contacts badge).
      const unread = (c?.unread ?? c?.open ?? 0) + (c?.running ?? 0);
      return unread ? { ...p, unread } : p;
    });
  };

  const sessionRowsOf = (ws: string, persona: string): SessionRow[] | undefined => {
    const key = `${ws} ${persona}`;
    const b = chats[key];
    const server = serverSessions[key];
    const hosts = wsHosts[ws];
    const wsSyncPolicy = workspacesRef.current.find((w) => w.id === ws)?.sync_policy;
    if (!b && server === undefined) return undefined;
    const localRows: SessionRow[] = (b?.items ?? [])
      // Hide drafts (the "new chat" button owns them) and legacy zombies:
      // minted sessions that were never sent and never reached the server.
      .filter((i) => !i.draft && (i.messages.length > 0 || Boolean(server?.some((s) => s.id === i.session))))
      .map((i) => {
        const first = i.messages.find((m) => m.role === "user")?.content?.trim();
        const last = i.messages.length ? i.messages[i.messages.length - 1] : undefined;
        const remote = server?.find((s) => s.id === i.session);
        return {
          chatId: i.id,
          session: i.session,
          label: sessionTitles[titleKey(ws, persona, i.session)] || (first ? clipTitle(first) : remote?.title || remote?.goal || "new chat"),
          pending: !remote,
          host: sessionHostPill(remote?.host, i.session, hosts, wsSyncPolicy) || undefined,
          branch: remote?.branch,
          repo: remote?.repo,
          wip_unpushed: remote?.wip_unpushed,
          channel: remote?.channel,
          origin_channel: remote?.origin_channel,
          kind: remote?.kind,
          ephemeral: remote?.ephemeral,
          mission: remote?.mission,
          parent_session: remote?.parent_session,
          team: remote?.team,
          created_at: remote?.created_at,
          last_active: remote?.last_active ?? last?.timestamp,
          last_message: last?.content ?? remote?.last_message,
          last_role: last ? (last.role === "user" ? "user" : "assistant") : remote?.last_role,
        };
      });
    const covered = new Set(localRows.map((r) => r.session));
    const remoteRows: SessionRow[] = (server ?? [])
      .filter((s) => !covered.has(s.id))
      .map((s) => ({
        chatId: s.id,
        session: s.id,
        label: sessionTitles[titleKey(ws, persona, s.id)] || s.title || s.goal || "…",
        pending: false,
        host: sessionHostPill(s.host, s.id, hosts, wsSyncPolicy) || undefined,
        branch: s.branch,
        repo: s.repo,
        wip_unpushed: s.wip_unpushed,
        channel: s.channel,
        origin_channel: s.origin_channel,
        kind: s.kind,
        ephemeral: s.ephemeral,
        mission: s.mission,
        parent_session: s.parent_session,
        team: s.team,
        created_at: s.created_at,
        last_active: s.last_active,
        last_message: s.last_message,
        last_role: s.last_role,
      }));
    return [...localRows, ...remoteRows];
  };

  const refreshWorkspaces = () => {
    const inst = activeInstance;
    if (!inst || status?.state !== "running") return;
    const workspacesKey = swrKey(inst.id, "_root", "workspaces");
    subscribeCache<WorkspaceRow[]>(workspacesKey, (rows) => {
      setWorkspaceRowsState(rows);
      setSelWs((cur) => cur || rows[0]?.id || "");
    });
    void (async () => {
      const requestedWs = selWsRef.current;
      const boot = await fetchSidebarBootstrap(inst, requestedWs);
      if (boot) {
        if (requestedWs && selWsRef.current !== requestedWs) return;
        const activeWs = ingestSidebarBootstrap(inst, boot, requestedWs);
        if (activeWs) {
          const key = `${inst.id}:${activeWs}`;
          void ensureActivePriority(activeWs, inst, activePriorityRunRef.current?.key !== key);
          return;
        }
      }
      await fetchSWR(workspacesKey, async () => dedupeWorkspaces(await api.listWorkspaces(inst)), { ttlMs: 30_000, persist: "local" })
        .then((rows) => {
          setWorkspaceRowsState(rows);
          setSelWs((cur) => cur || rows[0]?.id || "");
          const preferredWs = selWsRef.current || rows[0]?.id || "";
          if (preferredWs) {
            const key = `${inst.id}:${preferredWs}`;
            void ensureActivePriority(preferredWs, inst, activePriorityRunRef.current?.key !== key);
          }
          // No eager expandWs for every row (klanker#169 U15): 3 requests
          // per workspace fired even for collapsed rows. Details lazy-load
          // via KlankerList expand/selection; the selected row is expanded
          // by KlankerList's mount effect.
        });
    })().catch(() => {});
  };

  const refreshPersonas = (wsId?: string, opts?: { force?: boolean }) => {
    const inst = activeInstance;
    if (!inst || status?.state !== "running") return;
    const targets = wsId ? [{ id: wsId }] : workspacesRef.current;
    const ordered = [...targets].sort((a, b) => (a.id === selWsRef.current ? -1 : b.id === selWsRef.current ? 1 : 0));
    for (const w of ordered) {
      const pull = (boot: SidebarBootstrap | null) => {
        const activeWs = boot?.active_workspace || "";
        const personaCovered = !!boot && (wsId ? w.id === activeWs : true);
        if (!personaCovered) {
          const personasKey = swrKey(inst.id, w.id, "personas");
          subscribeCache<PersonaRow[]>(personasKey, (rows) => {
            hydratePersonaFaces(w.id, rows);
            setTreePersonas((prev) => ({ ...prev, [w.id]: rows }));
          });
          void fetchSWR(personasKey, () => api.listPersonas(inst, w.id), { ttlMs: 30_000, persist: "session", force: opts?.force, serialize: serializePersonaRowsForStorage })
            .then((rows) => {
              hydratePersonaFaces(w.id, rows);
              setTreePersonas((prev) => ({ ...prev, [w.id]: rows }));
            })
            .catch(() => {});
        }
        if (!(boot && Object.prototype.hasOwnProperty.call(boot.inbox_counts, w.id))) {
          void api
            .wsInbox(inst, w.id)
            .then((r) => {
              if (r) applyInboxCounts(w.id, r.personas);
            })
            .catch(() => {});
        }
      };
      const start = (boot: SidebarBootstrap | null) => {
        if (w.id === selWsRef.current) pull(boot);
        else schedulePhase2(() => pull(boot));
      };
      afterSidebarBootstrap(inst, start);
    }
  };

  const refreshSessions = (wsId?: string, personaId?: string) => {
    const inst = activeInstance;
    if (!inst || status?.state !== "running") return;
    const expandAfterBootstrap = (ws: string, persona: string) => {
      afterSidebarBootstrap(inst, (boot) => {
        const activeWs = boot?.active_workspace || "";
        if (boot && ws === activeWs && Object.prototype.hasOwnProperty.call(boot.sessions_by_persona, persona)) return;
        expandPersona(ws, persona);
      });
    };
    if (wsId && personaId) {
      expandAfterBootstrap(wsId, personaId);
      return;
    }
    for (const k of Object.keys(serverSessions)) {
      const [ws, persona] = k.split(" ");
      if (!ws || !persona) continue;
      if (wsId && ws !== wsId) continue;
      expandAfterBootstrap(ws, persona);
    }
  };

  const refreshInbox = (wsId?: string) => {
    const inst = activeInstance;
    if (!inst || status?.state !== "running") return;
    const targets = wsId ? [wsId] : [...new Set([...Object.keys(personaCountsRef.current), selWsRef.current].filter(Boolean))];
    for (const ws of targets) {
      const pull = (boot: SidebarBootstrap | null) => {
        if (boot && Object.prototype.hasOwnProperty.call(boot.inbox_counts, ws)) return;
        const inboxKey = swrKey(inst.id, ws, "inbox");
        invalidateSWR(inboxKey);
        subscribeCache<number | Record<string, WsInboxPersona> | null>(inboxKey, (rows) => {
          if (rows !== null) applyInboxCounts(ws, rows);
        });
        void fetchSWR(inboxKey, async () => (await api.wsInbox(inst, ws))?.personas ?? null, { ttlMs: 15_000, persist: "session", force: true })
          .then((rows) => {
            if (rows) applyInboxCounts(ws, rows);
          })
          .catch(() => {});
      };
      const start = (boot: SidebarBootstrap | null) => {
        if (ws === selWsRef.current) pull(boot);
        else schedulePhase2(() => pull(boot));
      };
      afterSidebarBootstrap(inst, start);
    }
  };

  // Live member presence + leases (klanker#152): SSE device/lease/ws
  // events re-pull the affected ws payloads — or every loaded one when
  // the event carries no workspace scope (device.connected has none).
  const refreshHosts = (wsId?: string) => {
    const targets = wsId ? [wsId] : Object.keys(wsHostsRef.current);
    for (const ws of targets) {
      const inst = activeInstance;
      if (!inst) continue;
      const pull = (boot: SidebarBootstrap | null) => {
        if (boot && Object.prototype.hasOwnProperty.call(boot.hosts_by_workspace, ws)) return;
        const hostsKey = swrKey(inst.id, ws, "hosts");
        subscribeCache<WorkspaceHosts>(hostsKey, (h) => setWsHosts((prev) => ({ ...prev, [ws]: h })));
        void fetchSWR(hostsKey, () => api.fetchWorkspaceHosts(ws), { ttlMs: 15_000, persist: "session" })
          .then((h) => setWsHosts((prev) => ({ ...prev, [ws]: h })))
          .catch(() => {});
      };
      const start = (boot: SidebarBootstrap | null) => {
        if (ws === selWsRef.current) pull(boot);
        else schedulePhase2(() => pull(boot));
      };
      afterSidebarBootstrap(inst, start);
    }
  };

  // True while the local serve is still booting and nothing (not even
  // a cached row) is available to paint yet.
  const workspacesLoading =
    !workspacesLoaded && workspaces.length === 0 && (status?.state === "starting" || !status);

  return {
    workspaces,
    workspacesLoaded,
    workspacesLoading,
    setWorkspaces,
    personaCounts,
    workspaceInboxCounts,
    wsHosts,
    setWsHosts,
    treePersonas,
    setTreePersonas,
    serverSessions,
    setServerSessions,
    sessionTitles,
    setSessionTitles,
    sessionsLoadingByPersona,
    expandWs,
    expandPersona,
    refreshWorkspaces,
    refreshPersonas,
    refreshSessions,
    refreshInbox,
    refreshHosts,
    wsHostsOf,
    personasOf,
    sessionRowsOf,
    prefetchSession,
  };
}
