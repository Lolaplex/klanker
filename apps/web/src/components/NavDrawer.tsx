import { useEffect, useRef } from "react";
import type { ComponentProps, TouchEvent } from "react";
import { X } from "lucide-react";
import { KlankerList } from "./KlankerList";

type KlankerListProps = ComponentProps<typeof KlankerList>;

interface NavDrawerProps {
  open: boolean;
  onClose: () => void;
  /** Full KlankerList prop bundle — the drawer is secondary chrome around
   *  the existing 3-section Herder navigation tree, not a replacement. */
  listProps: KlankerListProps;
}

/** MAIN-3 on-demand navigation drawer. The wide KlankerList is no longer
 *  primary shell chrome — it slides in over the content on every viewport
 *  when the operator needs secondary navigation (sessions, personas,
 *  workspace tree, active missions) and closes on selection, Escape or
 *  backdrop click. Lazy-loaded by the shell so the entry bundle never pays
 *  for the tree. */
export function NavDrawer({ open, onClose, listProps }: NavDrawerProps) {
  const asideRef = useRef<HTMLDivElement>(null);
  const swipeRef = useRef<{ x: number; y: number } | null>(null);

  // Swipe-left closes the drawer on touch devices — same guard the static
  // sidebar used: dominant horizontal swipe, 60px minimum travel.
  const onTouchStart = (e: TouchEvent<HTMLDivElement>) => {
    const t = e.touches[0];
    swipeRef.current = t ? { x: t.clientX, y: t.clientY } : null;
  };
  const onTouchEnd = (e: TouchEvent<HTMLDivElement>) => {
    const start = swipeRef.current;
    swipeRef.current = null;
    const t = e.changedTouches[0];
    if (!start || !t) return;
    const dx = start.x - t.clientX;
    const dy = Math.abs(start.y - t.clientY);
    if (dx > 60 && dx > dy * 2) onClose();
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    const first = asideRef.current?.querySelector<HTMLElement>("button, [href]");
    first?.focus();
  }, [open]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50" data-testid="nav-drawer" role="dialog" aria-modal="true" aria-label="Navigation drawer">
      <div className="absolute inset-0 bg-black/70" data-testid="nav-drawer-backdrop" onClick={onClose} />
      <div
        ref={asideRef}
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
        className="absolute inset-y-0 left-0 flex max-w-[92vw] flex-col bg-main shadow-2xl animate-in slide-in-from-left duration-200"
      >
        <div className="relative flex min-h-0 flex-1 flex-col">
          <KlankerList {...listProps} />
          <button
            type="button"
            aria-label="Close navigation drawer"
            data-testid="nav-drawer-close"
            onClick={onClose}
            className="absolute right-1 top-1 z-10 flex h-8 w-8 items-center justify-center rounded-md text-ink-dim transition-colors hover:bg-hover hover:text-ink-primary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
}

export default NavDrawer;
