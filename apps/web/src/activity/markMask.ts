import type { OverlayMark } from "./mood.ts";

/**
 * Where the cutout sits, in fractions of the avatar box.
 * The box is 1:1. The frame is the top-right and stays inside it.
 * The shapes are drawn fat so the hole includes a small margin.
 */
export const MARK_FRAME = { x: 0.4, y: 0.14, size: 0.52 };

const SCALE = MARK_FRAME.size / 16;

function n(v: number): string {
  const out = (Math.round(v * 10000) / 10000).toFixed(4);
  return out === "-0.0000" ? "0.0000" : out;
}

function xy(x: number, y: number): string {
  return `${n(MARK_FRAME.x + x * SCALE)} ${n(MARK_FRAME.y + y * SCALE)}`;
}

function r(radius: number): string {
  return n(radius * SCALE);
}

/** A filled circle, as a subpath in box space. */
function disk(cx: number, cy: number, radius: number): string {
  return `M${xy(cx - radius, cy)}A${r(radius)} ${r(radius)} 0 1 0 ${xy(cx + radius, cy)}A${r(radius)} ${r(radius)} 0 1 0 ${xy(cx - radius, cy)}Z`;
}

/** Line segments in the 16-unit cell, mapped into the frame. */
function poly(points: ReadonlyArray<readonly [number, number]>): string {
  return points.map(([x, y], i) => `${i === 0 ? "M" : "L"}${xy(x, y)}`).join("") + "Z";
}

/**
 * A thick Z. The outline is the stroke plus a margin, so the hole
 * is the letter and a small halo, not a hairline.
 */
function zee(x: number, y: number): string {
  const bar = (x0: number, y0: number, x1: number, y1: number) =>
    poly([
      [x0, y0],
      [x1, y0],
      [x1, y1],
      [x0, y1],
    ]);
  return (
    bar(x, y, x + 6.4, y + 2.2) +
    poly([
      [x + 4.2, y + 2.2],
      [x + 6.4, y + 2.2],
      [x + 2.4, y + 6.05],
      [x + 0.2, y + 6.05],
    ]) +
    bar(x, y + 6.2, x + 6.4, y + 8.4)
  );
}

function holes(mark: OverlayMark): string {
  if (mark === "sleep") return zee(0.6, 5.2) + zee(8.4, 1.4);
  if (mark === "dots") return disk(3, 11.2, 2.15) + disk(8, 11.2, 2.15) + disk(13, 11.2, 2.15);
  if (mark === "bang") {
    return poly([
      [6.15, 0.7],
      [9.85, 0.7],
      [9.85, 9.5],
      [6.15, 9.5],
    ]) + disk(8, 12.7, 2.05);
  }
  if (mark === "spark") {
    return poly([
      [8, 0.4],
      [9.7, 5.5],
      [15.2, 8],
      [9.7, 10.5],
      [8, 15.6],
      [6.3, 10.5],
      [0.8, 8],
      [6.3, 5.5],
    ]);
  }
  if (mark === "anger") {
    const tick = (x1: number, y1: number, x2: number, y2: number) => {
      const dx = x2 - x1;
      const dy = y2 - y1;
      const len = Math.hypot(dx, dy) || 1;
      const px = (-dy / len) * 1.15;
      const py = (dx / len) * 1.15;
      return poly([
        [x1 + px, y1 + py],
        [x2 + px, y2 + py],
        [x2 - px, y2 - py],
        [x1 - px, y1 - py],
      ]);
    };
    return tick(2.2, 2.2, 6.6, 6.6) + tick(13.8, 2.2, 9.4, 6.6) + tick(2.2, 13.8, 6.6, 9.4) + tick(13.8, 13.8, 9.4, 9.4);
  }
  if (mark === "sweat") {
    return poly([
      [8, 0.8],
      [12.4, 8.2],
      [12.2, 11.4],
      [8, 15.2],
      [3.8, 11.4],
      [3.6, 8.2],
    ]);
  }
  return "";
}

/** SVG whose alpha is clear exactly where the mark is. `null` when there is no mark. */
export function markMaskSvg(mark: OverlayMark): string | null {
  const cut = holes(mark);
  if (!cut) return null;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1">` +
    `<path fill="#fff" fill-rule="evenodd" d="M0 0H1V1H0Z${cut}"/>` +
    `</svg>`
  );
}

/** CSS mask-image value for the avatar box. `null` when there is no mark. */
export function markMaskImage(mark: OverlayMark): string | null {
  const svg = markMaskSvg(mark);
  if (!svg) return null;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}
