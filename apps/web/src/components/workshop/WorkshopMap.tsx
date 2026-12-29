import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ExternalLink,
  Globe2,
  HardDrive,
  Inbox,
  LayoutGrid,
  MessageSquarePlus,
  Monitor,
  Plus,
  Settings2,
  Share2,
  WifiOff,
  X,
} from "lucide-react";
import type { HubLink, WorkspaceRow, WsInboxPersona } from "../../types/klanker";
import { PersonaActivityAvatar } from "../PersonaActivityAvatar";
import { useContextMenu } from "../ui/ContextMenu";
import { t as tr } from "../../i18n";

/**
 * Workshop map (klanker workshop, docs/plans/klanker-workshop.md) — the home
 * surface: workspaces are placed objects on a floor divided into host
 * regions. Plates keep fixed positions (recognition over recall); dragging a
 * plate across a region edge is an orchestration verb (default_host), not
 * decoration. CUA object-action: click a plate → the menu of valid actions.
 */

export interface WorkshopPlatePos {
  x: number;
  y: number;
}

interface DragState {
  ws: string;
  fromX: number;
  fromY: number;
  x: number;
  y: number;
  moved: boolean;
}

const PLATE_W = 168;
const PLATE_H = 88;
const MAT_PAD = 16;
// Drop positions snap to the floor grid (.workshop-floor) so plates read
// as placed objects — the texture and the snap share one unit.
const GRID = 28;
const snapGrid = (v: number, min: number, max: number): number =>
  Math.max(min, Math.min(Math.round(v / GRID) * GRID, Math.floor(max / GRID) * GRID));

/** SELF is the region key for "this machine" — default_host "" / unset. */
const SELF_REGION = "__self__";

function loadPositions(key: string): Record<string, WorkshopPlatePos> {
  try {
    const raw = localStorage.getItem(key);
    const o = raw ? JSON.parse(raw) : {};
    return typeof o === "object" && o ? o : {};
  } catch {
    return {};
  }
}

