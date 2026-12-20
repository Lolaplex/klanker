import React from "react";
import { Popover as BasePopover } from "@base-ui/react/popover";

/**
 * Monochrome popover shell on @base-ui/react (klanker#162 U07): Esc close,
 * outside-click close, focus management and positioning come from the
 * primitive. The trigger is fully caller-owned; the popup is a styled
 * dark panel.
 */
type OpenChangeDetails = {
  reason?: string;
  event?: Event;
  cancel: () => void;
};

export function Popover({
  open,
  onOpenChange,
  trigger,
  children,
  widthClass = "w-64",
  align = "end",
  side = "bottom",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: React.ReactElement;
  children: React.ReactNode;
  widthClass?: string;
  align?: "start" | "center" | "end";
  side?: "top" | "bottom" | "left" | "right";
}) {
  const handleOpenChange = (nextOpen: boolean, details: OpenChangeDetails) => {
    const target = details.event?.target as { closest?: (selector: string) => Element | null } | null;
    if (
      !nextOpen
      && details.reason === "outside-press"
      && typeof target?.closest === "function"
      && target.closest('[data-testid="context-menu"], [data-testid="context-menu-layer"]')
    ) {
      details.cancel();
      return;
    }
    onOpenChange(nextOpen);
  };

  return (
    <BasePopover.Root open={open} onOpenChange={handleOpenChange}>
      <BasePopover.Trigger render={trigger} />
      <BasePopover.Portal>
        <BasePopover.Positioner className="z-[70]" sideOffset={4} align={align} side={side}>
          <BasePopover.Popup
            className={`${widthClass} border border-strong bg-surface rounded-md shadow-lg font-mono text-xs outline-none klanker-menu-enter`}
          >
            {children}
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}
