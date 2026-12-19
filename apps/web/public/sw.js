// Klanker PWA shell. Precaches the app shell only; /v1/* and /health are
// auth/live data and must never touch the cache. There is no local runtime,
// so offline means "the shell opens, data calls fail" — not a working app.
const CACHE = "klanker-shell-v15";
const SHELL = [
  "/",
  "/index.html",
  "/manifest.webmanifest?v=4",
  "/klanker.svg?v=4",
  "/favicon.ico?v=4",
  "/icons/icon-192.png?v=4",
  "/icons/icon-512.png?v=4",
];

// Only full same-origin responses are cacheable. res.ok spans 200-299, so
// it admits 206 partials — replaying a partial as complete corrupts files.
const cacheable = (res) => res && res.status === 200 && res.type === "basic";

// Security boundary: the worker exists for the static shell only. Live relay
// data, auth-bearing API routes, mutations, and cross-origin requests never
// enter respondWith/cache storage. Keep in sync with src/lib/swCachePolicy.ts.
const neverCachePath = (pathname) => pathname.startsWith("/v1/") || pathname === "/health";
const staticShellPath = (pathname) =>
  pathname === "/"
  || pathname === "/index.html"
  || pathname === "/manifest.webmanifest"
  || pathname === "/klanker.svg"
  || pathname === "/favicon.ico"
  || pathname.startsWith("/assets/")
  || pathname.startsWith("/icons/");
// Query-bearing root/index URLs are navigation intents, never cache keys:
// auth tokens and share/protocol launch parameters must not persist in
// Cache Storage. Versioned static asset query strings (?v=4) stay cacheable.
const sensitiveQuery = (url) => {
  for (const key of url.searchParams.keys()) {
    if (key === "token" || key === "protocol" || key === "klanker_uri" || key === "title" || key === "text" || key === "url" || key.startsWith("share_")) return true;
  }
  return (url.pathname === "/" || url.pathname === "/index.html") && url.search !== "";
};
const cacheableRequest = (request, url) =>
  request.method === "GET"
  && url.origin === self.location.origin
  && !neverCachePath(url.pathname)
  && !sensitiveQuery(url)
  && (request.mode === "navigate" || staticShellPath(url.pathname));

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // Tolerant install: one missing file must not fail the whole install —
    // the runtime fetch rules fill gaps on first use.
    await Promise.all(SHELL.map(async (path) => {
      try {
        const res = await fetch(new Request(path, { cache: "reload" }));
        if (cacheable(res)) await cache.put(path, res);
      } catch { /* offline at install: runtime rules fill the cache later */ }
    }));
    // Precache the hashed bundle index.html names so install→offline is one
    // pass instead of "offline after the first asset fetch".
    try {
      const html = await (await cache.match("/index.html"))?.text();
      const assets = [...new Set(
        [...(html ?? "").matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1])
      )];
      await Promise.all(assets.map(async (path) => {
        try {
          const res = await fetch(path);
          if (cacheable(res)) await cache.put(path, res);
        } catch { /* runtime rules cache them on first use */ }
      }));
    } catch { /* runtime rules cache them on first use */ }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (!cacheableRequest(event.request, url)) return;
  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          if (cacheable(res)) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put("/index.html", copy));
          }
          return res;
        })
        .catch(() => caches.match("/index.html"))
    );
    return;
  }
  // Hashed /assets/* are immutable: serve cache instantly, revalidate in
  // background so a poisoned or stale entry self-heals on next load.
  event.respondWith(
    caches.match(event.request).then((hit) => {
      const refresh = fetch(event.request).then((res) => {
        if (cacheable(res)) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return res;
      });
      if (hit) refresh.catch(() => undefined);
      return hit || refresh;
    })
  );
});

// Web Push (VAPID). Payload contract with the relay: JSON
// { title, body, tag?, url? } — url defaults to the app root so taps land on
// the open chat list. A push with no showable content is dropped silently;
// an empty notification is worse than none.
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    try {
      data = { body: event.data.text() };
    } catch {}
  }
  const title = data.title || "Klanker";
  const body = typeof data.body === "string" ? data.body : "";
  if (!body && !data.title) return;
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag: data.tag || "klanker",
      icon: "/klanker.svg?v=4",
      data: { url: typeof data.url === "string" ? data.url : "/" },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = event.notification.data?.url || "/";
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clients) => {
        const open = clients.find((c) => "focus" in c);
        if (open) {
          if (target !== "/" && "navigate" in open) void open.navigate(target);
          return open.focus();
        }
        return self.clients.openWindow(target);
      })
  );
});
