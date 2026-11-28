import { JSDOM } from "jsdom";

// Test harness: install a headless DOM BEFORE any component module
// evaluates — @base-ui/react + floating-ui capture the DOM environment
// at module scope, so importing them without a document bakes in the
// no-DOM path and portals never mount. Import this module first.
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });

const KEYS = [
  "window", "document", "HTMLElement", "Node", "Element", "navigator",
  "customElements", "DocumentFragment", "MutationObserver", "getComputedStyle",
  "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver",
  "CSSStyleSheet", "ShadowRoot", "Document", "Range", "Selection", "SVGElement", "XMLSerializer", "DOMParser",
  "localStorage", "sessionStorage",
  "KeyboardEvent", "MouseEvent", "Event", "CustomEvent", "FocusEvent", "InputEvent", "PointerEvent",
] as const;

for (const key of KEYS) {
  const v = (dom.window as never)[key];
  Object.defineProperty(globalThis, key, {
    value: typeof v === "function" && ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(key)
      ? (v as (...a: unknown[]) => unknown).bind(dom.window)
      : v,
    configurable: true,
    writable: true,
  });
}
// jsdom lacks ResizeObserver entirely — Base UI/floating layouts can construct one.
class ResizeObserverPolyfill {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof (globalThis as Record<string, unknown>).ResizeObserver !== "function") {
  Object.defineProperty(globalThis, "ResizeObserver", { value: ResizeObserverPolyfill, configurable: true, writable: true });
}
if (typeof (globalThis as Record<string, unknown>).matchMedia !== "function") {
  Object.defineProperty(globalThis, "matchMedia", {
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
    configurable: true,
    writable: true,
  });
}
try {
  Object.defineProperty((globalThis as { window?: Window }).window || {}, "matchMedia", {
    value: (globalThis as Record<string, unknown>).matchMedia,
    configurable: true,
    writable: true,
  });
} catch {}
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true, writable: true });
