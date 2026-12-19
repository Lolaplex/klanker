// Mirror of the runtime rules in public/sw.js. The service worker file is
// served unbundled, so the pure boundary lives here for unit tests and the
// worker carries the same dependency-free logic verbatim.
export interface ShellRequestLike {
  url: string;
  method?: string;
  mode?: string;
}

export function isNeverCachePath(pathname: string): boolean {
  return pathname.startsWith("/v1/") || pathname === "/health";
}

export function isStaticShellPath(pathname: string): boolean {
  return pathname === "/"
    || pathname === "/index.html"
    || pathname === "/manifest.webmanifest"
    || pathname === "/klanker.svg"
    || pathname === "/favicon.ico"
    || pathname.startsWith("/assets/")
    || pathname.startsWith("/icons/");
}

export function isSensitiveShellQuery(url: URL): boolean {
  for (const key of url.searchParams.keys()) {
    if (key === "token" || key === "protocol" || key === "klanker_uri" || key === "title" || key === "text" || key === "url" || key.startsWith("share_")) return true;
  }
  return (url.pathname === "/" || url.pathname === "/index.html") && url.search !== "";
}

export function isShellCacheableRequest(request: ShellRequestLike, serviceWorkerOrigin: string): boolean {
  if ((request.method || "GET") !== "GET") return false;
  let url: URL;
  try {
    url = new URL(request.url, serviceWorkerOrigin);
  } catch {
    return false;
  }
  if (url.origin !== serviceWorkerOrigin) return false;
  if (isNeverCachePath(url.pathname)) return false;
  if (isSensitiveShellQuery(url)) return false;
  return request.mode === "navigate" || isStaticShellPath(url.pathname);
}
