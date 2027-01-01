import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { kbDebugEnabled } from "./kbDebug";
import { migrateLegacyStorage } from "./chatBuckets";
import { migrateLegacyTurnMode } from "./services/turnMode";
import { ThemeRoot } from "./ThemeRoot";
import { ContextMenuProvider } from "./components/ui/ContextMenu";
import { bootstrapTheme } from "./theme";
import { bootstrapLanguage } from "./i18n";
import { bootstrapUiScale } from "./uiScale";
import { closeSplash } from "./services/desktopApi";
import "./index.css";

const QuickAskApp = React.lazy(() => import("./components/QuickAskApp").then((m) => ({ default: m.QuickAskApp })));

// Apply the persisted/system theme before first paint — no dark flash in
// light mode, no light flash in dark mode.
bootstrapTheme();
bootstrapLanguage();
bootstrapUiScale();
if (typeof window !== "undefined") {
  void import("./mobileKeyboardTap").then((m) => m.installMobileKeyboardTapGuard());
}

// Recover from stale lazy chunks after a deploy: reload once per 10s.
window.addEventListener("vite:preloadError", () => {
  try {
    const now = Date.now();
    if (now - Number(sessionStorage.getItem("klanker.preloadReload") || 0) < 10_000) return;
    sessionStorage.setItem("klanker.preloadReload", String(now));
  } catch {}
  window.location.reload();
});

// One-time workspace-first storage migration (klanker#150): legacy
// `klanker.chats.<inst> …` buckets, `klanker.sel.*` selection and
// `klanker.titles` merge into the `klanker.ws.*` keyspace before any hook
// reads localStorage.
migrateLegacyStorage();

// One-time removal of the retired turn-mode picker preference. Routing is
// hardcoded to `auto`; no frontend reader remains for the legacy key.
migrateLegacyTurnMode();

if (
  import.meta.env.PROD &&
  "serviceWorker" in navigator &&
  !("__TAURI_INTERNALS__" in window) &&
  !("__TAURI__" in window)
) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js");
  });
}

function SplashCloser() {
  React.useEffect(() => {
    void closeSplash();
  }, []);
  return null;
}

const quickAskView = new URLSearchParams(window.location.search).get("view") === "quick-ask";

if (import.meta.env.DEV && window.location.hash === "#motion") {
  void import("./motionGallery").then(({ MotionGallery }) => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <MotionGallery />
      </React.StrictMode>,
    );
  });
} else {

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ThemeRoot>
      <ContextMenuProvider>
        {quickAskView ? (
          <React.Suspense fallback={null}>
            <QuickAskApp />
          </React.Suspense>
        ) : (
          <>
            <SplashCloser />
            <App />
          </>
        )}
      </ContextMenuProvider>
    </ThemeRoot>
  </React.StrictMode>
);
}

// ?kbdebug=1 keyboard forensics overlay — dynamic import keeps it out of the
// default bundle path entirely; it mounts its own root so the app is untouched.
if (kbDebugEnabled(window.location.search)) {
  void import("./KbDebugOverlay").then(({ KbDebugOverlay }) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    ReactDOM.createRoot(host).render(<KbDebugOverlay />);
  });
}
