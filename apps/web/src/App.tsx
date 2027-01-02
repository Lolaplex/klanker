import { randomUuid } from "./lib/uuid";
import { teamOf } from "./teamOf";
import type { TeamOrder } from "./components/TeamStartSheet";
import { useState, useRef, useCallback, useEffect, useMemo, useSyncExternalStore, lazy, Suspense } from "react";
import { t as tr } from "./i18n";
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
  WorkspaceRow,
} from "./types/klanker";
import { api, apiRequest, caps, isMounted, notifyWhenUnfocused, serializePersonaRowsForStorage } from "./services/api";
import {
  klankerDebugMode,
  usePlugins,
  loadPinnedPlugins,
  loadRibbonOrder,
  loadOverlayPos,
  saveOverlayPos,
  savePinnedPlugins,
  saveRibbonOrder,
} from "./plugins/usePlugins";
import { wsSyncBadge } from "./wsTree";
const PluginTabSurface = lazy(() => import("./plugins/mounts").then((m) => ({ default: m.PluginTabSurface })));
const PluginOverlayWindow = lazy(() => import("./plugins/mounts").then((m) => ({ default: m.PluginOverlayWindow })));
function orderedRibbonEntries<T extends RibbonEntry>(entries: T[], order: string[]): T[] {
  const byKey = new Map(entries.map((e) => [e.key, e]));
  return [...order.map((k) => byKey.get(k)).filter((e): e is T => Boolean(e)), ...entries.filter((e) => !order.includes(e.key))];
}
import { MAP_TAB_KEY } from "./plugins/builtinMap";
import { WORKSHOP_TAB_KEY } from "./plugins/builtinWorkshop";
import { MEET_TAB_KEY } from "./plugins/builtinMeet";
import "./plugins/native/register";
import type { RibbonEntry } from "./plugins/host";
import { dialogs } from "./services/dialogs";
const DialogHost = lazy(() => import("./components/DialogHost").then((m) => ({ default: m.DialogHost })));
const Dialog = lazy(() => import("./components/ui/Dialog").then((m) => ({ default: m.Dialog })));
import { createDeltaQueue } from "./chatPersist";
import { appendComposerDraft } from "./composerDraft";
import type { SessionRow } from "./components/KlankerList";
import { cancelMissionJob, jobSessionsOrderedByChat, listMissionJobs, messageMissionJob } from "./services/missionControl";
import { useHelperPick } from "./hooks/useHelperPick";
import { upsertDelegationChip, upsertJobChip, type DelegationChip } from "./services/delegationChips";
import { actOnNeedsYou } from "./services/needsYouApi";
import { settleAgent } from "./leadAgent";
import { useNeedsYouQueue } from "./hooks/useNeedsYouQueue";
import { chatState, waitingKeys } from "./chatState";
import {
  ChatBucket,
  TurnBusy,
  EMPTY_BUCKET,
  LS_SEL,
  STANDALONE,
  busyForChat,
  busyKey,
  clipTitle,
  loadBucket,
  mapChat,
  mintSessionId,
  normBucket,
  sendHeld,
} from "./chatBuckets";
import { eventsToMessages, mergeMessages, reconcileChat } from "./chatSync";
import { artifactsFromTurnEvent, humanSize, mergeArtifacts } from "./artifacts";
import { sendFilesAhead, UploadError, type OutAttachment } from "./pickedFile";
import {
  applyPresenceUpdate,
  canonicalDeviceIdFor,
  checkpointBranch,
  hostBinding,
  hostEventEffect,
  hostLabelFor,
  hostPickerRows,
  hostPickerVisible,
  ownerOfflineOf,
  ownerOfflineText,
  providerScope,
  runHostSwitch,
  selfDeviceId,
  takeBackRefused,
} from "./hostPicker";
import { applySyncReactivity, workspaceCollisionNotice } from "./syncReactivity";
import { DEFAULT_MAIN_CLIENT, normalizeMainClientProfile, parseMainClientFace, type MainClientProfile } from "./mainClient";
import type { WorkspaceContextMenuProps } from "./components/WorkspaceSwitcherMenu";
import type { LiveRouteNote } from "./components/OverviewNotes";

