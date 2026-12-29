/**
 * Browser-safe clipboard helper shared across desktop webviews and plain web
 * browsers (including non-HTTPS LAN/Tailscale origins, Safari/iOS, and open
 * modal dialogs with focus traps).
 */

function activeCopyHost(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const active = document.activeElement as HTMLElement | null;
  if (active && typeof active.closest === "function") {
    const dialogHost = active.closest('[role="dialog"], [aria-modal="true"], dialog') as HTMLElement | null;
    if (dialogHost) return dialogHost;
  }
  const openDialog = document.querySelector?.('[role="dialog"], [aria-modal="true"], dialog[open]') as HTMLElement | null;
  return openDialog || document.body || document.documentElement || null;
}

/** Synchronous selection-based copy fallback that stays inside the user click
 *  gesture and mounts inside an active dialog so focus traps never steal focus. */
export function copyTextSync(text: string): boolean {
  if (typeof document === "undefined") return false;
  const host = activeCopyHost();
  if (!host || typeof document.execCommand !== "function") return false;

  const previousActive = document.activeElement as HTMLElement | null;
  const selection = typeof window !== "undefined" ? window.getSelection?.() : null;
  const savedRanges: Range[] = [];
  if (selection) {
    for (let i = 0; i < selection.rangeCount; i += 1) {
      try {
        savedRanges.push(selection.getRangeAt(i).cloneRange());
      } catch {}
    }
  }

  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("aria-hidden", "true");
  area.tabIndex = -1;
  area.style.position = "fixed";
  area.style.top = "0";
  area.style.left = "0";
  area.style.width = "1px";
  area.style.height = "1px";
  area.style.padding = "0";
  area.style.border = "0";
  area.style.opacity = "0";
  area.style.fontSize = "16px";
  area.style.pointerEvents = "none";

  let ok = false;
  try {
    host.appendChild(area);
    try {
      area.focus({ preventScroll: true });
    } catch {
      area.focus();
    }
    area.select();
    try {
      area.setSelectionRange(0, area.value.length);
    } catch {}
    ok = Boolean(document.execCommand("copy"));
    if (!ok && selection && typeof document.createRange === "function") {
      // iOS / older Safari fallback using a selectable range when textarea selection fails.
      const span = document.createElement("span");
      span.textContent = text;
      span.style.position = "fixed";
      span.style.top = "0";
      span.style.left = "0";
      span.style.opacity = "0";
      span.style.userSelect = "text";
      span.style.whiteSpace = "pre";
      host.appendChild(span);
      try {
        const range = document.createRange();
        range.selectNodeContents(span);
        selection.removeAllRanges();
        selection.addRange(range);
        ok = Boolean(document.execCommand("copy"));
      } finally {
        span.remove();
      }
    }
  } catch {
    ok = false;
  } finally {
    area.remove();
    if (selection && savedRanges.length > 0) {
      try {
        selection.removeAllRanges();
        for (const r of savedRanges) selection.addRange(r);
      } catch {}
    }
    if (previousActive && typeof previousActive.focus === "function" && previousActive.isConnected) {
      try {
        previousActive.focus({ preventScroll: true });
      } catch {
        try {
          previousActive.focus();
        } catch {}
      }
    }
  }
  return ok;
}

/** Copy text to the system clipboard.
 *
 *  On non-secure HTTP origins (where `navigator.clipboard` is missing or blocked
 *  by browsers), runs the synchronous fallback immediately inside the click
 *  gesture without awaiting first so browser user-activation is never lost. */
export function copyText(text: string): Promise<boolean> {
  const canUseAsyncClipboard =
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.writeText === "function" &&
    (typeof window === "undefined" || window.isSecureContext !== false);

  if (!canUseAsyncClipboard) {
    return Promise.resolve(copyTextSync(text));
  }

  try {
    return Promise.resolve(navigator.clipboard.writeText(text)).then(
      () => true,
      () => copyTextSync(text),
    );
  } catch {
    return Promise.resolve(copyTextSync(text));
  }
}
