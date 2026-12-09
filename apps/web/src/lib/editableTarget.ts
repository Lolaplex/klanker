export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest("input, textarea, select")) return true;
  const editable = target.closest("[contenteditable]") as HTMLElement | null;
  if (!editable) return false;
  const value = (editable.getAttribute("contenteditable") || "").toLowerCase();
  return editable.isContentEditable || value === "" || value === "true" || value === "plaintext-only";
}