import { filterVisibleProviders, localProviderEnvActive, mergeCodingAgentCatalog, resolveTurnProvider, subscribeProviderEnv } from "./services/providerCatalog";
import { refreshProviders as forceHostProviderRefresh } from "./services/streamExtrasApi";
import { Kicker, TurnError, applyTurnTelemetry, publishTurnEvent, runResumableTurn, turnEventPersona } from "./turnStream";
import type { createTeamSpeakerSplitter } from "./teamTurn";
import { MIN_RELAY } from "./relayCompat";
const AuthGate = lazy(() => import("./components/AuthGate").then((m) => ({ default: m.AuthGate })));
const WorkspacePanel = lazy(() => import("./components/workspace/WorkspacePanel").then((m) => ({ default: m.WorkspacePanel })));
import { X } from "lucide-react";
import { useBackDismiss } from "./hooks/useBackDismiss";
const AttentionCenter = lazy(() => import("./components/AttentionCenter").then((m) => ({ default: m.AttentionCenter })));
const AttentionCenterContent = lazy(() => import("./components/AttentionCenter").then((m) => ({ default: m.AttentionCenterContent })));
const SettingsPanel = lazy(() => import("./components/SettingsPanel").then((m) => ({ default: m.SettingsPanel })));
const PersonaEditorModal = lazy(() => import("./components/PersonaEditorModal").then((m) => ({ default: m.PersonaEditorModal })));
const InstanceSheet = lazy(() => import("./components/InstanceSheet").then((m) => ({ default: m.InstanceSheet })));
const AddWorkspaceModal = lazy(() => import("./components/AddWorkspaceModal").then((m) => ({ default: m.AddWorkspaceModal })));
const CommandPalette = lazy(() => import("./components/CommandPalette").then((m) => ({ default: m.CommandPalette })));
const loadOverviewChunk = () => import("./components/Overview").then((mod) => ({ default: mod.Overview }));
const loadOverviewNotesChunk = () => import("./components/OverviewNotes").then((mod) => ({ default: mod.OverviewNotes }));
const Overview = lazy(loadOverviewChunk);
const OverviewNotes = lazy(loadOverviewNotesChunk);
const ChatsPage = lazy(() =>
  import("./components/ChatsPage").then((mod) => ({ default: mod.ChatsPage })),
);
const TeamStartSheet = lazy(() => import("./components/TeamStartSheet").then((m) => ({ default: m.TeamStartSheet })));
const ShortcutsModal = lazy(() => import("./components/ShortcutsModal").then((m) => ({ default: m.ShortcutsModal })));
const OnboardingFrame = lazy(() => import("./components/OnboardingFrame").then((m) => ({ default: m.OnboardingFrame })));
const OnboardingEmpty = lazy(() => import("./components/OnboardingEmpty").then((m) => ({ default: m.OnboardingEmpty })));
const FirstPersonaCard = lazy(() => import("./components/FirstPersonaCard").then((m) => ({ default: m.FirstPersonaCard })));
// MAIN-3B: non-Herder primary surfaces, the voice overlay and the
// personalization modal are lazy — the entry bundle carries only the rail,
// the tab bar and the chat stream.
const LiveVoiceOverlay = lazy(() => import("./components/LiveVoiceOverlay"));
const ComputerUsePanel = lazy(() => import("./components/ComputerUsePanel"));
const PluginGalleryPanel = lazy(() => import("./components/PluginGalleryPanel"));
import type { WorkbenchDetail, WorkspacePanelSection } from "./components/workspace/types";
import { WorkspaceChip } from "./components/workspace/WorkspaceChip";
import { isChatTopbarVisible } from "./chatUi";
import { useKeyboardViewport } from "./hooks/useKeyboardViewport";
import { useInstances } from "./hooks/useInstances";
import { usePersistChats } from "./hooks/usePersistChats";
import { useTemporaryChat } from "./hooks/useTemporaryChat";
const TemporaryChat = lazy(() => import("./components/TemporaryChat").then((m) => ({ default: m.TemporaryChat })));
import { useRelayEvents } from "./hooks/useRelayEvents";
import { useSyncStatus } from "./hooks/useSyncStatus";
import { syncStatusKey } from "./hooks/useSWR";
import { applySavedWorkspaceRow, useSidebarTree } from "./hooks/useSidebarTree";
import { useChatSync } from "./hooks/useChatSync";
import { useApprovals } from "./hooks/useApprovals";
import { useNotifications, type NotificationToast } from "./hooks/useNotifications";
import { useRelayCompat } from "./hooks/useRelayCompat";
import type { PaletteItem } from "./components/CommandPalette";
import { isEditableTarget } from "./lib/editableTarget";
import { ToastStack, type ToastItem } from "./components/ToastStack";
import { UpdateBanner } from "./components/UpdateBanner";
import { OfflineBanner } from "./components/OfflineBanner";
import { ActivityProvider, type ActivityEnv } from "./activity/context";
import { activityKey, sharedMachine } from "./activity/registry";
import { linkFromStatus } from "./activity/link";
import { PersonaActivityAvatar } from "./components/PersonaActivityAvatar";
import {
  parseSetupGroups,
  parseStartRecord,
  providerConnected,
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
import { currentFace, DRAFT_PERSONA_ID, lookOf, rememberFace, rollLook, subscribeLooks } from "./activity/appearance";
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
  markPersonaNameSkipped,
  personaVisibleLabel,
  type PersonaNameTarget,
} from "./firstPersona";
import { copyText } from "./lib/clipboard";
import { forkSession } from "./services/workbenchApi";
import { fetchSWR, invalidateSWR, invalidateSWRDomain, peekSWR, swrKey, useSWR, wireSwrInvalidations, writeSWR } from "./services/swrCache";
import { providerRowsKey, sessionListKey } from "./services/sessionCache";
import {
  cleanExecutionOptions,
  legacyExecutionOptionsForPick,
  mergeExecutionOptions,
  readTurnMode,
} from "./services/turnMode";
import { isSessionUnread, markSessionRead, sessionReadKey } from "./readState";
import { newestSession } from "./sidebarTime";
import { allLater } from "./overview";
import { readLaunchView } from "./startView";
import { loadWorkspaceOrder, resolveWorkspaceOrder } from "./lib/workspaceOrder";
import {
  fetchOverview,
  listLater,
  moveChat,
  removeLater,
  setWorkspaceGoal,
  startLater,
  type OverviewWorkspace,
  type StartPick,
} from "./services/overviewApi";
import { readThemePreference, resolveMode, setThemePreference } from "./theme";
import {
  readOfflineMetadata,
  resolveConnectionState,
  useReconnectRefresh,
  writeOfflineMetadata,
  useAutoRestart,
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

type TurnAttachments = OutAttachment[];
/** Cache scope for reads that span every workspace; never a workspace id. */
/** Text held while a newly opened workspace draft becomes live. */
interface PendingWorkspaceSend {
  ws: string;
  persona: string;
  text: string;
  attachments?: TurnAttachments;
  pick?: ChatPick;
  /** An existing chat instead of a new draft. */
  session?: string;
}

export function App() {
  const [activeInstance, setActiveInstance] = useState<KlankerInstance | null>(null);
  const [onboardingHandoff, setOnboardingHandoff] = useState<null | "providers" | "persona">(null);
  // Text typed over an open workspace deck is sent once that workspace's
  // new draft exists.
  const [pendingWorkspaceSend, setPendingWorkspaceSend] = useState<PendingWorkspaceSend | null>(null);
  const [teamSheetWs, setTeamSheetWs] = useState("");
  /** Teams started here, until the chat list knows them. */
  const [startedTeams, setStartedTeams] = useState<Record<string, string>>({});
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
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab | undefined>(undefined);
  const [instanceSheetInst, setInstanceSheetInst] = useState<KlankerInstance | null>(null);
  const [selWs, setSelWs] = useState(() => readWsSel().ws);
  // Per-chat provider+model state, keyed by ws + session/persona + execution host.
  const [chatPicks, setChatPicks] = useState<Record<string, ChatPick>>({});
  const [chatProviders, setChatProviders] = useState<ProviderRow[]>([]);
  const [providersStale, setProvidersStale] = useState(false);
  const [chatFavorites, setChatFavorites] = useState<ModelPick[]>([]);
  const [selPersona, setSelPersona] = useState(() => readWsSel().persona || "default");
  const [wsNote, setWsNote] = useState<string | null>(null);
  const [mainClient, setMainClient] = useState<MainClientProfile>(DEFAULT_MAIN_CLIENT);
  const [mainClientEditorOpen, setMainClientEditorOpen] = useState(false);
  const [liveVoiceOpen, setLiveVoiceOpen] = useState(false);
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
  const [addWorkspace, setAddWorkspace] = useState<"create" | "join" | null>(null);
  const [sseHealthy, setSseHealthy] = useState(false);
  const [personaEditor, setPersonaEditor] = useState<{ ws: string; persona: string; specialistScope?: "workspace" | "personal" } | null>(null);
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
  const personaHandoffAdvanceRef = useRef(false);
  const [namingPersona, setNamingPersona] = useState<PersonaNameTarget | null>(null);
  const [voiceSupported, setVoiceSupported] = useState(false);
  const [sttConfigured, setSttConfigured] = useState<boolean | null>(null);
  const [sttReason, setSttReason] = useState<string | null>(null);
  const [sttProvider, setSttProvider] = useState<string | null>(null);
  const [sttStreaming, setSttStreaming] = useState<boolean | null>(null);
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  // Per-chat host switch (klanker#152): in-flight flag + result note.
  const [hostSwitching, setHostSwitching] = useState(false);
  const [hostNote, setHostNote] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [hubLinks, setHubLinks] = useState<HubLink[]>([]);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const [panelSection, setPanelSection] = useState<WorkspacePanelSection>("overview");
  /** Set while the panel shows another workspace than the open chat's. */
  const [panelWs, setPanelWs] = useState<string | null>(null);
  const toggleWorkspacePanelRef = useRef<() => void>(() => {});
  const openWorkspacePanel = useCallback((ws: string, section: WorkspacePanelSection = "overview") => {
    setAttentionPageOpen(false);
    setPanelWs(ws || null);
    setPanelSection(section);
    setWorkbenchOpen(true);
  }, []);
  const [workbenchDetail, setWorkbenchDetail] = useState<WorkbenchDetail | null>(null);
  const [workbenchWidth, setWorkbenchWidth] = useState(() => {
    const n = Number(localStorage.getItem("klanker.workbench.width") || 420);
    return Number.isFinite(n) ? Math.max(320, Math.min(640, n)) : 420;
  });
  // MAIN-3: the wide sidebar is gone as primary chrome — navigation lives in
  // the on-demand drawer, so collapse/width/narrow-viewport machinery retired.
  // `primaryView` is the slim rail's active surface; plugin tabs take
  // precedence over it in the center surface while one is active.
  const [primaryView, setPrimaryView] = useState<PrimaryView>("overview");
  const [overviewSurfaceOpen, setOverviewSurfaceOpen] = useState(() => readLaunchView() === "overview");
  const [overviewOpenWorkspace, setOverviewOpenWorkspace] = useState<string | null>(null);
  const [overviewData, setOverviewData] = useState<OverviewWorkspace[]>([]);
  const [overviewLoaded, setOverviewLoaded] = useState(false);
  const [attentionPageOpen, setAttentionPageOpen] = useState(false);
  useBackDismiss(attentionPageOpen, () => setAttentionPageOpen(false));
  const [workspaceOrder, setWorkspaceOrder] = useState<string[] | null>(() => loadWorkspaceOrder());
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [delegationChips, setDelegationChips] = useState<DelegationChip[]>([]);
  const [liveOverviewRoutes, setLiveOverviewRoutes] = useState<LiveRouteNote[]>([]);
  const delegatedRunsRef = useRef<Set<string>>(new Set());
  const showOverviewSurfaceRef = useRef(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [offlineMeta, setOfflineMeta] = useState(() => readOfflineMetadata());

  useEffect(() => {
    setDelegationChips([]);
    setLiveOverviewRoutes([]);
    delegatedRunsRef.current.clear();
  }, [activeInstance?.id]);

  const { kbBox, idleH } = useKeyboardViewport();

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
  /** Ends the local stream of a run the user stopped, by run id. */
  const stopTurnRef = useRef(new Map<string, () => void>());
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
    const id = randomUuid();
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
  const approvalsJobSessionsRef = useRef<string[]>([]);
  const approvals = useApprovals({
    activeInstance,
    status: herdStatus,
    workspaceId: selWs,
    sseHealthy,
    sessionRef: approvalsSessionRef,
    deviceRef: approvalsDeviceRef,
    sessionsRef: approvalsJobSessionsRef,
  });
  const needsYouQueue = useNeedsYouQueue(activeInstance);
  const relayCompat = useRelayCompat({ activeInstance, managedId: inst.managedId, herd: inst.herd });

  // Probe optional store / voice capabilities for active relay.
  // In browser/PWA mode with no saved remotes, `herd[local]` can stay null
  // while same-origin API calls already work — only block on known non-running
  // states (starting/warming/stopped/lost/unauthorized).
  useEffect(() => {
    const inst0 = activeInstance;
    const state = herdStatus?.state;
    const blocked = Boolean(state && state !== "running");
    if (!inst0 || blocked) {
      setVoiceSupported(false);
      setSttConfigured(null);
      setSttReason(null);
      setSttProvider(null);
      setSttStreaming(null);
      return;
    }
    let stop = false;
    void api.getCapabilities(inst0).then((c) => {
      if (stop) return;
      setVoiceSupported(c.voice);
      setSttConfigured(c.sttConfigured);
      setSttReason(c.sttReason);
      setSttProvider(c.sttProvider ?? null);
      setSttStreaming(c.sttStreaming ?? null);
    });
    return () => {
      stop = true;
    };
    // settingsOpen re-fetch: saving an API key in Settings refreshes STT readiness on close.
  }, [activeInstance?.id, herdStatus?.state, activeInstance, settingsOpen]);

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
  const syncStatus = useSyncStatus(activeInstance).data ?? null;

  const firstWorkspaceId = tree.workspaces[0]?.id || "";
  const effectiveSelWs = selWs && (tree.workspaces.length === 0 || tree.workspaces.some((w) => w.id === selWs)) ? selWs : firstWorkspaceId;
  const workspaceLabelOf = useCallback(
    (workspaceId: string) => tree.workspaces.find((w) => w.id === workspaceId)?.label || workspaceId,
    [tree.workspaces]
  );
  const shownWorkspaceLabel = workspaceLabelOf(selWs);

  // Singular user-plane Main-Klanker profile. Older relays without the
  // endpoint fall back to the generic identity, but specialists never gain
  // equal-rank shell chrome because of that fallback.
  useEffect(() => {
    if (!activeInstance) {
      setMainClient(DEFAULT_MAIN_CLIENT);
      return;
    }
    let cancelled = false;
    void api.getMainClient(activeInstance)
      .then((row) => { if (!cancelled) setMainClient(normalizeMainClientProfile(row)); })
      .catch(() => { if (!cancelled) setMainClient(DEFAULT_MAIN_CLIENT); });
    return () => { cancelled = true; };
  }, [activeInstance]);

  // --- plugin host: builtins + ws-installed plugins, contributions →
  // gallery inventory, pinned navigation entries, and floating overlays ---
  const plugins = usePlugins(activeInstance, effectiveSelWs);
  const shellDebugMode = klankerDebugMode();
  const [ribbonOrder, setRibbonOrder] = useState<string[]>([]);
  const [pinnedPluginKeys, setPinnedPluginKeys] = useState<string[]>([]);
  const [activePluginTab, setActivePluginTab] = useState<string | null>(null);
  const [openOverlays, setOpenOverlays] = useState<string[]>([]);
  const [overlayPos, setOverlayPos] = useState<Record<string, { x: number; y: number }>>({});
  const orderedPluginRibbonEntries = useMemo(
    () => orderedRibbonEntries(plugins.ribbon, ribbonOrder),
    [plugins.ribbon, ribbonOrder]
  );
  const orderedPluginNavEntries = useMemo(
    () => orderedRibbonEntries(plugins.nav, ribbonOrder),
    [plugins.nav, ribbonOrder]
  );
  const pinnedPluginKeySet = useMemo(() => new Set(pinnedPluginKeys), [pinnedPluginKeys]);
  const pinnedPluginEntries = useMemo(
    () => orderedPluginNavEntries.filter((entry) => pinnedPluginKeySet.has(entry.key)),
    [orderedPluginNavEntries, pinnedPluginKeySet]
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
    setPinnedPluginKeys(loadPinnedPlugins(activeInstance.id, effectiveSelWs));
    setOverlayPos(loadOverlayPos(activeInstance.id, effectiveSelWs));
    setActivePluginTab(null);
    setOpenOverlays([]);
    // The plugin that was open belongs to the workspace before.
    setPrimaryView((view) => (view.startsWith("plugin:") ? "overview" : view));
  }, [activeInstance?.id, effectiveSelWs]);

  const togglePluginPin = useCallback((entry: RibbonEntry, pinned: boolean) => {
    if (!activeInstance || !effectiveSelWs) return;
    const next = pinned
      ? pinnedPluginKeys.filter((key) => key !== entry.key)
      : [...pinnedPluginKeys.filter((key) => key !== entry.key), entry.key];
    setPinnedPluginKeys(next);
    savePinnedPlugins(activeInstance.id, effectiveSelWs, next);
  }, [activeInstance, effectiveSelWs, pinnedPluginKeys]);

  const reorderPluginEntry = useCallback((key: string, direction: -1 | 1) => {
    if (!activeInstance || !effectiveSelWs) return;
    const keys = orderedPluginRibbonEntries.map((entry) => entry.key);
    const from = keys.indexOf(key);
    const to = from + direction;
    if (from < 0 || to < 0 || to >= keys.length) return;
    const next = [...keys];
    [next[from], next[to]] = [next[to], next[from]];
    setRibbonOrder(next);
    saveRibbonOrder(activeInstance.id, effectiveSelWs, next);
  }, [activeInstance, effectiveSelWs, orderedPluginRibbonEntries]);

  const pluginTabMeta = activePluginTab
    ? plugins.tabs.find((t) => t.key === activePluginTab) ?? null
    : null;
  const activePlugin = pluginTabMeta
    ? plugins.plugins.find((p) => p.manifest.id === pluginTabMeta.pluginId) ?? null
    : null;

  // builtin.workshop is a plugin tab like any other — open activates it and
  // "back to chat" deactivates the center plugin surface.
  const workshopOpen = activePluginTab === WORKSHOP_TAB_KEY;
  const openWorkshopTab = () => {
    setActivePluginTab(WORKSHOP_TAB_KEY);
  };
  const toggleWorkshop = () => (workshopOpen ? setActivePluginTab(null) : openWorkshopTab());

  const missionJobsSwr = useSWR(
    activeInstance && effectiveSelWs ? swrKey(activeInstance.id, effectiveSelWs, "mission-jobs") : "",
    () => (activeInstance ? listMissionJobs(activeInstance, effectiveSelWs) : Promise.resolve([])),
    { ttlMs: 15_000, persist: "session" }
  );
  // The orchestrator's own lasting chat, the layer above all topics.
  const home = useSWR(
    swrKey(activeInstance?.id || "", "", "orchestrator-home"),
    () => apiRequest<{ workspace: string; session_id: string }>(activeInstance!, "/v1/missions/home"),
    { ttlMs: 60_000, refreshIntervalMs: 60_000, persist: "local", enabled: !!activeInstance },
  ).data;

  const upsertLiveOverviewRoute = useCallback((note: Omit<LiveRouteNote, "key"> & { key?: string }) => {
    if (!note.session) return;
    setLiveOverviewRoutes((prev) => {
      const current = prev.find((row) => row.session === note.session);
      const row: LiveRouteNote = {
        ...note,
        key: note.key || current?.key || `live-${note.session}`,
        ended: note.ended ?? current?.ended,
      };
      return [row, ...prev.filter((item) => item.session !== note.session)].slice(0, 6);
    });
  }, []);

  const releaseDelegatedBusy = useCallback((targetSession: string) => {
    const homeSession = home?.session_id || "";
    const hit = Object.entries(turnBusyRef.current).find(([, busy]) =>
      busy.session === targetSession || (showOverviewSurfaceRef.current && homeSession !== "" && busy.session === homeSession)
    );
    if (!hit) return;
    const [key, busy] = hit;
    if (busy.run) delegatedRunsRef.current.add(busy.run);
    const next = { ...turnBusyRef.current };
    delete next[key];
    turnBusyRef.current = next;
    setTurnBusy(next);
  }, [home?.session_id]);

  const defaultPersonaOf = (ws: string) => tree.workspaces.find((w) => w.id === ws)?.default_persona || "default";

  const orderedOverviewWorkspaces = useMemo(
    () => resolveWorkspaceOrder(tree.workspaces, workspaceOrder),
    [tree.workspaces, workspaceOrder]
  );
  useEffect(() => {
    const refreshOrder = () => setWorkspaceOrder(loadWorkspaceOrder());
    window.addEventListener("klanker:workspace-order-changed", refreshOrder);
    return () => window.removeEventListener("klanker:workspace-order-changed", refreshOrder);
  }, []);

  const overviewSwrKey = activeInstance ? swrKey(activeInstance.id, "", "overview") : "";

  const refreshOverview = useCallback(async () => {
    if (!activeInstance) return;
    try {
      const response = await fetchOverview(activeInstance);
      let rows = response.workspaces;
      const needsLaterRows = rows.some((ws) => ws.cards.some((card) => card.kind === "later" && card.count > card.items.length));
      if (needsLaterRows) {
        try {
          const items = await listLater(activeInstance);
          rows = allLater(rows, items);
        } catch {
          /* old relays without /v1/later keep their card payload */
        }
      }
      setOverviewData(rows);
      setOverviewLoaded(true);
      if (overviewSwrKey) writeSWR(overviewSwrKey, rows, { persist: "local" });
    } catch {
      /* polling keeps the last good overview */
      setOverviewLoaded(true);
    }
  }, [activeInstance, overviewSwrKey]);

  useEffect(() => {
    if (readLaunchView() === "overview") {
      void loadOverviewChunk();
      void loadOverviewNotesChunk();
    }
  }, []);

  useEffect(() => {
    const cached = overviewSwrKey ? peekSWR<OverviewWorkspace[]>(overviewSwrKey) : undefined;
    if (Array.isArray(cached)) {
      setOverviewData(cached);
      setOverviewLoaded(true);
    } else {
      setOverviewData([]);
      setOverviewLoaded(false);
    }
    void refreshOverview();
  }, [overviewSwrKey, refreshOverview]);

  const resolveSessionPersona = (ws: string, session: string, hint?: string): string => {
    const cleanHint = (hint || "").trim();
    if (cleanHint) return cleanHint;
    if (ws && session) {
      const personas = tree.treePersonas[ws] || [];
      for (const p of personas) {
        const rows = tree.sessionRowsOf(ws, p.id) || [];
        if (rows.some((r) => r.session === session || r.chatId === session)) {
          return p.id;
        }
      }
    }
    return defaultPersonaOf(ws);
  };

  const openOverview = () => {
    setAttentionPageOpen(false);
    setActivePluginTab(null);
    setPrimaryView("overview");
    setOverviewOpenWorkspace(null);
    setOverviewSurfaceOpen(true);
    if (home) {
      selectChat(home.workspace, defaultPersonaOf(home.workspace), home.session_id, true);
      return;
    }
    const ws = selWsRef.current || effectiveSelWs;
    if (ws) newChat(ws, defaultPersonaOf(ws));
  };

  const openWorkspaceInOverview = (ws: string) => {
    openOverview();
    setOverviewOpenWorkspace(ws || null);
  };

  const openOverviewChat = (ws: string, session: string, persona?: string) => {
    if (!ws || !session) return;
    setAttentionPageOpen(false);
    setActivePluginTab(null);
    setPrimaryView("overview");
    setOverviewOpenWorkspace(null);
    setOverviewSurfaceOpen(false);
    tree.expandWs(ws);
    selectChat(ws, resolveSessionPersona(ws, session, persona), session, true);
  };

  const openTeamSheet = (ws: string) => {
    tree.expandWs(ws);
    setTeamSheetWs(ws);
  };

  const startTeamFromSheet = async (order: TeamOrder) => {
    const ws = teamSheetWs;
    if (!activeInstance || !ws) return;
    const { askForTeam, launchTeam } = await import("./teamLaunch");
    if (!order.teamId && !order.members.length) {
      // Nobody picked: the start page chat puts the team together.
      if (!home) throw new Error(tr("Klanker cannot do this here. Pick the agents yourself."));
      const text = askForTeam(order, tree.workspaces.find((row) => row.id === ws)?.label || ws);
      openOverview();
      setPendingWorkspaceSend({
        ws: home.workspace,
        persona: defaultPersonaOf(home.workspace),
        session: home.session_id,
        text,
      });
      setTeamSheetWs("");
      return;
    }
    const started = await launchTeam(activeInstance, ws, order, tree.treePersonas[ws] || [], startPickRef.current);
    if (started.saved) tree.refreshPersonas(ws, { force: true });
    setStartedTeams((cur) => ({ ...cur, [started.session]: started.team }));
    setTeamSheetWs("");
    // The task stands there at once; the first answer takes some seconds.
    const key = `${ws} ${started.lead}`;
    setChats((prev) => {
      const bucket = normBucket(prev[key] ?? loadBucket(key) ?? EMPTY_BUCKET);
      const first: ChatMessage = { id: randomUuid(), role: "user", content: order.text, timestamp: new Date().toISOString() };
      return { ...prev, [key]: { ...bucket, items: [...bucket.items, { id: randomUuid(), session: started.session, messages: [first] }] } };
    });
    openOverviewChat(ws, started.session, started.lead);
    tree.refreshSessions(ws, started.lead);
  };

  const newChatFromOverview = (ws: string) => {
    if (!ws) return;
    setActivePluginTab(null);
    setPrimaryView("overview");
    setOverviewOpenWorkspace(null);
    setOverviewSurfaceOpen(false);
    newChat(ws, defaultPersonaOf(ws));
  };

  const openAgentFromOverview = (ws: string, persona: string) => {
    if (!ws || !persona) return;
    setActivePluginTab(null);
    setPrimaryView("overview");
    setOverviewOpenWorkspace(null);
    setOverviewSurfaceOpen(false);
    tree.expandWs(ws);
    selectPersona(ws, persona);
  };


  const handleOverviewNeedsYouAction = async (...args: Parameters<typeof needsYouQueue.act>) => {
    await needsYouQueue.act(...args);
    void refreshOverview();
  };
  const startPickRef = useRef<StartPick>({});
  const handleOverviewLaterStart = async (_ws: string, id: string) => {
    if (!activeInstance) return;
    try {
      const started = await startLater(activeInstance, id, startPickRef.current);
      void refreshOverview();
      if (started.workspace && started.session) openOverviewChat(started.workspace, started.session);
    } catch (e) {
      pushToast(e instanceof Error ? e.message : String(e), "error");
    }
  };
  const handleOverviewLaterRemove = async (_ws: string, id: string) => {
    if (!activeInstance) return;
    try {
      await removeLater(activeInstance, id);
      void refreshOverview();
    } catch (e) {
      pushToast(e instanceof Error ? e.message : String(e), "error");
    }
  };
  const handleOverviewSetGoal = async (ws: string, text: string) => {
    if (!activeInstance) return;
    try {
      await setWorkspaceGoal(activeInstance, ws, text);
      void refreshOverview();
    } catch (e) {
      pushToast(e instanceof Error ? e.message : String(e), "error");
    }
  };
  const handleOverviewMoveChat = async (ws: string, session: string, to: string) => {
    if (!activeInstance) return;
    try {
      await moveChat(activeInstance, ws, session, to);
      void refreshOverview();
    } catch (e) {
      pushToast(e instanceof Error ? e.message : String(e), "error");
    }
  };

  const openDelegationTarget = (row: DelegationChip) => {
    const ws = (row.workspace || effectiveSelWs || "").trim();
    const jobId = (row.jobId || row.runId || row.taskId || "").trim();
    if (!ws || !jobId) return;
    openOverviewChat(ws, `a2a-${jobId}`, row.specialist || undefined);
  };
  const cancelDelegationTarget = useCallback(
    (row: DelegationChip) => {
      if (!activeInstance) return;
      const ws = row.workspace || effectiveSelWs;
      const jobId = row.jobId || row.runId || row.taskId;
      if (!ws || !jobId) return;
      void cancelMissionJob(activeInstance, ws, jobId)
        .then(() => {
          invalidateSWR(swrKey(activeInstance.id, ws, "mission-jobs"));
          pushToast(`cancelled job ${jobId}`, "info");
        })
        .catch((e) => pushToast(e instanceof Error ? e.message : String(e), "error"));
    },
    [activeInstance, effectiveSelWs, pushToast]
  );
  const approveDelegationTarget = useCallback(
    (row: DelegationChip) => {
      if (!activeInstance || !row.needsYouId) {
        openDelegationTarget(row);
        return;
      }
      void actOnNeedsYou(activeInstance, row.needsYouId, "approve")
        .then(() => pushToast("blocked work approved", "info"))
        .catch((e) => pushToast(e instanceof Error ? e.message : String(e), "error"));
    },
    [activeInstance, openDelegationTarget, pushToast]
  );
  const replyDelegationTarget = useCallback(
    (row: DelegationChip) => {
      if (!activeInstance || !row.needsYouId) {
        openDelegationTarget(row);
        return;
      }
      void (async () => {
        const note = await dialogs.prompt("Reply to the blocked job", { placeholder: "guidance, answer, or approval note" });
        if (!note?.trim()) return;
        try {
          await actOnNeedsYou(activeInstance, row.needsYouId || "", "reply", { note: note.trim() });
          pushToast("reply sent", "info");
        } catch (e) {
          pushToast(e instanceof Error ? e.message : String(e), "error");
        }
      })();
    },
    [activeInstance, openDelegationTarget, pushToast]
  );
  const hasTab = (key: string) => plugins.tabs.some((tab) => tab.key === key);
  const openMeetTab = () => {
    if (hasTab(MEET_TAB_KEY)) setActivePluginTab(MEET_TAB_KEY);
    else setPrimaryView("plugins"); // removed: there it can be added again
  };

  const togglePluginOverlay = useCallback((entry: RibbonEntry) => {
    const id = entry.action.slice("overlay:".length);
    const key = `${entry.pluginId}:${id}`;
    const opened = !openOverlays.includes(key);
    setOpenOverlays((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
    if (!overlayPos[key]) {
      const next = { ...overlayPos, [key]: { x: 120 + openOverlays.length * 32, y: 120 + openOverlays.length * 32 } };
      setOverlayPos(next);
      if (activeInstance) saveOverlayPos(activeInstance.id, effectiveSelWs, next);
    }
    return opened;
  }, [activeInstance, effectiveSelWs, openOverlays, overlayPos]);

  // Primary rail selection. Plugin contributions route through their tab or
  // overlay; shell-native surfaces swap the center panel directly. Selecting
  // any rail entry leaves the plugin-tab surface so the panel is visible.
  const selectPrimaryView = useCallback((view: PrimaryView) => {
    setAttentionPageOpen(false);
    if (view.startsWith("plugin:")) {
      const contributionKey = view.slice("plugin:".length);
      const entry = plugins.nav.find((candidate) => candidate.key === contributionKey);
      if (!entry) {
        setActivePluginTab(null);
        setPrimaryView("plugins");
        return;
      }
      if (entry.action.startsWith("tab:")) {
        const tabId = entry.action.slice("tab:".length);
        setActivePluginTab(`${entry.pluginId}:${tabId}`);
        setPrimaryView(entry.viewId);
        return;
      }
      if (entry.action.startsWith("overlay:")) {
        const opened = togglePluginOverlay(entry);
        setPrimaryView(opened ? entry.viewId : "overview");
        return;
      }
      return;
    }
    setActivePluginTab(null);
    if (view === "overview") {
      openOverview();
      return;
    }
    setPrimaryView(view);
  }, [plugins.nav, openOverview, togglePluginOverlay]);

  const activePinnedTabView = useMemo(() => {
    if (!pluginTabMeta) return null;
    const entry = pinnedPluginEntries.find((candidate) =>
      candidate.pluginId === pluginTabMeta.pluginId && candidate.action === `tab:${pluginTabMeta.tabId}`
    );
    return entry?.viewId ?? null;
  }, [pinnedPluginEntries, pluginTabMeta]);

  // Rail highlight: an active plugin tab means the operator is inside a
  // plugin surface — pinned contributions get their exact nav key, and every
  // other tab counts as the Plugins manager surface. Overlay routes live in
  // `primaryView` because overlays intentionally float above the stream.
  const railActiveView: PrimaryView = activePluginTab
    ? activePinnedTabView ?? "plugins"
    : primaryView === "overview" && !overviewSurfaceOpen
      ? "chats"
      : primaryView;

  const onRibbonAction = (e: RibbonEntry) => {
    const [kind, id] = e.action.split(":");
    if (kind === "tab") {
      setActivePluginTab(`${e.pluginId}:${id}`);
    } else if (kind === "overlay") {
      togglePluginOverlay(e);
    }
  };

  useEffect(() => {
    if (!selWs) return;
    const rows = tree.treePersonas[selWs];
    const next = settleAgent(rows, selPersona, defaultPersonaOf(selWs));
    if (next === selPersona) return;
    setSelPersona(next);
    tree.expandPersona(selWs, next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selWs, selPersona, tree.treePersonas, tree.workspaces]);

  // The map shows every workspace's plate — persona faces must hydrate for
  // all of them, not just the selected/expanded ones (else plates fall back
  // to generated blobs until the sidebar happens to load that workspace).
  useEffect(() => {
    if (activePluginTab === MAP_TAB_KEY) tree.refreshPersonas();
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

  const finishPersonaHandoff = useCallback(() => {
    if (onboardingHandoff !== "persona" && startRecord?.step !== "persona") return;
    if (personaHandoffAdvanceRef.current) return;
    personaHandoffAdvanceRef.current = true;
    setOnboardingHandoff(null);
    void changeStart("advance").finally(() => {
      personaHandoffAdvanceRef.current = false;
    });
  }, [changeStart, onboardingHandoff, startRecord?.step]);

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
  const { setTemporary } = useTemporaryChat({
    inst: activeInstance,
    ws: selWs,
    persona: selPersona || "default",
    selKey,
    openChat,
    setChats,
    onProblem: (text) => pushToast(text, "error"),
  });
  const openSessionKey = openChat?.session ? sessionReadKey(selWs, openChat.session) : "";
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
      const id = randomUuid();
      return {
        ...prev,
        [selKey]: { openId: id, items: [...b.items, { id, session: "", messages: [], draft: true }] },
      };
    });
  }, [selKey, openChat]);

  const messages = openChat?.messages ?? [];
  // The Klanker chat is the overview itself, never one more row in a list.
  // A workspace lists every chat in it, whichever agent it belongs to.
  const railRowsOf = (ws: string): SessionRow[] | undefined => {
    const ids = new Set([defaultPersonaOf(ws), ...(ws === effectiveSelWs && selPersona ? [selPersona] : []), ...(tree.personasOf(ws) ?? []).map((row) => row.id)]);
    let known = false;
    const rows = new Map<string, SessionRow>();
    for (const persona of ids) {
      const own = tree.sessionRowsOf(ws, persona);
      known ||= own !== undefined;
      for (const row of own ?? []) {
        const key = row.session || row.chatId;
        if (row.session !== home?.session_id && !rows.has(key)) rows.set(key, { ...row, persona });
      }
    }
    return known ? [...rows.values()] : undefined;
  };
  const waitingItem = needsYouQueue.openItems.find((item) => item.type === "question" && item.workspace === selWs && item.session === openChat?.session);
  const openQuestion = useMemo(
    () => (waitingItem ? { text: waitingItem.text || "", options: (waitingItem.options || []).filter((option) => option.trim()) } : undefined),
    [waitingItem]
  );
  const railSessions = effectiveSelWs ? railRowsOf(effectiveSelWs) ?? [] : [];

  const sessionsByWorkspace = useMemo(() => {
    const out: Record<string, SessionRow[]> = {};
    for (const ws of tree.workspaces) {
      const rows = railRowsOf(ws.id);
      if (rows) out[ws.id] = rows;
    }
    return out;
  }, [tree.workspaces, tree.sessionRowsOf, tree.personasOf, effectiveSelWs, selPersona, tree.serverSessions, tree.sessionTitles, chats, home?.session_id]);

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
  const openTeamId = openChat?.session
    ? Object.entries(tree.serverSessions).flatMap(([key, rows]) => key.startsWith(`${selWs} `) ? rows : [])
      .find((row) => row.id === openChat.session && row.team)?.team || startedTeams[openChat.session] || ""
    : "";
  const teamChat = useMemo(() => {
    if (!openTeamId) return undefined;
    const personas = tree.treePersonas[selWs] || [];
    const team = teamOf(openTeamId, personas);
    if (!team) return undefined;
    const members = team.members;
    return {
      id: openTeamId,
      members,
      lead: team.lead,
      limit: team.limit,
      speakers: members.map((id) => {
        const speaker = personas.find((persona) => persona.id === id);
        return { id, name: personaVisibleLabel(speaker, id), appearance: speaker?.appearance || lookOf(id), avatar: speaker?.avatar };
      }),
    };
  }, [openTeamId, selWs, tree.treePersonas]);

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
  approvalsJobSessionsRef.current = jobSessionsOrderedByChat(missionJobsSwr.data || [], openChat?.session || "");
  useEffect(() => {
    wireSwrInvalidations();
  }, []);
  // The remembered provider/model pick keys on ws + chat + effective host
  // — provider manifests differ per host, so a pick must never bleed into
  // a differently-hosted chat (klanker#152 R12).
  const pickKey = `${selWs || "default"}::${openChat?.session || selPersona || "default"}::${chatHostBinding.host || "local"}`;
  const modelPickRemoteDeviceId = chatProviderScope.kind === "remote" ? chatProviderScope.deviceId : undefined;

  const helperModel = useHelperPick(activeInstance, modelPickUser, modelPickRemoteDeviceId, useCallback(
    (message: string) => pushToast(tr("The model for helpers was not saved: {error}", { error: message }), "error"),
    [pushToast],
  ));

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
      if (!hasTab(MEET_TAB_KEY)) return; // the person removed it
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
  useAutoRestart({
    broken: retryRestartsServe && (connectionState === "relay_unreachable"
      || (activeInstance?.kind === "local" && herdStatus?.detail === "unauthorized")),
    busy: serveRetrying || Object.keys(turnBusy).length > 0,
    restart: async () => {
      // The badge can be older than the host: ask once more before restarting.
      const now = activeInstance ? await api.getGatewayStatus(activeInstance).catch(() => null) : null;
      if (activeInstance && now && now.state === "running" && now.detail !== "unauthorized") {
        inst.setHerd((prev) => ({ ...prev, [activeInstance.id]: now }));
        return;
      }
      await retryConnection();
    },
  });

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
  const openNotificationTarget = (item: NotificationItem) => {
    setAttentionPageOpen(false);
    if (item.type === "meeting.detected") {
      openMeetTab();
      return;
    }
    let ws = item.workspace || selWsRef.current;
    let persona = item.persona || "";
    let session = item.session || "";
    let externalUrl = "";
    if (item.url) {
      try {
        const parsed = new URL(item.url, window.location.origin);
        const sameOrigin = item.url.startsWith("/") || parsed.origin === window.location.origin;
        if (sameOrigin) {
          ws = parsed.searchParams.get("workspace") || parsed.searchParams.get("ws") || ws;
          persona = parsed.searchParams.get("persona") || persona;
          session = parsed.searchParams.get("session") || session;
          const pathMatch = /\/workspaces\/([^/?#]+)\/sessions\/([^/?#]+)/.exec(parsed.pathname);
          if (pathMatch) {
            ws = decodeURIComponent(pathMatch[1]);
            session = decodeURIComponent(pathMatch[2]);
          }
        } else if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          externalUrl = parsed.href;
        }
      } catch {}
    }
    if (session && ws) {
      setActivePluginTab(null);
      setPrimaryView("overview");
      setOverviewOpenWorkspace(null);
      setOverviewSurfaceOpen(false);
      tree.expandWs(ws);
      selectChat(ws, resolveSessionPersona(ws, session, persona), session, true);
      return;
    }
    if (externalUrl) {
      window.open(externalUrl, "_blank", "noopener,noreferrer");
      return;
    }
    if (!ws) return;
    const resolvedPersona = persona || defaultPersonaOf(ws);
    setActivePluginTab(null);
    setPrimaryView("overview");
    setOverviewOpenWorkspace(null);
    setOverviewSurfaceOpen(false);
    if (resolvedPersona) {
      selectPersona(ws, resolvedPersona);
    } else {
      tree.expandWs(ws);
      setSelWs(ws);
    }
  };

  // Launch deep links: consume ?workspace|?ws, ?persona, ?session and
  // ?view=inbox once the workspace list is loaded. Notification taps
  // (sw.js openWindow(data.url)) and manifest shortcuts land here on cold
  // window opens — without this the params were silently dropped and the
  // app opened at the last stored selection instead.
  const deepLinkConsumed = useRef(false);
  const pendingLaunchDraft = useRef<{ ws: string; draft: string } | null>(null);
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== "klanker:new-build") return;
      pushToast(tr("webUpdateReady"), "info", { label: tr("webUpdateReload"), run: () => window.location.reload() });
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [pushToast]);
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
          openOverviewChat(link.ws, link.session, link.persona);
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
          if (inboxWs) openWorkspacePanel(inboxWs, "inbox");
        } else if (link.view === "workshop") {
          setActivePluginTab(MAP_TAB_KEY);
        } else if (link.view === "workbench") {
          openWorkshopTab();
        } else if (link.view === "overview") {
          openOverview();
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

  // Map data — hub links are the remote docks. Fetched on entry
  // and polled while the map is open (links are rare and cheap).
  useEffect(() => {
    if (activePluginTab !== MAP_TAB_KEY) return;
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
      if (ev.kind === "needsyou.changed" || ev.kind === "approval.changed" || ev.kind === "session.changed") {
        void needsYouQueue.refresh();
        if (ev.kind === "session.changed") void refreshOverview();
      }
      if (ev.kind === "chat.routed") {
        const p = (ev.payload || {}) as Record<string, unknown>;
        const workspace = String(p.workspace || ev.workspace || "");
        const label = String(p.workspace_label || workspace);
        const session = String(p.session || "");
        const homeSession = String(p.home_session || "");
        const action = p.action === "attach" ? "attach" : "create";
        upsertLiveOverviewRoute({ key: `live-${session}`, workspace, label, session, action });
        releaseDelegatedBusy(homeSession || home?.session_id || "");
      } else if (ev.kind === "inbox.changed") {
        const ws = ev.workspace || selWs;
        tree.refreshInbox(ws || undefined);
        if (activeInstance && ws) invalidateSWR(swrKey(activeInstance.id, ws, "ws-inbox-tab"));
      } else if (ev.kind === "a2a.changed") {
        const ws = ev.workspace || selWs;
        if (activeInstance && ws) invalidateSWR(swrKey(activeInstance.id, ws, "a2a-threads"));
      } else if (ev.kind === "mission.updated") {
        const ws = ev.workspace || selWs;
        if (activeInstance && ws) invalidateSWR(swrKey(activeInstance.id, ws, "mission-jobs"));
      } else if (ev.kind === "workspace.changed" || ev.kind === "session.changed" || ev.kind === "store.changed" || ev.kind === "sync.state") {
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
      } else if (ev.kind.startsWith("delegation.") || ev.kind.startsWith("job.")) {
        if (ev.kind === "delegation.started") {
          const p = (ev.payload || {}) as Record<string, unknown>;
          const parentSession = String(p.parent_session || p.home_session || p.session || "");
          const taskId = String(p.task_id || p.job_id || "");
          const workspace = String(ev.workspace || p.workspace || selWs);
          const label = String(p.specialist || p.title || workspace);
          releaseDelegatedBusy(parentSession);
          if (taskId) {
            upsertLiveOverviewRoute({ key: `live-a2a-${taskId}`, workspace, label, session: `a2a-${taskId}`, action: "create" });
          }
        }
        setDelegationChips((rows) => ev.kind.startsWith("job.") ? upsertJobChip(rows, ev) : upsertDelegationChip(rows, ev));
        const ws = ev.workspace || selWs;
        if (activeInstance && ws) invalidateSWR(swrKey(activeInstance.id, ws, "mission-jobs"));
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
          const refreshAfterPresence = new Set<string>();
          for (const ws of Object.keys(tree.wsHosts)) {
            const payload = tree.wsHostsOf(ws);
            if (payload && applyPresenceUpdate(payload, presence.deviceId, presence.online).refresh) {
              refreshAfterPresence.add(ws);
            }
          }
          tree.setWsHosts((prev) => {
            let touched = false;
            const next = { ...prev };
            for (const k of Object.keys(next)) {
              const payload = next[k];
              if (!payload) continue;
              const update = applyPresenceUpdate(payload, presence.deviceId, presence.online);
              if (!update.applied) continue;
              next[k] = update.payload;
              touched = true;
            }
            return touched ? next : prev;
          });
          for (const ws of refreshAfterPresence) {
            if (activeInstance) invalidateSWR(swrKey(activeInstance.id, ws, "hosts"));
            tree.refreshHosts(ws);
          }
          // Presence flip on the chat's provider host → re-resolve rows
          // (offline host falls back to its cached manifest). Alias events
          // resolve through the scoped machine map before comparison.
          const scope = chatProviderScopeRef.current;
          const scopeHosts = selWs ? tree.wsHostsOf(selWs) : undefined;
          const eventCanonical = canonicalDeviceIdFor(scopeHosts, presence.deviceId);
          if (scope.kind === "remote" && scope.deviceId === eventCanonical) {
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

  const selectChat = (ws: string, persona: string, chatId: string, _focus = false) => {
    flushDeltas();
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
        { id: randomUuid(), session: chatId, messages: [], host: row?.host || undefined },
      ];
      return { ...prev, [key]: { openId: items[items.length - 1].id, items } };
    });
  };

  const newChat = (ws: string, persona: string) => {
    flushDeltas();
    const key = `${ws} ${persona}`;
    setSelWs(ws);
    setSelPersona(persona);
    setChats((prev) => {
      const current = normBucket(prev[key] ?? loadBucket(key) ?? EMPTY_BUCKET);
      const draft = current.items.find((i) => i.draft);
      if (draft) {
        if (current.openId === draft.id && !draft.temporary) return prev;
        const items = current.items.map((i) => (i.id === draft.id ? { ...i, temporary: undefined } : i));
        return { ...prev, [key]: { openId: draft.id, items } };
      }
      const id = randomUuid();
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
      .catch(() => {
        if (selWsRef.current === ws && selPersonaRef.current === persona) newChat(ws, persona);
        onSelected?.();
      });
  };

  const openRoutedSession = (sessionId: string, _missionId = "", _missionTitle = "", workspace = "", specialist = "") => {
    const ws = workspace || selWsRef.current || effectiveSelWs;
    if (!ws || !sessionId) return;
    const persona = specialist || defaultPersonaOf(ws);
    if (ws !== selWsRef.current) tree.expandWs(ws);
    setActivePluginTab(null);
    setPrimaryView("overview");
    setOverviewOpenWorkspace(null);
    setOverviewSurfaceOpen(false);
    selectChat(ws, persona, sessionId, true);
  };

  // Pairing from this computer: listen on the network from now on, so the
  // other device still reaches it after the code was used.
  const enableLan = async () => {
    await updateSettings((current) => ({ ...current, hub_mode: true }));
    await api.serveRestart(true);
  };

  const bootStartView = useRef(readLaunchView());
  const bootHomeOpened = useRef(false);
  useEffect(() => {
    if (!home || bootHomeOpened.current || bootStartView.current !== "overview") return;
    bootHomeOpened.current = true;
    openOverview();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the home chat becomes known
  }, [home?.session_id]);

  const handleRailSelectSession = (row: SessionRow) => {
    const ws = selWsRef.current || effectiveSelWs;
    if (!ws) return;
    setActivePluginTab(null);
    setPrimaryView("overview");
    setOverviewOpenWorkspace(null);
    setOverviewSurfaceOpen(false);
    selectChat(ws, row.persona || defaultPersonaOf(ws), row.chatId || row.session, true);
  };

  const handleRailSelectWorkspaceSession = (wsId: string, row: SessionRow) => {
    if (!wsId) return;
    setActivePluginTab(null);
    setPrimaryView("overview");
    setOverviewOpenWorkspace(null);
    setOverviewSurfaceOpen(false);
    if (wsId !== selWsRef.current) switchWorkspaceContext(wsId);
    selectChat(wsId, row.persona || defaultPersonaOf(wsId), row.chatId || row.session, true);
  };

  const handleRailNewChatInWorkspace = (wsId: string) => {
    if (!wsId) return;
    setActivePluginTab(null);
    setPrimaryView("overview");
    setOverviewOpenWorkspace(null);
    setOverviewSurfaceOpen(false);
    if (wsId !== selWsRef.current) switchWorkspaceContext(wsId);
    newChat(wsId, defaultPersonaOf(wsId));
  };

  const handleRailRenameSession = (row: SessionRow, title: string, wsId?: string) => {
    const ws = wsId || selWsRef.current || effectiveSelWs;
    const persona = row.persona || selPersonaRef.current || "default";
    const session = row.session || row.chatId;
    const nextTitle = clipTitle(title);
    if (!activeInstance || !ws || !session || !nextTitle) return;
    tree.setSessionTitles((prev) => ({ ...prev, [`${ws} ${persona} ${session}`]: nextTitle }));
    void api.renameSession(activeInstance, ws, persona, session, nextTitle)
      .then((out) => {
        if (out.server) tree.refreshSessions(ws, persona);
      })
      .catch((e) => pushToast(e instanceof Error ? e.message : String(e), "error"));
  };

  const removeRailSession = (row: SessionRow, hard: boolean, wsId?: string) => {
    const ws = wsId || selWsRef.current || effectiveSelWs;
    const persona = row.persona || selPersonaRef.current || "default";
    const session = row.session || row.chatId;
    if (!activeInstance || !ws || !session) return;
    void (async () => {
      const name = row.label || session;
      const ok = await (hard
        ? dialogs.confirm(tr('Permanently delete chat "{name}"? This cannot be undone.', { name }), { danger: true })
        : dialogs.confirm(tr('Archive chat "{name}"? You can restore it in Settings → Archive.', { name })));
      if (!ok) return;
      try {
        if (hard) await api.deleteSession(activeInstance, ws, persona, session);
        else await api.archiveSession(activeInstance, ws, persona, session);
      } catch (e) {
        pushToast(e instanceof Error ? e.message : String(e), "error");
        return;
      }
      const key = `${ws} ${persona}`;
      setChats((prev) => {
        const bucket = normBucket(prev[key] ?? EMPTY_BUCKET);
        const items = bucket.items.filter((item) => item.session !== session && item.id !== row.chatId);
        const openId = items.some((item) => item.id === bucket.openId) ? bucket.openId : items[items.length - 1]?.id || "";
        return { ...prev, [key]: { openId, items } };
      });
      tree.setServerSessions((prev) => ({
        ...prev,
        [key]: (prev[key] || []).filter((item) => item.id !== session),
      }));
      tree.setSessionTitles((prev) => {
        const next = { ...prev };
        delete next[`${ws} ${persona} ${session}`];
        return next;
      });
      tree.refreshSessions(ws, persona);
      if (!hard) pushToast(tr("Chat archived"), "info");
    })();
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
    // Wired both as a deep-link opener and a bare click handler — a raw
    // MouseEvent arriving as `tab` must degrade to the default, never
    // poison settingsInitialTab into an empty panel.
    setSettingsInitialTab(typeof tab === "string" && tab ? (tab as SettingsTab) : undefined);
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
    const inst0 = busy ? inst.instancesRef.current.find((i) => i.id === busy.instanceId) : activeInstance;
    if (!inst0) return;
    const ws = selWs;
    const persona = selPersona;
    void (async () => {
      try {
        const stopped = busy ? await api.stopRun(inst0, busy.run) : [];
        const activeRun = async () => chat.session
          ? (await api.getActiveRun(inst0, { workspace: ws, persona, session: chat.session }))?.run
          : undefined;
        if (!stopped.length) {
          // Started elsewhere or before a reload: only the server knows its id.
          const run = await activeRun();
          if (run) await api.stopRun(inst0, run);
        }
        // The partial answer is stored just before the run ends. Waiting for
        // that keeps it on screen and the next message from being refused.
        for (let i = 0; i < 20 && await activeRun().catch(() => undefined); i++) {
          await new Promise((resolve) => window.setTimeout(resolve, 250));
        }
        if (busy) stopTurnRef.current.get(busy.run)?.();
      } catch (e) {
        pushToast(`${tr("Stopping failed")}: ${e instanceof Error ? e.message : e}`, "error");
      }
    })();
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
    if (chat.temporary) {
      pushToast(tr("A temporary chat stays on the computer you are connected to."), "info");
      return;
    }
    const targetDeviceId = canonicalDeviceIdFor(wsHosts, deviceId);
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
    const label = hostLabelFor(wsHosts, targetDeviceId);
    setHostSwitching(true);
    setHostNote(`checkpoint → ${checkpointBranch(session)}`);
    try {
      const out = await runHostSwitch({
        ws,
        session,
        host: targetDeviceId,
        hostLabel: label,
        post: (w, s, h, f) => api.switchSessionHost(w, s, h, f),
        confirm: (msg) => dialogs.confirm(msg, { danger: true }),
      });
      setHostNote(out.note);
      const note = out.note;
      window.setTimeout(() => setHostNote((cur) => (cur === note ? null : cur)), 10_000);
      if (out.switched && !out.unchanged) {
        // Optimistic mirror; session.bound + the hosts refresh confirm it.
        setChats((prev) => mapChat(prev, selKey, chat.id, (item) => ({ ...item, host: targetDeviceId })));
        tree.setServerSessions((prev) => ({
          ...prev,
          [selKey]: (prev[selKey] || []).map((s) => (s.id === session ? { ...s, host: targetDeviceId } : s)),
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

  // The chat's own computer is off: make the answering one the owner, then
  // send the refused prompt again. Attachments are not kept in the message,
  // so such a prompt stays in the composer.
  const handleTakeOver = async (failedId: string) => {
    const ws = selWs;
    const chat = openChat;
    if (!ws || !chat?.session || hostSwitching) return;
    setHostSwitching(true);
    try {
      const out = await runHostSwitch({
        ws,
        session: chat.session,
        host: selfDeviceId(wsHosts) || "self",
        hostLabel: tr("this device"),
        post: (w, s, h, f) => api.switchSessionHost(w, s, h, f),
        confirm: (msg) => dialogs.confirm(msg, { danger: true }),
      });
      if (!out.switched) {
        if (!out.cancelled) pushToast(out.note, "error");
        return;
      }
      tree.refreshHosts(ws);
      const { prompt } = takeBackRefused(chat.messages, failedId);
      const resend = !!prompt?.content && !prompt.attachments?.length;
      setChats((prev) =>
        mapChat(prev, selKey, chat.id, (item) => ({
          ...item,
          input: resend ? "" : item.input,
          messages: takeBackRefused(item.messages, failedId).messages,
        }))
      );
      if (resend) window.setTimeout(() => void sendMessageRef.current(prompt.content), 0);
      else pushToast(tr("This chat now runs here. Attach the files again and send."), "info");
    } catch (e) {
      pushToast(`${tr("Taking over failed")}: ${e instanceof Error ? e.message : e}`, "error");
    } finally {
      setHostSwitching(false);
    }
  };
  const takeOverRef = useRef(handleTakeOver);
  takeOverRef.current = handleTakeOver;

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
  // Another device has its own providers; there its own default counts.
  startPickRef.current = chatProviderScope.kind !== "remote" && displayedChatPick?.provider
    ? { provider: displayedChatPick.provider, ...(displayedChatPick.model ? { model: displayedChatPick.model } : {}) }
    : {};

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
    attachments?: OutAttachment[],
    opts?: { command?: boolean; reuseAssistant?: boolean; workspace?: string; pick?: ChatPick }
  ) => {
    const inst0 = activeInstance;
    if (!inst0) return;
    const id = inst0.id;
    if (overviewOpenWorkspace) {
      const ws = overviewOpenWorkspace;
      const persona = defaultPersonaOf(ws);
      setPendingWorkspaceSend({ ws, persona, text, attachments, pick: displayedChatPick });
      setActivePluginTab(null);
      setPrimaryView("overview");
      setOverviewOpenWorkspace(null);
      setOverviewSurfaceOpen(false);
      tree.expandWs(ws);
      newChat(ws, persona);
      return;
    }
    const current = chatsRef.current[selKey];
    let chat = current?.items.find((item) => item.id === current.openId);
    if (!chat) {
      // No open chat (fresh bucket or all deleted): open a draft so the
      // first send never dies silently.
      const chatId = randomUuid();
      chat = { id: chatId, session: "", messages: [], draft: true };
      setChats((prev) => {
        const b = normBucket(prev[selKey] ?? loadBucket(selKey) ?? EMPTY_BUCKET);
        if (b.items.some((i) => i.id === chatId)) return prev;
        return { ...prev, [selKey]: { openId: chatId, items: [...b.items, chat!] } };
      });
    }
    const asCommand = !!opts?.command;
    const userMessage: ChatMessage = {
      id: randomUuid(),
      role: "user",
      content: text,
      timestamp: new Date().toISOString(),
      attachments: attachments?.map((a) => a.name || "file"),
    };

    if (chat.session.startsWith("a2a-")) {
      if (attachments?.length) {
        pushToast(tr("Files cannot go to a helper yet."), "info");
        return;
      }
      const jobId = chat.session.slice(4);
      try {
        await messageMissionJob(inst0, effectiveSelWs, jobId, text);
        const own = chat.id;
        setChats((prev) => mapChat(prev, selKey, own, (item) => ({
          ...item,
          input: "",
          messages: [...item.messages, userMessage],
        })));
        invalidateSWR(swrKey(inst0.id, effectiveSelWs, "mission-jobs:chat"));
      } catch (e) {
        pushToast(e instanceof Error ? e.message : String(e), "error");
      }
      return;
    }
    const chatId = chat.id;
    if (chat.temporary && attachments?.some((a) => a.file)) {
      const own = chat.id;
      setChats((prev) => mapChat(prev, selKey, own, (item) => ({ ...item, input: text })));
      pushToast(tr("In a temporary chat, files can have 8 MB together. Larger ones would be stored in the workspace."), "info");
      return;
    }
    const session = chat.session || mintSessionId(chat.temporary);
    // One live turn per (ws, session) — other sessions in the same bucket
    // stay sendable (klanker#150).
    const bk = busyKey(effectiveSelWs, session);
    if (turnBusyRef.current[bk] || busyForChat(turnBusyRef.current, chatId)) return;

    const reuseId = opts?.reuseAssistant
      ? [...chat.messages].reverse().find((m) => m.role === "klanker")?.id
      : undefined;
    const assistantId = reuseId || randomUuid();
    const assistantMessage: ChatMessage = {
      id: assistantId,
      role: "klanker",
      content: "",
      timestamp: new Date().toISOString(),
      persona: teamChat?.lead || undefined,
      streaming: true,
    };
    setChats((prev) =>
      mapChat(prev, selKey, chatId, (item) => ({
        ...item,
        session,
        draft: false,
        input: "",
        messages: reuseId
          ? item.messages.map((m) => (m.id === reuseId ? { ...m, content: "", elapsed_ms: undefined, thinking: undefined, error: undefined, streamError: undefined, interrupted: undefined, streaming: true } : m))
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
      run: randomUuid().replace(/-/g, ""),
    };
    turnBusyRef.current = { ...turnBusyRef.current, [bk]: busy };
    setTurnBusy(turnBusyRef.current);
    void refreshOverview();
    const started = Date.now();
    let sawTrailer = false;
    let leaseConflict = false;
    let turnFailure = "";
    let limitText: string | undefined;
    let lastStatus = "";

    setStreamStatusFor(bk, null);

    // SSE deltas land per token; merge them into one setChats per frame.
    const patchMessages = (fn: (rows: ChatMessage[]) => ChatMessage[]) => {
      setChats((prev) => mapChat(prev, selKey, chatId, (item) => ({ ...item, messages: fn(item.messages) })));
    };
    const teamSplit: ReturnType<typeof createTeamSpeakerSplitter> | null = teamChat
      ? (await import("./teamTurn")).createTeamSpeakerSplitter(assistantId, teamChat.lead, patchMessages, randomUuid)
      : null;
    let replyBuf = "";
    let thoughtBuf = "";
    let thoughtFlushQueued = false;
    const flushThought = () => {
      thoughtFlushQueued = false;
      if (!thoughtBuf) return;
      patchMessages((rows) => rows.map((m) => (
        m.id === assistantId && m.thinking !== thoughtBuf ? { ...m, thinking: thoughtBuf } : m
      )));
    };
    const scheduleThoughtFlush = () => {
      if (thoughtFlushQueued) return;
      thoughtFlushQueued = true;
      if (!document.hidden && typeof requestAnimationFrame === "function") requestAnimationFrame(flushThought);
      else window.setTimeout(flushThought, 32);
    };
    const deltas = createDeltaQueue((text) => {
      const id = teamSplit?.id() || assistantId;
      setChats((prev) =>
        mapChat(prev, selKey, chatId, (item) => ({
          ...item,
          messages: item.messages.map((m) =>
            m.id === id ? { ...m, content: m.content + text, thinking: thoughtBuf || m.thinking || undefined } : m
          ),
        }))
      );
    });
    deltaFlush.current.add(deltas.flush);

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
      // A cross-workspace dispatch keeps the model the user saw when sending;
      // a remote host has its own provider list, so it keeps its default.
      if (!pick?.provider && opts?.pick && chatProviderScopeRef.current.kind !== "remote") pick = opts.pick;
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
      // The level on screen is the one that counts, also when it is the agent's own default.
      const acpMode = providerIsAcp ? options.acp_mode || acpProviderRow?.mode || acpProviderRow?.modes?.[0] || undefined : undefined;
      const reasoning: "off" | "low" | "medium" | "high" | undefined = options.reasoning === "off" || options.reasoning === "low" || options.reasoning === "medium" || options.reasoning === "high"
        ? options.reasoning
        : undefined;
      const sending = new AbortController();
      stopTurnRef.current.set(busy.run, () => sending.abort());
      const sendFile = (file: File) => {
        setStreamStatusFor(bk, tr("Sending {name} ({size})…", { name: file.name, size: humanSize(file.size) }));
        return api.uploadFile(inst0, selWs, session, file, sending.signal);
      };
      const sendBody = {
        text,
        run: busy.run,
        session,
        workspace: selWs || undefined,
        persona: selPersona || undefined,
        user_id: modelPickUserRef.current || undefined,
        provider: provider || undefined,
        model: model || undefined,
        acp_mode: acpMode,
        thought_level: providerIsAcp ? options.thought_level || acpProviderRow?.thought_level || acpProviderRow?.thought_levels?.[0] || undefined : undefined,
        speed: providerIsAcp ? options.speed || acpProviderRow?.speed || acpProviderRow?.speeds?.[0] || undefined : undefined,
        reasoning: !providerIsAcp ? reasoning : undefined,
        turn_mode: providerIsAcp ? "auto" : readTurnMode(),
        attachments: attachments?.length ? await sendFilesAhead(attachments, sendFile) : undefined,
        // ORCH-2/4 race safety: if the server-side lease is still held for a
        // beat after the client became editable, enqueue instead of surfacing
        // a steer/409 conflict. Deliberate mid-turn input still uses steer.
        queue_if_busy: true,
      };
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
      let stopPressed = false;
      stopTurnRef.current.set(busy.run, () => {
        stopPressed = true;
        kicker.kick("stopped");
      });
      const onVisible = () => {
        if (document.visibilityState === "visible" && Date.now() - lastEventAt > 15_000) {
          kicker.kick();
        }
      };
      document.addEventListener("visibilitychange", onVisible);
      let outcome: "done" | "detached" | "stopped";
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
            } else if (ev.type === "usage_limit") {
              limitText = ev.text || "";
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
            } else if (ev.type === "queued") {
              const queueText = ev.position && ev.position > 1
                ? `Queued behind ${ev.position - 1} message${ev.position === 2 ? "" : "s"} — Klanker will answer when the active turn finishes.`
                : "Queued — Klanker will answer when the active turn finishes.";
              setStreamStatusFor(bk, queueText);
              setChats((prev) =>
                mapChat(prev, selKey, chatId, (item) => ({
                  ...item,
                  messages: item.messages.map((m) =>
                    m.id === assistantId ? { ...m, content: queueText, elapsed_ms: Date.now() - started } : m
                  ),
                }))
              );
            } else if (ev.type === "delta" && ev.text) {
              const target = teamSplit ? teamSplit.accept(turnEventPersona(ev), () => deltas.flush(), ev.text) : assistantId;
              if (target) {
                replyBuf += ev.text;
                teamSplit?.wrote(ev.text.length);
                deltas.push(ev.text);
              }
            } else if (ev.type === "thought" && ev.text) {
              thoughtBuf += ev.text;
              scheduleThoughtFlush();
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
                          thinking: thoughtBuf || m.thinking || undefined,
                          streaming: undefined,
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
            publishTurnEvent({ type: "turn_reset", session: session || openChat?.session || "" });
            deltas.flush();
            replyBuf = "";
            thoughtBuf = "";
            turnTokensIn = 0;
            turnTokensOut = 0;
            turnCostUsd = 0;
            turnModel = "";
            turnFailure = "";
            limitText = undefined;
            lastEventAt = Date.now();
            const resetExtraIds = teamSplit?.reset() || new Set<string>();
            patchMessages((rows) => rows
              .filter((m) => !resetExtraIds.has(m.id))
              .map((m) => (m.id === assistantId ? { ...m, content: "", checkpoint: undefined, compaction_count: undefined } : m)));
          },
          onStatus: (s) => setStreamStatusFor(bk, s),
          idleMs: STREAM_IDLE_MS,
          maxReattach: 6,
          kicker,
          stopped: () => stopPressed,
          stillRunning: async () => Boolean(await api.getActiveRun(inst0, { workspace: selWs || undefined, persona: selPersona || undefined, session })),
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
      if (outcome === "stopped") {
        setChats((prev) =>
          mapChat(prev, selKey, chatId, (item) => ({
            ...item,
            messages: item.messages.map((m) => m.id === assistantId
              ? { ...m, interrupted: "stopped" as const, streaming: undefined, thinking: thoughtBuf || m.thinking || undefined, elapsed_ms: Date.now() - started }
              : m),
          }))
        );
        return;
      }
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
                  ? (() => {
                      const hasPartial = Boolean(m.content && m.content.trim());
                      if (hasPartial) {
                        return {
                          ...m,
                          streaming: undefined,
                          interrupted: "failed" as const,
                          streamError: tr("Stream disconnected before completion. Partial reply preserved."),
                          thinking: thoughtBuf || m.thinking || undefined,
                          elapsed_ms: Date.now() - started,
                        };
                      }
                      return {
                        ...m,
                        content: "Turn failed: stream disconnected before a reply arrived. Check the relay or retry.",
                        error: true,
                        streaming: undefined,
                        thinking: thoughtBuf || m.thinking || undefined,
                        elapsed_ms: Date.now() - started,
                      };
                    })()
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
            const thinking = thoughtBuf || m.thinking || undefined;
            if (limitText !== undefined) {
              return { ...m, interrupted: "limit" as const, reason: limitText || undefined, thinking, streaming: undefined, elapsed_ms: Date.now() - started };
            }
            if (turnFailure) {
              // A nonzero exit with reply text still paints an error — the
              // loop's own "Turn failed:" line reads as an ordinary answer
              // otherwise, and provider 500s vanish into a normal bubble.
              const body = m.content.trim();
              const failureText = `Turn failed: ${turnFailure}`;
              if (body && !body.startsWith("Turn failed:")) {
                return {
                  ...m,
                  streaming: undefined,
                  interrupted: "failed" as const,
                  streamError: failureText,
                  thinking,
                  elapsed_ms: Date.now() - started,
                };
              }
              return { ...m, content: body || failureText, error: true, streaming: undefined, thinking, elapsed_ms: Date.now() - started };
            }
            if (!m.content) {
              return { ...m, content: "(no reply)", thinking, streaming: undefined, elapsed_ms: Date.now() - started };
            }
            return thinking && !m.thinking ? { ...m, thinking, streaming: undefined } : { ...m, streaming: undefined };
          }),
        }))
      );
    } catch (e: unknown) {
      deltas.flush();
      const message = e instanceof Error ? e.message : String(e);
      const offline = ownerOfflineOf(e);
      const offlineText = offline ? ownerOfflineText(offline, hostLabelFor(wsHosts, offline.host)) : null;
      const failure = offlineText ? tr(offlineText.key, offlineText.vars)
        : e instanceof UploadError ? message : `Turn failed: ${message}`;
      setChats((prev) =>
        mapChat(prev, selKey, chatId, (item) => ({
          ...item,
          // Transport/HTTP send rejection: keep the user's text available as
          // a draft instead of losing it behind the error bubble. A server
          // TurnError already accepted the user turn, so that transcript owns it.
          input: e instanceof TurnError || limitText !== undefined ? item.input : text,
          messages: item.messages.map((m) => {
            if (m.id !== assistantId) return m;
            const hasPartial = Boolean(m.content && m.content.trim());
            if (limitText !== undefined) {
              return { ...m, interrupted: "limit" as const, reason: limitText || undefined, streaming: undefined, thinking: thoughtBuf || m.thinking || undefined };
            }
            if (hasPartial) {
              return {
                ...m,
                streaming: undefined,
                interrupted: "failed" as const,
                streamError: failure,
                ownerOffline: !!offline || undefined,
                thinking: thoughtBuf || m.thinking || undefined,
                elapsed_ms: Date.now() - started,
              };
            }
            return { ...m, content: failure, error: true, streaming: undefined, ownerOffline: !!offline || undefined, thinking: thoughtBuf || m.thinking || undefined };
          }),
        }))
      );
    } finally {
      deltaFlush.current.delete(deltas.flush);
      stopTurnRef.current.delete(busy.run);
      delegatedRunsRef.current.delete(busy.run);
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
  const sendMessageRef = useRef(handleSendMessage);
  sendMessageRef.current = handleSendMessage;

  // What was asked for in the workshop goes out once its new chat is open.
  const [pluginOrder, setPluginOrder] = useState("");
  useEffect(() => {
    if (!pluginOrder || selWs !== effectiveSelWs || !openChat?.draft) return;
    setPluginOrder("");
    // The plugin belongs to this workspace, so nothing is routed elsewhere.
    void sendMessageRef.current(pluginOrder, undefined, { workspace: effectiveSelWs });
  }, [pluginOrder, selWs, effectiveSelWs, openChat?.draft]);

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
      const id = randomUuid();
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
      const id = randomUuid();
      return {
        ...prev,
        [key]: { openId: id, items: [...b.items, { id, session: "", messages: [], draft: true, input: draft }] },
      };
    });
  }, []);

  const deliverChatExport = useCallback((fmt: "md" | "diagnostic", stem: string, text: string, action: "download" | "copy") => {
    const save: typeof import("./chatExport").saveTextWithDialog = async (...args) => (await import("./chatExport")).saveTextWithDialog(...args);
    if (action === "copy") {
      void copyText(text).then((ok) => pushToast(ok ? "copied chat as Markdown" : "copy failed", ok ? "success" : "error"));
      return;
    }
    if (fmt === "md") {
      void save(`${stem}.md`, text, "text/markdown", { filterName: "Markdown", extension: "md" }).then((outcome) => {
        if (outcome !== "cancelled") pushToast("saved chat (.md)", "success");
      });
      return;
    }
    void save(`${stem}-diagnostics.json`, text, "application/json", { filterName: "JSON", extension: "json" }).then((outcome) => {
      if (outcome !== "cancelled") pushToast("saved diagnostic bundle (.json)", "success");
    });
  }, [pushToast]);

  const exportOpenChat = useCallback(async (fmt: "md" | "diagnostic", action: "download" | "copy" = "download") => {
    if (fmt === "md" && !messages.length) {
      pushToast("nothing to export yet", "info");
      return;
    }
    const speaker = personaVisibleLabel(tree.personasOf(selWs)?.find((p) => p.id === selPersona), selPersona) || activeInstance?.name || "klanker";
    const session = `${effectiveSelWs} · ${selPersona || "default"} · ${openChat?.session || "new"}`;
    const doc = { agent: activeInstance?.name || "klanker", speaker, session, messages };
    const { buildDiagnosticBundleJson, chatToMarkdown, exportStem } = await import("./chatExport");
    const stem = exportStem(session || "chat");
    const sessionId = openChat?.session || "";
    if (fmt === "md") {
      const fallback = () => chatToMarkdown(doc);
      if (!activeInstance || !sessionId || !effectiveSelWs) {
        deliverChatExport("md", stem, fallback(), action);
        return;
      }
      void api.exportSession(activeInstance, effectiveSelWs, sessionId, "md").then((relayText) => {
        deliverChatExport("md", stem, relayText ?? fallback(), action);
      });
      return;
    }
    void Promise.all([
      activeInstance && sessionId && effectiveSelWs ? api.exportSession(activeInstance, effectiveSelWs, sessionId, "json") : Promise.resolve(null),
      activeInstance && effectiveSelWs ? api.exportDiagnostics(activeInstance, effectiveSelWs, sessionId) : Promise.resolve(null),
    ]).then(([relayChatText, backendDiagnostics]) => {
      const bundleJson = buildDiagnosticBundleJson({
        doc,
        workspace: effectiveSelWs || "",
        host: chatHostBinding.host || activeInstance?.name || null,
        model: activeInstance?.model ?? null,
        turnMode: readTurnMode(),
        relayChatJson: relayChatText,
        backendDiagnostics,
        appInfo: {
          user_agent: typeof navigator !== "undefined" ? navigator.userAgent : "",
          desktop: typeof window !== "undefined" && ("__TAURI__" in window || "__TAURI_INTERNALS__" in window),
        },
      });
      deliverChatExport("diagnostic", stem, bundleJson, "download");
    });
  }, [activeInstance, chatHostBinding, deliverChatExport, effectiveSelWs, messages, openChat?.session, pushToast, selPersona, selWs, tree]);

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
      setPanelWs(null);
      setPanelSection("detail");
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
      ["klanker:take-over", (e: Event) => void takeOverRef.current(String(detailOf(e).message || ""))],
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
        setSidebarCollapsed((v) => !v);
      } else if (key === "j") {
        e.preventDefault();
        toggleWorkspacePanelRef.current();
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
  }, [isLoadingTurn, pushToast]);

  const paletteItems = useMemo<PaletteItem[]>(() => {
    const rows: PaletteItem[] = [];
    for (const w of tree.workspaces) {
      const personas = tree.personasOf(w.id) || [];
      for (const persona of personas) {
        for (const row of (tree.sessionRowsOf(w.id, persona.id) || []).slice(0, 8)) {
          rows.push({
            id: `open-${w.id}-${persona.id}-${row.chatId}`,
            section: tr("Chats"),
            label: row.label,
            hint: `${w.label || w.id} / ${personaVisibleLabel(persona)}`,
            keywords: `${w.id} ${persona.id} ${row.session} ${row.branch || ""} ${row.repo || ""}`,
            run: () => {
              setOverviewOpenWorkspace(null);
              setOverviewSurfaceOpen(false);
              selectChat(w.id, persona.id, row.chatId, true);
            },
          });
        }
      }
    }
    for (const [view, label] of [["overview", "Overview"], ["chats", "Chats"], ["plugins", "Plugins"]] as const) {
      rows.push({ id: `view-${view}`, section: tr("Go to"), label: tr(label), run: () => selectPrimaryView(view) });
    }
    for (const w of tree.workspaces) {
      rows.push({ id: `ws-${w.id}`, section: tr("Workspaces"), label: w.label || w.id, run: () => openWorkspaceInOverview(w.id) });
    }
    rows.push({ id: "add-workspace", section: tr("Workspaces"), label: tr("Add workspace"), keywords: "new create join invite", run: () => setAddWorkspace("create") });
    rows.push(
      { id: "new-chat", section: tr("Actions"), label: tr("New chat"), shortcut: "⌘N", keywords: "create session", run: () => selWs && newChat(selWs, selPersona || "default") },
      { id: "fork-chat", section: tr("Actions"), label: tr("Fork current chat"), keywords: "branch session copy", disabled: !openChat?.session, run: () => openChat?.session && forkChat(selWs, selPersona || "default", { chatId: openChat.id, session: openChat.session, label: headerChatTitle || openChat.session, pending: false }) },
      { id: "export-md", section: tr("Actions"), label: tr("Export chat as Markdown"), keywords: "download transcript md", disabled: messages.length === 0, run: () => exportOpenChat("md") },
      { id: "export-diagnostic", section: tr("Actions"), label: tr("Diagnostic export"), keywords: "download diagnostics json debug", run: () => exportOpenChat("diagnostic") },
      { id: "copy-md", section: tr("Actions"), label: tr("Copy chat as Markdown"), keywords: "clipboard transcript md", disabled: messages.length === 0, run: () => exportOpenChat("md", "copy") },
      { id: "stop-turn", section: tr("Actions"), label: tr("Stop current turn"), shortcut: "⌘.", disabled: !isLoadingTurn, run: handleStop },
      { id: "toggle-workshop", section: tr("App"), label: workshopOpen ? tr("Back to chat") : tr("Open workbench"), keywords: "build plugin app extension", run: toggleWorkshop },
      ...(!hasTab(MAP_TAB_KEY) ? [] : [{ id: "open-workspace-map", section: tr("App"), label: tr("Open workshop"), keywords: "map workspaces devices", run: () => setActivePluginTab(MAP_TAB_KEY) }]),
      { id: "toggle-workbench", section: tr("App"), label: workbenchOpen ? tr("Hide workspace panel") : tr("Show workspace panel"), shortcut: "⌘J", run: () => toggleWorkspacePanelRef.current() },
      { id: "toggle-theme", section: tr("App"), label: tr("Toggle dark / white theme"), keywords: "light inverted mode", run: toggleTheme },
      { id: "settings", section: tr("App"), label: tr("Open app settings"), run: () => openSettings() },
      { id: "devices", section: tr("App"), label: tr("Open devices and presence"), run: () => openSettings("devices") },
      { id: "shortcuts", section: tr("App"), label: tr("Keyboard shortcuts"), shortcut: "?", run: () => setShortcutsOpen(true) },
    );
    return rows;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plugins.tabs, tree.workspaces, tree.personasOf, tree.sessionRowsOf, openChat?.id, openChat?.session, messages.length, isLoadingTurn, workbenchOpen, selWs, selPersona, headerChatTitle, exportOpenChat, forkChat, toggleTheme, pushToast]);

  const activeFace = useSyncExternalStore(
    subscribeLooks,
    () => currentFace(effectiveSelWs || "default", selPersona || "default"),
    () => currentFace(effectiveSelWs || "default", selPersona || "default"),
  );

  const selectedWsRow = tree.workspaces.find((w) => w.id === selWs);
  const selectedWsWorkdir = (selectedWsRow?.workdir || "").trim().replace(/[\/]+$/, "");
  const selectedWsInternalScratch = /(?:^|[\/])workspaces[\/][^\/]+[\/]work$/i.test(selectedWsWorkdir);
  const workspaceRepoPinned = Boolean(
    (selectedWsWorkdir && !selectedWsInternalScratch) ||
    (selectedWsRow?.repos && selectedWsRow.repos.length > 0) ||
    (selectedWsRow?.folders && selectedWsRow.folders.length > 0)
  );
  const switchWorkspaceContext = (ws: string) => {
    // Context switch only: files/plugins/terminals/missions follow the
    // workspace, the Main-Klanker stream stays exactly where it was.
    tree.expandWs(ws);
    setSelWs(ws);
    setSelPersona(defaultPersonaOf(ws));
  };
  const panelRow: WorkspaceRow = tree.workspaces.find((w) => w.id === (panelWs || effectiveSelWs)) ?? { id: effectiveSelWs };
  const chatWorkspace = tree.workspaces.find((w) => w.id === effectiveSelWs);
  const closePanelOnPhone = () => { if (window.innerWidth < MOBILE_BREAKPOINT_WIDTH) setWorkbenchOpen(false); };
  // The chip and the shortcut always open the workspace of the chat.
  const toggleWorkspacePanel = () => {
    if (workbenchOpen) return setWorkbenchOpen(false);
    openWorkspacePanel("");
  };
  toggleWorkspacePanelRef.current = toggleWorkspacePanel;
  const wsBadgeOf = (w: WorkspaceRow) => wsSyncBadge(w, tree.wsHostsOf(w.id), syncStatus);
  const retryWorkspaceSync = useCallback(async (wsId: string) => {
    if (!activeInstance) return;
    await apiRequest(activeInstance, `/v1/workspaces/${encodeURIComponent(wsId)}/sync/retry`, { method: "POST" });
    invalidateSWR(syncStatusKey(activeInstance.id));
  }, [activeInstance]);
  const modelPickerHostSelector = activeInstance && wsHosts && hostPickerVisible(wsHosts, { repoPinned: workspaceRepoPinned }) ? {
    rows: hostPickerRows(wsHosts),
    binding: chatHostBinding,
    switching: hostSwitching,
    note: hostNote,
    onSwitch: (id: string) => void handleSwitchHost(id),
  } : null;
  // Text typed over an open workspace deck starts once that workspace's new
  // draft is live; the turn pipeline reads the already switched context.
  const workspaceSendReady = Boolean(
    pendingWorkspaceSend && pendingWorkspaceSend.ws === selWs && pendingWorkspaceSend.persona === (selPersona || "default")
    && (pendingWorkspaceSend.session ? openChat?.session === pendingWorkspaceSend.session : openChat?.draft) && (wsHosts || tree.workspaces.length <= 1)
  );
  useEffect(() => {
    if (!workspaceSendReady || !pendingWorkspaceSend) return;
    setPendingWorkspaceSend(null);
    void handleSendMessage(pendingWorkspaceSend.text, pendingWorkspaceSend.attachments, { pick: pendingWorkspaceSend.pick });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceSendReady, pendingWorkspaceSend]);
  const selectedPersonaRow = tree.personasOf(selWs)?.find((p) => p.id === selPersona);
  const personaLabel = personaVisibleLabel(selectedPersonaRow, selPersona);
  const pendingName = namingPersona && namingPersona.workspaceId === selWs ? namingPersona : null;
  const showCreateNameCard = Boolean(activeInstance && pendingName);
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
    const target = creating;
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
  }, [showCreateNameCard, pendingName, activeInstance]);
  const activityLink = linkFromStatus(herdStatus);
  const openBusy = openChat ? busyForChat(turnBusy, openChat.id) : null;
  const openSession = openBusy?.session || openChat?.session || "";
  const homeChatOpen = Boolean(
    home && effectiveSelWs === home.workspace && openChat?.session === home.session_id
  );
  const overviewHasCards = overviewData.some((row) => row.cards.length > 0);
  const overviewQuietEmpty = overviewLoaded && orderedOverviewWorkspaces.length <= 1 && !overviewHasCards;
  const overviewBootReady = !openChat && overviewSurfaceOpen && primaryView === "overview";
  const showOverviewSurface = Boolean(
    primaryView === "overview" && overviewSurfaceOpen && (homeChatOpen || overviewBootReady) && !overviewQuietEmpty
  );
  showOverviewSurfaceRef.current = showOverviewSurface;
  const pluginSurfaceOpen = Boolean(plugins.host && activePlugin && pluginTabMeta);
  const chatTopbarVisible = isChatTopbarVisible({
    hasActiveInstance: Boolean(activeInstance),
    attentionPageOpen,
    pluginSurfaceOpen,
    primaryView,
    showOverviewSurface,
    overviewSurfaceOpen,
    homeChatOpen,
    messageCount: messages.length,
  });
  const overviewWorkspaceRow = overviewOpenWorkspace
    ? tree.workspaces.find((row) => row.id === overviewOpenWorkspace)
    : undefined;
  const overviewComposerPlaceholder = overviewOpenWorkspace
    ? tr("Message to {name} …", { name: overviewWorkspaceRow?.label || overviewOpenWorkspace })
    : undefined;

  useEffect(() => {
    if (!showOverviewSurface || activePluginTab) return;
    void refreshOverview();
    const tick = () => {
      if (document.visibilityState !== "hidden") void refreshOverview();
    };
    const timer = window.setInterval(tick, 5000);
    const visibleAgain = () => {
      if (document.visibilityState !== "hidden") void refreshOverview();
    };
    document.addEventListener("visibilitychange", visibleAgain);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visibleAgain);
    };
  }, [showOverviewSurface, activePluginTab, refreshOverview]);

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
  const needsYouWaitingKeys = useMemo(() => waitingKeys(needsYouQueue.openItems), [needsYouQueue.openItems]);
  const chatWorkingKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const row of needsYouQueue.working) {
      if (row.workspace && row.session) keys.add(sessionReadKey(row.workspace, row.session));
    }
    for (const key of activityLiveKeys) {
      const parts = key.split("\u0000");
      if (parts[0] && parts[2]) keys.add(sessionReadKey(parts[0], parts[2]));
    }
    if ((remoteActive || isLoadingTurn) && selWs && openSession) keys.add(sessionReadKey(selWs, openSession));
    return keys;
  }, [needsYouQueue.working, activityLiveKeys, remoteActive, isLoadingTurn, selWs, openSession]);
  const chatStateOf = useCallback((wsId: string, row: SessionRow) => {
    const session = row.session || row.chatId;
    const key = sessionReadKey(wsId, session);
    return chatState({
      waiting: needsYouWaitingKeys.has(key),
      working: chatWorkingKeys.has(key),
      unread: isSessionUnread(wsId, session, row.last_active || row.created_at, openSessionKey),
    });
  }, [needsYouWaitingKeys, chatWorkingKeys, openSessionKey]);
  const workspaceStateOf = useCallback((wsId: string) => {
    const has = (keys: Set<string>) => [...keys].some((key) => key.startsWith(sessionReadKey(wsId, "")));
    const unread = (overviewData.find((row) => row.id === wsId)?.cards || []).some((card) =>
      card.kind === "result" && card.session && isSessionUnread(wsId, card.session, card.at, openSessionKey)
    );
    return chatState({ waiting: has(needsYouWaitingKeys), working: has(chatWorkingKeys), unread });
  }, [needsYouWaitingKeys, chatWorkingKeys, overviewData, openSessionKey]);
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
    if (window.innerWidth < MOBILE_BREAKPOINT_WIDTH) setWorkbenchOpen(false);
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
      const agentRows = await api.listProviderAgents(inst).catch(() => null);
      if (stop) return;
      const agents = mergeCodingAgentCatalog(agentRows, agentRows !== null, result.rows);
      setSetupProviders(
        result.rows.map((row) => ({
          id: row.name,
          label: (row.label || row.name).trim() || row.name,
          key_env: row.key_env || "",
          configured: providerConnected(row, agents),
          key_required: row.key_required !== false,
          url: row.url || "",
        })),
      );
      setSetupAgents(
        agents.map((agent) => ({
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
  }, [startOpen, startRecord?.step, startRecord?.setup_page, startRecord?.user, selWs, activeInstance, settingsOpen]);
  const onboardingPersonaIds = (onboardingPersonas || []).map((p) => p.id).join(",");

  useEffect(() => {
    if (inst.auth !== "ok" || !onboardingWs || !onboardingPersonas) return;
    for (const persona of onboardingPersonas) tree.expandPersona(onboardingWs.id, persona.id);
  }, [inst.auth, onboardingWs?.id, onboardingPersonaIds]);

  // Workshop map verbs (docs/plans/klanker-workshop.md §5): open enters the
  // room, assign moves a plate onto a host dock (default_host), the rest
  // delegate to the existing workspace dialogs. These hooks must live above
  // the AuthGate early return below.
  const removeWorkspace = useCallback(async (ws: string, hard = false) => {
    const inst0 = activeInstance;
    const wsRow = tree.workspaces.find((row) => row.id === ws);
    const wsLabel = wsRow?.label || ws;
    if (wsRow?.is_home) {
      setWsNote("workspace: move Home to another workspace first before archiving or deleting");
      pushToast("Move Home to another workspace first before deleting", "info");
      return;
    }
    const ok = hard
      ? await dialogs.confirm(tr('Permanently delete workspace "{name}"? This cannot be undone.', { name: wsLabel }), { danger: true })
      : await dialogs.confirm(tr('Archive workspace "{name}"? You can restore or permanently delete it in Settings → Archive.', { name: wsLabel }), { danger: true });
    if (!inst0 || !ok) return;
    void api
      .deleteWorkspace(inst0, ws, hard)
      .then(() => api.listWorkspaces(inst0))
      .then((rows) => {
        tree.setWorkspaces(rows);
        tree.setTreePersonas((prev) => {
          const next = { ...prev };
          delete next[ws];
          return next;
        });
        if (selWs === ws) setSelWs(rows[0]?.id ?? "");
        pushToast(tr(hard ? "Workspace deleted" : "Workspace archived"), "info");
      })
      .catch((e) => {
        setWsNote(`workspace: ${e instanceof Error ? e.message : e}`);
        pushToast(`Delete failed: ${e instanceof Error ? e.message : e}`, "error");
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tree helpers are stable setters
  }, [activeInstance, selWs, dialogs, tree.workspaces, pushToast]);
  const handleArchiveWorkspace = useCallback((ws: string) => removeWorkspace(ws, false), [removeWorkspace]);
  const handleDeleteWorkspacePermanently = useCallback((ws: string) => removeWorkspace(ws, true), [removeWorkspace]);

  const handleRenameWorkspace = async (ws: string) => {
    const inst0 = activeInstance;
    const wsRow = tree.workspaces.find((row) => row.id === ws);
    if (!inst0 || !wsRow) return;
    const current = wsRow.label || wsRow.id;
    const answer = await dialogs.prompt(`Rename workspace "${current}"`, {
      value: wsRow.label || "",
      placeholder: "Workspace name",
      okLabel: "Rename",
    });
    if (answer === null) return;
    const label = answer.trim();
    if (!label || label === current) return;
    try {
      const row = await api.updateWorkspace(inst0, ws, { label });
      if (row) {
        tree.setWorkspaces(tree.workspaces.map((w) => (w.id === ws ? { ...w, ...row } : w)));
      } else {
        tree.setWorkspaces(await api.listWorkspaces(inst0));
      }
    } catch (e) {
      setWsNote(`workspace: ${e instanceof Error ? e.message : e}`);
    }
  };

  const workshopOpenRoom = useCallback(
    (ws: string) => {
      tree.expandWs(ws);
      setSelWs(ws);
      setSelPersona(defaultPersonaOf(ws));
      setActivePluginTab(null);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tree helpers are stable
    [tree.expandWs, tree.workspaces]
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
  // for first-party plugins. builtin.map gets exactly the props the
  // in-tree view had; future builtin tabs register here, never via a
  // mainView-style special case.
  const pluginNativeProps: Record<string, Record<string, unknown>> = {
    [WORKSHOP_TAB_KEY]: {
      inst: activeInstance,
      workspaceId: effectiveSelWs,
      entries: plugins.ribbon,
      onOpen: onRibbonAction,
      onBuild: (text: string) => {
        setActivePluginTab(null);
        setPrimaryView("overview");
        newChat(effectiveSelWs, selPersona || "default");
        setPluginOrder(text);
      },
    },
    [MAP_TAB_KEY]: {
      workspaces: tree.workspaces,
      hubLinks,
      personaCounts: tree.personaCounts,
      storageKey: activeInstance?.id ?? "",
      onOpen: workshopOpenRoom,
      onNewChat: (ws: string) => {
        newChat(ws, tree.personasOf(ws)?.[0]?.id || "default");
        setActivePluginTab(null);
      },
      onInbox: (ws: string) => openWorkspacePanel(ws, "inbox"),
      onShare: (ws: string) => openWorkspacePanel(ws, "sharing"),
      onSettings: (ws: string) => openWorkspacePanel(ws),
      onArchive: handleArchiveWorkspace,
      onNewWorkspace: () => setAddWorkspace("create"),
      onJoinWorkspace: () => setAddWorkspace("join"),
      onAssignHost: workshopAssignHost,
      onClose: () => setActivePluginTab(null),
    },
    [MEET_TAB_KEY]: {
      inst: activeInstance,
      workspaceId: effectiveSelWs,
    },
  };

  if (inst.auth !== "ok") {
    return (
      <Suspense fallback={<div className="boot"><img src="/klanker.svg?v=4" alt="Klanker" /></div>}>
        <AuthGate auth={inst.auth} />
      </Suspense>
    );
  }

  const liveOpen = isLoadingTurn || remoteActive;
  const mainClientFace = parseMainClientFace(mainClient.avatar);
  const mainClientMark = (size: number, slot: "header" | "thinking" | "sidebar") => (
    <PersonaActivityAvatar
      workspace="__user__"
      personaId="main_client"
      personaName={mainClient.name}
      session={openSession}
      size={size}
      slot={slot}
      forceLive={liveOpen}
      fallbackLook={mainClientFace.appearance}
      fallbackAvatar={mainClientFace.avatar}
    />
  );
  const headerMark = activeInstance ? mainClientMark(26, "header") : null;
  const thinkingMark = activeInstance ? mainClientMark(14, "thinking") : null;
  const createMark = pendingName
    ? openAvatar("orb", pendingName.personaId || DRAFT_PERSONA_ID, pendingName.personaId, "", 64, false)
    : null;

  const skipPendingPersonaCard = () => {
    if (!pendingName) return;
    markPersonaNameSkipped(pendingName.workspaceId, pendingName.personaId, browserSessionStore());
    clearPendingPersonaName(pendingName.workspaceId, browserSessionStore());
    setNamingPersona(null);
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
    : null;

  const workspaceContextMenu: WorkspaceContextMenuProps = {
    workspaces: navWorkspaces as WorkspaceRow[],
    activeWs: tree.workspaces.find((w) => w.id === selWs) ?? null,
    syncStatus,
    badgeOf: wsBadgeOf,
    wsHostsOf: tree.wsHostsOf,
    onOpenWorkspaceSection: (wsId: string, section: WorkspacePanelSection) => openWorkspacePanel(wsId, section),
    onRetryWorkspaceSync: retryWorkspaceSync,
    onSwitchWorkspace: (ws: string) => {
      // Context switch only: files/plugins/terminals/missions follow the
      // workspace, the Main-Klanker stream stays exactly where it was.
      tree.expandWs(ws);
      setSelWs(ws);
      setSelPersona(defaultPersonaOf(ws));
    },
    onNewWorkspace: () => setAddWorkspace("create"),
    onJoinWorkspace: () => setAddWorkspace("join"),
    onWorkspaceSettings: (ws: string) => openWorkspacePanel(ws),
    onWorkspaceShare: (ws: string) => openWorkspacePanel(ws, "sharing"),
    onWorkspaceRename: (ws: string) => void handleRenameWorkspace(ws),
    onWorkspaceDelete: (ws: string) => void handleArchiveWorkspace(ws),
    onWorkspaceDeletePermanently: (ws: string) => void handleDeleteWorkspacePermanently(ws),
    onOpenSync: () => openSettings("devices"),
  };

  const attentionSurfaceProps = activeInstance ? {
    instance: activeInstance,
    queue: needsYouQueue,
    onOpenChat: openOverviewChat,
    items: notifications.items,
    unreadCount: notifications.unreadCount,
    loading: notifications.loading,
    error: notifications.error,
    onMarkRead: (id: string, read?: boolean) => notifications.markRead(id, read),
    onDismiss: (id: string) => notifications.dismiss(id),
    onMarkAllRead: () => notifications.markAllRead(),
    onRefresh: () => notifications.refresh(),
    onOpenSettings: () => {
      setAttentionPageOpen(false);
      openSettings("notifications");
    },
    onNavigate: openNotificationTarget,
  } : null;

  const chatEmptyNode = (() => {
    const rawWorkdir = (selectedWsRow?.workdir || "").trim().replace(/[\\/]+$/, "");
    const isInternalScratchWorkdir = /(?:^|[\\/])workspaces[\\/][^\\/]+[\\/]work$/i.test(rawWorkdir);
    const explicitWorkdir = rawWorkdir && !isInternalScratchWorkdir ? rawWorkdir : "";
    return (
      <Suspense fallback={null}>
        <OnboardingEmpty
          loading={tree.workspacesLoading}
          workspace={shownWorkspaceLabel}
          persona={mainClient.name || personaLabel || selPersona}
          personaRole={selectedPersonaRow?.role || ""}
          avatar={mainClientMark(56, "sidebar")}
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
          onNewWorkspace={() => tree.workspaces.length === 0 && setAddWorkspace("create")}
          onOpenInbox={() => {
            if (!selWs) return;
            openWorkspacePanel(selWs, "inbox");
          }}
        />
      </Suspense>
    );
  })();

  return (
    <ActivityProvider value={activityEnv}>
    {startOpen && onboardingHandoff === null && (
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
          onOpenProviderSetup={() => {
            void changeStart("advance");
            setOnboardingHandoff("providers");
            openSettings("providers");
          }}
          onSkipToPersona={() => {
            void changeStart("advance");
            setOnboardingHandoff("persona");
            setMainClientEditorOpen(true);
          }}
          onClose={dismissStart}
        />
      </Suspense>
    )}
    <div
      data-kb={kbBox ? "open" : undefined}
      style={
        STANDALONE
          ? {
              // Constant absolute layer inside the 100dvh body. No forced
              // compositing transform here: on iOS the full-shell translateZ
              // layer makes the safe-area edge resample with visible subpixel
              // softness, while the opaque bg-main header owns the top inset.
              position: "absolute",
              height: `${kbBox ? kbBox.height : idleH}px`,
              top: 0,
              bottom: "auto",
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
       *  MAIN-3B has no drawer or second tree navigation. */}
      <Header
          activeInstance={activeInstance}
          selPersona={selPersona}
          personaLabel={personaLabel || undefined}
          chatTitle={headerChatTitle}
          status={herdStatus}
          hubOffline={Boolean(wsHosts?.hub_offline)}
          onOpenDevices={() => openSettings("devices")}
          onOpenSettings={() => openSettings()}
          workspaceUnread={tree.workspaceInboxCounts[selWs] ?? Object.values(tree.personaCounts[selWs] || {}).reduce((n, c) => n + (c.unread ?? c.open ?? 0) + (c.running ?? 0), 0)}
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
          mainClientName={mainClient.name}
          onCustomizeMainClient={() => setMainClientEditorOpen(true)}
          workspaceChip={chatTopbarVisible && chatWorkspace ? (compact) => (
            <WorkspaceChip workspace={chatWorkspace} hosts={tree.wsHostsOf(chatWorkspace.id)} open={workbenchOpen} onClick={toggleWorkspacePanel} compact={compact} />
          ) : undefined}
          pendingApprovals={approvals.pendingCount}
          personaMark={headerMark}
          notificationCenter={attentionSurfaceProps ? (
            <Suspense fallback={null}>
              <AttentionCenter
                {...attentionSurfaceProps}
                onOpenMobilePage={() => setAttentionPageOpen((open) => !open)}
                mobilePageOpen={attentionPageOpen}
              />
            </Suspense>
          ) : undefined}
          exportMenu={chatTopbarVisible ? { disabled: !activeInstance && messages.length === 0, chatEmpty: messages.length === 0, onExport: (fmt, action) => exportOpenChat(fmt, action) } : undefined}
          mobileHost={null}
          controls={undefined}
        />

      {/* MAIN-3 shell row: exactly one slim primary rail + the center
       *  surface column. The rail is desktop chrome; mobile navigates
       *  through the bottom tab bar rendered below. */}
      <div className="flex min-h-0 flex-1">
        <PrimaryRail
          active={railActiveView}
          onSelect={selectPrimaryView}
          onOpenSearch={() => setPaletteOpen(true)}
          collapsed={sidebarCollapsed}
          onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
          mainClientName={mainClient.name}
          mainClientAvatar={mainClient.avatar}
          mainClientMark={mainClientMark}
          onCustomizeMainClient={() => setMainClientEditorOpen(true)}
          pluginEntries={pinnedPluginEntries}
          sessions={railSessions}
          activeSession={openChat?.session}
          onSelectSession={handleRailSelectSession}
          onNewChat={() => {
            setOverviewOpenWorkspace(null);
            setOverviewSurfaceOpen(false);
            if (selWs) newChat(selWs, defaultPersonaOf(selWs));
          }}
          onRenameSession={handleRailRenameSession}
          onArchiveSession={(row, wsId) => removeRailSession(row, false, wsId)}
          onDeleteSession={(row, wsId) => removeRailSession(row, true, wsId)}
          sessionsByWorkspace={sessionsByWorkspace}
          onExpandWorkspace={(wsId) => tree.expandWs(wsId)}
          onSelectWorkspaceSession={handleRailSelectWorkspaceSession}
          onNewChatInWorkspace={handleRailNewChatInWorkspace}
          onNewTeamInWorkspace={openTeamSheet}
          personasByWorkspace={tree.treePersonas}
          stateOf={chatStateOf}
          workspaceStateOf={workspaceStateOf}
          onOpenWorkspaceOverview={openWorkspaceInOverview}
          {...workspaceContextMenu}
        />
        <div className="flex-1 flex flex-col min-w-0 min-h-0">
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
          <div className="shrink-0 px-3 pt-2 empty:hidden">
            <OfflineBanner
              state={connectionState}
              onRetry={() => void retryConnection()}
              retrying={serveRetrying}
              retryLabel={retryRestartsServe ? tr("restartKlanker") : tr("Retry now")}
              cachedMeta={offlineShell ? offlineMeta : null}
            />
            <UpdateBanner hidden={settingsOpen} />
          </div>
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
                  {attentionPageOpen ? (
                    <section
                      data-testid="attention-mobile-page"
                      aria-label={tr("Attention")}
                      className="flex min-h-0 flex-1 flex-col bg-main"
                    >
                      <div className="flex h-12 shrink-0 items-center justify-between border-b border-subtle px-3">
                        <h1 className="truncate text-[14px] font-semibold text-ink-primary">{tr("Attention")}</h1>
                        <button
                          type="button"
                          data-testid="attention-mobile-close"
                          aria-label={tr("Close")}
                          onClick={() => setAttentionPageOpen(false)}
                          className="inline-flex h-10 w-10 items-center justify-center rounded-md text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary"
                        >
                          <X className="h-4 w-4" />
                        </button>
                      </div>
                      <Suspense fallback={null}>
                        {attentionSurfaceProps ? (
                          <AttentionCenterContent
                            {...attentionSurfaceProps}
                            close={() => setAttentionPageOpen(false)}
                            fullHeight
                          />
                        ) : null}
                      </Suspense>
                    </section>
                  ) : plugins.host && activePlugin && pluginTabMeta ? (
                    <Suspense fallback={null}>
                      <PluginTabSurface key={pluginTabMeta.key} host={plugins.host} plugin={activePlugin} tabKey={pluginTabMeta.key} nativeProps={pluginNativeProps[pluginTabMeta.key]} />
                    </Suspense>
                  ) : primaryView === "computer-use" && shellDebugMode ? (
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
                        pinnedKeys={pinnedPluginKeySet}
                        onAction={onRibbonAction}
                        onTogglePin={togglePluginPin}
                        onReorder={reorderPluginEntry}
                        onOpenSurface={shellDebugMode ? selectPrimaryView : undefined}
                        inst={activeInstance}
                        workspaceId={effectiveSelWs}
                      />
                    </Suspense>
                  ) : primaryView === "chats" ? (
                    <Suspense fallback={null}>
                      <ChatsPage
                        onOpenSearch={() => setPaletteOpen(true)}
                        workspaces={tree.workspaces}
                        activeWsId={effectiveSelWs}
                        sessions={railSessions}
                        sessionsByWorkspace={sessionsByWorkspace}
                        activeSession={openChat?.session}
                        badgeOf={wsBadgeOf}
                        wsHostsOf={tree.wsHostsOf}
                        syncStatus={syncStatus}
                        onOpenWorkspaceSection={(wsId, section) => openWorkspacePanel(wsId, section)}
                        onRetryWorkspaceSync={retryWorkspaceSync}
                        onSelectSession={handleRailSelectSession}
                        onSelectWorkspaceSession={handleRailSelectWorkspaceSession}
                        onRenameSession={handleRailRenameSession}
                        onArchiveSession={(row, wsId) => removeRailSession(row, false, wsId)}
                        onDeleteSession={(row, wsId) => removeRailSession(row, true, wsId)}
                        onNewChat={() => {
                          setPrimaryView("overview");
                          setOverviewOpenWorkspace(null);
                          setOverviewSurfaceOpen(false);
                          if (selWs) newChat(selWs, defaultPersonaOf(selWs));
                        }}
                        onNewChatInWorkspace={handleRailNewChatInWorkspace}
                        onNewTeamInWorkspace={openTeamSheet}
                        personasByWorkspace={tree.treePersonas}
                        onSwitchWorkspace={switchWorkspaceContext}
                        onExpandWorkspace={(wsId) => tree.expandWs(wsId)}
                        onWorkspaceSettings={(wsId) => openWorkspacePanel(wsId)}
                        onNewWorkspace={() => setAddWorkspace("create")}
                      />
                    </Suspense>
                  ) : (
                  <ChatConsole
                    key={`${activeInstance.id}:${openChat?.id ?? ""}`}
                    instance={activeInstance}
                    speakerName={mainClient.name || personaLabel || activeInstance.name}
                    messages={messages}
                    input={openChat?.input ?? ""}
                    chatId={openChat?.id ?? ""}
                    onInput={setOpenChatInput}
                    onSendMessage={handleSendMessage}
                    onStop={handleStop}
                    openQuestion={openQuestion}
                    orchestratorSurface={showOverviewSurface ? (
                      <Suspense fallback={null}>
                        <Overview
                          workspaces={orderedOverviewWorkspaces}
                          data={overviewData}
                          loaded={overviewLoaded}
                          openWorkspace={overviewOpenWorkspace}
                          onOpenWorkspace={setOverviewOpenWorkspace}
                          onOpenChat={openOverviewChat}
                          onNeedsYouAction={handleOverviewNeedsYouAction}
                          onLaterStart={handleOverviewLaterStart}
                          onLaterRemove={handleOverviewLaterRemove}
                          onSetGoal={handleOverviewSetGoal}
                          onNewChat={newChatFromOverview}
                          instance={activeInstance}
                          mainClient={mainClient}
                          onOpenAgent={openAgentFromOverview}
                          onEditAgent={(id, scope) => setPersonaEditor({ ws: overviewOpenWorkspace || effectiveSelWs, persona: id, specialistScope: scope })}
                          onNewAgent={() => openPersonaNameStep(overviewOpenWorkspace || effectiveSelWs)}
                          onOpenTeam={openOverviewChat}
                          startPick={startPickRef.current}
                          emptyFallback={chatEmptyNode}
                        />
                      </Suspense>
                    ) : undefined}
                    orchestratorNotes={showOverviewSurface ? (
                      <Suspense fallback={null}>
                        <OverviewNotes
                          messages={messages}
                          workspaces={orderedOverviewWorkspaces}
                          homeWorkspace={home?.workspace || effectiveSelWs}
                          liveRoutes={liveOverviewRoutes}
                          onOpenChat={openOverviewChat}
                          onMoveChat={handleOverviewMoveChat}
                          onShowHistory={() => setOverviewSurfaceOpen(false)}
                        />
                      </Suspense>
                    ) : null}
                    composerPlaceholder={overviewComposerPlaceholder}
                    topBanner={!showOverviewSurface && !overviewQuietEmpty && homeChatOpen && primaryView === "overview" ? {
                      title: "",
                      action: tr("Back to overview"),
                      onAction: openOverview,
                    } : null}
                    temporaryNote={(openChat?.temporary || !openChat?.session) ? (
                      <Suspense fallback={null}>
                        <TemporaryChat
                          on={!!openChat?.temporary}
                          agent={(displayedChatPick?.provider || "").startsWith("acp.") ? displayedChatPick!.provider.slice(4) : ""}
                          onChange={openChat?.session ? undefined : setTemporary}
                        />
                      </Suspense>
                    ) : null}
                    onOpenRoutedSession={openRoutedSession}
                    onOpenLiveVoice={() => setLiveVoiceOpen(true)}
                    isLoading={isLoadingTurn}
                    remoteActive={remoteActive}
                    title={`${effectiveSelWs} · ${selPersona || "default"}`}
                    workspace={showOverviewSurface && overviewOpenWorkspace ? overviewOpenWorkspace : effectiveSelWs}
                    persona={selPersona || "default"}
                    team={teamChat}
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
                    helperPick={helperModel.pick}
                    onPickHelpers={helperModel.save}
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
                    onOpenProviderSettings={() => openSettings("providers")}
                    onOpenVoiceSettings={() => openSettings("voice")}
                    remoteApprovalLabel={remoteApprovalLabel}
                    sttConfigured={sttConfigured}
                    sttReason={sttReason}
                    sttProvider={sttProvider}
                    sttStreaming={sttStreaming}
                    hostSelector={modelPickerHostSelector}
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
                    onCancelDelegation={cancelDelegationTarget}
                    onApproveDelegation={approveDelegationTarget}
                    onReplyDelegation={replyDelegationTarget}
                    emptyState={chatEmptyNode}
                    approvalQueue={{ index: 1, total: approvals.pendingCount }}
                    approvalRows={approvals.pendingRows}
                    pending={approvals.pending}
                    deciding={approvals.deciding}
                    decideError={approvals.decideError}
                    onDecide={(allow, remember) => void approvals.handleDecide(allow, remember)}
                  />
                  )}
                </div>
                {railMounted && (
                  <Suspense fallback={null}>
                    <WorkspacePanel
                      instance={activeInstance}
                      workspace={panelRow}
                      workspaces={tree.workspaces}
                      activeWorkspaceId={effectiveSelWs}
                      hosts={tree.wsHostsOf(panelRow.id)}
                      unread={tree.workspaceInboxCounts[panelRow.id] ?? 0}
                      session={panelRow.id === effectiveSelWs ? openChat?.session || "" : ""}
                      notify={pushToast}
                      width={workbenchWidth}
                      onResize={(n) => setWorkbenchWidth(Math.max(320, Math.min(640, n)))}
                      open={workbenchOpen}
                      section={panelSection}
                      onSectionChange={setPanelSection}
                      detail={workbenchDetail}
                      onDetailChange={setWorkbenchDetail}
                      onClose={() => setWorkbenchOpen(false)}
                      onSelectWorkspace={(id) => openWorkspacePanel(id)}
                      onSwitchChat={switchWorkspaceContext}
                      onNewWorkspace={() => setAddWorkspace("create")}
                      onJoinWorkspace={() => setAddWorkspace("join")}
                      settings={{
                        treePersonas: (tree.treePersonas[panelRow.id] || []).map((p) => ({ id: p.id, name: p.name })),
                        onOpenSession: (ws, persona, session) => {
                          closePanelOnPhone();
                          selectChat(ws, persona, session, true);
                        },
                        onOpenInboxChat: (ws, persona) => {
                          closePanelOnPhone();
                          const newest = (tree.sessionRowsOf(ws, persona) || []).find((r) => r.session)?.session;
                          if (newest) selectChat(ws, persona, newest, true);
                          else newChat(ws, persona);
                        },
                        onSaved: (row) => {
                          tree.setWorkspaces(applySavedWorkspaceRow(tree.workspaces || [], row));
                          // Policy/default_host may have changed — refresh the hosts
                          // payload instead of waiting for workspace.changed.
                          tree.refreshHosts(row.id);
                        },
                        onDeleteWorkspace: (wsId) => void handleArchiveWorkspace(wsId),
                        onDeleteWorkspacePermanently: (wsId) => void handleDeleteWorkspacePermanently(wsId),
                        onNamePersona: (workspaceId, suggestedName) => openPersonaNameStep(workspaceId, suggestedName),
                      }}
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
        pluginEntries={pinnedPluginEntries}
      />
      {liveVoiceOpen && (
        <Suspense fallback={null}>
          <LiveVoiceOverlay
            voiceSupported={voiceSupported}
            voiceEnabled={voiceEnabled}
            onToggleVoice={voiceSupported ? toggleVoice : undefined}
            sttConfigured={sttConfigured}
            sttReason={sttReason}
            onOpenSettings={() => openSettings("voice")}
            onClose={() => setLiveVoiceOpen(false)}
          />
        </Suspense>
      )}
      {mainClientEditorOpen && activeInstance && (
        <Suspense fallback={null}>
          <PersonaEditorModal
            instance={activeInstance}
            workspace="__user__"
            persona="main_client"
            mainClient={mainClient}
            firstLaunch={onboardingHandoff === "persona" || startRecord?.step === "persona"}
            onMainClientSaved={(profile) => setMainClient(normalizeMainClientProfile(profile))}
            onSaved={() => finishPersonaHandoff()}
            onClose={() => {
              setMainClientEditorOpen(false);
              finishPersonaHandoff();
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
          <Suspense key={key} fallback={null}>
            <PluginOverlayWindow
              host={plugins.host!}
              plugin={plugin}
              entry={entry}
              pos={pos}
              onMove={(x, y) => {
                const next = { ...overlayPos, [key]: { x, y } };
                setOverlayPos(next);
                if (activeInstance) saveOverlayPos(activeInstance.id, effectiveSelWs, next);
              }}
              onClose={() => {
                setOpenOverlays((prev) => prev.filter((k) => k !== key));
                const navEntry = plugins.nav.find((candidate) =>
                  candidate.pluginId === entry.pluginId && candidate.action === `overlay:${entry.overlayId}`
                );
                if (navEntry && primaryView === navEntry.viewId) setPrimaryView("overview");
              }}
            />
          </Suspense>
        );
      })}

      {addWorkspace && activeInstance && (
        <Suspense fallback={null}>
          <AddWorkspaceModal
            instance={activeInstance}
            open
            initialTab={addWorkspace}
            onClose={() => setAddWorkspace(null)}
            onCreated={(wsId) => {
              newChatFromOverview(wsId);
              void api.listWorkspaces(activeInstance).then(tree.setWorkspaces).catch(() => {});
            }}
            onJoined={(ws) => {
              // Goal and tasks of the other person are there already.
              if (ws) openWorkspaceInOverview(ws);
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
            title="Name this Klanker"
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
          onSessionRestored={(ws) => tree.refreshSessions(ws, defaultPersonaOf(ws))}
          voiceEnabled={voiceEnabled}
          onToggleVoice={voiceSupported ? toggleVoice : undefined}
          onVoiceChanged={() => {
            if (!activeInstance) return;
            void api.getCapabilities(activeInstance).then((c) => {
              setVoiceSupported(c.voice);
              setSttConfigured(c.sttConfigured);
              setSttReason(c.sttReason);
              setSttProvider(c.sttProvider ?? null);
              setSttStreaming(c.sttStreaming ?? null);
            });
          }}
          initialTab={settingsInitialTab}
          devicesInstance={devicesInst}
          onEnableLan={caps.spawn && devicesInst?.kind === "local" ? enableLan : undefined}
          onDevicesChanged={() => void inst.refreshInstances()}
          workspaces={tree.workspaces}
          onboardingHint={onboardingHandoff === "providers"
            ? "Set up a provider to power your Klanker — then continue."
            : null}
          onClose={() => {
            setSettingsOpen(false);
            if (onboardingHandoff === "providers") {
              setOnboardingHandoff("persona");
              setMainClientEditorOpen(true);
            }
          }}
          onSave={handleSaveSettings}
          onRestartStart={restartStartFlow}
          onProvidersChanged={refreshProviders}
          onMainClientNamed={(name) => setMainClient((cur) => ({ ...cur, name }))}
        />
        </Suspense>
      )}
      {personaEditor && activeInstance && (
        <Suspense fallback={null}>
          <PersonaEditorModal
            instance={activeInstance}
            workspace={personaEditor.ws}
            persona={personaEditor.persona}
            specialistScope={personaEditor.specialistScope}
            onSaved={() => tree.refreshPersonas(personaEditor.ws, { force: true })}
            onClose={() => setPersonaEditor(null)}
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
      {teamSheetWs && (
        <Suspense fallback={null}>
          <TeamStartSheet
            workspace={teamSheetWs}
            workspaceLabel={tree.workspaces.find((row) => row.id === teamSheetWs)?.label || teamSheetWs}
            agents={(tree.treePersonas[teamSheetWs] || []).map((row) => ({ ...row, name: personaVisibleLabel(row, row.id) }))}
            onClose={() => setTeamSheetWs("")}
            onNewAgent={() => { const ws = teamSheetWs; setTeamSheetWs(""); openPersonaNameStep(ws); }}
            onStart={startTeamFromSheet}
          />
        </Suspense>
      )}
      {shortcutsOpen && (
        <Suspense fallback={null}>
          <ShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
        </Suspense>
      )}
      <ToastStack toasts={toasts} onDismiss={dismissToast} />
      <Suspense fallback={null}><DialogHost /></Suspense>
    </div>
    </ActivityProvider>
  );
}
export default App;
