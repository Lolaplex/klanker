export interface ProxyEventEmitter {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface QuietProxyLogger {
  notice?: (message: string) => void;
  error?: (message: string) => void;
  now?: () => number;
}

interface ProxyResponseLike {
  headersSent?: boolean;
  writableEnded?: boolean;
  writeHead?: (statusCode: number, headers?: Record<string, string>) => unknown;
  end?: (body?: string) => unknown;
  destroy?: () => unknown;
}

const REFUSED_BODY = JSON.stringify({ ok: false, starting: true, error: "backend_starting" });
const ERROR_BODY = JSON.stringify({ ok: false, error: "proxy_error" });

export function isConnectionRefusedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if ((err as { code?: unknown }).code === "ECONNREFUSED") return true;
  const nested = (err as { errors?: unknown }).errors;
  return Array.isArray(nested) && nested.some((item) => isConnectionRefusedError(item));
}

export function proxyTargetLabel(target: string): string {
  try {
    return new URL(target).host;
  } catch {
    return target.replace(/^https?:\/\//, "").replace(/\/$/, "");
  }
}

function conciseError(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

function finishResponse(res: unknown, status: number, body: string | null): void {
  if (!res || typeof res !== "object") return;
  const out = res as ProxyResponseLike;
  try {
    if (typeof out.writeHead === "function") {
      if (!out.headersSent && !out.writableEnded) {
        out.writeHead(status, { "Content-Type": "application/json" });
        if (typeof out.end === "function") out.end(body || undefined);
      }
      return;
    }
    if (!out.writableEnded) {
      if (typeof out.end === "function") out.end();
      else if (typeof out.destroy === "function") out.destroy();
    }
  } catch {
    try {
      out.destroy?.();
    } catch {
      /* socket already gone */
    }
  }
}

/** Calm backend-startup proxy error handling. Connection refusals are a
 *  normal boot phase for `tauri dev`; unexpected errors stay visible but
 *  concise. Notices are rate-limited outside the response path. */
export function createQuietProxyErrorHandler({
  target,
  notice = (message) => console.info(message),
  error = (message) => console.error(message),
  now = () => Date.now(),
  noticeIntervalMs = 15_000,
}: {
  target: string;
  noticeIntervalMs?: number;
} & QuietProxyLogger): (err: unknown, req: unknown, res: unknown) => void {
  const label = proxyTargetLabel(target);
  let lastNotice = Number.NEGATIVE_INFINITY;
  return (err, _req, res) => {
    if (isConnectionRefusedError(err)) {
      finishResponse(res, 503, REFUSED_BODY);
      const at = now();
      if (at - lastNotice >= noticeIntervalMs) {
        lastNotice = at;
        notice(`[vite] waiting for klanker backend on ${label}...`);
      }
      return;
    }
    error(`[vite] proxy error for ${label}: ${conciseError(err)}`);
    finishResponse(res, 502, ERROR_BODY);
  };
}

/** Install our error listener, then swallow exactly the next error listener
 *  registration. Vite 6 calls `configure(proxy)` immediately before adding
 *  its own unconditional noisy `proxy.on("error", ...)` listener, so that
 *  next registration is Vite's default handler. Later listeners pass through. */
export function configureQuietProxy(
  proxy: ProxyEventEmitter,
  target: string,
  logger: QuietProxyLogger = {},
): void {
  const originalOn = proxy.on.bind(proxy);
  originalOn("error", createQuietProxyErrorHandler({ target, ...logger }) as (...args: unknown[]) => void);
  let swallowedViteDefault = false;
  proxy.on = (event: string, listener: (...args: unknown[]) => void) => {
    if (event === "error" && !swallowedViteDefault) {
      swallowedViteDefault = true;
      return proxy;
    }
    return originalOn(event, listener);
  };
}

export function quietLocalProxyOptions(target: string, logger: QuietProxyLogger = {}) {
  return {
    target,
    changeOrigin: false,
    configure(proxy: ProxyEventEmitter) {
      configureQuietProxy(proxy, target, logger);
    },
  };
}
