import { useState, useRef, useCallback, useEffect, useMemo, useSyncExternalStore, lazy, Suspense } from "react";
import { Header } from "./components/Header";
import { PrimaryRail, type PrimaryView } from "./components/PrimaryRail";
import { MobileTabBar } from "./components/MobileTabBar";
import { ChatConsole, type ChatPick } from "./components/ChatConsole";
import type { SettingsTab } from "./components/SettingsPanel";
import {
  DesktopSettings,
  KlankerInstance,
  ChatMessage,
  ModelPick,
  NotificationItem,
  ProviderRow,
  HubLink,
} from "./types/klanker";
import { api, apiRequest, caps, isMounted, notifyWhenUnfocused, serializePersonaRowsForStorage } from "./services/api";
import { usePlugins, loadRibbonOrder, loadOverlayPos, saveOverlayPos } from "./plugins/usePlugins";
import { wsSyncBadge } from "./wsTree";
import { PluginTabStrip, PluginTabSurface, PluginOverlayWindow, orderedRibbonEntries, ribbonAssetBase } from "./plugins/mounts";
import { WORKSHOP_TAB_KEY } from "./plugins/builtinWorkshop";
import { MISSIONS_TAB_KEY } from "./plugins/builtinMissions";
import { MEET_TAB_KEY } from "./plugins/builtinMeet";
import type { RibbonEntry } from "./plugins/host";
import { dialogs } from "./services/dialogs";
import { DialogHost } from "./components/DialogHost";
import { Dialog } from "./components/ui/Dialog";
import { createDeltaQueue } from "./chatPersist";
import { appendComposerDraft } from "./composerDraft";
import type { ActiveMissionRow, SessionFocusTarget, SessionRow, SidebarAttentionRow } from "./components/KlankerList";
import { listMissionJobs } from "./services/missionControl";
import { upsertDelegationChip, type DelegationChip } from "./services/delegationChips";
import {
  ChatBucket,
  TurnBusy,
  EMPTY_BUCKET,
  LS_SEL,
  STANDALONE,
  busyForChat,
  busyKey,
  loadBucket,
  mapChat,
  mintSessionId,
  normBucket,
  sendHeld,
} from "./chatBuckets";
import { eventsToMessages, mergeMessages, reconcileChat } from "./chatSync";
import { artifactsFromTurnEvent, mergeArtifacts } from "./artifacts";
import {
  applyPresence,
  checkpointBranch,
  hostBinding,
  hostEventEffect,
  hostLabelFor,
  hostPickerRows,
  hostPickerVisible,
  providerScope,
  runHostSwitch,
} from "./hostPicker";
import { applySyncReactivity, workspaceCollisionNotice } from "./syncReactivity";

import { filterVisibleProviders, localProviderEnvActive, mergeCodingAgentCatalog, resolveTurnProvider, subscribeProviderEnv } from "./services/providerCatalog";
import { refreshProviders as forceHostProviderRefresh } from "./services/streamExtrasApi";
import { Kicker, TurnError, applyTurnTelemetry, runResumableTurn } from "./turnStream";
import { MIN_RELAY } from "./relayCompat";
import { AuthGate } from "./components/AuthGate";
const WorkbenchRail = lazy(() => import("./components/workbench/WorkbenchRail").then((m) => ({ default: m.WorkbenchRail })));
const NotificationCenter = lazy(() => import("./components/NotificationCenter").then((m) => ({ default: m.NotificationCenter })));
const NeedsYouPanel = lazy(() => import("./components/NeedsYouPanel").then((m) => ({ default: m.NeedsYouPanel })));
const SettingsPanel = lazy(() => import("./components/SettingsPanel").then((m) => ({ default: m.SettingsPanel })));
const WorkspaceModal = lazy(() => import("./components/WorkspaceModal").then((m) => ({ default: m.WorkspaceModal })));
const PersonaEditorModal = lazy(() => import("./components/PersonaEditorModal").then((m) => ({ default: m.PersonaEditorModal })));
const InstanceSheet = lazy(() => import("./components/InstanceSheet").then((m) => ({ default: m.InstanceSheet })));
const ConnectDeviceModal = lazy(() => import("./components/ConnectDeviceModal").then((m) => ({ default: m.ConnectDeviceModal })));
const JoinWorkspaceModal = lazy(() => import("./components/JoinWorkspaceModal").then((m) => ({ default: m.JoinWorkspaceModal })));
const NewWorkspaceModal = lazy(() => import("./components/NewWorkspaceModal").then((m) => ({ default: m.NewWorkspaceModal })));
const CommandPalette = lazy(() => import("./components/CommandPalette").then((m) => ({ default: m.CommandPalette })));
const ShortcutsModal = lazy(() => import("./components/ShortcutsModal").then((m) => ({ default: m.ShortcutsModal })));
const OnboardingFrame = lazy(() => import("./components/OnboardingFrame").then((m) => ({ default: m.OnboardingFrame })));
const OnboardingEmpty = lazy(() => import("./components/OnboardingEmpty").then((m) => ({ default: m.OnboardingEmpty })));
const FirstPersonaCard = lazy(() => import("./components/FirstPersonaCard").then((m) => ({ default: m.FirstPersonaCard })));
// MAIN-3: the drawer and every non-Herder primary surface are lazy — the
// entry bundle carries only the rail, the tab bar and the chat stream.
const NavDrawer = lazy(() => import("./components/NavDrawer").then((m) => ({ default: m.NavDrawer })));
const VoicePanel = lazy(() => import("./components/VoicePanel"));
const ComputerUsePanel = lazy(() => import("./components/ComputerUsePanel"));
const PluginGalleryPanel = lazy(() => import("./components/PluginGalleryPanel"));
const SpecialistsTab = lazy(() => import("./components/SpecialistsTab").then((m) => ({ default: m.SpecialistsTab })));
import type { WorkbenchDetail, WorkbenchTabId } from "./components/workbench/types";
import type { WorkspaceTab } from "./components/WorkspaceModal";
import { useKeyboardViewport } from "./hooks/useKeyboardViewport";
import { useInstances } from "./hooks/useInstances";
import { usePersistChats } from "./hooks/usePersistChats";
import { useRelayEvents } from "./hooks/useRelayEvents";
import { useSidebarTree } from "./hooks/useSidebarTree";
import { useChatSync } from "./hooks/useChatSync";
import { useApprovals } from "./hooks/useApprovals";
import { useNotifications, type NotificationToast } from "./hooks/useNotifications";
import { useRelayCompat } from "./hooks/useRelayCompat";
import { HostPicker } from "./components/HostPicker";
import type { PaletteItem } from "./components/CommandPalette";
import { isEditableTarget } from "./lib/editableTarget";
import { ToastStack, type ToastItem } from "./components/ToastStack";
import { UpdateBanner } from "./components/UpdateBanner";
import { OfflineBanner } from "./components/OfflineBanner";
import { ActivityProvider, type ActivityEnv } from "./activity/context";
import { activityKey, sharedMachine } from "./activity/registry";
import { linkFromStatus } from "./activity/link";
import { PersonaActivityAvatar, SessionActivityDot } from "./components/PersonaActivityAvatar";
import {
  parseSetupGroups,
  parseStartRecord,
  setupSavePlan,
  type QuestionPage,
  type SetupAnswers,
  type SetupPage,
  type SetupAgent,
  type SetupProvider,
  type SetupRailGroup,
  type StartAnswers,
  type StartRecord,
} from "./onboarding";
import { currentFace, DRAFT_PERSONA_ID, rememberFace, rollLook, subscribeLooks } from "./activity/appearance";
import { personaFaceToSvg, rasterizeFaceToRgba, updateDocumentFavicon } from "./activity/favicon";
import { isDesktopRuntime, setTrayIcon } from "./services/desktopApi";
import { startupMark } from "./startupTrace";
import {
  applyPersonaName,
  browserSessionStore,
  clearPendingPersonaName,
  clearPersonaNameSkipped,
  contactFollowOn,
  firstPersona,
  isFirstPersonaSkipped,
  markFirstPersonaSkipped,
  markPersonaNameSkipped,
  needsFirstPersonaName,
  UNNAMED_PERSONA_LABEL,
  personaVisibleLabel,
  type PersonaNameTarget,
} from "./firstPersona";
import { chatToJson, chatToMarkdown, copyText, downloadText, exportStem } from "./chatExport";
import { forkSession } from "./services/workbenchApi";
import { fetchSWR, invalidateSWR, invalidateSWRDomain, mutateSWR, peekSWR, removeSWR, swrKey, useSWR, wireSwrInvalidations, writeSWR } from "./services/swrCache";
import { providerRowsKey, sessionEventsKey, sessionListKey, type SidebarSession } from "./services/sessionCache";
import {
  cleanExecutionOptions,
  legacyExecutionOptionsForPick,
  mergeExecutionOptions,
  readTurnMode,
  applyUnboundedPayload,
} from "./services/turnMode";
import { markSessionRead, sessionReadKey } from "./readState";
import { newestSession } from "./sidebarTime";
import { readThemePreference, resolveMode, setThemePreference } from "./theme";
import { useBackDismiss } from "./hooks/useBackDismiss";
import { hapticTap } from "./lib/haptics";
import {
  readOfflineMetadata,
  resolveConnectionState,
  useReconnectRefresh,
  writeOfflineMetadata,
} from "./lib/connectionState";

const DEFAULT_SETTINGS: DesktopSettings = { workspace: "", autostart: false, hub_mode: false };
const MOBILE_BREAKPOINT_WIDTH = 768;

function loadedSettings(loaded: DesktopSettings): DesktopSettings {
  return { ...DEFAULT_SETTINGS, ...loaded };
}

/** Read the workspace-first selection pointer (`klanker.ws.sel`). */
function readWsSel(): { ws: string; persona: string } {
  try {
    const s = JSON.parse(localStorage.getItem(LS_SEL) || "null");
    return {
      ws: s?.ws && /^[\w.-]+$/.test(String(s.ws)) ? String(s.ws) : "",
      persona: s?.persona ? String(s.persona) : "",
    };
  } catch {
    return { ws: "", persona: "" };
  }
}

