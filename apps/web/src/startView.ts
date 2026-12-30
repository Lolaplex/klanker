export type StartView = "overview" | "last-chat";

const LS_START_VIEW = "klanker.start.view";
const START_VIEW_EVENT = "klanker:start-view-changed";

export function readStartView(): StartView {
  try {
    return localStorage.getItem(LS_START_VIEW) === "last-chat" ? "last-chat" : "overview";
  } catch {
    return "overview";
  }
}

export function writeStartView(view: StartView): void {
  try {
    localStorage.setItem(LS_START_VIEW, view);
    window.dispatchEvent(new Event(START_VIEW_EVENT));
  } catch {
    /* preference storage is best effort */
  }
}

export function subscribeStartView(fn: () => void): () => void {
  window.addEventListener(START_VIEW_EVENT, fn);
  return () => window.removeEventListener(START_VIEW_EVENT, fn);
}
