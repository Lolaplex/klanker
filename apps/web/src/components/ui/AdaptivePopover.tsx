import React, { useEffect, useMemo, useRef, useState } from "react";
import { Popover } from "./Popover";
import { BottomSheet } from "./BottomSheet";

export interface AdaptivePopoverHelpers {
  isSheet: boolean;
  close: () => void;
}

export function isCoarsePointer(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  } catch {
    return false;
  }
}

/** Direct evidence wins: touch/pen means sheet, an explicit mouse click means
 *  popover even on a touch-capable laptop. Unknown keyboard/programmatic
 *  activation falls back to the coarse-pointer media query. */
export function isNarrowMobileViewport(): boolean {
  try {
    if (typeof window === "undefined") return false;
    if (typeof window.matchMedia === "function" && window.matchMedia("(max-width: 767px)").matches) return true;
    return window.innerWidth < 768;
  } catch {
    return false;
  }
}

export function useIsNarrowMobile(): boolean {
  const [narrow, setNarrow] = useState(() => isNarrowMobileViewport());
  useEffect(() => {
    const sync = () => setNarrow(isNarrowMobileViewport());
    sync();
    const mq = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 767px)") : null;
    mq?.addEventListener?.("change", sync);
    window.addEventListener("resize", sync);
    return () => {
      mq?.removeEventListener?.("change", sync);
      window.removeEventListener("resize", sync);
    };
  }, []);
  return narrow;
}

/** Direct evidence wins on desktop: touch/pen means sheet, an explicit mouse
 *  click means popover. Narrow viewports always mean sheet — hybrid devices
 *  and mobile emulation often report a precise pointer while still needing
 *  the native thumb-driven presentation. */
export function shouldUseBottomSheet(pointerType?: string): boolean {
  if (isNarrowMobileViewport()) return true;
  if (pointerType === "touch" || pointerType === "pen") return true;
  if (pointerType === "mouse") return false;
  return isCoarsePointer();
}

let lastPointerType = "";

export function adaptivePointerType(): string {
  return lastPointerType;
}

if (typeof window !== "undefined") {
  const rememberPointer = (event: PointerEvent) => {
    lastPointerType = event.pointerType || "";
  };
  window.addEventListener("pointerdown", rememberPointer, true);
  window.addEventListener("pointerup", rememberPointer, true);
}

function renderChildren(children: React.ReactNode | ((helpers: AdaptivePopoverHelpers) => React.ReactNode), helpers: AdaptivePopoverHelpers) {
  return typeof children === "function" ? children(helpers) : children;
}

/** Popover on precise pointers, bottom sheet on touch/pen. Callers receive
 *  `isSheet` and must suppress input autofocus in sheet mode so opening a
 *  menu never summons the mobile keyboard. */
export function AdaptivePopover({
  open,
  onOpenChange,
  trigger,
  children,
  widthClass = "w-64",
  align = "end",
  side = "bottom",
  lockAlign = false,
  title = "Menu",
  onModeChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: React.ReactElement;
  children: React.ReactNode | ((helpers: AdaptivePopoverHelpers) => React.ReactNode);
  widthClass?: string;
  align?: "start" | "center" | "end";
  side?: "top" | "bottom" | "left" | "right";
  /** Never flip start/end — for popovers whose content or trigger resizes. */
  lockAlign?: boolean;
  title?: string;
  onModeChange?: (isSheet: boolean) => void;
}) {
  const [sheet, setSheet] = useState(false);
  const triggerPointerType = useRef("");

  useEffect(() => {
    if (!open) return;
    setSheet(shouldUseBottomSheet(triggerPointerType.current));
    triggerPointerType.current = "";
  }, [open]);

  const wiredTrigger = React.cloneElement(trigger, {
    onPointerDownCapture: (event: React.PointerEvent) => {
      triggerPointerType.current = event.pointerType || "";
      (trigger.props as { onPointerDownCapture?: (event: React.PointerEvent) => void }).onPointerDownCapture?.(event);
    },
  } as Partial<typeof trigger.props>);

  useEffect(() => {
    onModeChange?.(sheet);
  }, [onModeChange, sheet]);

  const helpers = useMemo<AdaptivePopoverHelpers>(() => ({
    isSheet: sheet,
    close: () => onOpenChange(false),
  }), [onOpenChange, sheet]);

  if (sheet) {
    const sheetTrigger = React.cloneElement(wiredTrigger, {
      onClick: (event: React.MouseEvent) => {
        (wiredTrigger.props as { onClick?: (event: React.MouseEvent) => void }).onClick?.(event);
        if (!event.defaultPrevented) onOpenChange(!open);
      },
    } as Partial<typeof trigger.props>);
    return (
      <>
        {sheetTrigger}
        <BottomSheet open={open} onOpenChange={onOpenChange} title={title} widthClass="w-full">
          {renderChildren(children, helpers)}
        </BottomSheet>
      </>
    );
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange} trigger={wiredTrigger} widthClass={widthClass} align={align} side={side} lockAlign={lockAlign}>
      {renderChildren(children, helpers)}
    </Popover>
  );
}