function useViewportWidth(): number {
  const read = () => (typeof window === "undefined" ? 1024 : window.innerWidth || 1024);
  const [width, setWidth] = useState(read);
  useEffect(() => {
    const update = () => setWidth(read());
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return width;
}

function clampMobilePlateX(x: number, viewportWidth: number): number {
  const upper = Math.max(0, viewportWidth - PLATE_W - MAT_PAD);
  const lower = Math.min(MAT_PAD, upper);
  return Math.max(lower, Math.min(x, upper));
}

interface RegionDef {
  id: string;
  label: string;
  online: boolean;
  hub: boolean;
}

export interface WorkshopMapProps {
  workspaces: WorkspaceRow[];
  hubLinks: HubLink[];
  personaCounts: Record<string, Record<string, WsInboxPersona>>;
  /** Per-instance persistence key suffix (localStorage namespace). */
  storageKey: string;
  onOpen: (ws: string) => void;
  onNewChat: (ws: string) => void;
  onInbox: (ws: string) => void;
  onShare: (ws: string) => void;
  onSettings: (ws: string) => void;
  onArchive: (ws: string) => void;
  onNewWorkspace: () => void;
  onJoinWorkspace: () => void;
  /** PATCH default_host — `null` clears to this machine. */
  onAssignHost: (ws: string, hostId: string | null) => void;
  onClose: () => void;
}

export const WorkshopMap: React.FC<WorkshopMapProps> = ({
  workspaces,
  hubLinks,
  personaCounts,
  storageKey,
  onOpen,
  onNewChat,
  onInbox,
  onShare,
  onSettings,
  onArchive,
  onNewWorkspace,
  onJoinWorkspace,
  onAssignHost,
  onClose,
}) => {
  const { openMenu } = useContextMenu();
  const posKey = `klanker.workshop.map.${storageKey || "local"}`;
  const coachKey = "klanker.workshop.coachmark";

  const [positions, setPositions] = useState<Record<string, WorkshopPlatePos>>(() => loadPositions(posKey));
  const [drag, setDrag] = useState<DragState | null>(null);
  const [dropRegion, setDropRegion] = useState<string | null>(null);
  const [coachmark, setCoachmark] = useState(() => localStorage.getItem(coachKey) !== "done");
  const regionRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const viewportWidth = useViewportWidth();
  const narrowViewport = viewportWidth < 768;

  useEffect(() => {
    setPositions(loadPositions(posKey));
  }, [posKey]);

  const savePositions = useCallback(
    (next: Record<string, WorkshopPlatePos>) => {
      setPositions(next);
      try {
        localStorage.setItem(posKey, JSON.stringify(next));
      } catch {
        /* quota — positions stay session-only */
      }
    },
    [posKey]
  );

  // Regions: this machine + one dock per hub link + any default_host value
  // that matches no known dock (honest: the plate must land somewhere real).
  const regions = useMemo<RegionDef[]>(() => {
    const out: RegionDef[] = [{ id: SELF_REGION, label: "This machine", online: true, hub: false }];
    const known = new Set<string>();
    for (const link of hubLinks) {
      known.add(link.hub_id);
      out.push({ id: link.hub_id, label: link.label || link.hub_url, online: link.connected, hub: true });
    }
    for (const ws of workspaces) {
      const host = ws.default_host || "";
      if (host && !known.has(host)) {
        known.add(host);
        out.push({ id: host, label: host.slice(0, 14), online: false, hub: true });
      }
    }
    return out;
  }, [hubLinks, workspaces]);

  const regionOf = useCallback(
    (ws: WorkspaceRow): string => {
      const host = ws.default_host || "";
      return host || SELF_REGION;
    },
    []
  );

  const placed = useMemo(() => {
    const byRegion = new Map<string, { set: WorkspaceRow[]; mat: WorkspaceRow[] }>();
    for (const r of regions) byRegion.set(r.id, { set: [], mat: [] });
    for (const ws of workspaces) {
      const rid = regionOf(ws);
      const bucket = byRegion.get(rid) ?? byRegion.get(SELF_REGION)!;
      if (positions[ws.id]) bucket.set.push(ws);
      else bucket.mat.push(ws);
    }
    return byRegion;
  }, [regions, workspaces, positions, regionOf]);

  const countsOf = useCallback(
    (ws: string): { running: number; unread: number; open: number } => {
      const per = personaCounts[ws] || {};
      let running = 0, unread = 0, open = 0;
      for (const k of Object.keys(per)) {
        const c = per[k];
        running += c.running ?? 0;
        unread += c.unread ?? c.open ?? 0;
        open += c.open ?? 0;
      }
      return { running, unread, open };
    },
    [personaCounts]
  );

  const regionRect = (id: string): DOMRect | null => regionRefs.current[id]?.getBoundingClientRect() ?? null;

  const hitRegion = (clientX: number, clientY: number): string | null => {
    for (const r of regions) {
      const rect = regionRect(r.id);
      if (rect && clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom)
        return r.id;
    }
    return null;
  };

  // Drag: pointer-down on a plate records origin; >4px movement is a move,
  // a drop inside a different region is the assign verb (default_host).
  const onPlatePointerDown = (e: React.PointerEvent, ws: WorkspaceRow) => {
    if (e.button !== 0) return;
    const el = (e.currentTarget as HTMLElement).closest<HTMLElement>("[data-ws-plate]");
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const region = regionRefs.current[regionOf(ws)];
    if (!region) return;
    const rrect = region.getBoundingClientRect();
    const startX = positions[ws.id]?.x ?? rect.left - rrect.left + region.scrollLeft;
    const startY = positions[ws.id]?.y ?? rect.top - rrect.top + region.scrollTop;
    const grabDX = e.clientX - rect.left;
    const grabDY = e.clientY - rect.top;
    const ds: DragState = { ws: ws.id, fromX: e.clientX, fromY: e.clientY, x: startX, y: startY, moved: false };

    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - ds.fromX;
      const dy = ev.clientY - ds.fromY;
      if (!ds.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
      ds.moved = true;
      const host = hitRegion(ev.clientX, ev.clientY);
      const targetRegion = host ?? regionOf(ws);
      const tRect = regionRect(targetRegion);
      if (tRect) {
        const el0 = regionRefs.current[targetRegion];
        ds.x = snapGrid(ev.clientX - tRect.left + (el0?.scrollLeft ?? 0) - grabDX, MAT_PAD, tRect.width - PLATE_W - MAT_PAD);
        ds.y = snapGrid(ev.clientY - tRect.top + (el0?.scrollTop ?? 0) - grabDY, MAT_PAD, Math.max(tRect.height, 240) - PLATE_H - MAT_PAD);
      }
      setDropRegion(host);
      setDrag({ ...ds });
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDropRegion(null);
      setDrag(null);
      if (!ds.moved) return;
      const host = hitRegion(ev.clientX, ev.clientY);
      const current = regionOf(ws);
      if (host && host !== current) {
        // Crossing a region boundary IS the assign verb — position moves
        // into the new region at the drop point.
        savePositions({ ...positions, [ws.id]: { x: ds.x, y: ds.y } });
        onAssignHost(ws.id, host === SELF_REGION ? null : host);
      } else {
        savePositions({ ...positions, [ws.id]: { x: ds.x, y: ds.y } });
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const plateMenu = (e: { clientX: number; clientY: number; preventDefault: () => void; stopPropagation: () => void }, ws: WorkspaceRow) => {
    openMenu(e, [
      { id: "open", label: "Open", icon: <ExternalLink className="h-3.5 w-3.5" />, onSelect: () => onOpen(ws.id) },
      { id: "new-chat", label: "New chat", icon: <MessageSquarePlus className="h-3.5 w-3.5" />, onSelect: () => onNewChat(ws.id) },
      { id: "inbox", label: "Inbox", icon: <Inbox className="h-3.5 w-3.5" />, onSelect: () => onInbox(ws.id) },
      { id: "sep1", separator: true },
      { id: "share", label: "Share…", icon: <Share2 className="h-3.5 w-3.5" />, onSelect: () => onShare(ws.id) },
      { id: "host", label: `Runs on: ${hostLabel(ws)}`, icon: <Monitor className="h-3.5 w-3.5" />, disabled: true },
      { id: "sep2", separator: true },
      { id: "settings", label: "Settings", icon: <Settings2 className="h-3.5 w-3.5" />, onSelect: () => onSettings(ws.id) },
      { id: "archive", label: "Archive", icon: <Archive className="h-3.5 w-3.5" />, danger: true, onSelect: () => onArchive(ws.id) },
    ]);
  };

  const hostLabel = (ws: WorkspaceRow): string => {
    if (!ws.default_host) return "this machine";
    const link = hubLinks.find((l) => l.hub_id === ws.default_host);
    return link ? link.label || link.hub_url : ws.default_host;
  };

  const dismissCoachmark = () => {
    localStorage.setItem(coachKey, "done");
    setCoachmark(false);
  };

  // Plain functions, not components: a component made anew on every draw would
  // be mounted anew too, and the faces on it would report that without end.
  const renderPlate = (ws: WorkspaceRow, mat = false) => {
    const p = positions[ws.id];
    const c = countsOf(ws.id);
    const isDrag = drag?.ws === ws.id;
    const synced = ws.sync_policy && ws.sync_policy !== "local";
    const rawX = isDrag ? drag.x : p?.x ?? MAT_PAD;
    const rawY = isDrag ? drag.y : p?.y ?? MAT_PAD;
    const placedX = narrowViewport ? clampMobilePlateX(rawX, viewportWidth) : rawX;
    const style: React.CSSProperties = mat
      ? {}
      : isDrag
      ? { left: placedX, top: rawY, zIndex: 30 }
      : { left: placedX, top: rawY };
    return (
      <div
        data-ws-plate={ws.id}
        role="button"
        tabIndex={0}
        aria-label={`Workspace ${ws.label || ws.id}`}
        onPointerDown={(e) => onPlatePointerDown(e, ws)}
        onClick={(e) => {
          if (!drag) plateMenu(e, ws);
        }}
        onDoubleClick={() => onOpen(ws.id)}
        onKeyDown={(e) => {
          if (e.key === "Enter") onOpen(ws.id);
        }}
        style={style}
        className={`${mat ? "relative" : "absolute"} select-none cursor-grab active:cursor-grabbing group w-[168px] min-h-[88px] rounded-lg border bg-surface p-2.5 font-mono transition-colors ${
          isDrag ? "border-accent shadow-xl" : "border-strong hover:border-ink-muted shadow-sm"
        }`}
      >
        <div className="flex items-start gap-2">
          <PersonaActivityAvatar
            workspace={ws.id}
            personaId={ws.default_persona || "default"}
            personaName={ws.label || ws.id}
            session=""
            size={34}
            slot="sidebar"
          />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[12px] font-medium text-ink-primary leading-tight">{ws.label || ws.id}</div>
            <div className="truncate text-[10px] text-ink-dim leading-tight">{hostLabel(ws)}</div>
          </div>
          <div className="mt-0.5 flex shrink-0 items-center gap-1.5">
            {c.running > 0 && (
              <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" title={`${c.running} running`} />
            )}
            {synced && <Share2 className="h-3 w-3 text-ink-muted" aria-label={`sync ${ws.sync_policy}`} />}
            {ws.origin_host_id && <Globe2 className="h-3 w-3 text-ink-muted" aria-label="from a paired host" />}
          </div>
        </div>
        {(c.unread > 0 || c.running > 0) && (
          <div className="mt-1.5 flex items-center gap-2 text-[10px] text-ink-dim">
            {c.unread > 0 && <span className="rounded bg-elevated px-1 py-px text-amber-300">{c.unread} unread</span>}
            {c.running > 0 && <span className="text-emerald-400/90">{c.running} live</span>}
          </div>
        )}
      </div>
    );
  };

  const renderRegion = (def: RegionDef) => {
    const bucket = placed.get(def.id) ?? { set: [], mat: [] };
    const isDrop = dropRegion === def.id && drag && regionOf(workspaces.find((w) => w.id === drag.ws)!) !== def.id;
    return (
      <div
        ref={(el) => {
          regionRefs.current[def.id] = el;
        }}
        className={`relative min-h-[220px] overflow-y-visible md:flex-1 md:overflow-y-auto ${def.online ? "" : "opacity-75"}`}
      >
        <div
          className={`sticky top-0 z-20 flex items-center gap-2 border-b px-3 py-2 font-mono text-[11px] uppercase tracking-widest backdrop-blur ${
            isDrop ? "border-accent bg-accent/10 text-ink-primary" : "border-subtle bg-surface/80 text-ink-dim"
          }`}
        >
          {def.hub ? <HardDrive className="h-3.5 w-3.5" /> : <Monitor className="h-3.5 w-3.5" />}
          <span className="truncate">{def.label}</span>
          {!def.online && (
            <span className="ml-auto flex items-center gap-1 text-amber-300 normal-case tracking-normal">
              <WifiOff className="h-3 w-3" /> offline
            </span>
          )}
        </div>
        <div className="workshop-floor relative min-h-[180px]">
          {bucket.set.map((ws) => (
            <React.Fragment key={ws.id}>{renderPlate(ws)}</React.Fragment>
          ))}
          {/* plates being dragged render inside their CURRENT region */}
          {drag && regionOf(workspaces.find((w) => w.id === drag.ws)!) === def.id && (
            <div />
          )}
        </div>
        {(bucket.mat.length > 0 || def.id === SELF_REGION) && (
          <div className="border-t border-dashed border-subtle mx-3 mb-3">
            <div className="px-1 pt-2 pb-1 font-mono text-[10px] uppercase tracking-widest text-ink-dim">
              {def.id === SELF_REGION ? "arrival mat — drag a workspace up to place it" : "arrival mat"}
            </div>
            <div className="flex flex-wrap gap-3 p-1 pb-3">
              {bucket.mat.map((ws) => (
                <React.Fragment key={ws.id}>{renderPlate(ws, true)}</React.Fragment>
              ))}
              {def.id === SELF_REGION && (
                <>
                  <button
                    type="button"
                    onClick={onNewWorkspace}
                    className="flex w-[168px] min-h-[88px] flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-strong font-mono text-[11px] text-ink-dim hover:border-ink-muted hover:text-ink-primary"
                  >
                    <Plus className="h-4 w-4" /> New workspace
                  </button>
                  <button
                    type="button"
                    onClick={onJoinWorkspace}
                    className="flex w-[168px] min-h-[88px] flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-subtle font-mono text-[11px] text-ink-dim hover:border-ink-muted hover:text-ink-primary"
                  >
                    Join workspace
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-main">
      <div className="shrink-0 flex items-center gap-2 border-b border-subtle px-4 py-2">
        <LayoutGrid className="h-4 w-4 text-ink-dim" />
        <span className="font-mono text-[11px] uppercase tracking-widest text-ink-dim">{tr("Workshop")}</span>
        {coachmark && (
          <div className="ml-3 flex items-center gap-2 rounded-md border border-subtle bg-elevated px-2.5 py-1 font-mono text-[11px] text-ink-muted">
            Drag a workspace onto a machine to move where it runs — click a plate for its actions.
            <button type="button" onClick={dismissCoachmark} aria-label="Dismiss" className="text-ink-dim hover:text-ink-primary">
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
        <button
          type="button"
          onClick={onClose}
          className="ml-auto font-mono text-[11px] text-ink-dim hover:text-ink-primary"
        >
          Back to chat
        </button>
      </div>
      <div className="flex-1 flex min-h-0 flex-col overflow-y-auto md:flex-row md:overflow-visible" data-testid="workshop-regions">
        <div className="flex w-full min-w-0 shrink-0 flex-col border-b border-subtle md:flex-1 md:shrink md:border-b-0 md:border-r" data-testid="workshop-self-pane">
          {renderRegion(regions[0])}
        </div>
        <div className="flex w-full shrink-0 flex-col divide-y divide-subtle overflow-y-visible md:w-[300px] md:overflow-y-auto" data-testid="workshop-machine-dock">
          {regions.slice(1).map((def) => (
            <React.Fragment key={def.id}>{renderRegion(def)}</React.Fragment>
          ))}
          {regions.length === 1 && (
            <div className="p-4 font-mono text-[11px] leading-relaxed text-ink-dim">
              No paired machines. Pair a hub in Settings → Devices and its dock appears here — workspaces you drop on it
              run on that machine.
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
