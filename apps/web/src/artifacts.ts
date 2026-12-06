import type { ArtifactRef } from "./types/klanker";

/** Artifact wire helpers (klanker#219 W25-06). Pure functions — the React
 *  strip lives in components/ArtifactStrip.tsx, URL building in services/api.ts. */

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif", "image/avif"]);
const ARTIFACT_PATH_RE = /^(?:\/v1\/remote\/[^/?#]+)?\/v1\/workspaces\/[^/?#]+\/artifacts\/[^/?#]+$/;

function isSafeArtifactPathname(pathname: string): boolean {
  if (!ARTIFACT_PATH_RE.test(pathname)) return false;
  return !pathname.split("/").some((seg) => seg === ".." || seg === ".");
}

/** Narrow an untrusted wire row into an ArtifactRef, or null. `url` must be
 *  a relay `/v1/workspaces/...` path — `file://` and absolute local paths are
 *  never renderable in the web shell and are dropped loudly (empty list). */
export function normalizeArtifactRef(raw: unknown): ArtifactRef | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const id = typeof row.id === "string" ? row.id.trim() : "";
  const name = typeof row.name === "string" ? row.name.trim() : "";
  if (!id || !name) return null;
  const url = typeof row.url === "string" ? row.url.trim() : "";
  const ref: ArtifactRef = {
    id,
    name,
    mime: typeof row.mime === "string" ? row.mime : undefined,
    kind: typeof row.kind === "string" ? row.kind : undefined,
    size: typeof row.size === "number" && Number.isFinite(row.size) ? row.size : undefined,
    sha256: typeof row.sha256 === "string" ? row.sha256 : undefined,
    module: typeof row.module === "string" ? row.module : undefined,
    tool: typeof row.tool === "string" ? row.tool : undefined,
    session: typeof row.session === "string" ? row.session : undefined,
    run: typeof row.run === "string" ? row.run : undefined,
    created_at: typeof row.created_at === "string" ? row.created_at : undefined,
    url,
  };
  return ref;
}

/** A ref is renderable only when its url is a relay artifact route. Anything
 *  else (file://, C:\..., /tmp/..., empty) must never reach an <img>/href. */
export function safeArtifactPath(ref: ArtifactRef): string | null {
  const url = (ref.url || "").trim();
  if (!url) return null;
  if (/^(file|data|blob|javascript):/i.test(url)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    // Absolute URL: allow only http(s) targeting the relay artifact route
    // without traversal; callers must also verify same-origin before attaching auth.
    try {
      const u = new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      if (!isSafeArtifactPathname(u.pathname)) return null;
      return url;
    } catch {
      return null;
    }
  }
  const pathname = url.split(/[?#]/, 1)[0];
  if (!isSafeArtifactPathname(pathname)) return null;
  return url;
}

/** Normalize a list of unknown wire rows, dropping junk silently — one bad
 *  row must not kill the renderable ones. */
export function normalizeArtifactList(raw: unknown): ArtifactRef[] {
  if (!Array.isArray(raw)) return [];
  const out: ArtifactRef[] = [];
  for (const row of raw) {
    const ref = normalizeArtifactRef(row);
    if (ref) out.push(ref);
  }
  return out;
}

/** Merge incoming artifact refs onto existing ones, deduped by id. Later
 *  frames win field-for-field (a trailer row may carry sha256/size the
 *  tool_end row lacked). Order stable: first appearance. */
export function mergeArtifacts(existing: ArtifactRef[] | undefined, incoming: ArtifactRef[]): ArtifactRef[] {
  if (!incoming.length) return existing ? [...existing] : [];
  const out = existing ? [...existing] : [];
  const index = new Map(out.map((r, i) => [r.id, i]));
  for (const ref of incoming) {
    const at = index.get(ref.id);
    if (at === undefined) {
      index.set(ref.id, out.length);
      out.push(ref);
    } else {
      out[at] = { ...out[at], ...ref };
    }
  }
  return out;
}

/** Extract artifact refs from any SSE turn frame shape:
 *  - {type:"artifact", artifact:{...}}
 *  - {type:"artifacts", artifacts:[...]}
 *  - {type:"tool_end", artifacts:[...]}
 *  - {type:"trailer", artifacts:[...]} */
export function artifactsFromTurnEvent(ev: { type?: string; artifact?: unknown; artifacts?: unknown }): ArtifactRef[] {
  const out: ArtifactRef[] = [];
  if (ev.type === "artifact" && ev.artifact) {
    const ref = normalizeArtifactRef(ev.artifact);
    if (ref) out.push(ref);
  }
  out.push(...normalizeArtifactList(ev.artifacts));
  return out;
}

/** Safe raster image artifacts render inline; SVG and everything else stay file chips. */
export function isImageArtifact(ref: ArtifactRef): boolean {
  const mime = (ref.mime || "").toLowerCase();
  if (mime === "image/svg+xml") return false;
  if (IMAGE_MIMES.has(mime)) return true;
  if ((ref.kind || "").toLowerCase() === "image" && (!mime || mime.startsWith("image/"))) return true;
  return false;
}

/** Compact human size: "812 B", "12 KB", "1.4 MB". */
export function humanSize(size: number | undefined): string {
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${Math.round(size)} B`;
  const units = ["KB", "MB", "GB"];
  let v = size / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u += 1;
  }
  const rounded = v >= 100 ? Math.round(v).toString() : v.toFixed(1).replace(/\.0$/, "");
  return `${rounded} ${units[u]}`;
}
