import { useEffect, useRef } from "react";

export interface LongPressPoint {
  x: number;
  y: number;
}

export interface LongPressHandlers {
  onPointerDown: (e: React.PointerEvent) => void;
  onPointerMove: (e: React.PointerEvent) => void;
  onPointerUp: (e: React.PointerEvent) => void;
  onPointerCancel: (e: React.PointerEvent) => void;
  onClickCapture: (e: React.MouseEvent) => void;
}

interface PressState<T> {
  meta: T;
  x: number;
  y: number;
  pointerId: number;
  timer: ReturnType<typeof setTimeout> | null;
}

/** Window in ms after a recognized long-press during which the trailing
 *  click is swallowed — browsers fire click right after pointerup. */
const SUPPRESS_WINDOW_MS = 1200;

/**
 * Reusable touch/pen long-press binding factory (W25): one hook instance per
 * list, `bind(meta)` per row. Fires after `ms` (default 500), cancels on
 * moves beyond `moveTolerance` px (default 10), on pointerup/cancel and on a
 * second touch. Press state lives in refs, so mid-press re-renders never lose
 * an active press. A recognized long-press suppresses the click that follows
 * pointerup (capture phase) so the row underneath does not activate.
 */
export function useLongPress<T>(
  onLongPress: (meta: T, point: LongPressPoint) => void,
  { ms = 500, moveTolerance = 10 }: { ms?: number; moveTolerance?: number } = {},
): (meta: T) => LongPressHandlers {
  const stateRef = useRef<PressState<T> | null>(null);
  const suppressUntilRef = useRef(0);
  const cbRef = useRef(onLongPress);
  cbRef.current = onLongPress;

  const clearPress = () => {
    const st = stateRef.current;
    if (st?.timer) clearTimeout(st.timer);
    stateRef.current = null;
  };

  useEffect(() => {
    const cancelOnScroll = () => {
      const st = stateRef.current;
      if (st?.timer) clearTimeout(st.timer);
      stateRef.current = null;
    };
    window.addEventListener("scroll", cancelOnScroll, true);
    return () => window.removeEventListener("scroll", cancelOnScroll, true);
  }, []);

  return (meta: T): LongPressHandlers => ({
    onPointerDown: (e) => {
      suppressUntilRef.current = 0;
      if (e.pointerType !== "touch" && e.pointerType !== "pen") return;
      if (e.isPrimary === false || stateRef.current) {
        // second finger cancels the active press instead of re-arming
        clearPress();
        return;
      }
      const st: PressState<T> = {
        meta,
        x: e.clientX,
        y: e.clientY,
        pointerId: e.pointerId,
        timer: null,
      };
      st.timer = setTimeout(() => {
        stateRef.current = null;
        suppressUntilRef.current = Date.now() + SUPPRESS_WINDOW_MS;
        cbRef.current(st.meta, { x: st.x, y: st.y });
      }, ms);
      stateRef.current = st;
    },
    onPointerMove: (e) => {
      const st = stateRef.current;
      if (!st || e.pointerId !== st.pointerId) return;
      if (Math.abs(e.clientX - st.x) > moveTolerance || Math.abs(e.clientY - st.y) > moveTolerance) {
        clearPress();
      }
    },
    onPointerUp: (e) => {
      if (stateRef.current && e.pointerId === stateRef.current.pointerId) clearPress();
    },
    onPointerCancel: () => clearPress(),
    onClickCapture: (e) => {
      if (Date.now() < suppressUntilRef.current) {
        suppressUntilRef.current = 0;
        e.preventDefault();
        e.stopPropagation();
      }
    },
  });
}
