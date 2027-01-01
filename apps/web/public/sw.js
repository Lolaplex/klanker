// Klanker PWA shell. The app itself always opens from this cache, so a start
// never waits for the network; a new build is fetched whole in the background
// and only then replaces the old one. /v1/* and /health are auth/live data and
// must never touch the cache: offline means "the shell opens, data calls fail".
const CACHE = "klanker-shell-v18";
const PAGE = "/index.html";
const STATICS = [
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
// enter respondWith/cache storage.
const neverCachePath = (pathname) => pathname.startsWith("/v1/") || pathname === "/health";
const staticShellPath = (pathname) =>
  pathname === "/manifest.webmanifest"
  || pathname === "/klanker.svg"
  || pathname === "/favicon.ico"
  || pathname.startsWith("/assets/")
  || pathname.startsWith("/icons/");
// Launch parameters (share target, deep links, protocol) are read by the page
// itself, so the cached page can answer them; the address is never a cache
// key. Only a login token has to reach the server.
const appPageRequest = (request, url) =>
  request.method === "GET"
  && request.mode === "navigate"
  && url.origin === self.location.origin
  && (url.pathname === "/" || url.pathname === PAGE)
  && !url.searchParams.has("token");
const staticRequest = (request, url) =>
  request.method === "GET"
  && request.mode !== "navigate"
  && url.origin === self.location.origin
  && !neverCachePath(url.pathname)
  && !url.searchParams.has("token")
  && staticShellPath(url.pathname);

const pageAssets = (html) =>
  [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]))];

// A CDN may add a script of its own that differs on every request. It is not
// part of the build and would make each start look like a new version.
const appHtml = (html) => html.replace(/<script\b[^>]*>(?:(?!<\/script>)[^])*?<\/script>/g,
  (script) => script.includes("/cdn-cgi/") ? "" : script);

async function store(cache, path) {
  const res = await fetch(path, { cache: "no-store" });
  if (!cacheable(res)) throw new Error(`${path}: ${res.status}`);
  await cache.put(path, res);
}

// Bring the cached build up to date. The page is written last: until every
// file of the new build is here, the old page and its files stay in charge.
async function updateShell() {
  const cache = await caches.open(CACHE);
  const res = await fetch(PAGE, { cache: "no-store" });
  if (!cacheable(res)) return;
  const html = appHtml(await res.text());
  const old = await cache.match(PAGE);
  if (old && await old.text() === html) return;
  // assets.json lists every chunk of the build, also those loaded on demand:
  // after a deploy the server no longer has the old ones.
  let files = pageAssets(html);
  try {
    const list = await fetch("/assets.json", { cache: "no-store" });
    if (cacheable(list)) files = [...new Set([...files, ...await list.json()])];
  } catch { /* a server without the list: chunks are cached on first use */ }
  const missing = [];
  for (const path of files) if (!(await cache.match(path))) missing.push(path);
  const next = async () => {
    for (let path = missing.shift(); path; path = missing.shift()) await store(cache, path);
  };
  await Promise.all(Array.from({ length: 6 }, next));
  await cache.put(PAGE, new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } }));
  // Open windows still run the build before this one, so its files stay for
  // one more round; anything older goes.
  const keep = new Set([...files, ...(old ? await previousFiles(cache) : [])]);
  for (const request of await cache.keys()) {
    const path = new URL(request.url, self.location.origin).pathname;
    if (path.startsWith("/assets/") && !keep.has(path)) await cache.delete(request);
  }
  await cache.put("/assets.json", new Response(JSON.stringify(files)));
  if (old) for (const client of await self.clients.matchAll({ type: "window" })) {
    client.postMessage({ type: "klanker:new-build" });
  }
}

async function previousFiles(cache) {
  const res = await cache.match("/assets.json");
  return res ? res.json() : [];
}

let updating = null;
const updateOnce = () => {
  updating ??= updateShell().catch(() => undefined).finally(() => { updating = null; });
  return updating;
};

// The cached page, but only when the files it needs to start are there too:
// a page without its script would be a blank window.
async function startPage(cache) {
  const page = await cache.match(PAGE);
  if (!page) return undefined;
  const files = pageAssets(await page.clone().text());
  const hits = await Promise.all(files.map((path) => cache.match(path)));
  return hits.every(Boolean) ? page : undefined;
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // Tolerant install: one missing file must not fail the whole install —
    // the runtime fetch rules fill gaps on first use.
    await Promise.all(STATICS.map((path) => store(cache, path).catch(() => undefined)));
    await updateOnce();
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
  if (appPageRequest(event.request, url)) {
    const page = caches.open(CACHE).then(startPage);
    event.respondWith(page.then((hit) => hit || fetch(event.request)));
    event.waitUntil(page.then(updateOnce));
    return;
  }
  if (!staticRequest(event.request, url)) return;
  // /assets/* carry a content hash: a cached copy is never asked for again.
  // The few unhashed files answer from cache and refresh in the background.
  const hashed = url.pathname.startsWith("/assets/");
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(event.request);
    if (hit && hashed) return hit;
    const refresh = fetch(event.request).then(async (res) => {
      if (cacheable(res)) await cache.put(event.request, res.clone());
      return res;
    });
    if (hit) event.waitUntil(refresh.catch(() => undefined));
    return hit || refresh;
  })());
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
