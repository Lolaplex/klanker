import { useCallback, useEffect, useState } from "react";

// UI scale (wave18): zooms the whole web surface by scaling the root
// font-size. Persisted to localStorage["klanker.ui.scale"], applied onto
// <html data-ui-scale> + style.fontSize.

export type UiScale = "compact" | "normal" | "large" | "xlarge";

export const UI_SCALE_STORAGE_KEY = "klanker.ui.scale";
export const UI_SCALE_EVENT = "klanker:ui-scale-changed";

export const UI_SCALE_OPTIONS: { id: UiScale; label: string; percent: number }[] = [
  { id: "compact", label: "Compact", percent: 90 },
  { id: "normal", label: "Standard", percent: 100 },
  { id: "large", label: "Large", percent: 112 },
  { id: "xlarge", label: "Extra large", percent: 125 },
];

export function readUiScale(): UiScale {
  try {
    const v = localStorage.getItem(UI_SCALE_STORAGE_KEY);
    if (v === "compact" || v === "normal" || v === "large" || v === "xlarge") return v;
  } catch {}
  return "normal";
}

export function applyUiScale(scale: UiScale): void {
  if (typeof document === "undefined") return;
  const percent = UI_SCALE_OPTIONS.find((o) => o.id === scale)?.percent ?? 100;
  if (scale === "normal") {
    document.documentElement.style.fontSize = "";
  } else {
    document.documentElement.style.fontSize = `${percent}%`;
  }
  document.documentElement.dataset.uiScale = scale;
}

export function setUiScale(scale: UiScale): void {
  try {
    localStorage.setItem(UI_SCALE_STORAGE_KEY, scale);
  } catch {}
  applyUiScale(scale);
  window.dispatchEvent(new Event(UI_SCALE_EVENT));
}

/** Bootstrap before React mounts — kills the flash of the wrong scale. */
export function bootstrapUiScale(): UiScale {
  const scale = readUiScale();
  applyUiScale(scale);
  return scale;
}

/** React hook: current scale, live across cross-component writes and
 *  other tabs (storage event). */
export function useUiScale(): { scale: UiScale; setScale: (s: UiScale) => void } {
  const [scale, setScaleState] = useState<UiScale>(() => readUiScale());

  useEffect(() => {
    const sync = () => setScaleState(readUiScale());
    window.addEventListener(UI_SCALE_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(UI_SCALE_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const setScale = useCallback((s: UiScale) => setUiScale(s), []);
  return { scale, setScale };
}
