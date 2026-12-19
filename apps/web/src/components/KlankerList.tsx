import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  Archive,
  Check,
  ChevronRight,
  Copy,
  CopyPlus,
  Download,
  FileJson,
  GitBranch,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Settings2,
  Share2,
  X,
} from "lucide-react";
import { WorkspaceHosts, WorkspaceRow } from "../types/klanker";
import { KlankerMark } from "./KlankerMark";
import { wsSyncBadge } from "../wsTree";
import { personaVisibleLabel } from "../firstPersona";
import { useContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { isCoarsePointer } from "./ui/AdaptivePopover";
import { WorkspaceSwitcherFooter } from "./WorkspaceSwitcherFooter";
import { PullToRefreshIndicator } from "./PullToRefreshIndicator";
import { usePullToRefresh } from "../hooks/usePullToRefresh";
import { PersonaAvatar } from "./PersonaAvatar";
import { currentFace, manifestFor, subscribeLooks, type BlockLook, type PersonaPicture } from "../activity/appearance";
import { formatRelativeTime, newestSession } from "../sidebarTime";
import { isSessionUnread } from "../readState";
import { isFilterableOrigin, isInternalOrigin, originSearchText, originShortLabel, sessionOrigin } from "../sessionOrigin";
import {
  defaultSidebarPrefs,
  dropEdge,
  loadSidebarPrefs,
  reorderIds,
  saveSidebarPrefs,
  sortByMode,
  timeMs,
  type SidebarPrefs,
} from "../sidebarPrefs";
import { loadContinuumMode, saveContinuumMode } from "../services/continuumMode";

const ContinuumSessionLane = React.lazy(() => import("./ContinuumSessionLane"));

export interface SessionRow {
  chatId: string;
  session: string;
  label: string;
  pending: boolean;
  host?: string;
  branch?: string;
  repo?: string;
  wip_unpushed?: boolean;
  last_active?: string;
  last_message?: string;
  last_role?: "user" | "assistant";
  created_at?: string;
  kind?: string;
  ephemeral?: boolean;
  mission?: boolean;
  parent_session?: string;
  channel?: string;
  /** Relay-stamped unified-history origin channel (agents-relay). Wins over
   *  the legacy `channel` field when both are present. */
  origin_channel?: string;
}

export interface PersonaRow {
  id: string;
  name?: string;
  role?: string;
  unread?: number;
  appearance?: BlockLook;
  avatar?: PersonaPicture | null;
}

export interface SessionFocusTarget {
  nonce: number;
  ws: string;
  persona: string;
  id: string;
}

export interface SidebarAttentionRow {
  ws: string;
  personaId: string;
  personaName: string;
  chatId: string;
  session: string;
  label: string;
  state: "waiting-for-user" | "running";
}

interface KlankerListProps {
  workspaces: WorkspaceRow[];
  wsHostsOf: (ws: string) => WorkspaceHosts | undefined;
  personasOf: (ws: string) => PersonaRow[] | undefined;
  sessionRowsOf: (ws: string, persona: string) => SessionRow[] | undefined;
  sessionsLoadingByPersona?: Record<string, boolean>;
  selWs: string;
  selPersona: string;
  openChatId: string | null;
  width: number;
  collapsed: boolean;
  onResize: (width: number) => void;
  onToggleCollapse: () => void;
  onExpandWs: (ws: string) => void;
  onExpandPersona: (ws: string, persona: string) => void;
  onSelectChat: (ws: string, persona: string, chatId: string) => void;
  onSelectPersona?: (ws: string, persona: string) => void;
  onNewChat: (ws: string, persona: string) => void;
  onDeleteChat: (ws: string, persona: string, row: SessionRow) => void;
  onRenameChat?: (ws: string, persona: string, row: SessionRow, title: string) => void;
  onPrefetchSession?: (ws: string, persona: string, session: string) => void;
  onForkChat?: (ws: string, persona: string, row: SessionRow) => void;
  onExportChat?: (ws: string, persona: string, row: SessionRow, format: "md" | "json") => void;
  onCopyChat?: (ws: string, persona: string, row: SessionRow, format: "md" | "json") => void;
  onCopySessionId?: (ws: string, persona: string, row: SessionRow) => void;
  onNewWorkspace: () => void;
  onJoinWorkspace?: () => void;
  onDeleteWorkspace: (ws: string) => void;
  onWorkspaceSettings: (ws: string) => void;
  onWorkspaceShare?: (ws: string) => void;
  onNewPersona: (ws: string) => void;
  onDeletePersona: (ws: string, persona: string) => void;
  onEditPersona?: (ws: string, persona: string) => void;
  onSelectWorkspace?: (ws: string) => void;
  onOpenPalette?: () => void;
  focusSession?: SessionFocusTarget | null;
  /** Replaces the empty-workspace line. Used when the relay is up but too
   * old to list workspaces, so the sidebar does not say "no workspaces yet". */
  emptyNote?: string;
  /** True while the managed serve is still booting and no workspace rows
   * (cached or live) exist yet — renders a calm loading state instead of
   * the genuine empty state. */
  loading?: boolean;
  /** Refresh workspaces/personas/sessions. Mobile pull-to-refresh uses it;
   *  absent in tests and dense desktop surfaces. */
  onRefresh?: () => void | Promise<void>;
  /** Rows are the whitelisted offline metadata projection, not live relay
   *  data. Renders the explicit cache badge and suppresses creation affordances. */
  offlineCached?: boolean;
  /** Small status dot for one session row. Absent in tests that do not
   *  mount the activity provider. */
  sessionActivity?: (row: { workspace: string; personaId: string; personaName: string; session: string }) => React.ReactNode;
  /** Live persona contact avatar. Tests omit it and get the quiet static fallback. */
  personaAvatar?: (row: {
    workspace: string;
    personaId: string;
    personaName: string;
    session: string;
    size: number;
    appearance?: BlockLook;
    avatar?: PersonaPicture | null;
  }) => React.ReactNode;
  /** Client read-state oracle; injectable so tests can control timestamps. */
  sessionUnread?: (ws: string, persona: string, row: SessionRow) => boolean;
  openSessionKey?: string;
  attentionRows?: SidebarAttentionRow[];
}

const match = (q: string, ...parts: (string | undefined)[]) => !q || parts.some((p) => (p || "").toLowerCase().includes(q));
const iconClass = "h-3 w-3";
const QUIET_LOOK: BlockLook = { seed: 1, hue: 0, eye: 1 };

const StaticPersonaAvatar: React.FC<{ ws: string; persona: PersonaRow; size: number }> = ({ ws, persona, size }) => {
  const face = useSyncExternalStore(
    subscribeLooks,
    () => currentFace(ws, persona.id),
    () => currentFace(ws, persona.id),
  );
  const look = face?.appearance ?? persona.appearance ?? QUIET_LOOK;
  const effectiveFace = face ?? (persona.appearance || persona.avatar !== undefined ? { appearance: look, avatar: persona.avatar ?? null } : null);
  return <PersonaAvatar state="idle" look={look} size={size} slot="sidebar" allowSleep={false} manifest={manifestFor(effectiveFace, look)} animate={false} />;
};

/** Compact, accessible origin-channel pill for session rows (Phase 2.3
 *  unified session history). Short labels (TG/DC/ACP/CRON/CLI/…) keep the
 *  row compact; hidden below 340px viewport width so a 320px mobile layout
 *  never crowds the chat title. */
export const OriginChannelPill: React.FC<{ origin: string }> = ({ origin }) => (
  <span
    className="shrink-0 whitespace-nowrap rounded-full border border-strong px-1.5 text-[8px] leading-3 text-ink-dim max-[340px]:hidden"
    title={`via ${origin}`}
    aria-label={`Origin: ${origin}`}
    data-channel-pill={origin}
  >
    {originShortLabel(origin)}
  </span>
);

const SessionLoadingRows: React.FC = () => (
  <div className="flex shrink-0 flex-col gap-1 px-2 py-1" data-testid="sessions-loading" aria-live="polite">
    <span className="font-mono text-[10px] text-ink-dim">Loading chats…</span>
    <span className="h-5 animate-pulse rounded-md bg-surface" />
    <span className="h-5 animate-pulse rounded-md bg-surface/70" />
  </div>
);

/** Sidebar: one active workspace, compact single-line Klanker rows,
 *  focused thread expansion, and a bottom workspace switcher. */
const KlankerListBase: React.FC<KlankerListProps> = (props) => {
  const {
    workspaces, wsHostsOf, personasOf, sessionRowsOf, sessionsLoadingByPersona, selWs, selPersona, openChatId,
    width, collapsed, onResize, onToggleCollapse, onExpandWs, onExpandPersona, onSelectChat,
    onSelectPersona, onNewChat, onDeleteChat, onRenameChat, onPrefetchSession, onForkChat, onExportChat, onCopyChat, onCopySessionId,
    onNewWorkspace, onJoinWorkspace, onDeleteWorkspace, onWorkspaceSettings, onWorkspaceShare, onNewPersona,
    onDeletePersona, onEditPersona, onSelectWorkspace, onOpenPalette, focusSession, emptyNote, loading = false,
    onRefresh,
    offlineCached = false,
    sessionActivity, personaAvatar, sessionUnread, openSessionKey, attentionRows = [],
  } = props;
  const [expandedPersonaId, setExpandedPersonaId] = useState(selPersona || "");
  // Personas that have opened at least once keep their drawer mounted so the
  // grid-rows collapse animates; never-opened cards skip the session DOM.
  const openedPersonas = useRef(new Set<string>());
  const [query, setQuery] = useState("");
  const [originFilter, setOriginFilter] = useState("");
  const [renaming, setRenaming] = useState("");
  const [renameText, setRenameText] = useState("");
  const [isDragging, setIsDragging] = useState(false);
  const [highlightRow, setHighlightRow] = useState("");
  const [prefs, setPrefs] = useState<SidebarPrefs>(defaultSidebarPrefs);
  const [continuumEnabled, setContinuumEnabled] = useState(loadContinuumMode);
  const dragRef = useRef<{ kind: "persona" | "chat"; id: string } | null>(null);
  const [draggingKey, setDraggingKey] = useState("");
  const [dropIndicator, setDropIndicator] = useState<{ kind: "persona" | "chat"; id: string; edge: "top" | "bottom" } | null>(null);
  const resizing = useRef(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [desktopViewport, setDesktopViewport] = useState(() => typeof window === "undefined" || window.innerWidth >= 768);
  const [coarsePointer, setCoarsePointer] = useState(() => isCoarsePointer());
  const sidebarPull = usePullToRefresh(() => onRefresh?.(), { enabled: !desktopViewport && Boolean(onRefresh) });
  const expandWsRef = useRef(onExpandWs);
  const expandPersonaRef = useRef(onExpandPersona);
  const selectWorkspaceRef = useRef(onSelectWorkspace);
  expandWsRef.current = onExpandWs;
  expandPersonaRef.current = onExpandPersona;
  selectWorkspaceRef.current = onSelectWorkspace;
  const { openMenu } = useContextMenu();

  const activeWs = workspaces.find((w) => w.id === selWs) ?? workspaces[0] ?? null;
  const activeWsId = activeWs?.id || "";
  const activeWsIdRef = useRef(activeWsId);
  activeWsIdRef.current = activeWsId;

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(pointer: coarse)");
    const sync = () => setCoarsePointer(media.matches);
    sync();
    media.addEventListener?.("change", sync);
    return () => media.removeEventListener?.("change", sync);
  }, []);

  useEffect(() => {
    const syncViewport = () => setDesktopViewport(window.innerWidth >= 768);
    syncViewport();
    window.addEventListener("resize", syncViewport);
    return () => window.removeEventListener("resize", syncViewport);
  }, []);

  useEffect(() => {
    if (!activeWsId) return;
    expandWsRef.current(activeWsId);
    if (selPersona) {
      openedPersonas.current.add(selPersona);
      setExpandedPersonaId(selPersona);
      expandPersonaRef.current(activeWsId, selPersona);
    }
  }, [activeWsId, selPersona]);

  // Sidebar view/sort preferences live per workspace (klanker#171 W21C).
  useEffect(() => {
    setPrefs(loadSidebarPrefs(activeWsId));
    setDropIndicator(null);
    dragRef.current = null;
    setDraggingKey("");
    setOriginFilter("");
  }, [activeWsId]);

  const updatePrefs = (mutate: (cur: SidebarPrefs) => SidebarPrefs) => {
    setPrefs((cur) => {
      const next = mutate(cur);
      if (activeWsId) saveSidebarPrefs(activeWsId, next);
      return next;
    });
  };

  const toggleContinuum = () => {
    const next = !continuumEnabled;
    saveContinuumMode(next);
    setContinuumEnabled(next);
  };

  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (!resizing.current) return;
      onResize(Math.max(208, Math.min(420, e.clientX)));
    };
    const up = () => {
      resizing.current = false;
      setIsDragging(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, [onResize]);

  useEffect(() => {
    if (!focusSession) return;
    if (focusSession.ws !== activeWsIdRef.current) selectWorkspaceRef.current?.(focusSession.ws);
    openedPersonas.current.add(focusSession.persona);
    setExpandedPersonaId(focusSession.persona);
    expandWsRef.current(focusSession.ws);
    expandPersonaRef.current(focusSession.ws, focusSession.persona);
    const started = Date.now();
    let clearRing = 0;
    const poll = window.setInterval(() => {
      const hit = Array.from(document.querySelectorAll<HTMLElement>("[data-session-row]")).find((el) =>
        el.dataset.ws === focusSession.ws &&
        el.dataset.persona === focusSession.persona &&
        (el.dataset.session === focusSession.id || el.dataset.chat === focusSession.id)
      );
      if (hit) {
        window.clearInterval(poll);
        if (typeof hit.scrollIntoView === "function") hit.scrollIntoView({ behavior: "smooth", block: "nearest" });
        const rowKey = hit.dataset.rowKey || "";
        setHighlightRow(rowKey);
        clearRing = window.setTimeout(() => setHighlightRow(""), 1800);
      } else if (Date.now() - started > 1800) {
        window.clearInterval(poll);
      }
    }, 80);
    return () => {
      window.clearInterval(poll);
      if (clearRing) window.clearTimeout(clearRing);
    };
  }, [focusSession]);

  const q = query.trim().toLowerCase();
  // Max tracks the viewport so an enlarged sidebar plus the workbench rail
  // can never squeeze the chat column to zero on the 800px-min window.
  const widthClasses = collapsed
    ? "md:w-[52px] md:min-w-[52px] md:max-w-[52px]"
    : "md:w-[var(--sidebar-width)] md:min-w-[208px] md:max-w-[min(420px,30vw)]";
  const iconMode = collapsed && desktopViewport;
  const actionIconCell = "flex h-11 w-11 shrink-0 items-center justify-center text-ink-secondary md:h-8 md:w-8";

  const personaFor = (ws: string) => (ws === activeWsId && selPersona ? selPersona : personasOf(ws)?.[0]?.id || "default");

  const startRename = (ws: string, persona: string, row: SessionRow) => {
    if (!onRenameChat) return;
    setRenaming(`${ws}:${persona}:${row.chatId}`);
    setRenameText(row.label);
  };

  const prefetchTimer = useRef<number | null>(null);
  useEffect(() => () => {
    if (prefetchTimer.current !== null) window.clearTimeout(prefetchTimer.current);
  }, []);
  const schedulePrefetch = (ws: string, persona: string, row: SessionRow, immediate = false) => {
    if (!onPrefetchSession || !row.session || row.chatId === openChatId) return;
    if (prefetchTimer.current !== null) window.clearTimeout(prefetchTimer.current);
    if (immediate) {
      onPrefetchSession(ws, persona, row.session);
      return;
    }
    prefetchTimer.current = window.setTimeout(() => {
      prefetchTimer.current = null;
      onPrefetchSession(ws, persona, row.session);
    }, 120);
  };

  const workspaceMenuItems = (w: WorkspaceRow): ContextMenuItem[] => [
    { id: "new-chat", label: "New chat", icon: <Plus className={iconClass} />, onSelect: () => onNewChat(w.id, personaFor(w.id)) },
    { id: "new-persona", label: "New Klanker", icon: <Plus className={iconClass} />, onSelect: () => onNewPersona(w.id) },
    { id: "workspace-settings", label: "Workspace settings", icon: <Settings2 className={iconClass} />, onSelect: () => onWorkspaceSettings(w.id) },
    { id: "share-invite", label: "Share / Invite", icon: <Share2 className={iconClass} />, disabled: !onWorkspaceShare, onSelect: () => onWorkspaceShare?.(w.id) },
    { id: "workspace-separator", separator: true },
    {
      id: "archive-workspace",
      label: w.is_home ? "Archive workspace (move Home first)" : "Archive workspace",
      icon: <Archive className={iconClass} />,
      danger: true,
      disabled: !!w.is_home,
      onSelect: () => onDeleteWorkspace(w.id),
    },
  ];

  const personaMenuItems = (ws: string, persona: PersonaRow): ContextMenuItem[] => [
    { id: "new-chat", label: "New chat", icon: <Plus className={iconClass} />, onSelect: () => onNewChat(ws, persona.id) },
    { id: "edit-persona", label: "Edit Klanker", icon: <Pencil className={iconClass} />, disabled: !onEditPersona, onSelect: () => onEditPersona?.(ws, persona.id) },
    { id: "persona-separator", separator: true },
    { id: "archive-persona", label: "Archive Klanker", icon: <Archive className={iconClass} />, danger: true, onSelect: () => onDeletePersona(ws, persona.id) },
  ];

  const sessionMenuItems = (ws: string, persona: string, row: SessionRow): ContextMenuItem[] => [
    { id: "open-chat", label: "Open chat", icon: <ChevronRight className={iconClass} />, onSelect: () => onSelectChat(ws, persona, row.chatId) },
    { id: "rename-inline", label: "Rename inline", icon: <Pencil className={iconClass} />, disabled: !onRenameChat, onSelect: () => startRename(ws, persona, row) },
    { id: "fork-session", label: "Fork session", icon: <CopyPlus className={iconClass} />, disabled: !onForkChat, onSelect: () => onForkChat?.(ws, persona, row) },
    { id: "export-markdown", label: "Export Markdown", icon: <Download className={iconClass} />, disabled: !onExportChat, onSelect: () => onExportChat?.(ws, persona, row, "md") },
    { id: "export-json", label: "Export JSON", icon: <FileJson className={iconClass} />, disabled: !onExportChat, onSelect: () => onExportChat?.(ws, persona, row, "json") },
    { id: "copy-markdown", label: "Copy as Markdown", icon: <Copy className={iconClass} />, disabled: !onCopyChat, onSelect: () => onCopyChat?.(ws, persona, row, "md") },
    { id: "copy-json", label: "Copy as JSON", icon: <Copy className={iconClass} />, disabled: !onCopyChat, onSelect: () => onCopyChat?.(ws, persona, row, "json") },
    { id: "copy-session-id", label: "Copy Session ID", icon: <Copy className={iconClass} />, disabled: !onCopySessionId, onSelect: () => onCopySessionId?.(ws, persona, row) },
    { id: "session-separator", separator: true },
    { id: "delete-chat", label: "Delete chat", icon: <X className={iconClass} />, danger: true, onSelect: () => onDeleteChat(ws, persona, row) },
  ];

  const activePersonas = activeWs ? personasOf(activeWs.id) : undefined;
  const rowsFor = (personaId: string) =>
    (activeWs ? sessionRowsOf(activeWs.id, personaId) : undefined)?.filter((s) => !isInternalOrigin(sessionOrigin(s)));
  const sessionsLoadingFor = (ws: string, personaId: string) => Boolean(sessionsLoadingByPersona?.[`${ws} ${personaId}`]);

  // Unified session history (Phase 2.3): the relay stamps `origin_channel`
  // on session rows. The effective origin falls back to the legacy `channel`
  // wire field; search matches the raw channel and its short label (typing
  // `tg`, `discord` or `cron` finds those sessions), and compact filter
  // pills appear once multiple distinct origins exist in the list.
  const renderOriginPill = (s: SessionRow) => {
    const origin = sessionOrigin(s);
    if (!origin || origin === "web" || origin === "local" || isInternalOrigin(origin)) return null;
    return <OriginChannelPill origin={origin} />;
  };
  const passesOriginFilter = (s: SessionRow) => !originFilter || sessionOrigin(s) === originFilter;
  const distinctOrigins = (() => {
    if (!activeWs) return [] as string[];
    const seen = new Set<string>();
    for (const p of activePersonas || []) {
      for (const s of rowsFor(p.id) || []) {
        const o = sessionOrigin(s);
        if (isFilterableOrigin(o)) seen.add(o);
      }
    }
    return [...seen].sort();
  })();
  const sessionQueryMatch = (s: SessionRow, extra: (string | undefined)[] = []) =>
    match(q, s.label, s.session, s.branch, s.repo, s.host, s.last_message, originSearchText(sessionOrigin(s)), ...extra);

  const personaMatches = (p: PersonaRow) => {
    if (!activeWs) return true;
    const rows = rowsFor(p.id) || [];
    if (originFilter && !rows.some((s) => passesOriginFilter(s))) return false;
    if (!q) return true;
    return match(q, activeWs.label, activeWs.id, p.name, p.id, p.role) || rows.some((s) => passesOriginFilter(s) && sessionQueryMatch(s));
  };
  const visiblePersonas = (activePersonas || []).filter(personaMatches);

  // Sort Klanker contacts by the workspace sort mode (default: last chatted).
  const personaTs = (p: PersonaRow) =>
    (rowsFor(p.id) || []).reduce((best, s) => Math.max(best, timeMs(s.last_active)), 0);
  const sortedPersonas = sortByMode(
    visiblePersonas,
    prefs.sort,
    prefs.personaOrder,
    (p) => p.id,
    personaTs,
    (p) => personaVisibleLabel(p),
  );
  const activeSessionsLoading = Boolean(activeWs && sortedPersonas.some((p) => sessionsLoadingFor(activeWs.id, p.id)));
  // Channel-major ordering: rows group by origin channel (alphabetical,
  // unknown channel last), newest first inside each group. Applied to
  // session rows only — personas have no channel axis and fall back to
  // recency when the mode is picked.
  const channelKey = (ch: string | undefined) => (ch || "\uffff").toLowerCase();
  const byChannel = <T,>(rows: T[], chan: (r: T) => string | undefined, idTs: (r: T) => number, lbl: (r: T) => string) =>
    [...rows].sort((a, b) => {
      const ca = channelKey(chan(a)), cb = channelKey(chan(b));
      if (ca !== cb) return ca.localeCompare(cb);
      const dt = idTs(b) - idTs(a);
      return dt !== 0 ? dt : lbl(a).localeCompare(lbl(b));
    });
  const sortSessionRows = (rows: SessionRow[]) =>
    prefs.sort === "channel"
      ? byChannel(rows, (s) => s.channel, (s) => timeMs(s.last_active), (s) => s.label)
      : sortByMode(rows, prefs.sort, prefs.chatOrder, (s) => s.chatId, (s) => timeMs(s.last_active), (s) => s.label);

  // Stacked-Klanker layout: the expanded Klanker pins open in the grouped
  // view (no search), so short lists stay compact and long lists scroll
  // inside their own chat lane instead of pushing siblings offscreen.
  const pinExpandedPersona = Boolean(
    activeWs &&
    prefs.view !== "flat" &&
    !q &&
    expandedPersonaId &&
    sortedPersonas.some((p) => p.id === expandedPersonaId),
  );

  // All Chats flat view: one row per session across every Klanker, badges
  // for all participating Klankers (multi-Klanker sessions dedupe by session).
  interface FlatChatRow {
    key: string;
    session: string;
    row: SessionRow;
    personas: PersonaRow[];
  }
  /** The persona whose chats fill the sessions region in grouped view. Its
   *  card pins above the chat list; the rest dock at the bottom. */

  const flatChatRows: FlatChatRow[] = (() => {
    if (!activeWs) return [];
    const bySession = new Map<string, FlatChatRow>();
    for (const p of sortedPersonas) {
      if (!personaMatches(p)) continue;
      for (const s of rowsFor(p.id) || []) {
        if (!passesOriginFilter(s)) continue;
        if (q && !match(q, activeWs.label, activeWs.id, p.name, p.id, s.label, s.session, s.branch, s.repo, s.host, s.last_message, originSearchText(sessionOrigin(s)))) continue;
        const key = s.session || s.chatId;
        const existing = bySession.get(key);
        if (existing) {
          if (!existing.personas.some((x) => x.id === p.id)) existing.personas.push(p);
          if (timeMs(s.last_active) > timeMs(existing.row.last_active)) existing.row = s;
        } else {
          bySession.set(key, { key, session: s.session, row: s, personas: [p] });
        }
      }
    }
    const rows = [...bySession.values()];
    return prefs.sort === "channel"
      ? byChannel(rows, (r) => r.row.channel, (r) => timeMs(r.row.last_active), (r) => r.row.label)
      : sortByMode(rows, prefs.sort, prefs.chatOrder, (r) => r.row.chatId, (r) => timeMs(r.row.last_active), (r) => r.row.label);
  })();

  // HTML5 drag & drop reordering (Omnus-style 2px accent insertion line).
  const clearDrag = () => {
    dragRef.current = null;
    setDraggingKey("");
    setDropIndicator(null);
  };
  const dragStartProps = (kind: "persona" | "chat", id: string) => ({
    draggable: !coarsePointer,
    onDragStart: (e: React.DragEvent) => {
      e.stopPropagation();
      dragRef.current = { kind, id };
      setDraggingKey(`${kind}:${id}`);
      try {
        e.dataTransfer?.setData("text/plain", id);
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      } catch { /* jsdom */ }
    },
    onDragEnd: clearDrag,
  });
  const dropTargetProps = (kind: "persona" | "chat", id: string, visibleIds: string[]) => ({
    onDragOver: (e: React.DragEvent) => {
      const drag = dragRef.current;
      if (!drag || drag.kind !== kind || drag.id === id) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      } catch { /* jsdom */ }
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      setDropIndicator({ kind, id, edge: dropEdge(e.clientY, rect) });
    },
    onDrop: (e: React.DragEvent) => {
      const drag = dragRef.current;
      if (!drag || drag.kind !== kind) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const edge = dropEdge(e.clientY, rect);
      if (drag.id !== id) {
        if (kind === "persona") {
          const next = reorderIds(visibleIds, drag.id, id, edge, prefs.personaOrder);
          updatePrefs((cur) => ({ ...cur, personaOrder: next, sort: "custom" }));
        } else {
          const next = reorderIds(visibleIds, drag.id, id, edge, prefs.chatOrder);
          updatePrefs((cur) => ({ ...cur, chatOrder: next, sort: "custom" }));
        }
      }
      clearDrag();
    },
  });
  const indicatorLine = (kind: "persona" | "chat", id: string) =>
    dropIndicator && dropIndicator.kind === kind && dropIndicator.id === id ? dropIndicator.edge : null;
  const dropLine = (edge: "top" | "bottom") => (
    <div
      aria-hidden
      data-drop-indicator={edge}
      className={`pointer-events-none absolute left-1 right-1 z-10 flex items-center ${edge === "top" ? "-top-px" : "-bottom-px"}`}
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent shadow-[0_0_4px] shadow-accent" />
      <span className="h-0.5 flex-1 rounded-full bg-accent shadow-[0_0_4px] shadow-accent" />
    </div>
  );

  const derivedOpenSessionKey = (() => {
    if (openSessionKey !== undefined) return openSessionKey;
    if (!activeWs || !openChatId) return "";
    for (const p of activePersonas || []) {
      const hit = (rowsFor(p.id) || []).find((row) => row.chatId === openChatId);
      if (hit?.session) return `${activeWs.id}::${hit.session}`;
    }
    return "";
  })();
  const unreadRow = (ws: string, persona: string, row: SessionRow) =>
    sessionUnread ? sessionUnread(ws, persona, row) : isSessionUnread(ws, row.session, row.last_active, derivedOpenSessionKey);

  const newestFor = (personaId: string) => newestSession(rowsFor(personaId));

  const selectPersonaContact = (ws: string, persona: PersonaRow) => {
    setExpandedPersonaId(persona.id);
    onExpandPersona(ws, persona.id);
    if (onSelectPersona) {
      onSelectPersona(ws, persona.id);
      return;
    }
    const newest = newestFor(persona.id);
    if (newest) onSelectChat(ws, persona.id, newest.chatId);
    else onNewChat(ws, persona.id);
  };

  const activatePersona = (ws: string, persona: PersonaRow, forceSelect = false) => {
    const selected = selWs === ws && selPersona === persona.id;
    if (forceSelect || !selected) {
      selectPersonaContact(ws, persona);
      return;
    }
    setExpandedPersonaId((cur) => {
      const next = cur === persona.id ? "" : persona.id;
      if (next) {
        openedPersonas.current.add(persona.id);
        onExpandPersona(ws, persona.id);
      }
      return next;
    });
  };

  const contactAvatar = (ws: string, p: PersonaRow, size: number) => {
    const newest = newestFor(p.id);
    const name = personaVisibleLabel(p);
    if (personaAvatar) {
      return personaAvatar({
        workspace: ws,
        personaId: p.id,
        personaName: name,
        session: newest?.session || "",
        size,
        appearance: p.appearance,
        avatar: p.avatar ?? null,
      });
    }
    return <StaticPersonaAvatar ws={ws} persona={p} size={size} />;
  };

  const renderSession = (ws: string, p: PersonaRow, s: SessionRow, groupIds: string[] = []) => {
    const chatSelected = openChatId === s.chatId;
    const rowKey = `${ws}:${p.id}:${s.chatId}`;
    const highlighted = highlightRow === rowKey;
    const unread = unreadRow(ws, p.id, s);
    const time = formatRelativeTime(s.last_active);
    const edge = indicatorLine("chat", s.chatId);
    return (
      <div
        key={s.chatId}
        data-session-row="true"
        data-sidebar-item="chat"
        data-row-key={rowKey}
        data-ws={ws}
        data-persona={p.id}
        data-session={s.session}
        data-chat={s.chatId}
        onContextMenu={(e) => openMenu(e, sessionMenuItems(ws, p.id, s))}
        onPointerEnter={() => schedulePrefetch(ws, p.id, s)}
        onPointerDown={() => schedulePrefetch(ws, p.id, s, true)}
        onFocus={() => schedulePrefetch(ws, p.id, s)}
        {...dragStartProps("chat", s.chatId)}
        {...dropTargetProps("chat", s.chatId, groupIds)}
        className={`group/session relative flex shrink-0 items-center rounded-md transition-colors ${chatSelected ? "bg-elevated" : "hover:bg-hover"} ${highlighted ? "ring-1 ring-accent/60" : ""} ${draggingKey === `chat:${s.chatId}` ? "opacity-40" : ""}`}
      >
        {edge && dropLine(edge)}
        {renaming === rowKey ? (
          <form className="flex min-h-8 flex-1 items-center gap-1 px-2 py-1.5 font-mono text-[11px] leading-normal" data-testid="rename-session-form" onSubmit={(e) => { e.preventDefault(); onRenameChat?.(ws, p.id, s, renameText.trim()); setRenaming(""); }}>
            <input autoFocus value={renameText} onChange={(e) => setRenameText(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { setRenameText(s.label); setRenaming(""); } }} aria-label="Rename chat" className="min-w-0 flex-1 appearance-none border-0 border-b border-strong bg-transparent px-0 py-0 font-mono text-[11px] leading-normal text-ink-primary outline-none" />
            <button type="submit" aria-label="Save chat title" className="inline-flex h-5 w-5 items-center justify-center text-ink-dim hover:text-ink-primary"><Check className="h-3 w-3" /></button>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => onSelectChat(ws, p.id, s.chatId)}
            onDoubleClick={() => startRename(ws, p.id, s)}
            title={s.host ? `${s.session} · @${s.host}` : s.session}
            className={`flex min-h-11 min-w-0 flex-1 flex-col justify-center gap-0.5 rounded-md px-2 py-1.5 text-left font-mono text-[11px] md:min-h-8 ${chatSelected ? "text-ink-primary" : "text-ink-secondary"}`}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              {sessionActivity && s.session ? sessionActivity({
                workspace: ws,
                personaId: p.id,
                personaName: personaVisibleLabel(p),
                session: s.session,
              }) : null}
              <span className="sidebar-label-choreo min-w-0 flex-1 truncate">{s.label}</span>
              {renderOriginPill(s)}
              {time && <span className="shrink-0 text-[9px] text-ink-dim">{time}</span>}
              {unread && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" title="Unread reply" data-unread-dot="true" />}
              {s.wip_unpushed && <span className="shrink-0 rounded-full bg-accent px-1 text-[8px] uppercase text-accent-ink" title="unpushed work">wip</span>}
            </span>
            {(s.branch || s.repo) && <span className="sidebar-label-choreo flex min-w-0 items-center gap-1 text-[9px] text-ink-dim"><GitBranch className="h-2.5 w-2.5 shrink-0" /><span className="truncate">{s.branch || "no branch"}{s.repo ? ` · ${s.repo.split("/").pop()}` : ""}</span></span>}
          </button>
        )}
        <button
          type="button"
          aria-label={`Actions for ${s.label}`}
          title="Chat actions"
          onClick={(e) => openMenu(e, sessionMenuItems(ws, p.id, s))}
          className="mr-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center self-center rounded-md text-ink-dim opacity-100 transition-opacity hover:bg-hover hover:text-ink-primary md:h-8 md:w-8 md:opacity-0 md:group-hover/session:opacity-100 md:group-focus-within/session:opacity-100"
        >
          <MoreHorizontal className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  };

  const renderPersona = (p: PersonaRow) => {
    if (!activeWs) return null;
    const ws = activeWs.id;
    const selected = selWs === ws && selPersona === p.id;
    const expanded = q ? true : expandedPersonaId === p.id;
    const allRows = rowsFor(p.id);
    const filteredRows = (allRows || []).filter((s) => passesOriginFilter(s) && (!q || match(q, activeWs.label, activeWs.id, p.name, p.id, s.label, s.session, s.branch, s.repo, s.host, s.last_message, originSearchText(sessionOrigin(s)))));
    const continuumLane = continuumEnabled && !q;
    const rows = sortSessionRows(filteredRows);
    const visibleRowCount = rows.length;
    const newest = newestSession(allRows);
    const unreadChat = Boolean(newest && unreadRow(ws, p.id, newest));
    const handoffCount = p.unread ?? 0;
    const personaEdge = indicatorLine("persona", p.id);
    const pinnedActive = pinExpandedPersona && expanded && p.id === expandedPersonaId;
    const hasScrollableFloor = pinnedActive && visibleRowCount >= 3;
    return (
      <div
        key={p.id}
        data-sidebar-item="persona"
        data-persona-id={p.id}
        data-expanded={expanded ? "true" : undefined}
        data-stacked-persona={pinExpandedPersona ? (pinnedActive ? "active" : "docked") : "flat"}
        className={`relative ${pinnedActive ? `flex flex-initial flex-col ${hasScrollableFloor ? "min-h-[168px]" : "min-h-0"}` : "shrink-0"} ${draggingKey === `persona:${p.id}` ? "opacity-40" : ""}`}
        onContextMenu={(e) => openMenu(e, personaMenuItems(ws, p))}
        {...dragStartProps("persona", p.id)}
        {...dropTargetProps("persona", p.id, sortedPersonas.map((x) => x.id))}
      >
        {personaEdge && dropLine(personaEdge)}
        <div className={`group/persona mx-1.5 my-0.5 flex shrink-0 items-center rounded-lg transition-colors ${selected ? "bg-elevated text-ink-primary" : "text-ink-secondary hover:bg-hover"}`}>
          <button
            type="button"
            onClick={() => activatePersona(ws, p)}
            title={personaVisibleLabel(p)}
            className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left md:min-h-9"
          >
            <span className="relative shrink-0">
              {contactAvatar(ws, p, 24)}
            </span>
            <span className={`min-w-0 flex-1 truncate font-mono text-[12px] ${selected || unreadChat || handoffCount ? "font-medium text-ink-primary" : "text-ink-secondary"}`}>
              {personaVisibleLabel(p)}
            </span>
            {(unreadChat || handoffCount > 0) && (
              <span className="flex shrink-0 items-center gap-1">
                {unreadChat && <span className="h-2 w-2 rounded-full bg-accent" title="Unread reply" data-unread-dot="true" />}
                {handoffCount > 0 && <span className="min-w-4 rounded-full bg-accent px-1 text-center font-mono text-[9px] text-accent-ink" title="open/running handoffs">{handoffCount}</span>}
              </span>
            )}
          </button>
          <button
            type="button"
            aria-label={`Actions for ${personaVisibleLabel(p)}`}
            title="Klanker actions"
            onClick={(e) => openMenu(e, personaMenuItems(ws, p))}
            className="mr-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-ink-dim opacity-100 transition-opacity hover:bg-hover hover:text-ink-primary md:h-8 md:w-8 md:opacity-0 md:group-hover/persona:opacity-100 md:group-focus-within/persona:opacity-100"
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>
        </div>
        {/* Chats open in an animated drawer under the card — scrolls internally
            only once the list exceeds the cap; the sidebar itself scrolls
            only when the Klanker list overflows. */}
        <div
          className={`grid transition-[grid-template-rows] duration-200 ease-out ${expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}
          data-sessions-drawer={expanded ? "open" : "closed"}
        >
          <div className="min-h-0 overflow-hidden">
            {(expanded || openedPersonas.current.has(p.id)) && (
              <div
                data-persona-chat-scroll={pinnedActive ? "true" : undefined}
                className={`ml-6 mr-1.5 mb-1.5 mt-0.5 flex max-h-72 flex-col gap-0.5 overflow-y-auto overscroll-y-contain border-l border-subtle pl-2.5 ${pinnedActive ? `${hasScrollableFloor ? "min-h-[120px]" : "min-h-0"} flex-initial pr-1` : ""}`}
              >
                {!offlineCached && <button type="button" onClick={() => onNewChat(ws, p.id)} className="shrink-0 rounded-md px-2 py-1.5 text-left font-mono text-[11px] text-ink-muted hover:bg-hover hover:text-ink-primary">+ new chat</button>}
                {continuumLane ? (
                  <React.Suspense fallback={null}>
                    <ContinuumSessionLane
                      ws={ws}
                      persona={p}
                      rows={filteredRows}
                      sortRows={sortSessionRows}
                      renderSession={renderSession}
                    />
                  </React.Suspense>
                ) : rows.map((s) => renderSession(ws, p, s, rows.map((r) => r.chatId)))}
                {allRows === undefined && (sessionsLoadingFor(ws, p.id) ? <SessionLoadingRows /> : <div className="px-2 py-1 font-mono text-[11px] text-ink-dim">…</div>)}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  };

  const renderIconPersona = (p: PersonaRow) => {
    if (!activeWs) return null;
    const ws = activeWs.id;
    const selected = selWs === ws && selPersona === p.id;
    const newest = newestFor(p.id);
    const unreadChat = Boolean(newest && unreadRow(ws, p.id, newest));
    return (
      <button
        key={p.id}
        type="button"
        onClick={() => activatePersona(ws, p, true)}
        title={personaVisibleLabel(p)}
        aria-label={`Klanker ${personaVisibleLabel(p)}`}
        className={`relative flex h-10 w-10 items-center justify-center rounded-lg transition-colors ${selected ? "bg-elevated ring-1 ring-strong" : "hover:bg-hover"}`}
      >
        {contactAvatar(ws, p, 32)}
        {unreadChat && <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-accent" title="Unread reply" data-unread-dot="true" />}
      </button>
    );
  };

  // All Chats flat view row: chat row with Klanker avatar/name badges for
  // every participating Klanker (single- and multi-Klanker sessions).
  const renderFlatChat = (row: FlatChatRow) => {
    if (!activeWs) return null;
    const ws = activeWs.id;
    const s = row.row;
    const primary = row.personas[0];
    const chatSelected = openChatId === s.chatId;
    const time = formatRelativeTime(s.last_active);
    const unread = unreadRow(ws, primary.id, s);
    const edge = indicatorLine("chat", s.chatId);
    return (
      <div
        key={row.key}
        data-session-row="true"
        data-sidebar-item="chat"
        data-flat-chat="true"
        data-ws={ws}
        data-session={s.session}
        data-chat={s.chatId}
        onContextMenu={(e) => openMenu(e, sessionMenuItems(ws, primary.id, s))}
        {...dragStartProps("chat", s.chatId)}
        {...dropTargetProps("chat", s.chatId, flatChatRows.map((r) => r.row.chatId))}
        className={`group/session relative mx-1 flex items-center rounded-md transition-colors ${chatSelected ? "bg-elevated" : "hover:bg-hover"} ${draggingKey === `chat:${s.chatId}` ? "opacity-40" : ""}`}
      >
        {edge && dropLine(edge)}
        <button
          type="button"
          onClick={() => onSelectChat(ws, primary.id, s.chatId)}
          className={`flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-[11px] ${chatSelected ? "text-ink-primary" : "text-ink-secondary"}`}
        >
          <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
            <span className="flex min-w-0 items-center gap-1.5">
              {unread && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" data-unread-dot="true" />}
              <span className="sidebar-label-choreo min-w-0 flex-1 truncate">{s.label}</span>
              {renderOriginPill(s)}
              {time && <span className="shrink-0 text-[9px] text-ink-dim">{time}</span>}
            </span>
            <span className="flex min-w-0 items-center gap-1" data-flat-badges="true">
              {row.personas.map((persona) => (
                <span
                  key={persona.id}
                  data-klanker-badge={persona.id}
                  className="flex min-w-0 items-center gap-1 rounded-full border border-subtle bg-surface py-px pl-px pr-1.5 text-[9px] text-ink-muted"
                >
                  {contactAvatar(ws, persona, 12)}
                  <span className="max-w-20 truncate">{personaVisibleLabel(persona)}</span>
                </span>
              ))}
            </span>
          </span>
        </button>
        <button
          type="button"
          aria-label={`Actions for ${s.label}`}
          title="Chat actions"
          onClick={(e) => openMenu(e, sessionMenuItems(ws, primary.id, s))}
          className="mr-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center self-center rounded-md text-ink-dim opacity-100 transition-opacity hover:bg-hover hover:text-ink-primary md:h-8 md:w-8 md:opacity-0 md:group-hover/session:opacity-100 md:group-focus-within/session:opacity-100"
        >
          <MoreHorizontal className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  };

  // Sidebar background right-click menu: view/sort radios (checkmarked) plus
  // quick actions. Opens only on empty space — item rows stopPropagation via
  // their own openMenu, and the target guard catches the rest.
  const backgroundMenuItems = (): ContextMenuItem[] => {
    const check = (on: boolean) =>
      on ? <Check className="h-3 w-3" data-testid="menu-check" /> : <span className="h-3 w-3" />;
    const items: ContextMenuItem[] = [
      { id: "view-grouped", label: "Grouped by Klanker", icon: check(prefs.view === "grouped"), onSelect: () => updatePrefs((cur) => ({ ...cur, view: "grouped" })) },
      { id: "view-flat", label: "All Chats", icon: check(prefs.view === "flat"), onSelect: () => updatePrefs((cur) => ({ ...cur, view: "flat" })) },
      { id: "sep-1", separator: true },
      { id: "sort-channel", label: "Channel", icon: check(prefs.sort === "channel"), onSelect: () => updatePrefs((cur) => ({ ...cur, sort: "channel" })) },
      { id: "sort-last-active", label: "Last chatted", icon: check(prefs.sort === "last_active"), onSelect: () => updatePrefs((cur) => ({ ...cur, sort: "last_active" })) },
      { id: "sort-custom", label: "Custom (drag order)", icon: check(prefs.sort === "custom"), onSelect: () => updatePrefs((cur) => ({ ...cur, sort: "custom" })) },
      { id: "sort-name", label: "Name (A–Z)", icon: check(prefs.sort === "name"), onSelect: () => updatePrefs((cur) => ({ ...cur, sort: "name" })) },
    ];
    if (activeWs) {
      items.push(
        { id: "sep-2", separator: true },
        { id: "collapse-all", label: "Collapse all", onSelect: () => setExpandedPersonaId("") },
      );
    }
    return items;
  };

  const onBackgroundContextMenu = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest("[data-sidebar-item], [data-session-row], button, a, input, form, textarea, select")) return;
    openMenu(e, backgroundMenuItems());
  };

  return (
    <aside
      data-testid={collapsed ? "sidebar-collapsed" : "klanker-sidebar"}
      data-collapsed={collapsed ? "true" : "false"}
      aria-label="Workspace navigation"
      style={{
        "--sidebar-width": `${width}px`,
        transition: isDragging ? "none" : "width 0.34s cubic-bezier(0.22, 1, 0.36, 1), min-width 0.34s cubic-bezier(0.22, 1, 0.36, 1), max-width 0.34s cubic-bezier(0.22, 1, 0.36, 1)",
      } as React.CSSProperties}
      className={`sidebar-shell-motion relative h-full w-[80vw] max-w-72 ${widthClasses} shrink-0 flex flex-col border-r border-subtle bg-main select-none overflow-hidden`}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        onPointerDown={(e) => {
          resizing.current = true;
          setIsDragging(true);
          e.preventDefault();
        }}
        className={`absolute -right-1 top-0 z-20 hidden h-full w-2 cursor-col-resize md:block hover:bg-strong ${collapsed ? "md:hidden" : ""}`}
      />

      <div className="flex h-full min-h-0 flex-col">
        <div
          className="flex h-11 shrink-0 items-center border-b border-subtle"
          data-testid="sidebar-logo-bar"
          onContextMenu={(e) => openMenu(e, backgroundMenuItems())}
        >
          <button
            type="button"
            onClick={onToggleCollapse}
            title={desktopViewport ? (iconMode ? "Expand sidebar (Ctrl/⌘ B)" : "Collapse sidebar (Ctrl/⌘ B)") : "Close navigation"}
            aria-label={desktopViewport ? (iconMode ? "Expand sidebar" : "Collapse sidebar") : "Close navigation"}
            className="flex h-11 min-w-0 flex-1 items-center outline-none transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong md:w-full"
          >
            <span className="flex h-11 w-[52px] shrink-0 items-center justify-center">
              <KlankerMark size={26} className="shrink-0" />
            </span>
          </button>
          {!desktopViewport ? (
            <button
              type="button"
              onClick={onToggleCollapse}
              title="Close navigation"
              aria-label="Close navigation"
              className="flex h-11 min-h-[44px] w-11 min-w-[44px] shrink-0 items-center justify-center text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary md:hidden"
            >
              <X className="h-4 w-4" />
            </button>
          ) : null}
        </div>

        <div className="shrink-0 border-b border-subtle px-2 py-1.5">
          <div className={`flex ${iconMode ? "flex-col items-center" : "items-center"} gap-1`}>
            <div className={`sidebar-action-surface flex h-11 items-center rounded-md border border-subtle bg-elevated md:h-8 ${iconMode ? "w-9" : "min-w-0 flex-1"}`}>
              <button
                type="button"
                onClick={() => {
                  if (iconMode) onOpenPalette?.();
                  else searchInputRef.current?.focus();
                }}
                title={iconMode ? "Search (⌘K)" : "Filter sidebar"}
                aria-label={iconMode ? "Search" : "Focus sidebar filter"}
                className={`${actionIconCell} rounded-l-md transition-colors hover:text-ink-primary`}
              >
                <Search className="h-3.5 w-3.5" />
              </button>
              <div className="sidebar-reveal-choreo min-w-0 flex-1 pr-2">
                <input
                  ref={searchInputRef}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search chats…"
                  aria-label="Filter sidebar"
                  className="h-11 w-full min-w-0 border-0 bg-transparent px-0 py-0 font-mono text-[11px] text-ink-primary outline-none placeholder-ink-dim md:h-8"
                />
              </div>
            </div>
            <button
              type="button"
              onClick={() => activeWs && onNewChat(activeWs.id, selPersona || activePersonas?.[0]?.id || "default")}
              title="New chat"
              aria-label="New chat"
              disabled={!activeWs}
              className="sidebar-action-surface flex h-11 w-11 shrink-0 items-center justify-center rounded-md border border-subtle bg-elevated text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary disabled:opacity-50 md:h-8 md:w-8"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={toggleContinuum}
              title={continuumEnabled ? "Continuum Mode on — group side threads as missions" : "Continuum Mode off — show every thread"}
              aria-label="Toggle Continuum Mode"
              aria-pressed={continuumEnabled}
              data-testid="continuum-mode-toggle"
              className={`sidebar-action-surface flex h-11 w-11 shrink-0 items-center justify-center rounded-md border font-mono text-[15px] transition-colors md:h-8 md:w-8 ${continuumEnabled ? "border-accent bg-accent text-accent-ink" : "border-subtle bg-elevated text-ink-secondary hover:border-strong hover:bg-hover hover:text-ink-primary"}`}
            >
              ∞
            </button>
          </div>
          {/* Origin-channel filter chips grow only for meaningful external
              channels. Web/local/delegate never become noisy chips. */}
          {!iconMode && distinctOrigins.length >= 1 && (
            <div className="mt-1 flex flex-wrap items-center gap-1" data-testid="origin-filter-pills" role="group" aria-label="Filter by origin channel">
              <button
                type="button"
                aria-pressed={!originFilter}
                aria-label="Filter by origin: All"
                title="Filter by origin: All"
                data-origin-filter=""
                onClick={() => setOriginFilter("")}
                className={`whitespace-nowrap rounded-full border px-2 py-px font-mono text-[9px] leading-4 transition-colors ${!originFilter ? "border-accent bg-accent text-accent-ink" : "border-strong text-ink-dim hover:text-ink-primary"}`}
              >
                All
              </button>
              {distinctOrigins.map((origin) => {
                const active = originFilter === origin;
                return (
                  <button
                    key={origin}
                    type="button"
                    aria-pressed={active}
                    aria-label={`Filter by origin: ${originShortLabel(origin)}`}
                    title={`Filter by origin: ${originShortLabel(origin)}`}
                    data-origin-filter={origin}
                    onClick={() => setOriginFilter(active ? "" : origin)}
                    className={`whitespace-nowrap rounded-full border px-2 py-px font-mono text-[9px] leading-4 transition-colors ${active ? "border-accent bg-accent text-accent-ink" : "border-strong text-ink-dim hover:text-ink-primary"}`}
                  >
                    {originShortLabel(origin)}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {iconMode ? (
          <div className="flex min-h-0 flex-1 flex-col items-center gap-1 overflow-y-auto overscroll-y-contain py-2">
            {visiblePersonas.map(renderIconPersona)}
          </div>
        ) : (
          <div
            className="flex min-h-0 flex-1 flex-col"
            data-sidebar-scroll="true"
            onContextMenu={onBackgroundContextMenu}
          >
            {offlineCached && (
              <div className="mx-1.5 mb-1 mt-1 shrink-0 rounded-md border border-amber-500/50 px-2 py-1 font-mono text-[9px] uppercase tracking-wider text-amber-500" data-testid="sidebar-offline-cached">
                OFFLINE · CACHED
              </div>
            )}
            {attentionRows.length > 0 && !q && (
              <div className="mx-1.5 mb-1 mt-1 shrink-0 rounded-lg border border-subtle bg-surface px-2 py-1.5">
                <div className="pb-1 font-mono text-[9px] uppercase tracking-wider text-ink-dim">
                  {attentionRows.some((row) => row.state === "waiting-for-user") ? "needs attention" : "active"}
                </div>
                <div className="flex flex-col gap-0.5">
                  {attentionRows.map((row) => (
                    <button
                      key={`${row.state}:${row.session}`}
                      type="button"
                      onClick={() => onSelectChat(row.ws, row.personaId, row.chatId)}
                      className="flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left font-mono text-[10px] text-ink-secondary hover:bg-hover hover:text-ink-primary"
                    >
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${row.state === "waiting-for-user" ? "bg-accent" : "bg-ink-dim"}`} />
                      <span className="shrink-0 text-ink-primary">{row.personaName}</span>
                      <span className="min-w-0 flex-1 truncate text-ink-muted">{row.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Klankers stay one list; an expanded card opens its chats in a
                drawer below it which scrolls internally only once it exceeds
                the cap — the whole list scrolls only when personas overflow. */}
            <div
              ref={sidebarPull.ref}
              className="flex flex-1 flex-col overflow-y-auto overscroll-y-contain py-1"
              data-klankers-scroll="true"
              {...sidebarPull.bind}
            >
              <PullToRefreshIndicator distance={sidebarPull.distance} armed={sidebarPull.armed} refreshing={sidebarPull.refreshing} />
              {/* Step 3 slot: collapsible Project cards render above persona contacts. */}
              {!activeWs && loading && !q && (
                <div className="px-3 py-2" data-testid="sidebar-loading">
                  <p className="font-mono text-[11px] text-ink-dim">starting Klanker…</p>
                  <div className="mt-2 flex flex-col gap-1.5">
                    <div className="h-6 animate-pulse rounded-md bg-surface" />
                    <div className="h-6 animate-pulse rounded-md bg-surface" />
                  </div>
                </div>
              )}
              {!activeWs && !(loading && !q) && <p className={`px-3 py-2 font-mono text-[11px] ${!q && emptyNote ? "text-red-400" : "text-ink-dim"}`}>{q ? "no matches" : emptyNote || "no workspaces yet — create one."}</p>}
              {activeWs && visiblePersonas.length === 0 && <p className="px-3 py-2 font-mono text-[11px] text-ink-dim">{q ? "no matches" : activePersonas === undefined ? "…" : "no Klankers yet"}</p>}
              {activeWs && prefs.view === "flat" && !q && (
                <div data-testid="all-chats-view" className="flex flex-col gap-px">
                  {flatChatRows.map(renderFlatChat)}
                  {flatChatRows.length === 0 && visiblePersonas.length > 0 && (
                    activeSessionsLoading ? <SessionLoadingRows /> : <p className="px-3 py-2 font-mono text-[11px] text-ink-dim">no chats yet</p>
                  )}
                </div>
              )}
              {activeWs && (prefs.view !== "flat" || q) && sortedPersonas.map(renderPersona)}
              {activeWs && prefs.view !== "flat" && !q && !offlineCached && (
                <button
                  type="button"
                  onClick={() => onNewPersona(activeWs.id)}
                  className="mx-1.5 mt-1 mb-1 flex w-[calc(100%-0.75rem)] shrink-0 items-center gap-1 rounded-md px-2.5 py-1.5 text-left font-mono text-[11px] text-ink-muted hover:bg-hover hover:text-ink-primary"
                >
                  <Plus className="h-3 w-3" /> new Klanker
                </button>
              )}
              {/* Fill remaining height so empty space below the rows stays a
                  right-clickable sidebar background target. */}
              <div className="min-h-8 flex-1" data-sidebar-emptyspace="true" aria-hidden />
            </div>
          </div>
        )}

        <WorkspaceSwitcherFooter
          workspaces={workspaces}
          activeWs={activeWs}
          badgeOf={(w) => wsSyncBadge(w, wsHostsOf(w.id))}
          iconMode={iconMode}
          onSwitchWorkspace={(ws) => {
            onSelectWorkspace?.(ws);
            onExpandWs(ws);
          }}
          onNewWorkspace={onNewWorkspace}
          onJoinWorkspace={onJoinWorkspace}
          onWorkspaceSettings={onWorkspaceSettings}
          onWorkspaceShare={onWorkspaceShare}
          onWorkspaceMenu={(e, w) => openMenu(e, workspaceMenuItems(w))}
        />
      </div>
    </aside>
  );
};

export const KlankerList = React.memo(KlankerListBase);
