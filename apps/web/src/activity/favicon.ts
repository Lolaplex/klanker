import type { PersonaFace } from "./appearance";
import { bodyFromLook, drawBody } from "./body";
import type { ActivityState } from "./types";

const SIZE = 32;
const BODY_INK = "var(--ink-primary, CanvasText)";
const EYE_INK = "var(--bg-main, Canvas)";

function statusColor(state: ActivityState): string {
  if (state === "error" || state === "incompatible" || state === "offline") return "var(--danger, red)";
  if (state === "waiting-for-user") return "var(--warn, orange)";
  if (state === "tool-running" || state === "streaming" || state === "thinking" || state === "connecting") return "var(--accent, CanvasText)";
  return "";
}

/** Crisp monochrome SVG favicon for the active Klanker face. The saved hue
 *  intentionally remains data-only: the product face language is semantic
 *  monochrome in both themes. */
export function personaFaceToSvg(face: PersonaFace, state: ActivityState): string {
  const look = face.appearance;
  const body = drawBody(bodyFromLook(look));
  const scale = 1.34;
  const eyeScale = Math.min(1.35, Math.max(0.75, look.eye)) * 0.72;
  const dot = statusColor(state);
  const eyes = body.eyes.map((eye) => {
    const r = Math.max(1.4, eye.r * eyeScale);
    return `<circle cx="${eye.x.toFixed(2)}" cy="${eye.y.toFixed(2)}" r="${r.toFixed(2)}" fill="${EYE_INK}"/>`;
  }).join("");
  const badge = dot
    ? `<circle cx="25" cy="25" r="5.2" fill="var(--bg-main, Canvas)"/><circle cx="25" cy="25" r="3.7" fill="${dot}"/>`
    : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="-50 -50 100 100"><rect x="-50" y="-50" width="100" height="100" rx="22" fill="var(--bg-main, Canvas)"/><g transform="scale(${scale})"><path d="${body.d}" fill="${BODY_INK}"/>${eyes}</g>${badge}</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** Update the document icon in place, creating the link on first use. */
export function updateDocumentFavicon(href: string): void {
  if (typeof document === "undefined") return;
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.appendChild(link);
  }
  if (link.getAttribute("href") !== href) link.setAttribute("href", href);
}

/** Browser-side rasterizer shared with the desktop tray slice. Path2D keeps
 *  rasterization synchronous; callers outside a real DOM receive null. */
export function rasterizeFaceToRgba(
  face: PersonaFace,
  state: ActivityState,
  size = SIZE,
): { rgba: Uint8Array; width: number; height: number } | null {
  if (typeof document === "undefined" || typeof Path2D === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const scale = (size / 100) * 1.34;
  ctx.translate(size / 2, size / 2);
  ctx.scale(scale, scale);
  const body = drawBody(bodyFromLook(face.appearance));
  ctx.fillStyle = "CanvasText";
  ctx.fill(new Path2D(body.d));
  ctx.fillStyle = "Canvas";
  for (const eye of body.eyes) {
    ctx.beginPath();
    ctx.arc(eye.x, eye.y, Math.max(1.4, eye.r * face.appearance.eye * 0.72), 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const dot = statusColor(state);
  if (dot) {
    ctx.fillStyle = "Canvas";
    ctx.beginPath();
    ctx.arc(size * 0.78, size * 0.78, size * 0.17, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = state === "error" || state === "offline" || state === "incompatible" ? "red" : state === "waiting-for-user" ? "orange" : "CanvasText";
    ctx.beginPath();
    ctx.arc(size * 0.78, size * 0.78, size * 0.115, 0, Math.PI * 2);
    ctx.fill();
  }
  const data = ctx.getImageData(0, 0, size, size).data;
  return { rgba: new Uint8Array(data.buffer.slice(0)), width: size, height: size };
}