const LS_START_DISMISSED = "klanker.start.dismissed";
const USER_ID_RE = /^u_[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;

/** Normalize a server/legacy pick into the client state shape. Exact
 *  session/user rows are authoritative even when their options are empty;
 *  legacy userless session rows, workspace/env fallbacks, and older relays
 *  without the field may seed retired localStorage values once. */
function normalizePickOptions(pick: ChatPick, pickKey: string): ChatPick {
  const fallbackScope = pick.scope === "workspace" || pick.scope === "env" || pick.scope === "session";
  const seedLegacy = pick.options === undefined || (fallbackScope && !Object.keys(pick.options || {}).length);
  const options = seedLegacy
    ? legacyExecutionOptionsForPick(pick.provider, pick.model, pickKey)
    : cleanExecutionOptions(pick.options);
  return { ...pick, options };
}

export function App() {
  const [activeInstance, setActiveInstance] = useState<KlankerInstance | null>(null);
  // Canonical user-plane id used to partition server-side model picks. Empty
  // means "owner" on the relay; once the profile resolves the explicit id is
  // sent so the same user does not depend on each remote host's owner default.
  const [modelPickUser, setModelPickUser] = useState("");
  const [chats, setChats] = useState<Record<string, ChatBucket>>({});
  // One live turn per `ws::session` — parallel sessions never lock each
  // other (klanker#150).
  const [turnBusy, setTurnBusy] = useState<Record<string, TurnBusy>>({});
  const [settings, setSettings] = useState<DesktopSettings>(DEFAULT_SETTINGS);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Deep-link target for the next settings open (klanker#188 W15-06): the
  // degraded header indicator lands directly on the devices tab.
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>("providers");
  const [instanceSheetInst, setInstanceSheetInst] = useState<KlankerInstance | null>(null);
  const [selWs, setSelWs] = useState(() => readWsSel().ws);
  // Per-chat provider+model state, keyed by ws + session/persona + execution host.
  const [chatPicks, setChatPicks] = useState<Record<string, ChatPick>>({});
  const [chatProviders, setChatProviders] = useState<ProviderRow[]>([]);
  const [providersStale, setProvidersStale] = useState(false);
  const [chatFavorites, setChatFavorites] = useState<ModelPick[]>([]);
  const [selPersona, setSelPersona] = useState(() => readWsSel().persona || "default");
  const [wsNote, setWsNote] = useState<string | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  // Live harness status line per ws::session — parallel turns must not
  // overwrite each other's progress (klanker#152 R12).
  const [streamStatus, setStreamStatus] = useState<Record<string, string>>({});
  const setStreamStatusFor = useCallback((key: string, s: string | null) => {
    setStreamStatus((prev) => {
      if (s ? prev[key] === s : !(key in prev)) return prev;
      const next = { ...prev };
      if (s) next[key] = s;
      else delete next[key];
      return next;
    });
  }, []);
  const [wsModal, setWsModal] = useState<{ id: string; tab?: WorkspaceTab } | null>(null);
  const [newWsOpen, setNewWsOpen] = useState(false);
  const [joinWsOpen, setJoinWsOpen] = useState(false);
  const [sseHealthy, setSseHealthy] = useState(false);
  const [personaEditor, setPersonaEditor] = useState<{ ws: string; persona: string } | null>(null);
  const [personaSkipNonce, setPersonaSkipNonce] = useState(0);
  const [startRecord, setStartRecord] = useState<StartRecord | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [startErrorClosed, setStartErrorClosed] = useState(false);
  const [startBusy, setStartBusy] = useState(false);
  const [setupProviders, setSetupProviders] = useState<SetupProvider[]>([]);
  const [setupAgents, setSetupAgents] = useState<SetupAgent[]>([]);
  const [setupGroups, setSetupGroups] = useState<SetupRailGroup[] | undefined>(undefined);
  const [startManualOpen, setStartManualOpen] = useState(false);
  const [startDismissed, setStartDismissed] = useState(() => {
    try {
      return localStorage.getItem(LS_START_DISMISSED) === "1";
    } catch {
      return false;
    }
  });
  const startGen = useRef(0);
  const [namingPersona, setNamingPersona] = useState<PersonaNameTarget | null>(null);
  const [connectDevice, setConnectDevice] = useState<{ mode?: "connect" | "add" } | null>(null);
  const [storeSupported, setStoreSupported] = useState(false);
  const [voiceSupported, setVoiceSupported] = useState(false);
  const [sttConfigured, setSttConfigured] = useState<boolean | null>(null);
  const [sttReason, setSttReason] = useState<string | null>(null);
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  // Per-chat host switch (klanker#152): in-flight flag + result note.
  const [hostSwitching, setHostSwitching] = useState(false);
  const [hostNote, setHostNote] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [hubLinks, setHubLinks] = useState<HubLink[]>([]);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTabId>("changes");
  const [workbenchDetail, setWorkbenchDetail] = useState<WorkbenchDetail | null>(null);
  const [workbenchWidth, setWorkbenchWidth] = useState(() => {
    const n = Number(localStorage.getItem("klanker.workbench.width") || 420);
    return Number.isFinite(n) ? Math.max(320, Math.min(640, n)) : 420;
  });
  // MAIN-3: the wide sidebar is gone as primary chrome — navigation lives in
  // the on-demand drawer, so collapse/width/narrow-viewport machinery retired.
  // `primaryView` is the slim rail's active surface; plugin tabs take
  // precedence over it in the center surface while one is active.
  const [primaryView, setPrimaryView] = useState<PrimaryView>("herder");
  const [delegationChips, setDelegationChips] = useState<DelegationChip[]>([]);
  const [missionFocusId, setMissionFocusId] = useState<string | null>(null);
  const [sessionFocus, setSessionFocus] = useState<SessionFocusTarget | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [offlineMeta, setOfflineMeta] = useState(() => readOfflineMetadata());
  const focusSessionRow = useCallback((ws: string, persona: string, id: string) => {
    setSessionFocus({ nonce: Date.now() + Math.random(), ws, persona, id });
  }, []);
  const toggleNavDrawer = useCallback(() => {
    setNavOpen((v) => !v);
  }, []);

  useEffect(() => {
    setDelegationChips([]);
    setMissionFocusId(null);
  }, [activeInstance?.id]);

  const { kbBox, idleH } = useKeyboardViewport();
  useBackDismiss(navOpen, () => setNavOpen(false));

  const activeIdRef = useRef<string | null>(null);
  const chatsRef = useRef(chats);
  chatsRef.current = chats;
  const chatPicksRef = useRef(chatPicks);
  chatPicksRef.current = chatPicks;
  const modelPickUserRef = useRef(modelPickUser);
  modelPickUserRef.current = modelPickUser;
  const modelPickWritesRef = useRef(new Map<string, Promise<unknown>>());
  const turnBusyRef = useRef(turnBusy);
  turnBusyRef.current = turnBusy;
  const selWsRef = useRef(selWs);
  selWsRef.current = selWs;
  const selPersonaRef = useRef(selPersona);
  selPersonaRef.current = selPersona;
  const settingsRef = useRef(settings);
  const settingsWrite = useRef(Promise.resolve());
  const saveGen = useRef(0);
  // Buffered SSE deltas: one setChats per frame instead of one per token.
  // Parallel sessions each hold a queue — the set flushes them all.
  const deltaFlush = useRef(new Set<() => void>());
  const flushDeltas = useCallback(() => {
    for (const f of deltaFlush.current) f();
  }, []);
  // Restored messages per session + in-flight title fetches (no refetch spam).
  const evCache = useRef(new Map<string, ChatMessage[]>());

  useEffect(() => {
    const inst = activeInstance;
    if (!inst) return;
    if (USER_ID_RE.test(inst.user_id || "")) setModelPickUser(inst.user_id || "");
    let stop = false;
    void api.fetchUserProfile(inst)
      .then((profile) => {
        if (stop || !USER_ID_RE.test(profile.id || "")) return;
        setModelPickUser(profile.id);
      })
      .catch(() => {
        // Bare relays predate the user plane; omit `user` so the server's
        // owner fallback applies rather than inventing client-side identity.
      });
    return () => {
      stop = true;
    };
  }, [activeInstance?.id, activeInstance?.endpoint?.base_url, activeInstance?.via, activeInstance?.user_id]);

  const pushToast = useCallback((message: string, kind: ToastItem["kind"] = "info", action?: ToastItem["action"]) => {
    const id = crypto.randomUUID();
    setToasts((prev) => [...prev.slice(-4), { id, kind, message, action }]);
  }, []);
  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);
  useEffect(() => {
    if (!wsNote) return;
    pushToast(wsNote, "error");
    setWsNote(null);
  }, [wsNote, pushToast]);
  useEffect(() => {
    if (!hostNote) return;
    pushToast(hostNote, hostNote.includes("refused") || hostNote.includes("failed") ? "error" : "info");
    setHostNote(null);
  }, [hostNote, pushToast]);
  useEffect(() => {
    try { localStorage.setItem("klanker.workbench.width", String(workbenchWidth)); } catch {}
  }, [workbenchWidth]);

  // The rail needs one close-animation's lifetime of extra mounting so the
  // width-glide can play out — the left sidebar never unmounts, but the rail
  // is a lazy tab tree that should stop polling once hidden.
  const [railMounted, setRailMounted] = useState(workbenchOpen);
  useEffect(() => {
    if (workbenchOpen) {
      setRailMounted(true);
      return;
    }
    const t = setTimeout(() => setRailMounted(false), window.innerWidth < MOBILE_BREAKPOINT_WIDTH ? 0 : 400);
    return () => clearTimeout(t);
  }, [workbenchOpen]);
  // Bucket key: `${ws} ${persona}` — the primary endpoint fronts every
  // workspace, so chat state is never partitioned per instance (klanker#150).
  const selKey = selWs ? `${selWs} ${selPersona || "default"}` : "";

  const selectInstance = useCallback((inst: KlankerInstance | null) => {
    for (const f of deltaFlush.current) f();
    activeIdRef.current = inst?.id ?? null;
    api.saveActiveId(inst?.id ?? null);
    setActiveInstance(inst);
    if (!inst) return;
    tree.setTreePersonas({});
    tree.setServerSessions({});
    tree.setWsHosts({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadSettings = useCallback(async () => {
    const run = settingsWrite.current.then(async () => {
      try {
        const loaded = await api.loadSettings();
        settingsRef.current = loadedSettings(loaded);
        setSettings(settingsRef.current);
      } catch (e) {
        console.error("Failed to load settings", e);
      }
    });
    settingsWrite.current = run.then(() => undefined, () => undefined);
  }, []);

  const inst = useInstances({
    onSelectInstance: selectInstance,
    loadSettings,
    setWsNote,
    sseHealthy,
  });

  const herdStatus = activeInstance ? inst.herd[activeInstance.id] ?? null : null;
  const devicesInst = inst.instances.find((i) => i.id === "local") ?? activeInstance ?? inst.instances[0] ?? null;

  // Approval matching needs the open chat's session + bound host — both
  // declared further down; refs carry them in (same pattern as
  // chatProviderScopeRef below) and are read live on every poll.
  const approvalsSessionRef = useRef("");
  const approvalsDeviceRef = useRef("");
  const approvals = useApprovals({
    activeInstance,
    status: herdStatus,
    workspaceId: selWs,
    sseHealthy,
    sessionRef: approvalsSessionRef,
    deviceRef: approvalsDeviceRef,
  });
  const relayCompat = useRelayCompat({ activeInstance, managedId: inst.managedId, herd: inst.herd });

  // Probe optional store / voice capabilities for active running relay.
  useEffect(() => {
    const inst0 = activeInstance;
    if (!inst0 || herdStatus?.state !== "running") {
      setStoreSupported(false);
      setVoiceSupported(false);
      setSttConfigured(null);
      setSttReason(null);
      return;
    }
    let stop = false;
    void api.getCapabilities(inst0).then((c) => {
      if (stop) return;
      setStoreSupported(c.store);
      setVoiceSupported(c.voice);
      setSttConfigured(c.sttConfigured);
      setSttReason(c.sttReason);
    });
    return () => {
      stop = true;
    };
  }, [activeInstance?.id, herdStatus?.state, activeInstance]);

  // Workspace-scoped voice read-aloud preference.
  useEffect(() => {
    const key = `klanker.voice.${selWs || "default"}`;
    try {
      setVoiceEnabled(localStorage.getItem(key) === "1");
    } catch {
      setVoiceEnabled(false);
    }
    try {
      window.speechSynthesis?.cancel();
    } catch {}
  }, [selWs]);

  const toggleVoice = useCallback(() => {
    setVoiceEnabled((prev) => {
      const next = !prev;
      const key = `klanker.voice.${selWs || "default"}`;
      try {
        localStorage.setItem(key, next ? "1" : "0");
      } catch {}
      if (!next) {
        try {
          window.speechSynthesis?.cancel();
        } catch {}
      }
      return next;
    });
  }, [selWs]);

  const tree = useSidebarTree({
    activeInstance,
    status: herdStatus,
    chats,
    setSelWs,
    setWsNote,
    evCache,
    onResetApprovals: approvals.reset,
    sseHealthy,
    selWs,
  });

  const firstWorkspaceId = tree.workspaces[0]?.id || "";
  const effectiveSelWs = selWs || firstWorkspaceId;

  // --- plugin host: builtins + ws-installed plugins, contributions →
  // ribbon (far-right strip), center tab strip, floating overlays -------
  const plugins = usePlugins(activeInstance, effectiveSelWs);
  const [ribbonOrder, setRibbonOrder] = useState<string[]>([]);
  const [openPluginTabs, setOpenPluginTabs] = useState<string[]>([]);
  const [activePluginTab, setActivePluginTab] = useState<string | null>(null);
  const [openOverlays, setOpenOverlays] = useState<string[]>([]);
  const [overlayPos, setOverlayPos] = useState<Record<string, { x: number; y: number }>>({});
  const orderedPluginRibbonEntries = useMemo(
    () => orderedRibbonEntries(plugins.ribbon, ribbonOrder),
    [plugins.ribbon, ribbonOrder]
  );
  const mobilePluginEntries = useMemo(
    () => orderedPluginRibbonEntries.map((entry) => ({ entry, assetBase: ribbonAssetBase(entry, plugins.plugins) })),
    [orderedPluginRibbonEntries, plugins.plugins]
  );
  const activeRibbonKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const entry of orderedPluginRibbonEntries) {
      const [kind, id] = entry.action.split(":");
      const targetKey = `${entry.pluginId}:${id}`;
      if (
        (kind === "tab" && targetKey === activePluginTab) ||
        (kind === "overlay" && openOverlays.includes(targetKey))
      ) keys.add(entry.key);
    }
    return keys;
  }, [orderedPluginRibbonEntries, activePluginTab, openOverlays]);

  useEffect(() => {
    if (!activeInstance || !effectiveSelWs) return;
    setRibbonOrder(loadRibbonOrder(activeInstance.id, effectiveSelWs));
    setOverlayPos(loadOverlayPos(activeInstance.id, effectiveSelWs));
    setOpenPluginTabs([]);
    setActivePluginTab(null);
    setOpenOverlays([]);
  }, [activeInstance?.id, effectiveSelWs]);

  const pluginTabMeta = activePluginTab
    ? plugins.tabs.find((t) => t.key === activePluginTab) ?? null
    : null;
  const activePlugin = pluginTabMeta
    ? plugins.plugins.find((p) => p.manifest.id === pluginTabMeta.pluginId) ?? null
    : null;

  // builtin.workshop is a plugin tab like any other — open = append +
  // activate; "back to chat" = deactivate (the strip's X closes it).
  const workshopOpen = activePluginTab === WORKSHOP_TAB_KEY;
  const openWorkshopTab = () => {
    setOpenPluginTabs((prev) => (prev.includes(WORKSHOP_TAB_KEY) ? prev : [...prev, WORKSHOP_TAB_KEY]));
    setActivePluginTab(WORKSHOP_TAB_KEY);
  };
  const toggleWorkshop = () => (workshopOpen ? setActivePluginTab(null) : openWorkshopTab());

  // --- HERDER-UI-FINAL: Active Missions sidebar lane --------------------
  // Derived from durable background jobs of the active workspace. Done jobs
  // stay visible until the operator archives them with one click; archived
  // ids persist per instance+workspace in localStorage.
  const missionArchiveStoreKey = `klanker.mission-archive.${activeInstance?.id ?? "none"}.${effectiveSelWs}`;
  const [archivedMissionIds, setArchivedMissionIds] = useState<string[]>(() => {
    try {
      const raw = window.localStorage.getItem(missionArchiveStoreKey);
      return raw ? (JSON.parse(raw) as string[]) : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(missionArchiveStoreKey);
      setArchivedMissionIds(raw ? (JSON.parse(raw) as string[]) : []);
    } catch {
      setArchivedMissionIds([]);
    }
  }, [missionArchiveStoreKey]);
  const missionJobsSwr = useSWR(
    activeInstance && effectiveSelWs ? swrKey(activeInstance.id, effectiveSelWs, "mission-jobs") : "",
    () => (activeInstance ? listMissionJobs(activeInstance, effectiveSelWs) : Promise.resolve([])),
    { ttlMs: 15_000, persist: "session" }
  );
  const activeMissions = useMemo<ActiveMissionRow[]>(() => {
    const archived = new Set(archivedMissionIds);
    const rows: ActiveMissionRow[] = [];
    for (const job of missionJobsSwr.data || []) {
      if (archived.has(job.id)) continue;
      const st = (job.status || "").toLowerCase();
      if (st === "running" || st === "queued") {
        rows.push({
          id: job.id,
          title: (job.prompt || job.goal || job.id).slice(0, 80),
          status: st === "running" ? "running" : "waiting",
          ws: effectiveSelWs,
        });
      } else if (st === "done") {
        rows.push({
          id: job.id,
          title: (job.prompt || job.goal || job.id).slice(0, 80),
          status: "done",
          ws: effectiveSelWs,
        });
      }
    }
    return rows;
  }, [missionJobsSwr.data, archivedMissionIds, effectiveSelWs]);
  const missionCountSwr = useSWR(
    activeInstance && effectiveSelWs ? swrKey(activeInstance.id, effectiveSelWs, "mission-count") : "",
    async () => {
      if (!activeInstance) return 0;
      const r = await apiRequest<{ missions?: Record<string, unknown>[] }>(
        activeInstance,
        `/v1/missions?workspace=${encodeURIComponent(effectiveSelWs)}`
      );
      return (Array.isArray(r.missions) ? r.missions : []).filter((row) => {
        const meta = row.meta && typeof row.meta === "object" ? row.meta as Record<string, unknown> : {};
        return ["active", "waiting", "blocked"].includes(String(meta.status || "").toLowerCase());
      }).length;
    },
    { ttlMs: 15_000, persist: "session" }
  );
  const jobBackedMissionCount = useMemo(
    () => activeMissions.filter((row) => row.status === "running" || row.status === "waiting").length,
    [activeMissions]
  );
  // New relays expose the curated mission projection. Older relays do not:
  // the badge falls back to the same durable job rows the drawer renders.
  const activeMissionCount = missionCountSwr.data ?? jobBackedMissionCount;
  const archiveMission = useCallback(
    (id: string) => {
      setArchivedMissionIds((cur) => {
        const next = cur.includes(id) ? cur : [...cur, id];
        try {
          window.localStorage.setItem(missionArchiveStoreKey, JSON.stringify(next));
        } catch { /* storage full/blocked — in-memory still correct */ }
        return next;
      });
    },
    [missionArchiveStoreKey]
  );
  const openMissionsTab = useCallback(() => {
    setOpenPluginTabs((prev) => (prev.includes(MISSIONS_TAB_KEY) ? prev : [...prev, MISSIONS_TAB_KEY]));
    setActivePluginTab(MISSIONS_TAB_KEY);
  }, []);
  const openMissionEscapeHatch = useCallback(() => {
    openMissionsTab();
  }, [openMissionsTab]);
  const openDelegationTarget = useCallback(
    (row: DelegationChip) => {
      if (row.workspace && row.workspace !== effectiveSelWs) {
        tree.expandWs(row.workspace);
        setSelWs(row.workspace);
        setSelPersona(tree.personasOf(row.workspace)?.[0]?.id || "default");
      }
      setMissionFocusId(row.missionId || null);
      openMissionsTab();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tree helpers are stable shell wiring
    [effectiveSelWs, openMissionsTab]
  );
  const selectHerderMainStream = useCallback(() => {
    setActivePluginTab(null);
    const ws = effectiveSelWs;
    if (!ws) return;
    const primary = tree.personasOf(ws)?.[0]?.id;
    if (primary && primary !== selPersona) selectPersona(ws, primary);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tree helpers/selectPersona are stable shell wiring
  }, [effectiveSelWs, selPersona]);
  const openMeetTab = () => {
    setOpenPluginTabs((prev) => (prev.includes(MEET_TAB_KEY) ? prev : [...prev, MEET_TAB_KEY]));
    setActivePluginTab(MEET_TAB_KEY);
  };

  // MAIN-3 primary rail selection. Missions is a native plugin tab (lazy
  // Mission Control), so the rail entry routes through the same tab-opening
  // path the drawer/omnisearch use; the shell-native surfaces swap the
  // center panel directly. Selecting any rail entry leaves the plugin-tab
  // surface so the panel is actually visible.
  const selectPrimaryView = useCallback((view: PrimaryView) => {
    setNavOpen(false);
    if (view === "missions") {
      openMissionsTab();
      return;
    }
    setActivePluginTab(null);
    if (view === "herder") {
      setPrimaryView("herder");
      selectHerderMainStream();
      return;
    }
    setPrimaryView(view);
  }, [openMissionsTab, selectHerderMainStream]);

  // Rail highlight: an active plugin tab means the operator is inside a
  // plugin surface — missions gets its own highlight, every other tab
  // counts as the Plugins surface.
  const railActiveView: PrimaryView = activePluginTab
    ? activePluginTab === MISSIONS_TAB_KEY
      ? "missions"
      : "plugins"
    : primaryView;

  const onRibbonAction = (e: RibbonEntry) => {
    const [kind, id] = e.action.split(":");
    const key = `${e.pluginId}:${id}`;
    if (kind === "tab") {
      setOpenPluginTabs((prev) => (prev.includes(key) ? prev : [...prev, key]));
      setActivePluginTab(key);
    } else if (kind === "overlay") {
      setOpenOverlays((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
      if (!overlayPos[key]) {
        const next = { ...overlayPos, [key]: { x: 120 + openOverlays.length * 32, y: 120 + openOverlays.length * 32 } };
        setOverlayPos(next);
        if (activeInstance) saveOverlayPos(activeInstance.id, effectiveSelWs, next);
      }
    }
  };

  const onSelectTab = (view: string) => {
    if (view === "chat") {
      // The fixed Chat tab always means the Herder stream — not whichever
      // rail surface happened to be underneath the plugin tab.
      setPrimaryView("herder");
      setActivePluginTab(null);
      return;
    }
    setActivePluginTab(view);
  };

  const onClosePluginTab = (key: string) => {
    setOpenPluginTabs((prev) => {
      const next = prev.filter((k) => k !== key);
      if (activePluginTab === key) setActivePluginTab(next[next.length - 1] ?? null);
      return next;
    });
  };

  useEffect(() => {
    if (!selWs) return;
    const rows = tree.treePersonas[selWs];
    if (!rows?.length || rows.some((p) => p.id === selPersona)) return;
    const configured = tree.workspaces.find((w) => w.id === selWs)?.default_persona;
    const next = rows.find((p) => p.id === configured)?.id ?? rows[0]?.id;
    if (!next) return;
    setSelPersona(next);
    tree.expandPersona(selWs, next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selWs, selPersona, tree.treePersonas, tree.workspaces]);

  // Workshop shows every workspace's plate — persona faces must hydrate for
  // all of them, not just the selected/expanded ones (else plates fall back
  // to generated blobs until the sidebar happens to load that workspace).
  useEffect(() => {
    if (activePluginTab === WORKSHOP_TAB_KEY) tree.refreshPersonas();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePluginTab]);

  const activeIsLocal = activeInstance?.kind === "local" || activeInstance?.id === "local";
  const onboardingInstanceReady = !!activeInstance && inst.auth === "ok" && (!activeIsLocal || herdStatus?.state === "running" || tree.workspacesLoaded);

  const loadStart = useCallback(async () => {
    if (!onboardingInstanceReady) return;
    const gen = ++startGen.current;
    try {
      const row = parseStartRecord(await api.readOnboarding(selWs));
      if (gen !== startGen.current) return;
      setStartRecord(row);
      setStartError(null);
      setStartErrorClosed(false);
    } catch (e) {
      if (gen !== startGen.current) return;
      const text = e instanceof Error ? e.message : String(e);
      setStartError(text);
      console.warn("onboarding probe failed", text);
    }
  }, [onboardingInstanceReady, selWs]);

  useEffect(() => {
    void loadStart();
  }, [loadStart]);

  const changeStart = useCallback(async (
    action: "advance" | "back" | "restart" | "answer" | "skip",
    detail?: {
      page: QuestionPage | SetupPage;
      answers: StartAnswers | SetupAnswers;
      modelPick?: { provider: string; model: string } | null;
      secret?: { keyEnv: string; key: string } | null;
    },
  ) => {
    const gen = ++startGen.current;
    setStartBusy(true);
    setStartError(null);
    try {
      if (detail?.secret && activeInstance) {
        await api.setProviderSecret(activeInstance, detail.secret.keyEnv, detail.secret.key);
      }
      if (detail?.modelPick && activeInstance && selWs) {
        await api.setModelPick(activeInstance, selWs, detail.modelPick.provider, detail.modelPick.model);
      }
      const row = parseStartRecord(await api.updateOnboarding(action, selWs, startRecord?.user || "", detail));
      if (gen !== startGen.current) return;
      setStartRecord(row);
      setStartErrorClosed(false);
      if (row.done) setStartManualOpen(false);
      if (action === "restart") setSettingsOpen(false);
    } catch (e) {
      if (gen !== startGen.current) return;
      setStartError(e instanceof Error ? e.message : String(e));
    } finally {
      if (gen === startGen.current) setStartBusy(false);
    }
  }, [activeInstance, selWs, startRecord?.user]);

  const dismissStart = useCallback(() => {
    try {
      localStorage.setItem(LS_START_DISMISSED, "1");
    } catch {}
    setStartDismissed(true);
    setStartManualOpen(false);
    setStartErrorClosed(true);
  }, []);

  const restartStartFlow = useCallback(() => {
    try {
      localStorage.removeItem(LS_START_DISMISSED);
    } catch {}
    setStartDismissed(false);
    setStartManualOpen(true);
    void changeStart("restart");
  }, [changeStart]);

  const { flushPersist } = usePersistChats({
    chats,
    chatsRef,
    setChats,
    sessionTitles: tree.sessionTitles,
    selWs,
    selPersona,
    selKey,
  });

  const bucket = selKey ? chats[selKey] : undefined;
  const openChat = bucket?.items.find((item) => item.id === bucket.openId) ?? bucket?.items[0] ?? null;
  const firstChatTraceMarked = useRef(false);
  useEffect(() => {
    if (!openChat || firstChatTraceMarked.current) return;
    firstChatTraceMarked.current = true;
    startupMark("first_chat_render");
  }, [openChat]);

  // Always keep one open draft per bucket: the composer is keyed by chat id,
  // so a draft created by the first keystroke would remount it mid-typing
  // and drop focus (mobile eats every char after the first).
  useEffect(() => {
    if (!selKey || openChat) return;
    setChats((prev) => {
      const b = normBucket(prev[selKey] ?? EMPTY_BUCKET);
      if (b.items.some((i) => i.id === b.openId)) return prev;
      const id = crypto.randomUUID();
      return {
        ...prev,
        [selKey]: { openId: id, items: [...b.items, { id, session: "", messages: [], draft: true }] },
      };
    });
  }, [selKey, openChat]);

  const messages = openChat?.messages ?? [];

  useEffect(() => {
    if (selWs && openChat?.session && openChat.messages.length) markSessionRead(selWs, openChat.session);
  }, [selWs, openChat?.session, openChat?.messages.length]);

  // Header headline: Workspace > Persona + the open chat's title.
  const headerChatTitle = (() => {
    if (!openChat || !selWs || !selPersona) return undefined;
    const row = tree
      .sessionRowsOf(selWs, selPersona)
      ?.find((r) => r.chatId === openChat.id || r.session === openChat.session);
    if (row && row.label !== "new chat" && row.label !== "…") return row.label;
    const first = openChat.messages.find((m) => m.role === "user")?.content?.trim();
    if (first) return first.length > 28 ? `${first.slice(0, 28)}…` : first;
    return openChat.session || undefined;
  })();
  // This chat's own turn shows the spinner; another row bound to the same
  // session holds the composer. A busy `ws::ses1` never holds `ws::ses2`.
  const isLoadingTurn = Boolean(openChat && busyForChat(turnBusy, openChat.id));
  const sendHold = Boolean(
    openChat && sendHeld(turnBusy, selWs, openChat.session, openChat.id)
  );

  const applyToChat = useCallback(
    (key: string, chatId: string, fn: (messages: ChatMessage[]) => ChatMessage[]) => {
      setChats((prev) =>
        mapChat(prev, key, chatId, (item) => {
          if (busyForChat(turnBusyRef.current, chatId)) return item;
          const next = fn(item.messages);
          return next === item.messages ? item : { ...item, messages: next };
        })
      );
    },
    []
  );

  const { remoteActive } = useChatSync({
    activeInstance,
    openChat,
    selKey,
    selWs,
    selPersona,
    setChats,
    turnBusyRef,
    evCache,
    setSessionTitles: tree.setSessionTitles,
    setStreamStatus: setStreamStatusFor,
  });

  // --- per-chat host (klanker#152) ----------------------------------------
  // Member devices + presence + leases for the open workspace — the same
  // /v1/workspaces/<ws>/hosts payload the sidebar badges use.
  const wsHosts = selWs ? tree.wsHostsOf(selWs) : undefined;
  // Bound host for the open chat: the server session row wins; the chat's
  // remembered pick covers drafts and sessions the relay never listed.
  const sessionBoundHost = (() => {
    const sess = openChat?.session || "";
    const server = sess
      ? tree.serverSessions[selKey]?.find((s) => s.id === sess)?.host
      : undefined;
    return server ?? openChat?.host ?? "";
  })();
  // A live turn or an active (ws, session) lease locks the picker.
  const chatHostBinding = hostBinding({
    sessionHost: sessionBoundHost,
    session: openChat?.session || "",
    hosts: wsHosts,
    running: isLoadingTurn || sendHold || remoteActive,
  });
  // Provider manifest follows the effective execution host — remote member
  // hosts are read over the /v1/remote/dev-<id> mount, never mixed.
  const chatProviderScope = providerScope(chatHostBinding.host, wsHosts);
  const providerScopeKey =
    chatProviderScope.kind === "remote" ? chatProviderScope.mountId : "local";
  const providersDisabled =
    chatProviderScope.kind === "remote" && !chatProviderScope.online;
  const chatProviderScopeRef = useRef(chatProviderScope);
  chatProviderScopeRef.current = chatProviderScope;
  approvalsSessionRef.current = openChat?.session || "";
  approvalsDeviceRef.current = chatHostBinding.host || "";
  useEffect(() => {
    wireSwrInvalidations();
  }, []);
  // The remembered provider/model pick keys on ws + chat + effective host
  // — provider manifests differ per host, so a pick must never bleed into
  // a differently-hosted chat (klanker#152 R12).
  const pickKey = `${selWs || "default"}::${openChat?.session || selPersona || "default"}::${chatHostBinding.host || "local"}`;
  const modelPickRemoteDeviceId = chatProviderScope.kind === "remote" ? chatProviderScope.deviceId : undefined;

  const modelPickRouteOpts = useCallback(() => ({
    user: modelPickUserRef.current || undefined,
    remoteDeviceId: chatProviderScopeRef.current.kind === "remote"
      ? chatProviderScopeRef.current.deviceId
      : undefined,
  }), []);

  const persistChatModelPick = useCallback((key: string, pick: ChatPick, session: string) => {
    const inst = activeInstance;
    if (!inst) return null;
    const writeKey = `${key}::${session || "user"}`;
    const routeOpts = modelPickRouteOpts();
    const prior = modelPickWritesRef.current.get(writeKey);
    const write = (prior || Promise.resolve()).then(async () => {
      try {
        if (routeOpts.remoteDeviceId && !routeOpts.user) {
          throw new Error("canonical user identity unavailable on the local host");
        }
        const saved = await api.setModelPick(inst, selWs, pick.provider, pick.model, session, {
          ...routeOpts,
          options: pick.options || {},
        });
        if (routeOpts.user && saved.user !== routeOpts.user) {
          throw new Error("execution host does not persist user-scoped picks (upgrade agents-relay)");
        }
        if (saved.options === undefined && Object.keys(pick.options || {}).length) {
          throw new Error("execution host does not persist pick options (upgrade agents-relay)");
        }
        setChatPicks((prev) => {
          if (!pick.provider && !pick.model) {
            if (prev[key]?.provider || prev[key]?.model) return prev;
            const next = { ...prev };
            const resolved = normalizePickOptions({
              provider: saved.provider,
              model: saved.model,
              options: saved.options,
              scope: saved.scope,
            }, key);
            if (resolved.provider || resolved.model) next[key] = resolved;
            else delete next[key];
            return next;
          }
          const cur = prev[key];
          if (!cur || cur.provider !== pick.provider || cur.model !== pick.model) return prev;
          if (JSON.stringify(cleanExecutionOptions(cur.options)) !== JSON.stringify(cleanExecutionOptions(pick.options))) return prev;
          return {
            ...prev,
            [key]: {
              ...cur,
              scope: session ? "session_user" : "user",
              // A draft user-recency write must still pin once the session is
              // minted; a completed session write is fully saved and must not
              // be rewritten before every later turn.
              chosen: session ? false : cur.chosen,
            },
          };
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error || "relay unavailable");
        pushToast(`model pick not saved: ${detail}`, "error");
      }
    });
    modelPickWritesRef.current.set(writeKey, write);
    void write.finally(() => {
      if (modelPickWritesRef.current.get(writeKey) === write) modelPickWritesRef.current.delete(writeKey);
    });
    return write;
  }, [activeInstance, selWs, pushToast, modelPickRouteOpts]);

  const flushChatModelPickWrites = useCallback(async (key: string, session: string) => {
    const writeKey = `${key}::${session || "user"}`;
    const pending = modelPickWritesRef.current.get(writeKey);
    if (pending) await pending;
  }, []);

  // Model pick lives on the execution host's relay. Session+user state is
  // authoritative; user/workspace/env resolutions seed chats that do not have
  // local in-memory state yet. Remote-bound chats use the same contract through
  // the local `/v1/remote/dev-<id>` mount — never a parallel client cache.
  useEffect(() => {
    const inst = activeInstance;
    if (!inst || !selKey) return;
    // A remote execution host must never guess that its owner is this
    // operator. Wait for the local canonical user id; local hosts may use
    // their server-side owner fallback while the profile is still loading.
    if (modelPickRemoteDeviceId && !modelPickUser) return;
    let stop = false;
    void api
      .getModelPick(inst, selWs, openChat?.session || "", {
        user: modelPickUser || undefined,
        remoteDeviceId: modelPickRemoteDeviceId,
      })
      .then((pick) => {
        if (stop || (!pick.provider && !pick.model)) return;
        if (!modelPickRemoteDeviceId && !modelPickUserRef.current && USER_ID_RE.test(pick.user || "")) {
          setModelPickUser(pick.user || "");
        }
        const next = normalizePickOptions({ provider: pick.provider, model: pick.model, options: pick.options, scope: pick.scope }, pickKey);
        // Lazy lossless migration: a legacy userless session pick was already
        // an explicit selection. When retired localStorage contributes options
        // for it, write the same selection back as session+user state once.
        // Workspace/env fallbacks are never promoted — they were not proof of
        // this user's own choice.
        if (pick.scope === "session" && openChat?.session && Object.keys(next.options || {}).length) {
          void persistChatModelPick(pickKey, next, openChat.session);
        }
        setChatPicks((prev) => {
          const exact = pick.scope === "session_user" || pick.scope === "session";
          // Never let an in-flight save-on-pick response race backwards over
          // a newer local operator choice. Failed writes stay explicit via the
          // error toast instead of being silently reverted.
          if (!prev[pickKey] || (exact && !prev[pickKey].chosen)) return { ...prev, [pickKey]: next };
          return prev;
        });
      })
      .catch(() => {});
    return () => {
      stop = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selKey, pickKey, openChat?.session, modelPickUser, modelPickRemoteDeviceId, activeInstance?.id]);

  // A pending ask on a remote-bound turn is a mirrored remote approval —
  // the banner names the host the user is deciding for.
  const remoteApprovalLabel =
    approvals.pending && chatProviderScope.kind === "remote"
      ? hostLabelFor(wsHosts, chatProviderScope.deviceId)
      : null;

  const pushNotificationToast = useCallback((toast: NotificationToast) => {
    const severe = ["error", "critical", "urgent"].includes((toast.severity || "").toLowerCase()) || toast.notification.type === "failure";
    const message = toast.body ? `${toast.title}\n${toast.body}` : toast.title;
    if (toast.notification.type === "meeting.detected") {
      // the detection popup: offer capture, land on the meet tab either way
      const inst = activeInstance;
      const ws = toast.notification.workspace || selWsRef.current;
      pushToast(message, "info", {
        label: "record",
        run: () => {
          openMeetTab();
          if (inst && ws) {
            void api.abiCall(inst, "capability.invoke",
              { capability_id: "ears.capture", params: { action: "start" } },
              { workspace_id: ws })
              .catch((e) => pushToast(`capture start failed: ${e instanceof Error ? e.message : e}`, "error"));
          }
        },
      });
      return;
    }
    pushToast(message, severe ? "error" : "info");
  }, [pushToast, openMeetTab, activeInstance]);

  const notifications = useNotifications({
    instance: activeInstance,
    workspace: selWs || undefined,
    enabled: herdStatus?.state === "running",
    onToast: pushNotificationToast,
  });

  const refreshLiveLanes = async () => {
    const current = activeInstance;
    if (current) {
      void api.getGatewayStatus(current)
        .then((status) => inst.setHerd((prev) => ({ ...prev, [current.id]: status })))
        .catch(() => {});
    }
    tree.refreshWorkspaces();
    tree.refreshPersonas(undefined, { force: true });
    tree.refreshSessions();
    tree.refreshHosts();
    tree.refreshInbox();
    await notifications.refresh();
  };

  const deviceOnline = useReconnectRefresh(() => {
    void refreshLiveLanes();
  });
  const [serveRetrying, setServeRetrying] = useState(false);
  // Retry on "can't reach host": when the dead instance rides the managed
  // serve (local, or a remote mounted through it) a bare re-probe can never
  // succeed — restart the serve like the tray action does, then refresh.
  // A direct-endpoint remote keeps the plain re-probe.
  const retryConnection = async () => {
    const current = activeInstance;
    const ridesManagedServe = Boolean(
      caps.spawn && current && (current.kind === "local" || isMounted(current))
    );
    if (!ridesManagedServe) {
      await refreshLiveLanes();
      return;
    }
    setServeRetrying(true);
    try {
      await api.serveRestart(settingsRef.current.hub_mode).catch(() => null);
      await refreshLiveLanes();
    } finally {
      setServeRetrying(false);
    }
  };
  const retryRestartsServe = Boolean(
    caps.spawn && activeInstance && (activeInstance.kind === "local" || isMounted(activeInstance))
  );
  const connectionState = resolveConnectionState({ deviceOnline, status: herdStatus });

  useEffect(() => {
    if (!tree.workspaces.length) return;
    setOfflineMeta(writeOfflineMetadata(tree.workspaces, tree.treePersonas));
  }, [tree.workspaces, tree.treePersonas]);

  const offlineShell = connectionState === "device_offline" || connectionState === "relay_unreachable";
  const offlineCacheActive = Boolean(
    offlineShell
    && (tree.workspaces.length > 0 || offlineMeta?.workspaces.length)
  );
  const navWorkspaces = useMemo(
    () => offlineCacheActive && tree.workspaces.length === 0 && offlineMeta
      ? offlineMeta.workspaces.map((ws) => ({ ...ws }))
      : tree.workspaces,
    [offlineCacheActive, offlineMeta, tree.workspaces]
  );
  const navPersonasOf = useCallback((ws: string) => {
    const live = tree.personasOf(ws);
    if (live !== undefined) return live;
    if (!offlineCacheActive || !offlineMeta) return live;
    return offlineMeta.klankers[ws] ?? [];
  }, [offlineCacheActive, offlineMeta, tree]);
  const navSessionRowsOf = useCallback((ws: string, persona: string) => {
    if (offlineCacheActive) return [];
    return tree.sessionRowsOf(ws, persona);
  }, [offlineCacheActive, tree]);

  const openNotificationTarget = (item: NotificationItem) => {
    if (item.type === "meeting.detected") {
      openMeetTab();
      return;
    }
    let ws = item.workspace || selWsRef.current;
    let persona = item.persona || "";
    let session = item.session || "";
    if (item.url) {
      try {
        const parsed = new URL(item.url, window.location.origin);
        ws = parsed.searchParams.get("workspace") || parsed.searchParams.get("ws") || ws;
        persona = parsed.searchParams.get("persona") || persona;
        session = parsed.searchParams.get("session") || session;
        const pathMatch = /\/workspaces\/([^/?#]+)\/sessions\/([^/?#]+)/.exec(parsed.pathname);
        if (pathMatch) {
          ws = decodeURIComponent(pathMatch[1]);
          session = decodeURIComponent(pathMatch[2]);
        }
      } catch {}
    }
    if (!ws) return;
    if (!persona) persona = ws === selWsRef.current ? selPersonaRef.current || "default" : "default";
    if (session) {
      selectChat(ws, persona, session, true);
      focusSessionRow(ws, persona, session);
    } else if (persona) {
      selectPersona(ws, persona);
    } else {
      tree.expandWs(ws);
      setSelWs(ws);
    }
    setNavOpen(false);
  };

  // Launch deep links: consume ?workspace|?ws, ?persona, ?session and
  // ?view=inbox once the workspace list is loaded. Notification taps
  // (sw.js openWindow(data.url)) and manifest shortcuts land here on cold
  // window opens — without this the params were silently dropped and the
  // app opened at the last stored selection instead.
  const deepLinkConsumed = useRef(false);
  const pendingLaunchDraft = useRef<{ ws: string; draft: string } | null>(null);
  useEffect(() => {
    if (deepLinkConsumed.current || !tree.workspacesLoaded) return;
    deepLinkConsumed.current = true;
    const params = new URLSearchParams(window.location.search);
    const launchKeys = [
      "workspace", "ws", "persona", "klanker", "session", "view",
      "share_title", "share_text", "share_url", "title", "text", "url",
      "klanker_uri", "protocol", "prompt",
    ];
    if (!launchKeys.some((key) => params.has(key)) && window.location.pathname !== "/share-target") return;
    void import("./launchDeepLink").then(({ parseLaunchDeepLink }) => {
      const link = parseLaunchDeepLink(window.location.search);
      if (link) {
        const targetWs = link.ws || selWsRef.current;
        const rememberedPersona = readWsSel().persona;
        const targetPersona = link.ws || link.personaExplicit
          ? link.persona
          : rememberedPersona;
        const injectDraft = (persona = targetPersona || "default") => {
          if (link.draft && targetWs) {
            appendDraftToChat(`${targetWs} ${persona}`, link.draft);
            window.setTimeout(() => window.dispatchEvent(new Event("klanker:focus-composer")), 0);
          }
        };
        const deferDraftForPersona = Boolean(link.draft && targetWs && !link.personaExplicit && !targetPersona);
        if (deferDraftForPersona && targetWs) {
          pendingLaunchDraft.current = { ws: targetWs, draft: link.draft || "" };
          tree.expandWs(targetWs);
        }
        if (link.session && link.ws) {
          selectChat(link.ws, link.persona, link.session, true);
          focusSessionRow(link.ws, link.persona, link.session);
          if (!deferDraftForPersona) injectDraft();
        } else if (link.ws) {
          selectPersona(link.ws, link.persona, deferDraftForPersona ? undefined : injectDraft);
        } else if (link.personaExplicit && selWsRef.current) {
          selectPersona(selWsRef.current, link.persona, injectDraft);
        } else if (!deferDraftForPersona) {
          injectDraft();
        }
        if (link.view === "inbox") {
          const inboxWs = link.ws || selWsRef.current;
          if (inboxWs) setWsModal({ id: inboxWs, tab: "inbox" });
        } else if (link.view === "workshop") {
          openWorkshopTab();
        }
      }
      let consumedParams = false;
      for (const key of launchKeys) {
        if (!params.has(key)) continue;
        params.delete(key);
        consumedParams = true;
      }
      if (consumedParams || window.location.pathname === "/share-target") {
        const q = params.toString();
        const path = window.location.pathname === "/share-target" ? "/" : window.location.pathname;
        try {
          window.history.replaceState(window.history.state, "", path + (q ? `?${q}` : ""));
        } catch {}
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-shot launch intent; selectChat/selectPersona are not memoized
  }, [tree.workspacesLoaded]);

  // Cold-start share targets carry no persona. Wait for the workspace persona
  // rows instead of inventing a "default" recipient on ws_<hex> hosts whose
  // first persona has a real name.
  useEffect(() => {
    const pending = pendingLaunchDraft.current;
    if (!pending) return;
    const rows = tree.treePersonas[pending.ws];
    if (!rows) return;
    const configured = tree.workspaces.find((w) => w.id === pending.ws)?.default_persona;
    const persona = rows.find((p) => p.id === configured)?.id ?? rows[0]?.id ?? "default";
    pendingLaunchDraft.current = null;
    selectPersona(pending.ws, persona, () => {
      appendDraftToChat(`${pending.ws} ${persona}`, pending.draft);
      window.setTimeout(() => window.dispatchEvent(new Event("klanker:focus-composer")), 0);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-shot launch draft; selectPersona is not memoized
  }, [tree.treePersonas, tree.workspaces]);

  // Workshop map data — hub links are the remote docks. Fetched on entry
  // and polled while the map is open (links are rare and cheap).
  useEffect(() => {
    if (activePluginTab !== WORKSHOP_TAB_KEY) return;
    let live = true;
    const pull = () => {
      api.fetchHubLinks()
        .then((rows) => live && setHubLinks(rows))
        .catch(() => {});
    };
    pull();
    const t = window.setInterval(pull, 30000);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, [activePluginTab]);

  useRelayEvents({
    activeInstance,
    status: herdStatus,
    onHealth: (healthy) => {
      setSseHealthy(healthy);
      notifications.handleStreamHealth(healthy);
    },
    onEvent: (ev) => {
      notifications.handleRelayEvent(ev);
      if (ev.kind === "inbox.changed") {
        const ws = ev.workspace || selWs;
        tree.refreshInbox(ws || undefined);
        if (activeInstance && ws) invalidateSWR(swrKey(activeInstance.id, ws, "ws-inbox-tab"));
      } else if (ev.kind === "a2a.changed") {
        const ws = ev.workspace || selWs;
        if (activeInstance && ws) invalidateSWR(swrKey(activeInstance.id, ws, "a2a-threads"));
      } else if (ev.kind === "mission.updated") {
        invalidateSWRDomain("missions");
        const ws = ev.workspace || selWs;
        if (activeInstance && ws) {
          invalidateSWR(swrKey(activeInstance.id, ws, "mission-count"));
          invalidateSWR(swrKey(activeInstance.id, ws, "mission-jobs"));
        }
      } else if (ev.kind === "workspace.changed" || ev.kind === "session.changed" || ev.kind === "store.changed") {
        // Sync reactivity (klanker#184): a store.changed echoes synced
        // datoms (messages/sessions/personas) landing in the local store —
        // stale the cache lanes and re-pull session rows instead of
        // waiting for Ctrl+R. A share collision is non-blocking but must
        // never fail silently (klanker#186).
        const collision = workspaceCollisionNotice(ev);
        if (collision) pushToast(collision, "error");
        applySyncReactivity(ev, tree);
      } else if (ev.kind === "provider.changed") {
        invalidateSWRDomain("providers");
        // Manifest/secret edits on any host — provider rows + badges
        // update live instead of on the next manual refresh (klanker#169).
        refreshProviders();
      } else if (ev.kind === "host.changed") {
        tree.refreshHosts();
      } else if (ev.kind === "device.changed") {
        void inst.refreshInstances();
        tree.refreshHosts();
      } else if (ev.kind === "persona.changed") {
        invalidateSWRDomain("personas");
        invalidateSWRDomain("sessions");
        invalidateSWRDomain("archive");
        tree.refreshPersonas(ev.workspace || undefined);
      } else if (ev.kind === "remote.changed") {
        void inst.refreshInstances();
      } else if (ev.kind.startsWith("delegation.")) {
        setDelegationChips((rows) => upsertDelegationChip(rows, ev));
        const ws = ev.workspace || selWs;
        if (activeInstance && ws) {
          invalidateSWR(swrKey(activeInstance.id, ws, "mission-count"));
          invalidateSWR(swrKey(activeInstance.id, ws, "mission-jobs"));
        }
      } else if (ev.kind === "approval.changed") {
        approvals.refresh();
      } else if (ev.kind === "peer.status") {
        void inst.refreshInstances();
        tree.refreshHosts(ev.workspace || undefined);
      } else if (ev.kind === "run.started" || ev.kind === "run.done") {
        const ws = ev.workspace || selWs;
        tree.refreshSessions(ws || undefined);
        if (activeInstance && ws) invalidateSWR(swrKey(activeInstance.id, ws, "mission-jobs"));
      } else {
        // Host/presence surface: device.* badges, member joins, lease locks,
        // session:host rebinds (klanker#152).
        const eff = hostEventEffect(ev);
        if (!eff) return;
        if (eff.presence) {
          const presence = eff.presence;
          tree.setWsHosts((prev) => {
            let touched = false;
            const next = { ...prev };
            for (const k of Object.keys(next)) {
              const payload = next[k];
              if (!payload?.hosts?.some((h) => h.device_id === presence.deviceId)) continue;
              next[k] = applyPresence(payload, presence.deviceId, presence.online);
              touched = true;
            }
            return touched ? next : prev;
          });
          // Presence flip on the chat's provider host → re-resolve rows
          // (offline host falls back to its cached manifest).
          const scope = chatProviderScopeRef.current;
          if (scope.kind === "remote" && scope.deviceId === presence.deviceId) {
            refreshProviders();
          }
        }
        if (eff.sessionBound) {
          const b = eff.sessionBound;
          tree.setServerSessions((prev) => {
            const next = { ...prev };
            for (const k of Object.keys(next)) {
              if (!k.startsWith(`${b.ws} `)) continue;
              next[k] = next[k].map((s) => (s.id === b.session ? { ...s, host: b.host } : s));
            }
            return next;
          });
          setChats((prev) => {
            let touched = false;
            const next = { ...prev };
            for (const k of Object.keys(next)) {
              if (!k.startsWith(`${b.ws} `)) continue;
              const bucket = next[k];
              const items = bucket.items.map((i) => (i.session === b.session ? { ...i, host: b.host } : i));
              if (items.some((it, idx) => it !== bucket.items[idx])) {
                next[k] = { ...bucket, items };
                touched = true;
              }
            }
            return touched ? next : prev;
          });
          refreshProviders();
        }
        if (eff.refreshAll) tree.refreshHosts();
        for (const ws of eff.refreshHosts) tree.refreshHosts(ws);
      }
    },
  });

  const selectChat = (ws: string, persona: string, chatId: string, focus = false) => {
    flushDeltas();
    setNavOpen(false);
    const key = `${ws} ${persona}`;
    const preBucket = normBucket(chatsRef.current[key] ?? loadBucket(key) ?? EMPTY_BUCKET);
    const preHit = preBucket.items.find((i) => i.id === chatId || (i.session && i.session === chatId));
    const preRow = tree.sessionRowsOf(ws, persona)?.find((r) => r.chatId === chatId || r.session === chatId);
    const readSession = preHit?.session || preRow?.session || (preHit ? "" : chatId);
    if (readSession) markSessionRead(ws, readSession);
    setSelWs(ws);
    setSelPersona(persona);
    setChats((prev) => {
      const current = normBucket(prev[key] ?? loadBucket(key) ?? EMPTY_BUCKET);
      const hit = current.items.find((i) => i.id === chatId || (i.session && i.session === chatId));
      if (hit) {
        return current.openId === hit.id ? prev : { ...prev, [key]: { ...current, openId: hit.id } };
      }
      const row = tree.sessionRowsOf(ws, persona)?.find((r) => r.chatId === chatId);
      const items = [
        ...current.items.filter((i) => i.session !== chatId),
        { id: crypto.randomUUID(), session: chatId, messages: [], host: row?.host || undefined },
      ];
      return { ...prev, [key]: { openId: items[items.length - 1].id, items } };
    });
    if (focus) focusSessionRow(ws, persona, chatId);
  };

  const deleteChat = async (ws: string, persona: string, row: SessionRow) => {
    const inst0 = activeInstance;
    if (!inst0) return;
    if (!(await dialogs.confirm(`Delete chat "${row.label || row.session}"? This cannot be undone.`, { danger: true }))) return;
    const key = `${ws} ${persona}`;
    const cacheKey = sessionListKey(inst0.id, ws, persona);
    const rowsBefore = tree.serverSessions[key] ? [...tree.serverSessions[key]] : undefined;
    const bucketBefore = chats[key];
    const mutation = mutateSWR<SidebarSession[]>(
      cacheKey,
      (current) => (current ?? rowsBefore ?? []).filter((s) => s.id !== row.session),
      async () => {
        if (!row.pending) await api.deleteSession(inst0, ws, persona, row.session);
      },
      () => {}
    );
    // Optimistic: drop the row from both stores before the server answers.
    tree.setServerSessions((prev) => ({
      ...prev,
      [key]: (prev[key] || []).filter((s) => s.id !== row.session),
    }));
    setChats((prev) => {
      const current = prev[key];
      if (!current) return prev;
      const items = current.items.filter((i) => i.id !== row.chatId && i.session !== row.session);
      if (items.length === 0) return { ...prev, [key]: { openId: "", items: [] } };
      const openId = items.some((i) => i.id === current.openId) ? current.openId : items[items.length - 1].id;
      return { ...prev, [key]: { openId, items } };
    });
    try {
      await mutation;
      removeSWR(sessionEventsKey(inst0.id, ws, persona, row.session));
    } catch (e) {
      tree.setServerSessions((prev) => (rowsBefore ? { ...prev, [key]: rowsBefore } : prev));
      setChats((prev) => (bucketBefore ? { ...prev, [key]: bucketBefore } : prev));
      setWsNote(`delete failed — restored: ${e instanceof Error ? e.message : e}`);
      pushToast("delete failed — chat restored", "error");
    }
  };

  const newChat = (ws: string, persona: string) => {
    flushDeltas();
    setNavOpen(false);
    const key = `${ws} ${persona}`;
    setSelWs(ws);
    setSelPersona(persona);
    setChats((prev) => {
      const current = normBucket(prev[key] ?? loadBucket(key) ?? EMPTY_BUCKET);
      const draft = current.items.find((i) => i.draft);
      if (draft) {
        return current.openId === draft.id ? prev : { ...prev, [key]: { ...current, openId: draft.id } };
      }
      const id = crypto.randomUUID();
      return {
        ...prev,
        [key]: { openId: id, items: [...current.items, { id, session: "", messages: [], draft: true }] },
      };
    });
  };

  const selectPersona = (ws: string, persona: string, onSelected?: () => void) => {
    flushDeltas();
    setSelWs(ws);
    setSelPersona(persona);
    const rows = tree.sessionRowsOf(ws, persona);
    const newest = newestSession(rows);
    if (newest) {
      selectChat(ws, persona, newest.chatId || newest.session);
      onSelected?.();
      return;
    }
    if (rows) {
      newChat(ws, persona);
      onSelected?.();
      return;
    }
    const inst0 = activeInstance;
    if (!inst0) return;
    void fetchSWR(sessionListKey(inst0.id, ws, persona), () => api.listSessions(inst0, ws, persona), { ttlMs: 15_000, persist: "session" })
      .then((serverRows) => {
        if (selWsRef.current !== ws || selPersonaRef.current !== persona) return;
        const latest = newestSession(serverRows);
        if (latest) selectChat(ws, persona, latest.id);
        else newChat(ws, persona);
        onSelected?.();
      })
      .catch(() => onSelected?.());
  };

  const updateSettings = useCallback((mutate: (current: DesktopSettings) => DesktopSettings) => {
    const run = settingsWrite.current.then(async () => {
      const next = mutate(settingsRef.current);
      if (next === settingsRef.current) return next;
      const saved = await api.saveSettings(next);
      settingsRef.current = loadedSettings(saved);
      setSettings(settingsRef.current);
      return settingsRef.current;
    });
    settingsWrite.current = run.then(() => undefined, () => undefined);
    return run;
  }, []);

  const handleSaveInstance = async (instance: KlankerInstance) => {
    const gen = ++saveGen.current;
    try {
      const prevSecret = inst.instances.find((i) => i.id === instance.id)?.secret;
      const saved = await api.saveKlanker(instance);
      if (gen !== saveGen.current) return;
      // A name edit may rename the id (folder = slug): replace by the sent id.
      inst.setInstances((prevList) => {
        const idx = prevList.findIndex((i) => i.id === instance.id || i.id === saved.id);
        if (idx >= 0) {
          const next = [...prevList];
          next[idx] = saved;
          return next;
        }
        return [...prevList, saved];
      });
      if (activeIdRef.current === instance.id || activeIdRef.current === saved.id) setActiveInstance(saved);
      // Re-probe immediately — a fresh secret should clear `unauthorized`
      // without waiting for the 8s health poll.
      void api.getGatewayStatus(saved).then((st) =>
        inst.setHerd((prev) => ({ ...prev, [saved.id]: st }))
      );
      // New secret on the managed local serve: restart it so the respawn
      // reads the fresh keyring entry — the running process still validates
      // against its spawn-time token and would 401 forever otherwise.
      const staleAuth = inst.herd[saved.id]?.detail === "unauthorized";
      if (saved.kind === "local" && caps.spawn && saved.secret && (saved.secret !== prevSecret || staleAuth)) {
        void api.serveRestart(settingsRef.current.hub_mode).then(() =>
          api.getGatewayStatus(saved).then((st) =>
            inst.setHerd((prev) => ({ ...prev, [saved.id]: st }))
          )
        );
      }
    } catch (e) {
      console.error("Failed to save instance:", e);
      throw e;
    }
  };

  const openSettings = (tab?: SettingsTab | unknown) => {
    setNavOpen(false);
    // Wired both as a deep-link opener and a bare click handler — a raw
    // MouseEvent arriving as `tab` must degrade to the default, never
    // poison settingsInitialTab into an empty panel.
    setSettingsInitialTab(typeof tab === "string" && tab ? (tab as SettingsTab) : "providers");
    setSettingsOpen(true);
  };

  // Provider rows (incl. acp.* agents + models) + host-side favorites for
  // the unified picker — scoped to the chat's execution host: a remote
  // bound member reads its own manifest over the relay mount, self/local
  // reads the serving relay's (klanker#152). Stale rows keep an offline
  // host pickable.
  const refreshProviders = useCallback((opts?: { forceRemoteRefresh?: boolean }) => {
    const inst = activeInstance;
    if (!inst) return;
    const scope = chatProviderScopeRef.current;
    const remoteDevice = scope.kind === "remote" ? scope.deviceId : "";
    const cacheKey = providerRowsKey(inst.id, remoteDevice);
    const applyRows = (r: { rows: ProviderRow[]; stale: boolean }) => {
      setChatProviders(filterVisibleProviders(r.rows, false, {
        envActive: scope.kind !== "remote" && localProviderEnvActive(),
      }));
      setProvidersStale(r.stale);
    };
    const cached = peekSWR<{ rows: ProviderRow[]; stale: boolean }>(cacheKey);
    if (cached) applyRows(cached);
    const fetcher = () => scope.kind === "remote"
      ? api.listRemoteProviders(scope.deviceId, { refresh: opts?.forceRemoteRefresh === true })
      : api.listProviders(inst);
    void fetchSWR(cacheKey, fetcher, { ttlMs: 60_000, persist: "session", force: true })
      .then(applyRows)
      .catch(() => {});
    void api.listFavorites(inst).then(setChatFavorites);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeInstance?.id]);

  useEffect(() => {
    setChatFavorites([]);
    refreshProviders();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeInstance?.id, providerScopeKey]);

  useEffect(() => subscribeProviderEnv(() => refreshProviders()), [refreshProviders]);

  const handleSaveSettings = async (next: DesktopSettings) => {
    try {
      await updateSettings((current) => ({
        ...current,
        workspace: next.workspace.trim(),
        autostart: next.autostart,
        hub_mode: next.hub_mode,
      }));
      if (caps.spawn) {
        try {
          await api.autostartSet(next.autostart);
        } catch (e) {
          console.error("autostart toggle failed", e);
        }
        // The bind host only applies at spawn — a hub_mode flip without a
        // restart silently keeps the old 127.0.0.1/0.0.0.0 binding.
        if (next.hub_mode !== settings.hub_mode) {
          void api.serveRestart(next.hub_mode).then(() =>
            activeInstance
              ? api.getGatewayStatus(activeInstance).then((st) =>
                  inst.setHerd((prev) => ({ ...prev, [activeInstance.id]: st }))
                )
              : undefined
          );
        }
      }
    } catch (e) {
      console.error("Failed to save settings", e);
      throw e;
    }
  };

  const handleDeleteInstance = async (id: string) => {
    try {
      await api.deleteKlanker(id);
      const remaining = inst.instances.filter((i) => i.id !== id);
      inst.setInstances(remaining);
      if (activeInstance?.id === id) {
        // Deleting the endpoint itself: fall back to the primary local
        // relay — remote rows were never a chat endpoint anyway.
        selectInstance(remaining.find((i) => i.id === "local" || i.kind === "local") ?? remaining[0] ?? null);
      }
      inst.setHerd((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    } catch (e) {
      console.error("Failed to delete instance:", e);
    }
  };

  const handleStop = () => {
    const chat = openChat;
    if (!chat) return;
    const busy = busyForChat(turnBusyRef.current, chat.id);
    if (!busy) return;
    const inst0 = inst.instancesRef.current.find((i) => i.id === busy.instanceId);
    if (inst0) void api.stopRun(inst0, busy.run).catch(() => undefined);
  };

  // Per-chat host switch (klanker#152): checkpoint → rebind via
  // POST /v1/workspaces/<ws>/sessions/<sid>/host. A 409 wip_unpushed or
  // host_offline-under-failover-none conflict gates the retry behind an
  // explicit confirm — force:true is never sent unprompted.
  const handleSwitchHost = async (deviceId: string) => {
    const ws = selWs;
    const chat = openChat;
    if (!ws || !chat || hostSwitching) return;
    if (chatHostBinding.kind === "locked") return;
    // Draft chat: mint the session now so the bind has a server-side
    // target — the first send then rides the freshly bound host. The item
    // leaves draft state so normBucket keeps the session on reload.
    let session = chat.session;
    if (!session) {
      session = mintSessionId();
      setChats((prev) =>
        mapChat(prev, selKey, chat.id, (item) => ({ ...item, session, draft: false }))
      );
    }
    const label = hostLabelFor(wsHosts, deviceId);
    setHostSwitching(true);
    setHostNote(`checkpoint → ${checkpointBranch(session)}`);
    try {
      const out = await runHostSwitch({
        ws,
        session,
        host: deviceId,
        hostLabel: label,
        post: (w, s, h, f) => api.switchSessionHost(w, s, h, f),
        confirm: (msg) => dialogs.confirm(msg, { danger: true }),
      });
      setHostNote(out.note);
      const note = out.note;
      window.setTimeout(() => setHostNote((cur) => (cur === note ? null : cur)), 10_000);
      if (out.switched && !out.unchanged) {
        // Optimistic mirror; session.bound + the hosts refresh confirm it.
        setChats((prev) => mapChat(prev, selKey, chat.id, (item) => ({ ...item, host: deviceId })));
        tree.setServerSessions((prev) => ({
          ...prev,
          [selKey]: (prev[selKey] || []).map((s) => (s.id === session ? { ...s, host: deviceId } : s)),
        }));
        tree.refreshHosts(ws);
      }
    } catch (e) {
      const note = `host switch failed: ${e instanceof Error ? e.message : e}`;
      setHostNote(note);
      window.setTimeout(() => setHostNote((cur) => (cur === note ? null : cur)), 10_000);
    } finally {
      setHostSwitching(false);
    }
  };

  /** opts.command: trace slash-commands (/retry, /undo, /compress) ride
   *  the same turn pipeline but never append a user bubble — the command
   *  is not conversation content. opts.reuseAssistant (only with
   *  /retry): stream the regenerated answer into the last assistant
   *  bubble instead of stacking a duplicate pair (klanker#169 U15). */
  const storedDisplayedPick = chatPicks[pickKey];
  const resolvedDisplayedPick = resolveTurnProvider({
    providers: chatProviders,
    pick: storedDisplayedPick,
    instanceProvider: activeInstance?.provider || "",
  });
  const displayedChatPick: ChatPick | undefined = storedDisplayedPick?.provider || storedDisplayedPick?.model
    ? storedDisplayedPick
    : resolvedDisplayedPick.provider
      ? { provider: resolvedDisplayedPick.provider, model: resolvedDisplayedPick.model, options: storedDisplayedPick?.options }
      : storedDisplayedPick;

  const handleExecutionOptionsChange = useCallback((patch: Partial<NonNullable<ChatPick["options"]>>) => {
    const stored = chatPicksRef.current[pickKey];
    const resolved = resolveTurnProvider({
      providers: chatProviders,
      pick: stored,
      instanceProvider: activeInstance?.provider || "",
    });
    const base: ChatPick | undefined = stored?.provider || stored?.model
      ? stored
      : resolved.provider
        ? { provider: resolved.provider, model: resolved.model, options: stored?.options }
        : undefined;
    if (!base?.provider) {
      pushToast("execution options not saved: no provider selected", "error");
      return;
    }
    const baseOptions = base.options !== undefined
      ? base.options
      : legacyExecutionOptionsForPick(base.provider, base.model, pickKey);
    const options = mergeExecutionOptions(baseOptions, patch);
    if (JSON.stringify(options) === JSON.stringify(baseOptions) && base.chosen) return;
    const nextPick: ChatPick = { ...base, options, chosen: true };
    setChatPicks((prev) => ({ ...prev, [pickKey]: nextPick }));
    persistChatModelPick(pickKey, nextPick, openChat?.session || "");
  }, [activeInstance?.provider, chatProviders, openChat?.session, persistChatModelPick, pickKey, pushToast]);

  const handleSendMessage = async (
    text: string,
    attachments?: { data: string; mime?: string; name?: string }[],
    opts?: { command?: boolean; reuseAssistant?: boolean }
  ) => {
    const inst0 = activeInstance;
    if (!inst0) return;
    const id = inst0.id;
    const current = chatsRef.current[selKey];
    let chat = current?.items.find((item) => item.id === current.openId);
    if (!chat) {
      // No open chat (fresh bucket or all deleted): open a draft so the
      // first send never dies silently.
      const chatId = crypto.randomUUID();
      chat = { id: chatId, session: "", messages: [], draft: true };
      setChats((prev) => {
        const b = normBucket(prev[selKey] ?? loadBucket(selKey) ?? EMPTY_BUCKET);
        if (b.items.some((i) => i.id === chatId)) return prev;
        return { ...prev, [selKey]: { openId: chatId, items: [...b.items, chat!] } };
      });
    }
    const chatId = chat.id;
    const session = chat.session || mintSessionId();
    // One live turn per (ws, session) — other sessions in the same bucket
    // stay sendable (klanker#150).
    const bk = busyKey(effectiveSelWs, session);
    if (turnBusyRef.current[bk] || busyForChat(turnBusyRef.current, chatId)) return;

    const asCommand = !!opts?.command;
    const reuseId = opts?.reuseAssistant
      ? [...chat.messages].reverse().find((m) => m.role === "klanker")?.id
      : undefined;
    const userMessage: ChatMessage = {
      id: crypto.randomUUID(),
      role: "user",
      content: text,
      timestamp: new Date().toISOString(),
      attachments: attachments?.map((a) => a.name || "file"),
    };
    const assistantId = reuseId || crypto.randomUUID();
    const assistantMessage: ChatMessage = {
      id: assistantId,
      role: "klanker",
      content: "",
      timestamp: new Date().toISOString(),
    };
    setChats((prev) =>
      mapChat(prev, selKey, chatId, (item) => ({
        ...item,
        session,
        draft: false,
        input: "",
        messages: reuseId
          ? item.messages.map((m) => (m.id === reuseId ? { ...m, content: "", elapsed_ms: undefined, thinking: undefined, error: undefined } : m))
          : asCommand
            ? [...item.messages, assistantMessage]
            : [...item.messages, userMessage, assistantMessage],
      }))
    );
    const busy: TurnBusy = {
      instanceId: id,
      wsId: effectiveSelWs,
      persona: selPersona || "default",
      session,
      chatId,
      run: crypto.randomUUID().replace(/-/g, ""),
    };
    turnBusyRef.current = { ...turnBusyRef.current, [bk]: busy };
    setTurnBusy(turnBusyRef.current);
    const started = Date.now();
    let sawTrailer = false;
    let leaseConflict = false;
    let turnFailure = "";
    let lastStatus = "";

    setStreamStatusFor(bk, null);

    // SSE deltas land per token; merge them into one setChats per frame.
    const deltas = createDeltaQueue((text) => {
      setChats((prev) =>
        mapChat(prev, selKey, chatId, (item) => ({
          ...item,
          messages: item.messages.map((m) =>
            m.id === assistantId ? { ...m, content: m.content + text } : m
          ),
        }))
      );
    });
    deltaFlush.current.add(deltas.flush);

    let replyBuf = "";
    let thoughtBuf = "";
    let turnTokensIn = 0;
    let turnTokensOut = 0;
    let turnCostUsd = 0;
    let turnModel = "";
    try {
      // Provider = raw host manifest name (acp.devin, lmstudio.local, …);
      // "" = host default. `/v1/model` owns execution-option memory now;
      // retired localStorage keys only seed an older relay that omits options.
      let pick = chatPicksRef.current[pickKey];
      if ((pick?.chosen || pick?.scope === "user") && pick.provider) {
        await flushChatModelPickWrites(pickKey, "");
        await flushChatModelPickWrites(pickKey, session);
        pick = chatPicksRef.current[pickKey];
        // A draft selection was already written to user recency when picked.
        // Pin that explicit selection to the freshly minted session before the
        // first turn leaves, satisfying save-before-send rather than inferring
        // state from the turn payload. An already-completed session write is
        // not duplicated when the user sent while it was in flight.
        if ((pick?.chosen || pick?.scope === "user") && pick.provider) {
          await persistChatModelPick(pickKey, pick, session);
        }
      }
      const resolved = resolveTurnProvider({
        providers: chatProviders,
        pick,
        instanceProvider: inst0.provider,
      });
      const provider = resolved.provider;
      const model = (pick && (pick.provider || pick.model) ? pick.model : resolved.model || inst0.model).trim();
      const providerIsAcp = provider.toLowerCase().startsWith("acp.");
      const acpProviderRow = providerIsAcp ? chatProviders.find((row) => row.name === provider) : undefined;
      const options = pick?.options !== undefined
        ? cleanExecutionOptions(pick.options)
        : legacyExecutionOptionsForPick(provider, model, pickKey);
      const acpMode = providerIsAcp ? options.acp_mode || undefined : undefined;
      const reasoning: "off" | "low" | "medium" | "high" | undefined = options.reasoning === "off" || options.reasoning === "low" || options.reasoning === "medium" || options.reasoning === "high"
        ? options.reasoning
        : undefined;
      let sendBody = {
        text,
        run: busy.run,
        session,
        workspace: selWs || undefined,
        persona: selPersona || undefined,
        user_id: modelPickUserRef.current || undefined,
        provider: provider || undefined,
        model: model || undefined,
        mode: acpMode,
        acp_mode: acpMode,
        thought_level: providerIsAcp ? options.thought_level || acpProviderRow?.thought_level || acpProviderRow?.thought_levels?.[0] || undefined : undefined,
        speed: providerIsAcp ? options.speed || acpProviderRow?.speed || acpProviderRow?.speeds?.[0] || undefined : undefined,
        reasoning: !providerIsAcp ? reasoning : undefined,
        turn_mode: providerIsAcp ? "auto" : readTurnMode(),
        attachments: attachments && attachments.length ? attachments : undefined,
      };
      sendBody = applyUnboundedPayload(sendBody);
      // A dead client stream (iOS "Load failed", suspend, network switch) is
      // not a failed turn: the relay keeps running it. Re-attach to the same
      // run via /v1/runs/stream (it replays from the start) instead of
      // painting an error bubble; only real turn failures surface. A
      // visibility regain with a quiet stream forces the re-attach at once.
      // The relay pings every ~12s (surfaced as {type:"ping"}), so 45s of
      // total silence means the stream is dead, not a slow tool phase.
      const STREAM_IDLE_MS = 45_000;
      let lastEventAt = Date.now();
      const kicker = new Kicker();
      const onVisible = () => {
        if (document.visibilityState === "visible" && Date.now() - lastEventAt > 15_000) {
          kicker.kick();
        }
      };
      document.addEventListener("visibilitychange", onVisible);
      let outcome: "done" | "detached";
      try {
        outcome = await runResumableTurn({
          open: () => api.streamChat(inst0, sendBody),
          reattach: (runId) =>
            api.attachRun(inst0, {
              // Network reattach knows the client-minted run id. A lease
              // conflict either carries the server's active id or omits run
              // entirely so /v1/runs/stream resolves by workspace+session.
              run: runId === undefined ? busy.run : runId || undefined,
              session,
              workspace: selWs || undefined,
            }),
          onLeaseConflict: () => {
            leaseConflict = true;
            // The rejected POST never became a user turn. Keep the attached
            // assistant stream visible, but restore the attempted text to the
            // composer and remove only its optimistic user bubble.
            setChats((prev) =>
              mapChat(prev, selKey, chatId, (item) => ({
                ...item,
                input: text,
                messages: item.messages.filter((m) => m.id !== userMessage.id),
              }))
            );
          },
          onEvent: (ev) => {
            lastEventAt = Date.now();
            if (ev.type === "approval_wait" || ev.type === "approval_resolved") approvals.refresh();
            const turnArtifacts = artifactsFromTurnEvent(ev);
            if (turnArtifacts.length) {
              setChats((prev) =>
                mapChat(prev, selKey, chatId, (item) => ({
                  ...item,
                  messages: item.messages.map((m) =>
                    m.id === assistantId ? { ...m, artifacts: mergeArtifacts(m.artifacts, turnArtifacts) } : m
                  ),
                }))
              );
            }
            if (ev.type === "checkpoint" || ev.type === "compaction") {
              setChats((prev) =>
                mapChat(prev, selKey, chatId, (item) => ({
                  ...item,
                  messages: item.messages.map((m) =>
                    m.id === assistantId ? applyTurnTelemetry(m, ev) : m
                  ),
                }))
              );
            } else if (ev.type === "tier" && ev.tier) {
              setChats((prev) =>
                mapChat(prev, selKey, chatId, (item) => ({
                  ...item,
                  messages: item.messages.map((m) =>
                    m.id === assistantId ? { ...m, tier: String(ev.tier), turn_mode: ev.mode } : m
                  ),
                }))
              );
            } else if (ev.type === "usage") {
              turnTokensIn += ev.tokens_in || 0;
              turnTokensOut += ev.tokens_out || 0;
              turnCostUsd += ev.est_cost_usd || ev.cost_usd || 0;
              if (ev.model) turnModel = String(ev.model);
              setChats((prev) =>
                mapChat(prev, selKey, chatId, (item) => ({
                  ...item,
                  messages: item.messages.map((m) =>
                    m.id === assistantId ? { ...m, tokens_in: turnTokensIn, tokens_out: turnTokensOut, cost_usd: turnCostUsd, model: turnModel || m.model } : m
                  ),
                }))
              );
            } else if (ev.type === "delta" && ev.text) {
              replyBuf += ev.text;
              deltas.push(ev.text);
            } else if (ev.type === "thought" && ev.text) {
              thoughtBuf += ev.text;
            } else if (ev.type === "status" && ev.text) {
              lastStatus = ev.text;
              setStreamStatusFor(bk, ev.text);
            } else if (ev.type === "trailer") {
              deltas.flush();
              sawTrailer = true;
              setChats((prev) =>
                mapChat(prev, selKey, chatId, (item) => ({
                  ...item,
                  session: ev.session || item.session,
                  messages: item.messages.map((m) =>
                    m.id === assistantId
                      ? {
                          ...m,
                          elapsed_ms: Date.now() - started,
                          thinking: thoughtBuf || undefined,
                          tokens_in: turnTokensIn || undefined,
                          tokens_out: turnTokensOut || undefined,
                          cost_usd: turnCostUsd || undefined,
                          model: turnModel || undefined,
                        }
                      : m
                  ),
                }))
              );
              if (ev.returncode && ev.returncode !== 0) {
                turnFailure = ev.error || lastStatus || `exit code ${ev.returncode}`;
                setStreamStatusFor(bk, `turn exited ${ev.returncode}`);
              } else if (ev.error) {
                turnFailure = ev.error;
              }
            }
          },
          onReset: () => {
            deltas.flush();
            replyBuf = "";
            thoughtBuf = "";
            turnTokensIn = 0;
            turnTokensOut = 0;
            turnCostUsd = 0;
            turnModel = "";
            turnFailure = "";
            lastEventAt = Date.now();
            setChats((prev) =>
              mapChat(prev, selKey, chatId, (item) => ({
                ...item,
                messages: item.messages.map((m) => (m.id === assistantId ? { ...m, content: "", checkpoint: undefined, compaction_count: undefined } : m)),
              }))
            );
          },
          onStatus: (s) => setStreamStatusFor(bk, s),
          idleMs: STREAM_IDLE_MS,
          maxReattach: 6,
          kicker,
          waitVisible: () =>
            document.visibilityState === "visible"
              ? Promise.resolve()
              : new Promise<void>((resolve) => {
                  const h = () => {
                    if (document.visibilityState === "visible") {
                      document.removeEventListener("visibilitychange", h);
                      resolve();
                    }
                  };
                  document.addEventListener("visibilitychange", h);
                }),
        });
      } finally {
        document.removeEventListener("visibilitychange", onVisible);
      }
      deltas.flush();
      if (outcome === "detached") {
        // The run is no longer attachable (finished + reaped, relay restart,
        // or an old relay without /v1/runs/stream). Reconcile once right now;
        // when no fresh server reply exists yet the turn must fail loudly,
        // never vanish as an empty bubble. The background reconcile in
        // `finally` still converges a late server reply over that error.
        setStreamStatusFor(bk, null);
        let detachedMerged = false;
        try {
          const events = await api.sessionEvents(inst0, selWs, selPersona, session);
          if (events) {
            const serverMsgs = eventsToMessages(events);
            evCache.current.set(`${selWs} ${selPersona} ${session}`, serverMsgs);
            const cutoff = started - 5000;
            const freshReply = serverMsgs.some((m) => m.role === "klanker" && Date.parse(m.timestamp) >= cutoff);
            if (freshReply) {
              setChats((prev) =>
                mapChat(prev, selKey, chatId, (item) => ({
                  ...item,
                  messages: mergeMessages(item.messages, serverMsgs),
                }))
              );
              detachedMerged = true;
            }
          }
        } catch {}
        if (!detachedMerged) {
          setChats((prev) =>
            mapChat(prev, selKey, chatId, (item) => ({
              ...item,
              messages: item.messages.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      content: "Turn failed: stream disconnected before a reply arrived. Check the relay or retry.",
                      error: true,
                      thinking: thoughtBuf || undefined,
                      elapsed_ms: Date.now() - started,
                    }
                  : m
              ),
            }))
          );
        }
        return;
      }
      if (voiceSupported && voiceEnabled && replyBuf.trim() && typeof SpeechSynthesisUtterance !== "undefined") {
        try {
          window.speechSynthesis?.cancel();
          window.speechSynthesis?.speak(new SpeechSynthesisUtterance(replyBuf.trim()));
        } catch {}
      }
      setChats((prev) =>
        mapChat(prev, selKey, chatId, (item) => ({
          ...item,
          messages: item.messages.map((m) => {
            if (m.id !== assistantId) return m;
            const thinking = thoughtBuf || undefined;
            if (turnFailure) {
              // A nonzero exit with reply text still paints an error — the
              // loop's own "Turn failed:" line reads as an ordinary answer
              // otherwise, and provider 500s vanish into a normal bubble.
              const body = m.content.trim();
              const failureText = `Turn failed: ${turnFailure}`;
              const content = body.startsWith("Turn failed:")
                ? body
                : body
                  ? `${body}\n\n${failureText}`
                  : failureText;
              return { ...m, content, error: true, thinking, elapsed_ms: Date.now() - started };
            }
            if (!m.content) {
              return { ...m, content: "(no reply)", thinking, elapsed_ms: Date.now() - started };
            }
            return thinking && !m.thinking ? { ...m, thinking } : m;
          }),
        }))
      );
    } catch (e: unknown) {
      deltas.flush();
      const message = e instanceof Error ? e.message : String(e);
      setChats((prev) =>
        mapChat(prev, selKey, chatId, (item) => ({
          ...item,
          // Transport/HTTP send rejection: keep the user's text available as
          // a draft instead of losing it behind the error bubble. A server
          // TurnError already accepted the user turn, so that transcript owns it.
          input: e instanceof TurnError ? item.input : text,
          messages: item.messages.map((m) =>
            m.id === assistantId ? { ...m, content: `Turn failed: ${message}`, error: true, thinking: thoughtBuf || undefined } : m
          ),
        }))
      );
    } finally {
      deltaFlush.current.delete(deltas.flush);
      flushPersist();
      turnBusyRef.current = Object.fromEntries(
        Object.entries(turnBusyRef.current).filter(([, b]) => !(b.chatId === chatId && b.run === busy.run))
      );
      setTurnBusy(turnBusyRef.current);
      setStreamStatusFor(bk, null);
      {
        const preview = replyBuf.trim().replace(/\s+/g, " ").slice(0, 120);
        void notifyWhenUnfocused("Klanker turn finished", preview || inst0.name || inst0.id);
      }
      // A dead client stream (iOS "Load failed", suspend, reload) does not
      // mean the turn failed: the server may still be writing the reply into
      // the session. Reconcile so the bubbles converge to server truth.
      if ((!sawTrailer || leaseConflict) && session) {
        void reconcileChat(inst0, selKey, chatId, selWs, selPersona, session, {
          evCache: evCache.current,
          applyToChat,
        }, true);
      }
    }
  };

  const setOpenChatInput = useCallback((v: string, targetChatId?: string) => {
    if (!selKey) return;
    setChats((prev) => {
      const b = normBucket(prev[selKey] ?? EMPTY_BUCKET);
      const open = targetChatId
        ? b.items.find((i) => i.id === targetChatId)
        : b.items.find((i) => i.id === b.openId);
      if (open) {
        return {
          ...prev,
          [selKey]: { ...b, items: b.items.map((i) => (i.id === open.id ? { ...i, input: v } : i)) },
        };
      }
      if (targetChatId) return prev;
      const id = crypto.randomUUID();
      return {
        ...prev,
        [selKey]: { openId: id, items: [...b.items, { id, session: "", messages: [], draft: true, input: v }] },
      };
    });
  }, [selKey]);

  const appendDraftToChat = useCallback((key: string, draft: string) => {
    if (!key || !draft.trim()) return;
    setChats((prev) => {
      const b = normBucket(prev[key] ?? loadBucket(key) ?? EMPTY_BUCKET);
      const open = b.items.find((i) => i.id === b.openId);
      if (open) {
        return {
          ...prev,
          [key]: {
            ...b,
            items: b.items.map((i) => (i.id === open.id ? { ...i, input: appendComposerDraft(i.input || "", draft) } : i)),
          },
        };
      }
      const id = crypto.randomUUID();
      return {
        ...prev,
        [key]: { openId: id, items: [...b.items, { id, session: "", messages: [], draft: true, input: draft }] },
      };
    });
  }, []);

  const deliverChatExport = useCallback((fmt: "md" | "json", stem: string, text: string, action: "download" | "copy") => {
    if (action === "copy") {
      void copyText(text).then((ok) => pushToast(ok ? `copied chat as ${fmt.toUpperCase()}` : "copy failed", ok ? "success" : "error"));
      return;
    }
    if (fmt === "md") downloadText(`${stem}.md`, text, "text/markdown");
    else downloadText(`${stem}.json`, text, "application/json");
    pushToast(`exported chat as .${fmt}`, "success");
  }, [pushToast]);

  const exportOpenChat = useCallback((fmt: "md" | "json", action: "download" | "copy" = "download") => {
    if (!messages.length) {
      pushToast("nothing to export yet", "info");
      return;
    }
    const speaker = personaVisibleLabel(tree.personasOf(selWs)?.find((p) => p.id === selPersona), selPersona) || activeInstance?.name || "klanker";
    const session = `${effectiveSelWs} · ${selPersona || "default"} · ${openChat?.session || "new"}`;
    const doc = { agent: activeInstance?.name || "klanker", speaker, session, messages };
    const stem = exportStem(session || "chat");
    const fallback = () => fmt === "md" ? chatToMarkdown(doc) : chatToJson(doc);
    const sessionId = openChat?.session || "";
    if (!activeInstance || !sessionId || !effectiveSelWs) {
      deliverChatExport(fmt, stem, fallback(), action);
      return;
    }
    void api.exportSession(activeInstance, effectiveSelWs, sessionId, fmt).then((relayText) => {
      deliverChatExport(fmt, stem, relayText ?? fallback(), action);
    });
  }, [activeInstance, deliverChatExport, messages, openChat?.session, pushToast, selPersona, selWs, tree]);

  const exportSessionChat = useCallback((ws: string, persona: string, row: SessionRow, fmt: "md" | "json", action: "download" | "copy" = "download") => {
    const inst0 = activeInstance;
    if (!inst0 || !row.session) {
      pushToast("nothing to export yet", "info");
      return;
    }
    const speaker = personaVisibleLabel(tree.personasOf(ws)?.find((p) => p.id === persona), persona) || inst0.name;
    const session = `${ws || "default"} · ${persona || "default"} · ${row.session}`;
    const stem = exportStem(session || "chat");
    const fallbackText = async () => {
      const events = await api.sessionEvents(inst0, ws, persona, row.session);
      if (!events) throw new Error("session unavailable");
      const restored = eventsToMessages(events);
      if (!restored.length) return "";
      const doc = { agent: inst0.name || "klanker", speaker, session, messages: restored };
      return fmt === "md" ? chatToMarkdown(doc) : chatToJson(doc);
    };
    void api.exportSession(inst0, ws, row.session, fmt)
      .then(async (relayText) => relayText ?? await fallbackText())
      .then((text) => {
        if (!text) {
          pushToast("nothing to export yet", "info");
          return;
        }
        deliverChatExport(fmt, stem, text, action);
      })
      .catch((e) => pushToast(`export failed: ${e instanceof Error ? e.message : e}`, "error"));
  }, [activeInstance, deliverChatExport, pushToast, tree]);

  const copySessionId = useCallback((_ws: string, _persona: string, row: SessionRow) => {
    const id = row.session || row.chatId;
    if (!id) return;
    void navigator.clipboard?.writeText(id).then(
      () => pushToast("session id copied", "success"),
      () => pushToast("copy failed", "error")
    );
  }, [pushToast]);

  const forkChat = useCallback((ws: string, persona: string, row: SessionRow, throughMessage = 0) => {
    const inst0 = activeInstance;
    if (!inst0 || !row.session) return;
    void forkSession(inst0, ws, row.session, "", throughMessage)
      .then((r) => {
        pushToast(`forked into ${r.session}`, "success");
        tree.expandPersona(ws, persona);
        tree.refreshSessions(ws, persona);
        selectChat(ws, persona, r.session, true);
      })
      .catch((e) => pushToast(`fork: ${e instanceof Error ? e.message : e}`, "error"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeInstance, pushToast, tree]);

  const renameChat = useCallback((ws: string, persona: string, row: SessionRow, title: string) => {
    const inst0 = activeInstance;
    const clipped = title.trim();
    if (!inst0 || !clipped) return;
    const ck = `${ws} ${persona} ${row.session}`;
    const cacheKey = sessionListKey(inst0.id, ws, persona);
    const previousTitle = tree.sessionTitles[ck];
    let serverBacked = false;
    const mutation = mutateSWR<SidebarSession[]>(
      cacheKey,
      (current) => (current ?? tree.serverSessions[`${ws} ${persona}`] ?? []).map((s) => (s.id === row.session ? { ...s, title: clipped } : s)),
      async () => {
        const result = await api.renameSession(inst0, ws, persona, row.session, clipped);
        serverBacked = result.server;
      }
    );
    tree.setSessionTitles((prev) => ({ ...prev, [ck]: clipped }));
    void mutation
      .then(() => pushToast(serverBacked ? "chat title updated" : "chat title updated locally", "success"))
      .catch((e) => {
        tree.setSessionTitles((prev) => {
          const next = { ...prev };
          if (previousTitle) next[ck] = previousTitle;
          else delete next[ck];
          return next;
        });
        pushToast(`rename failed — restored: ${e instanceof Error ? e.message : e}`, "error");
      });
  }, [activeInstance, pushToast, tree]);


  // U18 CustomEvent surface: slash commands and composer controls stay
  // decoupled, but every intent has exactly one owner here in the shell.
  useEffect(() => {
    const detailOf = (event: Event) => ((event as CustomEvent<Record<string, unknown>>).detail || {}) as Record<string, unknown>;
    const openDetail = (event: Event) => {
      const d = detailOf(event);
      setWorkbenchDetail({
        title: String(d.title || d.session || "detail"),
        body: typeof d.body === "string" && d.body ? d.body : JSON.stringify(d.params || d, null, 2),
        diff: typeof d.diff === "string" && d.diff ? d.diff : undefined,
        truncated: d.truncated === true,
      });
      setWorkbenchTab("detail");
      setWorkbenchOpen(true);
    };
    const fork = (event: Event) => {
      const d = detailOf(event);
      const ws = String(d.workspace || selWsRef.current || "");
      const persona = String(d.persona || selPersonaRef.current || "default");
      const session = String(d.session || d.source_session || "");
      const throughMessage = Math.max(0, Math.floor(Number(d.message_index || 0) || 0));
      if (ws && session) forkChat(ws, persona, { chatId: session, session, label: session, pending: false }, throughMessage);
    };
    const clear = (event: Event) => {
      const d = detailOf(event);
      const ws = String(d.workspace || selWsRef.current || "");
      if (ws) newChat(ws, String(d.persona || selPersonaRef.current || "default"));
    };
    const providers = () => refreshProviders();
    const openSession = (event: Event) => {
      const d = detailOf(event);
      const ws = String(d.workspace || selWsRef.current || "").trim();
      if (!ws) return;
      const persona = String(d.persona || selPersonaRef.current || "default").trim() || "default";
      const session = String(d.session || "").trim();
      tree.refreshWorkspaces();
      tree.refreshPersonas(ws);
      if (session) {
        tree.refreshSessions(ws, persona);
        selectChat(ws, persona, session, true);
      } else {
        newChat(ws, persona);
      }
      window.setTimeout(() => window.dispatchEvent(new Event("klanker:focus-composer")), 0);
    };
    const listeners: [string, (event: Event) => void][] = [
      ["klanker:open-detail", openDetail],
      ["klanker:fork-session", fork],
      ["klanker:clear-chat", clear],
      ["klanker:clear", clear],
      ["klanker:providers-refreshed", providers],
      ["klanker:refresh-providers", providers],
      ["klanker:open-session", openSession],
      // klanker#165: openui actions round-trip as a user turn (preformatted
      // in the lazy markdown chunk — keeps this listener near-zero bytes).
      ["klanker:openui-action", (e: Event) => handleSendMessage((e as CustomEvent<string>).detail)],
    ];
    for (const [name, fn] of listeners) window.addEventListener(name, fn);
    return () => { for (const [name, fn] of listeners) window.removeEventListener(name, fn); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forkChat, refreshProviders, pickKey]);

  const toggleTheme = useCallback(() => {
    const pref = readThemePreference();
    const mode = resolveMode(pref);
    setThemePreference(mode === "dark" ? "light" : "dark");
    pushToast(`theme: ${mode === "dark" ? "white" : "dark"}`, "info");
  }, [pushToast]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (!mod && !e.altKey && e.key === "?" && !isEditableTarget(e.target)) {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }
      if (!mod) return;
      if (key === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (key === "b") {
        e.preventDefault();
        toggleNavDrawer();
      } else if (key === "j") {
        e.preventDefault();
        setWorkbenchOpen((v) => !v);
      } else if (key === "n") {
        e.preventDefault();
        if (selWsRef.current) newChat(selWsRef.current, selPersonaRef.current || "default");
      } else if (key === ".") {
        if (isLoadingTurn) {
          e.preventDefault();
          handleStop();
        }
      } else if (key === "/") {
        e.preventDefault();
        setShortcutsOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoadingTurn, pushToast, toggleNavDrawer]);

  const paletteItems = useMemo<PaletteItem[]>(() => {
    const rows: PaletteItem[] = [
      { id: "new-chat", section: "chat", label: "New chat", shortcut: "⌘N", keywords: "create session", run: () => selWs && newChat(selWs, selPersona || "default") },
      { id: "fork-chat", section: "chat", label: "Fork current chat", keywords: "branch session copy", disabled: !openChat?.session, run: () => openChat?.session && forkChat(selWs, selPersona || "default", { chatId: openChat.id, session: openChat.session, label: headerChatTitle || openChat.session, pending: false }) },
      { id: "export-md", section: "chat", label: "Export chat as Markdown", keywords: "download transcript md", disabled: messages.length === 0, run: () => exportOpenChat("md") },
      { id: "export-json", section: "chat", label: "Export chat as JSON", keywords: "download transcript json", disabled: messages.length === 0, run: () => exportOpenChat("json") },
      { id: "copy-md", section: "chat", label: "Copy chat as Markdown", keywords: "clipboard transcript md", disabled: messages.length === 0, run: () => exportOpenChat("md", "copy") },
      { id: "copy-json", section: "chat", label: "Copy chat as JSON", keywords: "clipboard transcript json", disabled: messages.length === 0, run: () => exportOpenChat("json", "copy") },
      { id: "stop-turn", section: "chat", label: "Stop current turn", shortcut: "⌘.", disabled: !isLoadingTurn, run: handleStop },
      { id: "toggle-sidebar", section: "shell", label: navOpen ? "Close navigation drawer" : "Open navigation drawer", shortcut: "⌘B", keywords: "sidebar sessions tree", run: () => toggleNavDrawer() },
      { id: "toggle-workshop", section: "shell", label: workshopOpen ? "Back to chat" : "Open workshop", shortcut: "⌘M", keywords: "map room floor", run: toggleWorkshop },
      { id: "toggle-workbench", section: "shell", label: workbenchOpen ? "Hide workbench" : "Show workbench", shortcut: "⌘J", run: () => setWorkbenchOpen((v) => !v) },
      { id: "toggle-theme", section: "shell", label: "Toggle dark / white theme", keywords: "light inverted mode", run: toggleTheme },
      { id: "settings", section: "shell", label: "Open settings", run: () => openSettings() },
      { id: "devices", section: "shell", label: "Open devices and presence", run: () => openSettings("devices") },
      { id: "shortcuts", section: "shell", label: "Keyboard shortcuts", shortcut: "?", run: () => setShortcutsOpen(true) },
    ];
    for (const w of tree.workspaces) {
      const personas = tree.personasOf(w.id) || [];
      for (const persona of personas) {
        for (const row of (tree.sessionRowsOf(w.id, persona.id) || []).slice(0, 8)) {
          rows.push({
            id: `open-${w.id}-${persona.id}-${row.chatId}`,
            section: "chats",
            label: row.label,
            hint: `${w.label || w.id} / ${personaVisibleLabel(persona)}`,
            keywords: `${w.id} ${persona.id} ${row.session} ${row.branch || ""} ${row.repo || ""}`,
            run: () => selectChat(w.id, persona.id, row.chatId, true),
          });
        }
      }
    }
    return rows;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tree.workspaces, tree.personasOf, tree.sessionRowsOf, openChat?.id, openChat?.session, messages.length, isLoadingTurn, navOpen, workbenchOpen, selWs, selPersona, headerChatTitle, exportOpenChat, forkChat, toggleTheme, pushToast, toggleNavDrawer]);

  const activeFace = useSyncExternalStore(
    subscribeLooks,
    () => currentFace(effectiveSelWs || "default", selPersona || "default"),
    () => currentFace(effectiveSelWs || "default", selPersona || "default"),
  );

  const selectedWsRow = tree.workspaces.find((w) => w.id === selWs);
  const selectedPersonaRow = tree.personasOf(selWs)?.find((p) => p.id === selPersona);
  const personaLabel = personaVisibleLabel(selectedPersonaRow, selPersona);
  const firstPersonaRow = firstPersona(tree.personasOf(selWs));
  const pendingName = namingPersona && namingPersona.workspaceId === selWs ? namingPersona : null;
  // personaSkipNonce forces a re-read of the session skip flag.
  const showCreateNameCard = Boolean(activeInstance && pendingName);
  const showFirstPersonaCard = Boolean(
    activeInstance &&
    selWs &&
    !showCreateNameCard &&
    firstPersonaRow &&
    needsFirstPersonaName(tree.personasOf(selWs)) &&
    !(isFirstPersonaSkipped(selWs, browserSessionStore()) || personaSkipNonce < 0)
  );
  // Every selected Klanker has a deterministic face (saved look or quiet
  // default), matching Header & KlankerList so the tray icon switches smoothly
  // instead of bouncing back to the default app logo on legacy Klankers.
  const faviconFace = selPersona
    ? (activeFace ?? {
        appearance: selectedPersonaRow?.appearance ?? { seed: 1, hue: 0, eye: 1 },
        avatar: selectedPersonaRow?.avatar ?? null,
      })
    : null;
  const rolledFace = useRef(new Set<string>());
  useEffect(() => {
    if (!activeInstance) return;
    const creating = showCreateNameCard && pendingName
      ? { ws: pendingName.workspaceId, id: pendingName.personaId || DRAFT_PERSONA_ID, post: false }
      : null;
    const first = !creating && showFirstPersonaCard && selWs && firstPersonaRow && !firstPersonaRow.appearance
      ? { ws: selWs, id: firstPersonaRow.id, post: true }
      : null;
    const target = creating || first;
    if (!target) return;
    const key = `${target.ws}\u0000${target.id}`;
    // Create mode re-rolls every card open — the draft key is session
    // memory only, so a saved face must never leak into the next create.
    if (target.post && (rolledFace.current.has(key) || currentFace(target.ws, target.id))) return;
    rolledFace.current.add(key);
    const appearance = rollLook();
    rememberFace(target.ws, target.id, { appearance, avatar: null });
    if (!target.post) return;
    void api.saveFace(activeInstance, target.ws, target.id, { appearance }).catch(() => {});
  }, [showCreateNameCard, pendingName, showFirstPersonaCard, activeInstance, selWs, firstPersonaRow]);
  const activityLink = linkFromStatus(herdStatus);
  const openBusy = openChat ? busyForChat(turnBusy, openChat.id) : null;
  const openSession = openBusy?.session || openChat?.session || "";
  const faviconKey = activityKey(effectiveSelWs || "default", selPersona || "default", openSession || "");
  const faviconSubscribe = useCallback((listener: () => void) => sharedMachine(faviconKey).subscribe(listener), [faviconKey]);
  const faviconSnapshot = useSyncExternalStore(
    faviconSubscribe,
    () => sharedMachine(faviconKey).snapshot(),
    () => sharedMachine(faviconKey).snapshot(),
  );

  useEffect(() => {
    if (!selPersona || !faviconFace) {
      updateDocumentFavicon("/klanker.svg");
    } else {
      updateDocumentFavicon(personaFaceToSvg(faviconFace, faviconSnapshot.shown));
    }
    if (!isDesktopRuntime()) return;
    const timer = window.setTimeout(() => {
      if (!selPersona || !faviconFace) {
        void setTrayIcon(new Uint8Array(), 0, 0).catch(() => {});
        return;
      }
      const raster = rasterizeFaceToRgba(faviconFace, faviconSnapshot.shown, 32);
      if (raster) void setTrayIcon(raster.rgba, raster.width, raster.height).catch(() => {});
    }, 150);
    return () => window.clearTimeout(timer);
  }, [selPersona, faviconFace, faviconSnapshot.shown]);

  const activityLiveKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const busy of Object.values(turnBusy)) {
      if (busy.wsId && busy.persona && busy.session) keys.add(activityKey(busy.wsId, busy.persona, busy.session));
    }
    if ((remoteActive || isLoadingTurn) && selWs && selPersona && openSession) {
      keys.add(activityKey(selWs, selPersona, openSession));
    }
    return keys;
  }, [turnBusy, remoteActive, isLoadingTurn, selWs, selPersona, openSession]);
  const activityEnv = useMemo<ActivityEnv>(() => ({
    link: activityLink,
    liveKeys: activityLiveKeys,
    notices: streamStatus,
    approvals: approvals.allPendingRows,
  }), [activityLink, activityLiveKeys, streamStatus, approvals.allPendingRows]);
  const openAvatar = (slot: "header" | "thinking" | "orb", personaId: string, personaName: string, session: string, size: number, forceLive: boolean) => (
    <PersonaActivityAvatar
      workspace={selWs}
      personaId={personaId}
      personaName={personaName}
      session={session}
      size={size}
      slot={slot}
      forceLive={forceLive}
    />
  );

  const onPersonaNamed = (result: { personaId: string; name: string; instruction: string }) => {
    const inst0 = activeInstance;
    const ws = pendingName?.workspaceId || selWs;
    if (!inst0 || !ws) return;
    const store = browserSessionStore();
    clearPendingPersonaName(ws, store);
    clearPersonaNameSkipped(ws, result.personaId, store);
    setNamingPersona(null);
    setSelPersona(result.personaId);
    tree.setTreePersonas((prev) => {
      const rows = applyPersonaName(prev[ws] || [], result.personaId, result.name);
      writeSWR(swrKey(inst0.id, ws, "personas"), rows, { persist: "session", serialize: serializePersonaRowsForStorage });
      return { ...prev, [ws]: rows };
    });
    tree.refreshPersonas(ws, { force: true });
    const firstId = firstPersona(tree.personasOf(ws))?.id;
    if (!firstId || result.personaId === firstId) {
      // Board #88 attaches the first-contact interview at contactFollowOn.
      void contactFollowOn({
        workspaceId: ws,
        personaId: result.personaId,
        name: result.name,
        instruction: result.instruction,
      });
    }
  };
  // Create mode never asks for an id: the name step opens directly and
  // the card derives a unique internal id from the chosen name at save
  // time. `suggestedName` pre-fills the name field (jobs-tab shortcut).
  const openPersonaNameStep = (ws: string, suggestedName?: string) => {
    if (!activeInstance || !ws) return;
    const hint = (suggestedName || "").trim();
    const target: PersonaNameTarget = {
      workspaceId: ws,
      personaId: "",
      ...(hint ? { suggestedName: hint } : {}),
    };
    setSelWs(ws);
    setNamingPersona(target);
    setNavOpen(false);
    setWsModal(null);
  };

  const onboardingWs = tree.workspaces.length === 1 ? tree.workspaces[0] : null;
  const onboardingPersonas = onboardingWs ? tree.treePersonas[onboardingWs.id] : undefined;
  const onboardingSessionsSettled = !!onboardingWs && onboardingPersonas !== undefined && onboardingPersonas.every((p) => tree.serverSessions[`${onboardingWs.id} ${p.id}`] !== undefined);
  const totalServerSessions = (onboardingPersonas || []).reduce((n, p) => n + (tree.serverSessions[`${onboardingWs?.id || ""} ${p.id}`]?.length ?? 0), 0);
  const hasNonDefaultNamedPersona = Object.values(tree.treePersonas).some((rows) => rows.some((p) => p.id !== "default"));
  const isFreshEmptyHost = tree.workspacesLoaded && tree.workspaces.length <= 1 && (!onboardingWs || (onboardingSessionsSettled && totalServerSessions === 0)) && !hasNonDefaultNamedPersona;
  const startAutoOpen = !startDismissed && !!startRecord && !startRecord.done && isFreshEmptyHost;
  const startOpen = startManualOpen || startAutoOpen;

  useEffect(() => {
    if (!startOpen || startRecord?.step !== "setup" || !activeInstance) return;
    let stop = false;
    const inst = activeInstance;
    void api.listProviders(inst).then(async (result) => {
      if (stop) return;
      setSetupProviders(
        result.rows.map((row) => ({
          id: row.name,
          label: (row.label || row.name).trim() || row.name,
          key_env: row.key_env || "",
          key_configured: row.key_configured === true || row.key_present === true,
          key_required: row.key_required !== false,
          url: row.url || "",
        })),
      );
      const agentRows = await api.listProviderAgents(inst).catch(() => null);
      if (stop) return;
      setSetupAgents(
        mergeCodingAgentCatalog(agentRows, agentRows !== null, result.rows).map((agent) => ({
          id: agent.id,
          label: agent.label,
          installed: agent.installed,
          authenticated: agent.authenticated,
          hint: agent.hint,
        })),
      );
    }).catch(() => {
      if (!stop) {
        setSetupProviders([]);
        setSetupAgents([]);
      }
    });
    void api.readOnboardingSetupItems(selWs, startRecord?.user || "").then((payload) => {
      if (stop) return;
      const parsed = parseSetupGroups(payload);
      if (parsed) setSetupGroups(parsed);
    }).catch(() => {});
    return () => {
      stop = true;
    };
  }, [startOpen, startRecord?.step, startRecord?.setup_page, startRecord?.user, selWs, activeInstance]);
  const onboardingPersonaIds = (onboardingPersonas || []).map((p) => p.id).join(",");

  useEffect(() => {
    if (inst.auth !== "ok" || !onboardingWs || !onboardingPersonas) return;
    for (const persona of onboardingPersonas) tree.expandPersona(onboardingWs.id, persona.id);
  }, [inst.auth, onboardingWs?.id, onboardingPersonaIds]);

  // Workshop map verbs (docs/plans/klanker-workshop.md §5): open enters the
  // room, assign moves a plate onto a host dock (default_host), the rest
  // delegate to the existing workspace dialogs. These hooks must live above
  // the AuthGate early return below.
  const handleArchiveWorkspace = useCallback(async (ws: string) => {
    const inst0 = activeInstance;
    const wsRow = tree.workspaces.find((row) => row.id === ws);
    const wsLabel = wsRow?.label || ws;
    if (wsRow?.is_home) {
      setWsNote("workspace: move Home to another workspace first before archiving or deleting");
      return;
    }
    if (!inst0 || !(await dialogs.confirm(`Archive workspace "${wsLabel}"? You can restore or permanently delete it in Settings → Archive.`, { danger: true }))) return;
    void api
      .deleteWorkspace(inst0, ws)
      .then(() => api.listWorkspaces(inst0))
      .then((rows) => {
        tree.setWorkspaces(rows);
        tree.setTreePersonas((prev) => {
          const next = { ...prev };
          delete next[ws];
          return next;
        });
        if (selWs === ws) setSelWs(rows[0]?.id ?? "");
      })
      .catch((e) => setWsNote(`workspace: ${e instanceof Error ? e.message : e}`));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tree helpers are stable setters
  }, [activeInstance, selWs]);

  const workshopOpenRoom = useCallback(
    (ws: string) => {
      tree.expandWs(ws);
      setSelWs(ws);
      setSelPersona(tree.personasOf(ws)?.[0]?.id || "default");
      setActivePluginTab(null);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tree helpers are stable
    [tree.expandWs, tree.personasOf]
  );

  const workshopAssignHost = useCallback(
    (ws: string, hostId: string | null) => {
      const inst0 = activeInstance;
      if (!inst0) return;
      void api
        .updateWorkspace(inst0, ws, { default_host: hostId })
        .then(() => api.listWorkspaces(inst0))
        .then((rows) => {
          tree.setWorkspaces(rows);
          pushToast(hostId ? "workspace will run on that machine" : "workspace back on this machine");
        })
        .catch((e) => pushToast(`assign host: ${e instanceof Error ? e.message : e}`, "error"));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tree.setWorkspaces is stable
    [activeInstance, pushToast]
  );

  // Native-mount prop bundles, keyed by plugin tab key — the host.* surface
  // for first-party plugins. builtin.workshop gets exactly the props the
  // in-tree view had; future builtin tabs register here, never via a
  // mainView-style special case.
  const pluginNativeProps: Record<string, Record<string, unknown>> = {
    [WORKSHOP_TAB_KEY]: {
      workspaces: tree.workspaces,
      hubLinks,
      personaCounts: tree.personaCounts,
      storageKey: activeInstance?.id ?? "",
      onOpen: workshopOpenRoom,
      onNewChat: (ws: string) => {
        newChat(ws, tree.personasOf(ws)?.[0]?.id || "default");
        setActivePluginTab(null);
      },
      onInbox: (ws: string) => setWsModal({ id: ws, tab: "inbox" }),
      onShare: (ws: string) => setWsModal({ id: ws, tab: "sharing" }),
      onSettings: (ws: string) => setWsModal({ id: ws }),
      onArchive: handleArchiveWorkspace,
      onNewWorkspace: () => setNewWsOpen(true),
      onJoinWorkspace: () => setJoinWsOpen(true),
      onAssignHost: workshopAssignHost,
      onClose: () => setActivePluginTab(null),
    },
    [MISSIONS_TAB_KEY]: {
      instance: activeInstance,
      workspace: effectiveSelWs,
      onOpenInbox: (ws: string) => setWsModal({ id: ws, tab: "inbox" }),
      onEditSpecialist: (id: string) => setPersonaEditor({ ws: effectiveSelWs, persona: id }),
      onNewSpecialist: () => openPersonaNameStep(effectiveSelWs),
      focusMissionId: missionFocusId,
      onMissionFocusConsumed: () => setMissionFocusId(null),
    },
    [MEET_TAB_KEY]: {
      inst: activeInstance,
      workspaceId: effectiveSelWs,
    },
  };

  if (inst.auth !== "ok") {
    return <AuthGate auth={inst.auth} />;
  }

  const liveOpen = isLoadingTurn || remoteActive;
  const attentionRows: SidebarAttentionRow[] = (() => {
    if (!selWs) return [];
    const personas = tree.personasOf(selWs) || [];
    const locate = (session: string) => {
      for (const persona of personas) {
        const row = tree.sessionRowsOf(selWs, persona.id)?.find((s) => s.session === session);
        if (row) return { persona, row };
      }
      return null;
    };
    const out: SidebarAttentionRow[] = [];
    const seen = new Set<string>();
    const push = (session: string, state: SidebarAttentionRow["state"], label: string, personaHint = "") => {
      if (!session || seen.has(`${state}:${session}`)) return;
      const hit = locate(session);
      const persona = hit?.persona || personas.find((p) => p.id === personaHint);
      if (!persona) return;
      seen.add(`${state}:${session}`);
      out.push({
        ws: selWs,
        personaId: persona.id,
        personaName: personaVisibleLabel(persona),
        chatId: hit?.row.chatId || session,
        session,
        label,
        state,
      });
    };
    for (const approval of approvals.allPendingRows) {
      if (approval.workspace && approval.workspace !== selWs) continue;
      push(approval.session || "", "waiting-for-user", approval.summary || approval.tool || "approval needed");
    }
    for (const busy of Object.values(turnBusy)) {
      if (busy.wsId !== selWs) continue;
      push(busy.session, "running", "turn running", busy.persona);
    }
    return out.sort((a, b) => (a.state === b.state ? 0 : a.state === "waiting-for-user" ? -1 : 1));
  })();
  const headerMark = selPersona ? openAvatar("header", selPersona, personaLabel || selPersona, openSession, 16, liveOpen) : null;
  const thinkingMark = selPersona ? openAvatar("thinking", selPersona, personaLabel || selPersona, openSession, 14, liveOpen) : null;
  const firstMark = firstPersonaRow
    ? openAvatar(
        "orb",
        firstPersonaRow.id,
        personaVisibleLabel(firstPersonaRow),
        selPersona === firstPersonaRow.id ? openSession : "",
        64,
        selPersona === firstPersonaRow.id && liveOpen,
      )
    : null;
  const createMark = pendingName
    ? openAvatar("orb", pendingName.personaId || DRAFT_PERSONA_ID, pendingName.personaId, "", 64, false)
    : null;

  const skipPendingPersonaCard = () => {
    if (!pendingName) return;
    markPersonaNameSkipped(pendingName.workspaceId, pendingName.personaId, browserSessionStore());
    clearPendingPersonaName(pendingName.workspaceId, browserSessionStore());
    setNamingPersona(null);
    setPersonaSkipNonce((n) => n + 1);
  };
  const skipFirstPersonaCard = () => {
    if (!selWs) return;
    markFirstPersonaSkipped(selWs, browserSessionStore());
    setPersonaSkipNonce((n) => n + 1);
  };
  const personaNameCard = showCreateNameCard && pendingName
    ? {
        mode: "create" as const,
        workspaceId: pendingName.workspaceId,
        personaId: pendingName.personaId,
        initialName: pendingName.suggestedName || "",
        initialInstruction: "",
        mark: createMark,
        onSkip: skipPendingPersonaCard,
      }
    : showFirstPersonaCard && firstPersonaRow
      ? {
          mode: "first" as const,
          workspaceId: selWs,
          personaId: firstPersonaRow.id,
          initialName: UNNAMED_PERSONA_LABEL,
          initialInstruction: startRecord?.answers.goal || "",
          mark: firstMark,
          onSkip: skipFirstPersonaCard,
        }
      : null;

  const shownWorkspaceLabel = tree.workspaces.find((w) => w.id === selWs)?.label || selWs;

  return (
    <ActivityProvider value={activityEnv}>
    {startOpen && (
      <Suspense fallback={null}>
        <OnboardingFrame
          record={startRecord}
          error={startManualOpen && startError && !startErrorClosed ? startError : null}
          busy={startBusy}
          providers={setupProviders}
          agents={setupAgents}
          setupGroups={setupGroups}
          onTest={
            activeInstance
              ? async (name) => {
                  const out = await api.probeProvider(activeInstance, name);
                  if (!out) return { ok: false, detail: "This host cannot test providers." };
                  const ok = out.status === "ok" || out.status === "configured";
                  const models = Array.isArray(out.models) ? out.models.length : undefined;
                  return { ok, detail: out.detail || (ok ? "ok" : "unreachable"), models };
                }
              : undefined
          }
          onAdvance={() => void changeStart("advance")}
          onBack={() => void changeStart("back")}
          onSubmit={(page, answers, action) => void changeStart(action, { page, answers })}
          onSetup={(page, setup, action, secret) => {
            const plan = setupSavePlan(page, action, setup, secret);
            void changeStart(action, {
              page: plan.page,
              answers: plan.answers,
              modelPick: plan.modelPick,
              secret: plan.secret,
            });
          }}
          onRetry={() => void loadStart()}
          onClose={dismissStart}
        />
      </Suspense>
    )}
    <div
      data-kb={kbBox ? "open" : undefined}
      style={
        STANDALONE
          ? {
              // Constant absolute/translateZ layer inside the 100vh body so the
              // compositor layer is never recreated and both open and close
              // height transitions glide between idleH and kbBox.height.
              position: "absolute",
              height: `${kbBox ? kbBox.height : idleH}px`,
              top: 0,
              bottom: "auto",
              transform: "translateZ(0)",
            }
          : {
              height: `${kbBox ? kbBox.height : idleH}px`,
              top: `${kbBox ? kbBox.top : 0}px`,
              bottom: "auto",
            }
      }
      className="app-shell fixed left-0 right-0 flex flex-col bg-main text-ink-primary overflow-hidden font-sans"
    >
      {/* MAIN-3: full-width topbar across the shell; the wide KlankerList
       *  sidebar and the right plugin rail are retired as primary chrome.
       *  Secondary navigation lives in the on-demand NavDrawer below. */}
      <Header
          activeInstance={activeInstance}
          selWs={selWs}
          workspaceLabel={shownWorkspaceLabel || undefined}
          selPersona={selPersona}
          personaLabel={personaLabel || undefined}
          chatTitle={headerChatTitle}
          status={herdStatus}
          hubOffline={Boolean(wsHosts?.hub_offline)}
          onOpenDevices={() => openSettings("devices")}
          onOpenSettings={() => openSettings("profile")}
          onOpenWorkspace={() => selWs && setWsModal({ id: selWs })}
          workspaceUnread={tree.workspaceInboxCounts[selWs] ?? Object.values(tree.personaCounts[selWs] || {}).reduce((n, c) => n + (c.unread ?? c.open ?? 0) + (c.running ?? 0), 0)}
          onOpenNav={() => { hapticTap(); setNavOpen(true); }}
          onOpenPalette={() => setPaletteOpen(true)}
          onToggleWorkbench={() => setWorkbenchOpen((v) => !v)}
          workbenchOpen={workbenchOpen}
          onToggleWorkshop={toggleWorkshop}
          workshopOpen={workshopOpen}
          pendingApprovals={approvals.pendingCount}
          personaMark={headerMark}
          notificationCenter={activeInstance ? (
            <Suspense fallback={null}>
            <div className="flex items-center gap-1">
            <NeedsYouPanel instance={activeInstance} />
            <NotificationCenter
              items={notifications.items}
              unreadCount={notifications.unreadCount}
              loading={notifications.loading}
              error={notifications.error}
              onMarkRead={(id, read) => notifications.markRead(id, read)}
              onDismiss={(id) => notifications.dismiss(id)}
              onMarkAllRead={() => notifications.markAllRead()}
              onRefresh={() => notifications.refresh()}
              onOpenSettings={() => openSettings("notifications")}
              onNavigate={openNotificationTarget}
            />
            </div>
            </Suspense>
          ) : undefined}
          exportMenu={{ disabled: messages.length === 0, onExport: (fmt, action) => exportOpenChat(fmt, action) }}
          pluginEntries={activeInstance ? mobilePluginEntries : []}
          onPluginAction={onRibbonAction}
          mobileHost={activeInstance && wsHosts && hostPickerVisible(wsHosts) ? {
            rows: hostPickerRows(wsHosts),
            binding: chatHostBinding,
            switching: hostSwitching,
            onSwitch: (id) => void handleSwitchHost(id),
          } : null}
          controls={activeInstance && wsHosts && hostPickerVisible(wsHosts) ? (
            <HostPicker
              rows={hostPickerRows(wsHosts)}
              binding={chatHostBinding}
              switching={hostSwitching}
              note={null}
              onSwitch={(id) => void handleSwitchHost(id)}
            />
          ) : undefined}
        />

      {/* MAIN-3 shell row: exactly one slim primary rail + the center
       *  surface column. The rail is desktop chrome; mobile navigates
       *  through the bottom tab bar rendered below. */}
      <div className="flex min-h-0 flex-1">
        <PrimaryRail
          active={railActiveView}
          onSelect={selectPrimaryView}
          onOpenDrawer={() => { hapticTap(); setNavOpen(true); }}
          herderActive={activeMissionCount > 0}
          activeMissionCount={activeMissionCount}
          workspaces={navWorkspaces}
          activeWs={tree.workspaces.find((w) => w.id === selWs) ?? null}
          badgeOf={(w) => wsSyncBadge(w, tree.wsHostsOf(w.id))}
          onSwitchWorkspace={(ws) => {
            // Context switch only: files/plugins/terminals/missions follow the
            // workspace, the Herder main stream stays exactly where it was.
            tree.expandWs(ws);
            setSelWs(ws);
            setSelPersona(tree.personasOf(ws)?.[0]?.id || "default");
          }}
          onNewWorkspace={() => setNewWsOpen(true)}
          onJoinWorkspace={() => setJoinWsOpen(true)}
          onWorkspaceSettings={(ws) => setWsModal({ id: ws })}
          onWorkspaceShare={(ws) => setWsModal({ id: ws, tab: "sharing" })}
        />
        <div className="flex-1 flex flex-col min-w-0 min-h-0">
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
          <div className="shrink-0 px-3 pt-2 empty:hidden">
            <OfflineBanner
              state={connectionState}
              onRetry={() => void retryConnection()}
              retrying={serveRetrying}
              retryLabel={retryRestartsServe ? "Restart serve" : "Retry now"}
              cachedMeta={offlineShell ? offlineMeta : null}
            />
            <UpdateBanner hidden={settingsOpen} />
          </div>
          <PluginTabStrip
            openTabs={plugins.tabs.filter((t) => openPluginTabs.includes(t.key))}
            activePluginKey={activePluginTab}
            onSelect={onSelectTab}
            onClose={onClosePluginTab}
          />
          {activeInstance ? (
            <>
              {relayCompat.note && (
                <div className="shrink-0 px-3 py-1 border-b border-strong bg-surface font-mono text-[11px] text-amber-500 truncate">
                  {relayCompat.note.compat.kind === "stale-local" && (
                    <>
                      relay {relayCompat.note.compat.version} &lt; required {MIN_RELAY} —{" "}
                      <button
                        onClick={() => void relayCompat.upgrade()}
                        disabled={relayCompat.upgrading}
                        className="underline hover:text-amber-300 disabled:opacity-50"
                      >
                        {relayCompat.upgrading ? "upgrading…" : "upgrade klanker"}
                      </button>{" "}
                      (restart relay to apply)
                    </>
                  )}
                  {relayCompat.note.compat.kind === "stale-remote" && (
                    <>relay {relayCompat.note.compat.version} &lt; required {MIN_RELAY} — upgrade on that host</>
                  )}
                  {relayCompat.note.compat.kind === "unknown" && (
                    <>relay version unknown — some features need a newer relay</>
                  )}
                </div>
              )}
              <div className="flex-1 flex min-h-0 overflow-hidden">
                <div className="flex-1 flex flex-col min-w-0 min-h-0">
                  {plugins.host && activePlugin && pluginTabMeta ? (
                    <PluginTabSurface host={plugins.host} plugin={activePlugin} tabKey={pluginTabMeta.key} nativeProps={pluginNativeProps[pluginTabMeta.key]} />
                  ) : primaryView === "voice" ? (
                    <Suspense fallback={null}>
                      <VoicePanel
                        voiceSupported={voiceSupported}
                        voiceEnabled={voiceEnabled}
                        onToggleVoice={voiceSupported ? toggleVoice : undefined}
                        sttConfigured={sttConfigured}
                        sttReason={sttReason}
                        onOpenSettings={() => openSettings()}
                      />
                    </Suspense>
                  ) : primaryView === "computer-use" ? (
                    <Suspense fallback={null}>
                      <ComputerUsePanel
                        hosts={wsHosts ? hostPickerRows(wsHosts) : []}
                        activeHostLabel={chatHostBinding?.label}
                        onOpenDevices={() => openSettings("devices")}
                      />
                    </Suspense>
                  ) : primaryView === "plugins" ? (
                    <Suspense fallback={null}>
                      <PluginGalleryPanel
                        entries={plugins.ribbon}
                        order={ribbonOrder}
                        plugins={plugins.plugins}
                        activeKeys={activeRibbonKeys}
                        onAction={onRibbonAction}
                        onOpenSurface={selectPrimaryView}
                      />
                    </Suspense>
                  ) : primaryView === "specialists" ? (
                    <Suspense fallback={null}>
                      <SpecialistsTab
                        instance={activeInstance}
                        workspace={effectiveSelWs}
                        onEditSpecialist={(id) => setPersonaEditor({ ws: effectiveSelWs, persona: id })}
                        onNewSpecialist={() => openPersonaNameStep(effectiveSelWs)}
                      />
                    </Suspense>
                  ) : (
                  <ChatConsole
                    key={`${activeInstance.id}:${openChat?.id ?? ""}`}
                    instance={activeInstance}
                    speakerName={personaLabel || activeInstance.name}
                    messages={messages}
                    input={openChat?.input ?? ""}
                    chatId={openChat?.id ?? ""}
                    onInput={setOpenChatInput}
                    onSendMessage={handleSendMessage}
                    onStop={handleStop}
                    isLoading={isLoadingTurn}
                    remoteActive={remoteActive}
                    title={`${effectiveSelWs} · ${selPersona || "default"}`}
                    workspace={effectiveSelWs}
                    persona={selPersona || "default"}
                    streamStatus={
                      openChat ? streamStatus[busyKey(effectiveSelWs, openChat.session || "")] || null : null
                    }
                    thinkingMark={thinkingMark}
                    sessionLabel={openChat?.session || "new"}
                    sendHold={sendHold}
                    providers={chatProviders}
                    pick={displayedChatPick}
                    executionOptions={displayedChatPick?.options}
                    onExecutionOptionsChange={handleExecutionOptionsChange}
                    favorites={chatFavorites}
                    providersStale={providersStale}
                    providersDisabled={providersDisabled}
                    onRefreshProviders={() => {
                      if (chatProviderScope.kind !== "remote" && activeInstance) {
                        void forceHostProviderRefresh(activeInstance).catch(() => refreshProviders());
                      } else if (chatProviderScope.kind === "remote") {
                        refreshProviders({ forceRemoteRefresh: true });
                      } else {
                        refreshProviders();
                      }
                    }}
                    onOpenProviderSettings={openSettings}
                    host={
                      wsHosts && hostPickerVisible(wsHosts)
                        ? {
                            rows: hostPickerRows(wsHosts),
                            binding: chatHostBinding,
                            switching: hostSwitching,
                            note: hostNote,
                            onSwitch: (id) => void handleSwitchHost(id),
                          }
                        : null
                    }
                    remoteApprovalLabel={remoteApprovalLabel}
                    sttConfigured={sttConfigured}
                    sttReason={sttReason}
                    onStar={(p, star) => {
                      if (activeInstance) {
                        void api
                          .starFavorite(activeInstance, p.provider, p.model, star)
                          .then(setChatFavorites)
                          .catch(() => {});
                      }
                    }}
                    onPick={(p) => {
                      const previous = chatPicksRef.current[pickKey];
                      const inherited = p.options === undefined && previous?.provider === p.provider
                        ? previous.options
                        : p.options;
                      const nextPick = { ...normalizePickOptions({ ...p, options: inherited }, pickKey), chosen: true };
                      setChatPicks((prev) => {
                        const next = { ...prev };
                        if (nextPick.provider || nextPick.model) next[pickKey] = nextPick;
                        else delete next[pickKey];
                        return next;
                      });
                      // Save-on-pick is the contract for every execution host.
                      // Existing sessions write session+user state; drafts write
                      // user recency now and are pinned to the minted session
                      // before the first turn leaves.
                      persistChatModelPick(pickKey, nextPick, openChat?.session || "");
                    }}
                    delegationRows={delegationChips}
                    onOpenDelegation={openDelegationTarget}
                    emptyState={(() => {
                      const rawWorkdir = (selectedWsRow?.workdir || "").trim().replace(/[\\/]+$/, "");
                      const isInternalScratchWorkdir = /(?:^|[\\/])workspaces[\\/][^\\/]+[\\/]work$/i.test(rawWorkdir);
                      const explicitWorkdir = rawWorkdir && !isInternalScratchWorkdir ? rawWorkdir : "";
                      return (
                        <Suspense fallback={null}>
                        <OnboardingEmpty
                          loading={tree.workspacesLoading}
                          workspace={shownWorkspaceLabel}
                          persona={personaLabel || selPersona}
                          personaRole={selectedPersonaRow?.role || ""}
                          avatar={
                            selWs && selPersona ? (
                              <PersonaActivityAvatar
                                workspace={selWs}
                                personaId={selPersona}
                                personaName={personaLabel || selPersona}
                                session={openSession}
                                size={56}
                                slot="header"
                                fallbackLook={selectedPersonaRow?.appearance}
                                fallbackAvatar={selectedPersonaRow?.avatar ?? null}
                              />
                            ) : undefined
                          }
                          hasWorkspace={Boolean(selWs)}
                          hasPersona={Boolean(selPersona)}
                          hasRepo={Boolean(
                            explicitWorkdir ||
                            (selectedWsRow?.repos && selectedWsRow.repos.length > 0) ||
                            (selectedWsRow?.folders && selectedWsRow.folders.length > 0)
                          )}
                          pendingApprovals={approvals.pendingCount}
                          openHandoffs={selectedPersonaRow?.unread ?? 0}
                          onPrompt={(text) => {
                            setOpenChatInput(text);
                            window.dispatchEvent(new Event("klanker:focus-composer"));
                          }}
                          onNewWorkspace={() => tree.workspaces.length === 0 && setNewWsOpen(true)}
                          onOpenInbox={() => {
                            if (!selWs) return;
                            setWsModal({ id: selWs, tab: "inbox" });
                          }}
                        />
                        </Suspense>
                      );
                    })()}
                    approvalQueue={{ index: 1, total: approvals.pendingCount }}
                    pending={approvals.pending}
                    deciding={approvals.deciding}
                    decideError={approvals.decideError}
                    onDecide={(allow, remember) => void approvals.handleDecide(allow, remember)}
                  />
                  )}
                </div>
                {railMounted && (
                  <Suspense fallback={null}>
                    <WorkbenchRail
                      instance={activeInstance}
                      workspace={effectiveSelWs}
                      session={openChat?.session || ""}
                      sessionTitle={headerChatTitle}
                      notify={pushToast}
                      width={workbenchWidth}
                      onResize={(n) => setWorkbenchWidth(Math.max(320, Math.min(640, n)))}
                      open={workbenchOpen}
                      tab={workbenchTab}
                      onTabChange={setWorkbenchTab}
                      detail={workbenchDetail}
                      onDetailChange={setWorkbenchDetail}
                      onClose={() => setWorkbenchOpen(false)}
                    />
                  </Suspense>
                )}
                {/* MAIN-3: the right-edge PluginRibbon is retired — plugin
                 *  entries live in the rail's Plugins surface (and the mobile
                 *  overflow sheet), never in always-on shell chrome. */}
              </div>
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center text-ink-dim font-mono text-xs">
              Add a relay to get started.
            </div>
          )}
        </div>
        </div>
      </div>

      <MobileTabBar
        active={railActiveView}
        onSelect={selectPrimaryView}
        onOpenDrawer={() => { hapticTap(); setNavOpen(true); }}
        herderActive={activeMissionCount > 0}
        activeMissionCount={activeMissionCount}
      />

      {navOpen && (
        <Suspense fallback={null}>
          <NavDrawer
            key={activeInstance?.id ?? "none"}
            open={navOpen}
            onClose={() => setNavOpen(false)}
            listProps={{
              loading: tree.workspacesLoading,
              emptyNote: herdStatus?.state === "incompatible" ? herdStatus.detail || "incompatible relay" : undefined,
              workspaces: navWorkspaces,
              wsHostsOf: tree.wsHostsOf,
              personasOf: navPersonasOf,
              sessionRowsOf: navSessionRowsOf,
              sessionsLoadingByPersona: tree.sessionsLoadingByPersona,
              onRefresh: refreshLiveLanes,
              offlineCached: offlineCacheActive,
              selWs,
              selPersona,
              openChatId: openChat?.id ?? null,
              openSessionKey: selWs && openSession ? sessionReadKey(selWs, openSession) : "",
              attentionRows,
              personaAvatar: (row) => (
                <PersonaActivityAvatar
                  workspace={row.workspace}
                  personaId={row.personaId}
                  personaName={row.personaName}
                  session={row.session}
                  size={row.size}
                  slot="sidebar"
                  fallbackLook={row.appearance}
                  fallbackAvatar={row.avatar ?? null}
                />
              ),
              width: 288,
              collapsed: false,
              onResize: () => {},
              onToggleCollapse: () => setNavOpen(false),
              onExpandWs: tree.expandWs,
              onExpandPersona: tree.expandPersona,
              onSelectChat: (ws, p, id) => { selectChat(ws, p, id); setNavOpen(false); },
              onSelectPersona: (ws, p) => { selectPersona(ws, p); setNavOpen(false); },
              onNewChat: (ws, p) => { newChat(ws, p); setNavOpen(false); },
              onDeleteChat: deleteChat,
              onRenameChat: renameChat,
              onPrefetchSession: tree.prefetchSession,
              onForkChat: forkChat,
              onExportChat: exportSessionChat,
              onCopyChat: (ws, persona, row, fmt) => exportSessionChat(ws, persona, row, fmt, "copy"),
              onCopySessionId: copySessionId,
              onWorkspaceSettings: (ws) => { setWsModal({ id: ws }); setNavOpen(false); },
              onWorkspaceShare: (ws) => { setWsModal({ id: ws, tab: "sharing" }); setNavOpen(false); },
              onSelectWorkspace: (ws) => {
                // Context switch only: files/plugins/terminals/missions follow
                // the workspace, the Herder main stream stays where it was.
                tree.expandWs(ws);
                setSelWs(ws);
                setSelPersona(tree.personasOf(ws)?.[0]?.id || "default");
                setNavOpen(false);
              },
              herderName: personaLabel || undefined,
              activeMissions,
              onArchiveMission: archiveMission,
              onOpenMission: openMissionEscapeHatch,
              onSelectHerder: () => { selectPrimaryView("herder"); },
              userKlankers: (tree.personasOf(selWs) || []).map((p) => ({ id: p.id, name: personaVisibleLabel(p) })),
              onOpenPalette: () => setPaletteOpen(true),
              focusSession: sessionFocus,
              onDeleteWorkspace: handleArchiveWorkspace,
              onNewPersona: (ws) => openPersonaNameStep(ws),
              onEditPersona: (ws, persona) => setPersonaEditor({ ws, persona }),
              onDeletePersona: async (ws, persona) => {
                const inst0 = activeInstance;
                const personaRow = tree.personasOf(ws)?.find((row) => row.id === persona);
                const label = personaVisibleLabel(personaRow, persona);
                if (!inst0 || !(await dialogs.confirm(`Archive Klanker "${label}"? You can restore or permanently delete it in Settings → Archive.`, { danger: true }))) return;
                void api
                  .deletePersona(inst0, ws, persona)
                  .then(() => api.listPersonas(inst0, ws))
                  .then((rows) => tree.setTreePersonas((prev) => ({ ...prev, [ws]: rows })))
                  .catch((e) => setWsNote(`Klanker: ${e instanceof Error ? e.message : e}`));
              },
              sessionActivity: (row) => (
                <SessionActivityDot
                  workspace={row.workspace}
                  personaId={row.personaId}
                  personaName={row.personaName}
                  session={row.session}
                  forceLive={liveOpen && row.workspace === selWs && row.personaId === selPersona && row.session === openSession}
                />
              ),
              onNewWorkspace: () => setNewWsOpen(true),
              onJoinWorkspace: () => setJoinWsOpen(true),
            }}
          />
        </Suspense>
      )}

      {plugins.host && openOverlays.map((key) => {
        const entry = plugins.overlays.find((o) => o.key === key);
        const plugin = entry && plugins.plugins.find((p) => p.manifest.id === entry.pluginId);
        if (!entry || !plugin) return null;
        const pos = overlayPos[key] ?? { x: 120, y: 120 };
        return (
          <PluginOverlayWindow
            key={key}
            host={plugins.host!}
            plugin={plugin}
            entry={entry}
            pos={pos}
            onMove={(x, y) => {
              const next = { ...overlayPos, [key]: { x, y } };
              setOverlayPos(next);
              if (activeInstance) saveOverlayPos(activeInstance.id, effectiveSelWs, next);
            }}
            onClose={() => setOpenOverlays((prev) => prev.filter((k) => k !== key))}
          />
        );
      })}

      {newWsOpen && activeInstance && (
        <Suspense fallback={null}>
          <NewWorkspaceModal
            instance={activeInstance}
            open={newWsOpen}
            onClose={() => setNewWsOpen(false)}
            onCreated={(wsId) => {
              setSelWs(wsId);
              void api.listWorkspaces(activeInstance).then(tree.setWorkspaces).catch(() => {});
            }}
          />
        </Suspense>
      )}
      {joinWsOpen && (
        <Suspense fallback={null}>
          <JoinWorkspaceModal
            open={joinWsOpen}
            onClose={() => setJoinWsOpen(false)}
            onJoined={() => {
              if (!activeInstance) return;
              void api.listWorkspaces(activeInstance).then(tree.setWorkspaces).catch(() => {});
            }}
          />
        </Suspense>
      )}
      {personaNameCard && activeInstance && (
        <Suspense fallback={null}>
          <Dialog
            open
            onClose={personaNameCard.onSkip}
            title={personaNameCard.mode === "create" ? "Name this Klanker" : "Name your first Klanker"}
          >
            <FirstPersonaCard
              key={`${personaNameCard.mode}:${personaNameCard.workspaceId}:${personaNameCard.personaId}`}
              inDialog
              mode={personaNameCard.mode}
              instance={activeInstance}
              workspaceId={personaNameCard.workspaceId}
              personaId={personaNameCard.personaId}
              initialName={personaNameCard.initialName}
              initialInstruction={personaNameCard.initialInstruction}
              mark={personaNameCard.mark}
              onNamed={onPersonaNamed}
              onSkip={personaNameCard.onSkip}
            />
          </Dialog>
        </Suspense>
      )}
      {instanceSheetInst && (
        <Suspense fallback={null}>
          <InstanceSheet
            instance={inst.instances.find((i) => i.id === instanceSheetInst.id) ?? instanceSheetInst}
            status={inst.herd[instanceSheetInst.id] ?? null}
            onSave={handleSaveInstance}
            onDelete={(id) => {
              handleDeleteInstance(id);
              setInstanceSheetInst(null);
            }}
            onClose={() => setInstanceSheetInst(null)}
          />
        </Suspense>
      )}
      {settingsOpen && (
        <Suspense fallback={null}>
        <SettingsPanel
          settings={settings}
          instance={activeInstance}
          workspace={selWs}
          workspaceLabel={shownWorkspaceLabel || undefined}
          persona={selPersona}
          onWorkspaceRestored={() => tree.refreshWorkspaces()}
          onPersonaRestored={(ws) => tree.refreshPersonas(ws, { force: true })}
          voiceEnabled={voiceEnabled}
          onToggleVoice={voiceSupported ? toggleVoice : undefined}
          initialTab={settingsInitialTab}
          devices={devicesInst ? {
            instance: devicesInst,
            status: inst.herd.local ?? null,
            instances: inst.instances,
            // The target surfaces are own modals — the settings dialog
            // yields exactly like the retired devices sheet did.
            onEditInstance: (i) => {
              setSettingsOpen(false);
              setInstanceSheetInst(i);
            },
            onConnect: (mode) => {
              setSettingsOpen(false);
              setConnectDevice({ mode });
            },
          } : undefined}
          onClose={() => setSettingsOpen(false)}
          onSave={handleSaveSettings}
          onRestartStart={restartStartFlow}
          onProvidersChanged={refreshProviders}
        />
        </Suspense>
      )}
      {wsModal && activeInstance && (
        <Suspense fallback={null}>
          <WorkspaceModal
            instance={activeInstance}
            workspace={tree.workspaces.find((w) => w.id === wsModal.id) ?? { id: wsModal.id }}
            initialTab={wsModal.tab}
            onOpenStoreInspector={storeSupported ? () => { setWsModal(null); setWorkbenchOpen(true); } : undefined}
            onOpenSession={(ws, persona, session) => {
              setWsModal(null);
              selectChat(ws, persona, session, true);
            }}
            treePersonas={(tree.treePersonas[wsModal.id] || []).map((p) => ({ id: p.id, name: p.name }))}
            onOpenInboxChat={(ws, persona) => {
              const sessions = tree.sessionRowsOf(ws, persona) || [];
              const newest = sessions.find((r) => r.session)?.session;
              if (newest) selectChat(ws, persona, newest, true);
              else newChat(ws, persona);
            }}
            onSaved={(row) => {
              tree.setWorkspaces((tree.workspaces || []).map((w) => (
                w.id === row.id ? { ...w, ...row } : row.is_home ? { ...w, is_home: false } : w
              )));
              // Policy/default_host may have changed — refresh the hosts
              // payload instead of waiting for workspace.changed.
              tree.refreshHosts(row.id);
            }}
            onClose={() => setWsModal(null)}
            onNamePersona={(workspaceId, suggestedName) => openPersonaNameStep(workspaceId, suggestedName)}
          />
        </Suspense>
      )}
      {personaEditor && activeInstance && (
        <Suspense fallback={null}>
          <PersonaEditorModal
            instance={activeInstance}
            workspace={personaEditor.ws}
            persona={personaEditor.persona}
            onSaved={() => tree.refreshPersonas(personaEditor.ws, { force: true })}
            onClose={() => setPersonaEditor(null)}
          />
        </Suspense>
      )}
      {connectDevice && devicesInst && (
        <Suspense fallback={null}>
          <ConnectDeviceModal
            instance={devicesInst}
            initialMode={connectDevice.mode}
            onClose={() => setConnectDevice(null)}
            onConnected={() => {
              invalidateSWR(swrKey("local", "devices-panel"));
              void inst.refreshInstances();
            }}
          />
        </Suspense>
      )}
      {paletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open={paletteOpen}
            onClose={() => setPaletteOpen(false)}
            items={paletteItems}
            instance={activeInstance}
            workspace={effectiveSelWs}
          />
        </Suspense>
      )}
      {shortcutsOpen && (
        <Suspense fallback={null}>
          <ShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
        </Suspense>
      )}
      <ToastStack toasts={toasts} onDismiss={dismissToast} />
      <DialogHost />
    </div>
    </ActivityProvider>
  );
}
export default App;
