/** Sidebar view/sort preferences (klanker#171 W21C): per-workspace,
 *  localStorage-persisted view mode, sort mode and custom drag orders. */

export type SidebarSortMode = "last_active" | "custom" | "name" | "channel";
export type SidebarViewMode = "grouped" | "flat";

export interface SidebarPrefs {
  view: SidebarViewMode;
  sort: SidebarSortMode;
  /** Custom Klanker (persona) drag order — ids in user-chosen sequence. */
  personaOrder: string[];
  /** Custom chat drag order — session/chat ids in user-chosen sequence.
   *  One array per workspace: in grouped view it orders rows inside each
   *  Klanker group, in All Chats view the whole flat list. */
  chatOrder: string[];
}

export const defaultSidebarPrefs = (): SidebarPrefs => ({
  view: "grouped",
  sort: "last_active",
  personaOrder: [],
  chatOrder: [],
});

const keyFor = (ws: string) => `klanker.sidebar.prefs.v1.${ws}`;

function ls(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadSidebarPrefs(ws: string): SidebarPrefs {
  const store = ls();
  const fallback = defaultSidebarPrefs();
  if (!store || !ws) return fallback;
  try {
    const raw = store.getItem(keyFor(ws));
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<SidebarPrefs>;
    return {
      view: parsed.view === "flat" ? "flat" : "grouped",
      sort:
        parsed.sort === "custom" || parsed.sort === "name" || parsed.sort === "channel"
          ? parsed.sort
          : "last_active",
      personaOrder: Array.isArray(parsed.personaOrder)
        ? parsed.personaOrder.filter((x): x is string => typeof x === "string")
        : [],
      chatOrder: Array.isArray(parsed.chatOrder)
        ? parsed.chatOrder.filter((x): x is string => typeof x === "string")
        : [],
    };
  } catch {
    return fallback;
  }
}

export function saveSidebarPrefs(ws: string, prefs: SidebarPrefs): void {
  const store = ls();
  if (!store || !ws) return;
  try {
    store.setItem(keyFor(ws), JSON.stringify(prefs));
  } catch {
    /* quota/private mode — prefs are a convenience, never a hard failure */
  }
}

export const timeMs = (iso: string | undefined): number => {
  if (!iso) return 0;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : 0;
};

/** Generic ordered-by-custom-list merge: ids present in `order` first (in
 *  that sequence), then everything else by timestamp desc, then label A–Z.
 *  No item is ever lost, new items append deterministically. */
export function applyOrder<T>(
  items: readonly T[],
  order: readonly string[],
  idOf: (item: T) => string,
  tsOf: (item: T) => number,
  labelOf: (item: T) => string,
): T[] {
  const rank = new Map(order.map((id, i) => [id, i]));
  return [...items].sort((a, b) => {
    const ra = rank.get(idOf(a));
    const rb = rank.get(idOf(b));
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    const dt = tsOf(b) - tsOf(a);
    if (dt !== 0) return dt;
    return labelOf(a).localeCompare(labelOf(b));
  });
}

export function sortByMode<T>(
  items: readonly T[],
  mode: SidebarSortMode,
  order: readonly string[],
  idOf: (item: T) => string,
  tsOf: (item: T) => number,
  labelOf: (item: T) => string,
): T[] {
  if (mode === "name") {
    return [...items].sort((a, b) => labelOf(a).localeCompare(labelOf(b)));
  }
  if (mode === "custom") {
    return applyOrder(items, order, idOf, tsOf, labelOf);
  }
  return [...items].sort((a, b) => {
    const dt = tsOf(b) - tsOf(a);
    if (dt !== 0) return dt;
    return labelOf(a).localeCompare(labelOf(b));
  });
}

/** Merge a reorder gesture into the persisted order: the visible ids in
 *  their new sequence first, then any previously saved ids that are not
 *  currently visible (so nothing is lost when rows are filtered away). */
export function reorderIds(
  visibleIds: readonly string[],
  dragId: string,
  targetId: string,
  edge: "top" | "bottom",
  savedOrder: readonly string[],
): string[] {
  const rest = visibleIds.filter((id) => id !== dragId);
  const at = rest.indexOf(targetId);
  const insertAt = at < 0 ? rest.length : edge === "top" ? at : at + 1;
  const next = [...rest.slice(0, insertAt), dragId, ...rest.slice(insertAt)];
  const remainder = savedOrder.filter((id) => !next.includes(id));
  return [...next, ...remainder];
}

/** Pointer-Y → insertion edge relative to the row's vertical midpoint. */
export function dropEdge(clientY: number, rect: { top: number; height: number }): "top" | "bottom" {
  return clientY < rect.top + rect.height / 2 ? "top" : "bottom";
}
