import { useCallback, useRef, useState } from "react";
import type { TouchEvent as ReactTouchEvent } from "react";
import { hapticTap } from "../lib/haptics";

export interface PullToRefreshOptions {
  threshold?: number;
  maxDistance?: number;
  enabled?: boolean;
}

export interface PullToRefreshController {
  ref: (node: HTMLElement | null) => void;
  distance: number;
  armed: boolean;
  refreshing: boolean;
  bind: {
    onTouchStart: (event: ReactTouchEvent<HTMLElement>) => void;
    onTouchMove: (event: ReactTouchEvent<HTMLElement>) => void;
    onTouchEnd: (event: ReactTouchEvent<HTMLElement>) => void;
    onTouchCancel: (event: ReactTouchEvent<HTMLElement>) => void;
  };
}

function scrollContainerFor(el: HTMLElement | null): HTMLElement | null {
  if (!el) return null;
  let node: HTMLElement | null = el;
  while (node) {
    let overflowY = "";
    try {
      overflowY = window.getComputedStyle(node).overflowY;
    } catch {}
    if (overflowY === "auto" || overflowY === "scroll") return node;
    node = node.parentElement;
  }
  return el;
}

/** Nested scroll lanes (e.g. a pinned Klanker's chat list) sit inside the
 *  pull container. Walking the touch target up to the container catches the
 *  case where the nested lane is scrolled down while the outer lane still
 *  reads scrollTop === 0 — pull-to-refresh must not hijack that scroll. */
function hasScrolledAncestor(target: EventTarget | null, boundary: HTMLElement | null): boolean {
  let node: HTMLElement | null = target instanceof HTMLElement ? target : null;
  const stop = scrollContainerFor(boundary);
  while (node) {
    let overflowY = "";
    try {
      overflowY = window.getComputedStyle(node).overflowY;
    } catch {}
    if ((overflowY === "auto" || overflowY === "scroll") && node.scrollTop > 0) return true;
    if (node === boundary || node === stop) break;
    node = node.parentElement;
  }
  return false;
}

/** Deliberate touch-only pull-to-refresh. The gesture can arm only when the
 *  nearest scroll lane is exactly at scrollTop === 0; upward reading scrolls
 *  and mouse/wheel interaction never pass through this hook. */
export function usePullToRefresh(
  onRefresh: () => void | Promise<void>,
  opts: PullToRefreshOptions = {},
): PullToRefreshController {
  const threshold = opts.threshold ?? 64;
  const maxDistance = opts.maxDistance ?? 112;
  const enabled = opts.enabled !== false;
  const [distance, setDistance] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const nodeRef = useRef<HTMLElement | null>(null);
  const startX = useRef<number | null>(null);
  const startY = useRef<number | null>(null);
  const distanceRef = useRef(0);
  const refreshingRef = useRef(false);
  const callbackRef = useRef(onRefresh);
  callbackRef.current = onRefresh;

  const setPullDistance = useCallback((value: number) => {
    const next = Math.max(0, value);
    const wasArmed = distanceRef.current >= threshold;
    distanceRef.current = next;
    setDistance(next);
    if (!wasArmed && next >= threshold) hapticTap();
  }, [threshold]);

  const reset = useCallback(() => {
    startX.current = null;
    startY.current = null;
    distanceRef.current = 0;
    setDistance(0);
  }, []);

  const ref = useCallback((node: HTMLElement | null) => {
    nodeRef.current = node;
    if (!node) return;
    try {
      node.style.touchAction = "pan-y";
      node.style.overscrollBehaviorY = "contain";
    } catch { /* jsdom style objects are best-effort */ }
  }, []);

  const onTouchStart = useCallback((event: ReactTouchEvent<HTMLElement>) => {
    if (!enabled || refreshingRef.current || event.touches.length !== 1) return;
    const scroller = scrollContainerFor(nodeRef.current);
    if (!scroller || scroller.scrollTop !== 0) return;
    if (hasScrolledAncestor(event.target, nodeRef.current)) return;
    startX.current = event.touches[0]?.clientX ?? 0;
    startY.current = event.touches[0]?.clientY ?? null;
  }, [enabled]);

  const onTouchMove = useCallback((event: ReactTouchEvent<HTMLElement>) => {
    if (startY.current === null) return;
    const scroller = scrollContainerFor(nodeRef.current);
    if (!scroller || scroller.scrollTop !== 0 || hasScrolledAncestor(event.target, nodeRef.current)) {
      reset();
      return;
    }
    const touch = event.touches[0];
    const y = touch?.clientY;
    if (typeof y !== "number") return;
    const x = typeof touch?.clientX === "number" ? touch.clientX : (startX.current ?? 0);
    const deltaY = y - startY.current;
    const deltaX = x - (startX.current ?? x);
    if (Math.abs(deltaX) > deltaY) {
      reset();
      return;
    }
    if (deltaY <= 0) {
      if (distanceRef.current) reset();
      return;
    }
    setPullDistance(Math.min(maxDistance, deltaY * 0.5));
  }, [maxDistance, reset, setPullDistance]);

  const finishRefresh = useCallback(() => {
    const shouldRefresh = distanceRef.current >= threshold;
    reset();
    if (!shouldRefresh || refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    Promise.resolve()
      .then(() => callbackRef.current())
      .catch(() => {})
      .finally(() => {
        refreshingRef.current = false;
        setRefreshing(false);
      });
  }, [reset, threshold]);

  const onTouchEnd = useCallback((_event: ReactTouchEvent<HTMLElement>) => {
    finishRefresh();
  }, [finishRefresh]);

  const onTouchCancel = useCallback((_event: ReactTouchEvent<HTMLElement>) => {
    reset();
  }, [reset]);

  return {
    ref,
    distance,
    armed: distance >= threshold,
    refreshing,
    bind: { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel },
  };
}
