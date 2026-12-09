import { useEffect, useRef } from "react";

interface BackDismissEntry {
  id: number;
  close: () => void;
  closed: boolean;
  popped: boolean;
  removed: boolean;
}

const entries: BackDismissEntry[] = [];
let nextId = 1;
let suppressPopstate = 0;
let listenerInstalled = false;

function narrowMobileViewport(): boolean {
  try {
    if (typeof window === "undefined") return false;
    if (typeof window.matchMedia === "function" && window.matchMedia("(max-width: 767px)").matches) return true;
    return window.innerWidth < 768;
  } catch {
    return false;
  }
}

function detachAt(index: number): BackDismissEntry | undefined {
  const [entry] = entries.splice(index, 1);
  if (entry) entry.removed = true;
  return entry;
}

function traverseBack(count: number): void {
  if (count <= 0 || typeof window === "undefined") return;
  suppressPopstate += 1;
  try {
    window.history.go(-count);
  } catch {
    suppressPopstate = Math.max(0, suppressPopstate - 1);
  }
}

/** Remove a contiguous run of already-closed markers at the top of the
 *  overlay stack and traverse past them in one history jump. Keeping closed
 *  non-top entries in the array is what makes out-of-order UI closes exact:
 *  an upper open overlay still owns the markers above it, while a closed run
 *  underneath is popped together when that upper overlay closes. */
function reconcileClosedTop(): void {
  let count = 0;
  while (entries.length && entries[entries.length - 1].closed) {
    detachAt(entries.length - 1);
    count += 1;
  }
  traverseBack(count);
}

function onPopstate(): void {
  if (suppressPopstate > 0) {
    suppressPopstate -= 1;
    return;
  }
  const top = entries[entries.length - 1];
  if (!top) return;
  if (!top.closed) {
    detachAt(entries.length - 1);
    top.popped = true;
    top.close();
  }
  // The traversal landed on any closed marker directly below. Skip that
  // contiguous ghost run now rather than charging the user one dead Back.
  reconcileClosedTop();
}

function ensureListener(): void {
  if (listenerInstalled || typeof window === "undefined") return;
  listenerInstalled = true;
  window.addEventListener("popstate", onPopstate);
}

/**
 * LIFO browser/Android-back dismissal for mobile overlays. Every open overlay
 * owns one same-URL marker. Back consumes that marker and closes only the
 * topmost overlay; UI-driven closes traverse exactly the contiguous marker
 * run they own and suppress the resulting popstate so the overlay below is
 * not closed accidentally. Desktop history is untouched unless enabled.
 */
export function useBackDismiss(
  open: boolean,
  onClose: () => void,
  opts?: { enabled?: boolean },
): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const entryRef = useRef<BackDismissEntry | null>(null);
  const active = open && (opts?.enabled ?? narrowMobileViewport());

  useEffect(() => {
    if (!active) {
      entryRef.current = null;
      return;
    }
    ensureListener();
    let entry = entryRef.current;
    if (!entry || entry.removed) {
      entry = {
        id: nextId++,
        close: () => closeRef.current(),
        closed: false,
        popped: false,
        removed: false,
      };
      entries.push(entry);
      try {
        window.history.pushState({ klankerBackDismiss: entry.id }, "");
      } catch {
        const index = entries.indexOf(entry);
        if (index >= 0) detachAt(index);
        return;
      }
      entryRef.current = entry;
    } else {
      // React StrictMode replays setup immediately after its probe cleanup.
      // Reviving the existing entry keeps exactly one marker instead of
      // queueing a Back traversal into the replacement marker.
      entry.closed = false;
    }
    const owned = entry;
    return () => {
      if (owned.removed) return;
      owned.closed = true;
      queueMicrotask(() => {
        if (owned.removed || !owned.closed) return;
        if (entryRef.current === owned) entryRef.current = null;
        reconcileClosedTop();
      });
    };
  }, [active]);
}

export function backDismissDepth(): number {
  return entries.length;
}

export function resetBackDismissForTests(): void {
  entries.splice(0);
  suppressPopstate = 0;
}
