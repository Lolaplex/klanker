/**
 * Global mobile virtual-keyboard tap guard.
 *
 * On iOS Safari and Android Chrome, tapping any button/control while an
 * <input> or <textarea> holds focus blurs the field and collapses the virtual
 * keyboard. The resulting viewport/layout shift often moves the tapped control
 * before `pointerup`, swallowing the native `click` event so the user has to
 * tap twice.
 *
 * This single capture-phase guard tracks clean touch taps (< 14 px movement)
 * that start on an interactive control while a text input is focused, and
 * synthesizes `.click()` on `pointerup` only if the browser failed to emit the
 * native click on the next tick.
 */

const TAP_SLOP_PX = 14;
const INTERACTIVE_SELECTOR = 'button, [role="button"], a[href], summary, label';

function isTextInput(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = (el.getAttribute("type") || "text").toLowerCase();
    return !["button", "checkbox", "radio", "submit", "reset", "file", "range", "color"].includes(type);
  }
  return (el as HTMLElement).isContentEditable === true;
}

function isDisabledControl(el: HTMLElement): boolean {
  return (
    (el as HTMLButtonElement).disabled === true
    || el.getAttribute("aria-disabled") === "true"
  );
}

export function installMobileKeyboardTapGuard(doc: Document = document): () => void {
  let pending: {
    id: number;
    x: number;
    y: number;
    target: HTMLElement;
    clicked: boolean;
  } | null = null;

  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType !== "touch" || !e.isPrimary) return;
    const active = doc.activeElement;
    if (!isTextInput(active)) return;
    const raw = e.target instanceof Element ? e.target : null;
    if (!raw || raw === active || active?.contains(raw)) return;
    const control = raw.closest<HTMLElement>(INTERACTIVE_SELECTOR);
    if (!control || isDisabledControl(control)) return;
    // Composer send button already handles its own touch tap submission.
    if (control.getAttribute("data-testid") === "composer-send") return;
    pending = { id: e.pointerId, x: e.clientX, y: e.clientY, target: control, clicked: false };
  };

  const onPointerCancel = (e: PointerEvent) => {
    if (pending && pending.id === e.pointerId) pending = null;
  };

  const onClickCapture = (e: MouseEvent) => {
    if (!pending) return;
    const raw = e.target instanceof Element ? e.target : null;
    if (raw && (raw === pending.target || pending.target.contains(raw))) {
      pending.clicked = true;
    } else if (e.isTrusted) {
      // Suppress mis-targeted native click caused by keyboard-collapse layout shift
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const onPointerUp = (e: PointerEvent) => {
    const cur = pending;
    if (!cur || cur.id !== e.pointerId) return;
    const dx = Math.abs(e.clientX - cur.x);
    const dy = Math.abs(e.clientY - cur.y);
    if (dx > TAP_SLOP_PX || dy > TAP_SLOP_PX) {
      pending = null;
      return;
    }
    const target = cur.target;
    window.setTimeout(() => {
      if (pending === cur) pending = null;
      if (cur.clicked || !target.isConnected || isDisabledControl(target)) return;
      target.click();
    }, 60);
  };

  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("pointerup", onPointerUp, true);
  doc.addEventListener("pointercancel", onPointerCancel, true);
  doc.addEventListener("click", onClickCapture, true);

  return () => {
    doc.removeEventListener("pointerdown", onPointerDown, true);
    doc.removeEventListener("pointerup", onPointerUp, true);
    doc.removeEventListener("pointercancel", onPointerCancel, true);
    doc.removeEventListener("click", onClickCapture, true);
    pending = null;
  };
}
