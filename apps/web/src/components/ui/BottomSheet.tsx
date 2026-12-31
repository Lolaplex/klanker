import React, { useEffect, useId } from "react";
import { Drawer } from "@base-ui/react/drawer";
import { useBackDismiss } from "../../hooks/useBackDismiss";
import { hapticTap } from "../../lib/haptics";

const SHEET_EVENT = "klanker:bottom-sheet-open";

/** Mobile sheet shell. One sheet owns the screen at a time: opening a second
 *  sheet asks the first one to close instead of stacking modal layers. */
export function BottomSheet({
  open,
  onOpenChange,
  title = "Menu",
  children,
  widthClass = "w-full",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  children: React.ReactNode;
  widthClass?: string;
}) {
  const id = useId();
  useBackDismiss(open, () => onOpenChange(false));

  useEffect(() => {
    if (!open) return;
    hapticTap();
    window.dispatchEvent(new CustomEvent(SHEET_EVENT, { detail: { id } }));
  }, [id, open]);

  useEffect(() => {
    const closeOther = (event: Event) => {
      const other = ((event as CustomEvent<{ id?: string }>).detail || {}).id;
      if (other && other !== id) onOpenChange(false);
    };
    window.addEventListener(SHEET_EVENT, closeOther);
    return () => window.removeEventListener(SHEET_EVENT, closeOther);
  }, [id, onOpenChange]);

  return (
    <Drawer.Root open={open} onOpenChange={(next) => onOpenChange(next)} swipeDirection="down">
      <Drawer.Portal>
        <Drawer.Backdrop className="fixed inset-0 z-[92] bg-black/70 transition-opacity data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <Drawer.Viewport className="fixed inset-0 z-[93] flex items-end justify-center pointer-events-none" style={{ paddingBottom: "var(--kb-inset, 0px)" }}>
          <Drawer.Popup
            initialFocus={false}
            className={`${widthClass} pointer-events-auto inset-x-0 bottom-0 max-h-[min(82dvh,calc(var(--vvh,100dvh)-1rem))] overflow-hidden rounded-t-2xl border-x-0 border-b-0 border-t border-strong bg-surface pb-[max(1rem,var(--sab))] text-ink-primary shadow-2xl outline-none transition-transform data-[ending-style]:translate-y-full data-[starting-style]:translate-y-full`}
          >
            <div className="mx-auto mt-2 h-1.5 w-10 shrink-0 rounded-full bg-hover" aria-hidden="true" />
            <Drawer.Title className="sr-only">{title}</Drawer.Title>
            <Drawer.Content className="max-h-[min(calc(82dvh-2rem),calc(var(--vvh,100dvh)-3.5rem))] overflow-y-auto overscroll-y-contain pb-2">
              {children}
            </Drawer.Content>
          </Drawer.Popup>
        </Drawer.Viewport>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
