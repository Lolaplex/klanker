/**
 * Web Push (VAPID) client helpers. The relay half (key endpoint + subscription
 * store + sender) is agents-relay scope; this module degrades honestly when
 * the routes are absent — the probe returns null and the caller says so.
 */
import type { KlankerInstance } from "./types/klanker";

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const DEFAULT_PUSH_TIMEOUT_MS = 8000;
const TAURI_DESKTOP_REASON = "web push is only available in a browser session (desktop uses native notifications)";
const NO_SERVICE_WORKER_REASON = "no active service worker on this origin (web push requires HTTPS or localhost)";

/** Decode a base64url VAPID public key (no padding) into raw bytes. */
export function vapidToKey(key: string): Uint8Array {
  const b64 = (key + "=".repeat((4 - (key.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const bytes: number[] = [];
  for (let i = 0; i < b64.length; i += 4) {
    const c2 = b64[i + 2] ?? "=";
    const c3 = b64[i + 3] ?? "=";
    const n =
      (B64.indexOf(b64[i]) << 18) |
      (B64.indexOf(b64[i + 1]) << 12) |
      ((c2 === "=" ? 0 : B64.indexOf(c2)) << 6) |
      (c3 === "=" ? 0 : B64.indexOf(c3));
    bytes.push((n >> 16) & 255);
    if (c2 !== "=") bytes.push((n >> 8) & 255);
    if (c3 !== "=") bytes.push(n & 255);
  }
  return new Uint8Array(bytes);
}

/** Race a promise against a bounded timer; the timer never outlives settlement. */
export function withTimeout<T>(promise: Promise<T>, ms: number, reason: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(reason)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export function isTauriDesktop(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

export function pushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    typeof Notification !== "undefined"
  );
}

/** Human-readable reason push cannot run here; null when the browser can try. */
export function pushUnavailableReason(): string | null {
  if (isTauriDesktop()) return TAURI_DESKTOP_REASON;
  if (!pushSupported()) return "push unsupported in this browser";
  return null;
}

/** iOS/iPadOS Safari only exposes Web Push to installed Home Screen PWAs
 *  (iOS 16.4+). True when this device looks like iOS Safari and is not
 *  already running standalone. */
export function isIosNeedsHomeScreen(): boolean {
  if (typeof navigator === "undefined" || typeof window === "undefined") return false;
  const ua = navigator.userAgent || "";
  const platform = navigator.platform || "";
  const maxTouchPoints = Number((navigator as Navigator & { maxTouchPoints?: number }).maxTouchPoints || 0);
  const iosDevice = /iPad|iPhone|iPod/.test(ua) || (platform === "MacIntel" && maxTouchPoints > 1);
  if (!iosDevice) return false;
  const safari = /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
  if (!safari) return false;
  const navStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  let mediaStandalone = false;
  try {
    mediaStandalone = typeof window.matchMedia === "function" && window.matchMedia("(display-mode: standalone)").matches;
  } catch {}
  return !navStandalone && !mediaStandalone;
}

export type PushResult = { ok: true } | { ok: false; reason: string };

type PushSubscribeBody = { workspace?: string; persona?: string; subscription: unknown };

export type PushApiOverride = {
  pushVapidKey(inst: KlankerInstance): Promise<string | null>;
  pushSubscribe(inst: KlankerInstance, body: PushSubscribeBody): Promise<void>;
};

export type SubscribePushOptions = {
  timeoutMs?: number;
  apiOverride?: PushApiOverride;
};

function errorReason(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.includes("timed out") ? msg : `push setup failed: ${msg}`;
}

/** The browser push subscription on this device; null when none/SW absent. */
export async function getPushSubscription(timeoutMs = DEFAULT_PUSH_TIMEOUT_MS): Promise<PushSubscription | null> {
  if (pushUnavailableReason()) return null;
  try {
    const reg = await withTimeout(
      navigator.serviceWorker.getRegistration(),
      timeoutMs,
      "service worker lookup timed out"
    );
    if (!reg) return null;
    return await withTimeout(
      reg.pushManager.getSubscription(),
      timeoutMs,
      "push subscription lookup timed out"
    );
  } catch {
    return null;
  }
}

/** Drop the device subscription locally and, when an instance is supplied,
 *  ask the relay to delete the stored endpoint immediately. The relay call is
 *  best-effort and bounded — the browser subscription remains the local truth.
 *  A bare numeric first argument preserves the old timeout-only signature. */
export async function unsubscribePush(
  instOrTimeout?: KlankerInstance | number | null,
  workspace?: string,
  timeoutMs?: number
): Promise<boolean> {
  const inst = typeof instOrTimeout === "object" && instOrTimeout !== null ? instOrTimeout : null;
  const boundedMs = typeof instOrTimeout === "number" ? instOrTimeout : timeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS;
  const sub = await getPushSubscription(boundedMs);
  if (!sub) return false;
  const endpoint = sub.endpoint;
  let browserDropped = false;
  try {
    browserDropped = await withTimeout(sub.unsubscribe(), boundedMs, "push unsubscribe timed out");
  } catch {
    browserDropped = false;
  }
  if (inst && endpoint) {
    try {
      const pushApi = (await withTimeout(
        import("./services/api"),
        boundedMs,
        "push api load timed out"
      )).api;
      await withTimeout(
        pushApi.pushUnsubscribe(inst, endpoint, workspace),
        boundedMs,
        "push server unsubscribe timed out"
      );
    } catch {
      // Best-effort: the relay still prunes dead endpoints on send if this
      // route is absent or the network drops the call.
    }
  }
  return browserDropped;
}

/**
 * Probe the relay for its VAPID key, subscribe the active service worker and
 * POST the subscription back. Every failure returns a reason — no silent
 * success, no pretending the relay stores anything when the route is absent.
 */
export async function subscribePush(
  inst: KlankerInstance,
  workspace?: string,
  persona?: string,
  opts: SubscribePushOptions = {}
): Promise<PushResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS;
  const unavailable = pushUnavailableReason();
  if (unavailable) return { ok: false, reason: unavailable };
  if (Notification.permission === "denied") {
    return { ok: false, reason: "notification permission denied" };
  }
  try {
    // Lazy: keeps this module importable under node --test (no window/fetch).
    const pushApi = opts.apiOverride ?? (await withTimeout(
      import("./services/api"),
      timeoutMs,
      "push api load timed out"
    )).api;
    const key = await withTimeout(
      pushApi.pushVapidKey(inst),
      timeoutMs,
      "push key request timed out"
    );
    if (!key) return { ok: false, reason: "this relay has no push endpoint" };
    const perm = await withTimeout(
      Notification.requestPermission(),
      timeoutMs,
      "notification permission request timed out"
    );
    if (perm !== "granted") return { ok: false, reason: "notification permission denied" };

    let reg: ServiceWorkerRegistration | null | undefined = await withTimeout(
      navigator.serviceWorker.getRegistration(),
      timeoutMs,
      "service worker lookup timed out"
    );
    if (!reg) {
      if (window.isSecureContext !== false) {
        try {
          reg = await withTimeout(
            navigator.serviceWorker.register("/sw.js"),
            timeoutMs,
            "service worker registration timed out"
          );
        } catch {
          reg = null;
        }
      }
      if (!reg) return { ok: false, reason: NO_SERVICE_WORKER_REASON };
    }
    reg = await withTimeout(
      navigator.serviceWorker.ready,
      timeoutMs,
      "service worker activation timed out"
    );
    const sub = await withTimeout(
      reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: vapidToKey(key) as BufferSource,
      }),
      timeoutMs,
      "push subscription request timed out"
    );
    await withTimeout(
      pushApi.pushSubscribe(inst, {
        workspace: workspace || undefined,
        persona: persona || undefined,
        subscription: sub.toJSON(),
      }),
      timeoutMs,
      "push registration request timed out"
    );
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: errorReason(e) };
  }
}
