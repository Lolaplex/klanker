import { useCallback, useEffect, useRef, useState } from "react";
import { classifyPairHash } from "../pairLink";
import type { KlankerInstance, ProcessStatus } from "../types/klanker";
import { api, caps, ensureLocalServePort, localInstance, rememberSecret, secretAccount, serveToProcess, setAuthExpiredHandler, setLocalServePort } from "../services/api";
import { DESKTOP_EVENTS } from "../services/desktopApi";
import type { AuthState } from "../components/AuthGate";

/** An unreachable computer is asked again after at most this long. */
const MAX_RETRY_MS = 30_000;

const LS_SIGNED_IN = "klanker.web.signed_in";

/** A browser that was signed in last time does not wait for the server to say
 *  so again. A pairing link always goes through the gate, which redeems it. */
function startsSignedIn(): boolean {
  if (caps.spawn) return false;
  try {
    return localStorage.getItem(LS_SIGNED_IN) === "1" && classifyPairHash(window.location.hash).kind === "none";
  } catch {
    return false;
  }
}

function rememberSignedIn(signedIn: boolean): void {
  if (caps.spawn) return;
  try {
    if (signedIn) localStorage.setItem(LS_SIGNED_IN, "1");
    else localStorage.removeItem(LS_SIGNED_IN);
  } catch {
    // Private mode without storage: the next start asks the server first.
  }
}

/** Order connected channel instances as one authenticated-user replica
 *  fleet. Rows with a relay-supplied `user_id` cluster under that uid; rows
 *  without user-plane metadata keep their device identity and never merge
 *  into a foreign user accidentally. The managed local endpoint always
 *  stays first. */
export function groupInstancesByAuthenticatedUser(list: KlankerInstance[]): KlankerInstance[] {
  const weight = (inst: KlankerInstance): number => {
    if (inst.id === "local" || inst.kind === "local") return 0;
    if (inst.via === "channel" && inst.user_id) return 1;
    return 2;
  };
  return [...list].sort((a, b) => {
    const wa = weight(a);
    const wb = weight(b);
    if (wa !== wb) return wa - wb;
    if (wa === 1) {
      const byUser = String(a.user_id || "").localeCompare(String(b.user_id || ""));
      if (byUser) return byUser;
    }
    return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  });
}

/**
 * Instance registry + auth + health. Boot: desktop spawns/attaches its
 * local relay in the background (token never asked); web does the
 * same-origin auth check, then loads instances + settings. The 8s health
 * poll rewrites the herd status map for every registered instance.
 */
