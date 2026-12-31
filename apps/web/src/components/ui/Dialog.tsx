import React from "react";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { X } from "lucide-react";
import { useBackDismiss } from "../../hooks/useBackDismiss";

/**
 * Monochrome dialog shell on @base-ui/react (klanker#162 U07): Esc close,
 * focus trap, aria wiring come from the primitive; styling stays
 * #0a0a0a / #262626 / font-mono.
 */
export function Dialog({
  open,
  onClose,
  title,
  children,
  wide = false,
  fixedHeight = false,
  maxWidth,
  mobileFullScreen = false,
  zClass = "z-[60]",
}: {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  children: React.ReactNode;
  /** max-w-md default; wide bumps to max-w-2xl. */
  wide?: boolean;
  /** Stable tab-modal height — the tab bar never jumps between panes. */
  fixedHeight?: boolean;
  maxWidth?: string;
  /** Native mobile geometry: edge-to-edge on <768px, unchanged desktop dialog. */
  mobileFullScreen?: boolean;
  /** Layer class for backdrop + viewport; confirmation dialogs raise above modals. */
  zClass?: string;
}) {
  useBackDismiss(open, onClose);
  const compactWidth = maxWidth === "max-w-3xl" ? "sm:max-w-3xl" : maxWidth === "max-w-lg" ? "sm:max-w-lg" : wide ? "sm:max-w-2xl" : "sm:max-w-md";
  const desktopWidth = maxWidth === "max-w-3xl" ? "md:max-w-3xl" : maxWidth === "max-w-lg" ? "md:max-w-lg" : wide ? "md:max-w-2xl" : "md:max-w-md";
  const desktopHeight = fixedHeight ? "md:h-[min(82vh,640px)] md:max-h-[90vh]" : "md:h-auto md:max-h-[90vh]";
  const popupClass = mobileFullScreen
    ? `h-[var(--vvh,100dvh)] max-h-[var(--vvh,100dvh)] w-full max-w-none rounded-none border-0 bg-surface pb-[env(safe-area-inset-bottom)] font-mono text-xs flex flex-col overflow-hidden outline-none klanker-modal-enter md:rounded-lg md:border md:border-strong ${desktopWidth} ${desktopHeight}`
    : `max-h-[90vh] w-full max-w-[calc(100vw-2rem)] ${compactWidth} bg-surface border border-strong rounded-lg font-mono text-xs flex flex-col overflow-hidden ${fixedHeight ? "h-[min(82vh,640px)]" : ""} outline-none klanker-modal-enter`;

  return (
    <BaseDialog.Root open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className={`fixed inset-0 ${zClass} bg-black/75 backdrop-blur-[2px] klanker-backdrop-enter`} />
        <BaseDialog.Viewport className={`fixed inset-0 ${zClass} flex items-center justify-center ${mobileFullScreen ? "p-0 md:p-4" : "p-4"}`}>
          <BaseDialog.Popup className={popupClass}>
            <div className={`sticky top-0 z-10 flex min-h-14 shrink-0 items-center justify-between border-b border-subtle bg-surface px-4 py-2 md:min-h-0 md:py-3 ${mobileFullScreen ? "pt-[env(safe-area-inset-top)] md:pt-3" : ""}`}>
              <BaseDialog.Title className="truncate text-ink-primary tracking-wider uppercase">
                {title}
              </BaseDialog.Title>
              <BaseDialog.Close
                aria-label="Close"
                className="inline-flex h-11 min-h-[44px] w-11 min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-full text-ink-dim hover:bg-hover hover:text-ink-primary md:h-8 md:min-h-0 md:w-8 md:min-w-0"
              >
                <X className="h-5 w-5 md:h-4 md:w-4" />
              </BaseDialog.Close>
            </div>
            {children}
          </BaseDialog.Popup>
        </BaseDialog.Viewport>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}