export function useInstances(args: {
  onSelectInstance: (inst: KlankerInstance | null) => void;
  loadSettings: () => Promise<void>;
  setWsNote: (note: string | null) => void;
  /** Live `/v1/events` health: push invalidations replace aggressive polling. */
  sseHealthy?: boolean;
}): {
  auth: AuthState;
  setAuth: (s: AuthState) => void;
  instances: KlankerInstance[];
  setInstances: React.Dispatch<React.SetStateAction<KlankerInstance[]>>;
  managedId: string | null;
  setManagedId: (id: string | null) => void;
  herd: Record<string, ProcessStatus>;
  setHerd: React.Dispatch<React.SetStateAction<Record<string, ProcessStatus>>>;
  instancesRef: React.MutableRefObject<KlankerInstance[]>;
  herdKey: string;
  refreshInstances: () => Promise<void>;
} {
  const { onSelectInstance, loadSettings, setWsNote, sseHealthy = false } = args;
  const [auth, setAuthState] = useState<AuthState>(() => (startsSignedIn() ? "ok" : "checking"));
  const setAuth = useCallback((next: AuthState) => {
    rememberSignedIn(next === "ok");
    setAuthState(next);
  }, []);
  const [instances, setInstances] = useState<KlankerInstance[]>([]);
  const [managedId, setManagedId] = useState<string | null>(null);
  const [herd, setHerd] = useState<Record<string, ProcessStatus>>({});
  const instancesRef = useRef(instances);
  instancesRef.current = instances;
  const selectRef = useRef(onSelectInstance);
  selectRef.current = onSelectInstance;
  // First-selection latch: the boot listKlankers can lose the serve-start
  // race (401 on a cold token cache); the bootstrap path is the second
  // chance to land on `local` — whichever runs first wins exactly once.
  const didSelectRef = useRef(false);
  const loadSettingsRef = useRef(loadSettings);
  loadSettingsRef.current = loadSettings;
  const wsNoteRef = useRef(setWsNote);
  wsNoteRef.current = setWsNote;

  const herdKey = instances
    .map((inst) => `${inst.id}|${inst.updated_at}|${inst.endpoint?.base_url ?? inst.base_url ?? ""}|${inst.secret ? 1 : 0}`)
    .join("\n");

  // Boot: desktop spawns/attaches its local relay (token never asked); web
  // does the same-origin auth check, then instances + settings.
  useEffect(() => {
    void (async () => {
      if (caps.spawn) {
        // Desktop: never gate the UI on the local serve. The dashboard
        // renders immediately (registry/remotes still usable); the managed
        // serve spawns in the background and the health poll picks it up.
        setAuth("ok");
        // Optimistic boot row: until bootstrap resolves or a serve-state
        // event lands, the UI must know local is starting — not missing.
        setHerd((prev) =>
          prev.local
            ? prev
            : { ...prev, local: { is_running: false, state: "starting", port: 0 } }
        );
        void (async () => {
          try {
            const boot = await api.desktopBootstrap();
            boot.instance.secret = boot.secret;
            rememberSecret(secretAccount(boot.instance), boot.secret);
            setManagedId(boot.instance.id);
            setHerd((prev) => ({ ...prev, [boot.instance.id]: boot.status }));
            // localRelayRemotes() could not race the serve spawn above —
            // now that bootstrap resolved, reload instances so relay
            // remotes merged in by endpoint host are accurate.
            const list = await api.listKlankers();
            setInstances(groupInstancesByAuthenticatedUser(list));
            if (!didSelectRef.current) {
              didSelectRef.current = true;
              selectRef.current(
                list.find((i) => i.id === "local") ?? boot.instance
              );
            }
          } catch (e) {
            wsNoteRef.current(
              `local relay unavailable: ${e instanceof Error ? e.message : String(e)}`
            );
          }
        })();
      } else {
        // Signed in last time: show the app with its stored state right away
        // and ask the server alongside. A dead session still ends at the gate.
        if (startsSignedIn() && !didSelectRef.current) {
          didSelectRef.current = true;
          selectRef.current(localInstance());
        }
        try {
          const st = await api.authStatus(localInstance());
          if (st.enabled && !st.authenticated) {
            setAuth("needed");
            return;
          }
        } catch {
          // Relay unreachable or older relay without /v1/auth/*: proceed anyway.
        }
        setAuth("ok");
      }
      try {
        const list = await api.listKlankers();
        setInstances(groupInstancesByAuthenticatedUser(list));
        // Workspace-first (klanker#150): the endpoint is always the local
        // `klanker serve` / browser origin — it fronts every local, synced
        // and shared workspace. Remotes stay manageable through the devices
        // panel; they are never a chat endpoint.
        const initial =
          list.find((i) => i.id === "local" || i.kind === "local") ??
          (caps.spawn ? null : localInstance());
        if (initial && !didSelectRef.current) {
          didSelectRef.current = true;
          selectRef.current(initial);
        }
      } catch (e) {
        console.error("Failed to load instances:", e);
      }
      void loadSettingsRef.current();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Serve lifecycle sync (desktop): "klanker:serve-state" Tauri event +
  // a 10s serveStatus() poll keep localServePort and the managed health
  // row accurate across Tray restarts and port changes. Native quick-ask
  // intents are re-dispatched onto window because Tauri events never become
  // DOM events by themselves.
  useEffect(() => {
    if (!caps.spawn) return;
    const unlisteners: (() => void)[] = [];
    let cancelled = false;
    let lastLocalState = "";
    const applyLocalState = (process: ProcessStatus) => {
      const becameRunning = process.state === "running" && lastLocalState !== "running";
      lastLocalState = process.state || "";
      setHerd((prev) => ({ ...prev, local: process }));
      if (becameRunning) {
        // If initial bootstrap raced the relay's 503 warming window, refresh
        // mounted remotes quietly once the local relay reaches ready/running.
        void api.listKlankers().then((list) => {
          if (!cancelled) setInstances(groupInstancesByAuthenticatedUser(list));
        }).catch(() => {});
      }
    };
    void (async () => {
      // Runtime global only — no @tauri-apps dependency, PWA-safe.
      const listen = (window as {
        __TAURI__?: {
          event?: {
            listen?: (
              name: string,
              cb: (ev: { payload?: unknown }) => void
            ) => Promise<() => void>;
          };
        };
      }).__TAURI__?.event?.listen;
      if (typeof listen !== "function") return;
      const add = async (name: string, cb: (ev: { payload?: unknown }) => void) => {
        try {
          const off = await listen(name, cb);
          if (cancelled) off();
          else unlisteners.push(off);
        } catch {
          // One missing event name must not disarm the rest of the bridge.
        }
      };
      await add("klanker:serve-state", (ev) => {
        const payload = ev.payload as { port?: number; pid?: number; owned?: boolean; state?: string; detail?: string | null } | undefined;
        const p = payload?.port;
        if (p) setLocalServePort(p);
        const process = serveToProcess({
          state: payload?.state || "running",
          pid: payload?.pid,
          owned: payload?.owned === true,
          port: p || 0,
          detail: payload?.detail,
        });
        applyLocalState(process);
      });
      await add(DESKTOP_EVENTS.focusComposer, () => {
        window.dispatchEvent(new Event(DESKTOP_EVENTS.focusComposer));
      });
      await add(DESKTOP_EVENTS.openSession, (ev) => {
        window.dispatchEvent(new CustomEvent(DESKTOP_EVENTS.openSession, { detail: ev.payload }));
      });
    })();
    const poll = () => {
      if (document.hidden) return;
      void api
        .serveStatus()
        .then((st) => {
          if (st.port) setLocalServePort(st.port);
          applyLocalState(serveToProcess(st));
        })
        .catch(() => {});
    };
    const onServeVisible = () => {
      if (!document.hidden) poll();
    };
    document.addEventListener("visibilitychange", onServeVisible);
    const timer = window.setInterval(poll, sseHealthy ? 120_000 : 10_000);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onServeVisible);
      for (const off of unlisteners.splice(0)) off();
      window.clearInterval(timer);
    };
  }, [sseHealthy]);

  // A dead session cookie in a browser context drops the whole UI back to
  // the AuthGate — detected inside api.ts on any same-origin 401.
  useEffect(() => {
    setAuthExpiredHandler(() => setAuth("needed"));
    return () => setAuthExpiredHandler(null);
  }, []);

  // Health poll every 8s — first repoint the managed serve silently when
  // the last-known port answers with a foreign host_id or nothing at all.
  // The repoint probe is desktop-only: a browser has no managed serve —
  // its local instance is the same-origin relay, probed per-instance below.
  useEffect(() => {
    let stop = false;
    // In-flight serialization: a hanging probe must not overlap later ticks
    // (klanker#254). Per-instance backoff: an unreachable remote otherwise
    // produces a permanent 8s error storm for as long as it stays offline.
    // Transport failures (stopped/lost) back off 8s→16s→…→max 120s; any
    // reachable answer (incl. unauthorized — that is not a transport
    // failure and needs timely recovery after the secret is fixed) resets.
    let inFlight = false;
    const backoff = new Map<string, { fails: number; nextDue: number }>();
    const tick = async () => {
      if (document.hidden || inFlight) return;
      inFlight = true;
      try {
      const hasLocal = instancesRef.current.some((i) => i.kind === "local");
      if (caps.spawn && hasLocal) {
        const port = await ensureLocalServePort();
        if (stop) return;
        if (port === null) {
          setHerd((prev) => {
            // A managed serve that is still booting must not be flipped to
            // "lost" by the health poll — only serve-state / serveStatus may.
            if (prev.local?.state === "starting") return prev;
            return {
              ...prev,
              local: { ...(prev.local || {}), is_running: false, state: "lost" },
            };
          });
        }
      }
      for (const inst of instancesRef.current) {
        const due = backoff.get(inst.id);
        if (due && Date.now() < due.nextDue) continue;
        const isLocal = inst.id === "local" || inst.kind === "local";
        // The native serve lifecycle is authoritative for the managed local:
        // it carries warming/owned/stopped state that a bare /health probe
        // cannot represent. Remote and browser-local instances still use the
        // host-agnostic relay probe.
        const st = isLocal && caps.spawn
          ? await api.serveStatus()
            .then(serveToProcess)
            .catch((): ProcessStatus => ({
              is_running: false,
              port: 0,
              state: "lost",
              detail: "serve status unavailable",
            }))
          : await api.getGatewayStatus(inst);
        if (stop) return;
        const transportFail = st.state === "stopped" || st.state === "lost";
        if (transportFail) {
          const fails = (backoff.get(inst.id)?.fails ?? 0) + 1;
          backoff.set(inst.id, {
            fails,
            nextDue: Date.now() + Math.min(MAX_RETRY_MS, 8_000 * 2 ** (fails - 1)),
          });
        } else {
          backoff.set(inst.id, { fails: 0, nextDue: sseHealthy ? Date.now() + 115_000 : 0 });
        }
        setHerd((prev) => {
          if (
            isLocal &&
            prev[inst.id]?.state === "starting" &&
            (st.state === "lost" || st.state === "stopped")
          ) {
            return prev;
          }
          return { ...prev, [inst.id]: st };
        });
      }
      } finally {
        inFlight = false;
      }
    };
    void tick();
    const onHealthVisible = () => {
      if (document.hidden) return;
      backoff.clear();
      void tick();
    };
    document.addEventListener("visibilitychange", onHealthVisible);
    window.addEventListener("online", onHealthVisible);
    const timer = window.setInterval(() => void tick(), 8_000);
    return () => {
      stop = true;
      document.removeEventListener("visibilitychange", onHealthVisible);
      window.removeEventListener("online", onHealthVisible);
      window.clearInterval(timer);
    };
  }, [herdKey, sseHealthy]);

  const refreshInstances = async () => {
    try {
      const list = await api.listKlankers();
      setInstances(groupInstancesByAuthenticatedUser(list));
    } catch {}
  };

  return {
    auth, setAuth, instances, setInstances, managedId, setManagedId,
    herd, setHerd, instancesRef, herdKey, refreshInstances,
  };
}
