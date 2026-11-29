import { S } from "../klanker/geometry.ts";
import type { OverlayMark } from "./mood.ts";
import type { PolygonShape } from "./types.ts";

/**
 * Where a mark sits on the silhouette, as fractions of the 1:1 box.
 * The mark stays inside the box. It is not a hole in the square.
 */
const ANCHOR: Record<PolygonShape | "image", { x: number; y: number; s: number }> = {
  triangle: { x: 0.58, y: 0.04, s: 0.34 },
  star: { x: 0.6, y: 0.02, s: 0.34 },
  square: { x: 0.62, y: 0.02, s: 0.34 },
  image: { x: 0.62, y: 0.04, s: 0.32 },
};

export interface MarkPlace {
  x: number;
  y: number;
  s: number;
}

/** Upper right of this base, grown a little at the smallest sizes, still inside the box. */
export function markPlace(base: PolygonShape | "image" | "sprite", box: number): MarkPlace {
  const anchor = ANCHOR[base === "sprite" ? "image" : base];
  let s = anchor.s;
  if (box > 0 && s * box < 7) s = Math.min(0.4, 7 / box);
  // The halo stroke sits outside the glyph. Keep that stroke inside the box.
  const halo = (2.5 / 24) * s;
  const margin = Math.max(halo, box > 0 ? 1 / box : 0.02);
  let x = Math.min(anchor.x, 1 - s - margin);
  let y = Math.min(anchor.y, 1 - s - margin);
  if (x < margin) x = margin;
  if (y < margin) y = margin;
  return { x, y, s };
}

interface MarkDraw {
  d: string;
  fill?: boolean;
}

const DRAWS: Record<Exclude<OverlayMark, "none">, readonly MarkDraw[]> = {
  joy: [
    { d: "M4 9 Q9 4 14 9" },
    { d: "M10 16 Q15 11 20 16" },
  ],
  sparkle: [
    { d: "M8 3 L9.2 6.8 L13 8 L9.2 9.2 L8 13 L6.8 9.2 L3 8 L6.8 6.8 Z", fill: true },
    { d: "M17 11 L17.8 14.2 L21 15 L17.8 15.8 L17 19 L16.2 15.8 L13 15 L16.2 14.2 Z", fill: true },
  ],
  hearts: [
    { d: "M8 15 C5 12.2 4 10 5.6 8.4 C6.6 7.4 7.8 8 8 8.6 C8.2 8 9.4 7.4 10.4 8.4 C12 10 11 12.2 8 15 Z", fill: true },
    { d: "M16 18 C13.4 15.6 12.6 13.8 13.9 12.4 C14.8 11.6 15.8 12.1 16 12.6 C16.2 12.1 17.2 11.6 18.1 12.4 C19.4 13.8 18.6 15.6 16 18 Z", fill: true },
  ],
  dollar: [{ d: "M15 4 V20 M16.5 7.2 C16.5 5.2 7.5 5.2 7.5 8.8 C7.5 12.2 16.5 11 16.5 14.6 C16.5 18.2 7.5 18.2 7.5 16.2" }],
  flame: [{ d: "M12 3 C14 7 18 10 18 15 C18 19 15.4 21 12 21 C8.6 21 6 19 6 15 C6 11 9 8 10 6 C10.6 8 11 8 12 3 Z", fill: true }],
  closed: [{ d: "M4 7 L10 12 L4 17 M20 7 L14 12 L20 17" }],
  anger: [{ d: "M12 3 L14.2 9.8 L21 12 L14.2 14.2 L12 21 L9.8 14.2 L3 12 L9.8 9.8 Z", fill: true }],
  steam: [
    { d: "M6 16 m-2.3 0 a2.3 2.3 0 1 0 4.6 0 a2.3 2.3 0 1 0 -4.6 0", fill: true },
    { d: "M12 9 m-2.5 0 a2.5 2.5 0 1 0 5 0 a2.5 2.5 0 1 0 -5 0", fill: true },
    { d: "M18 16 m-2.3 0 a2.3 2.3 0 1 0 4.6 0 a2.3 2.3 0 1 0 -4.6 0", fill: true },
  ],
  shock: [{ d: "M12 12 L12 4 M12 12 L19 6 M12 12 L20 12 M12 12 L19 18 M12 12 L12 20 M12 12 L5 18 M12 12 L4 12 M12 12 L5 6" }],
  sweat: [{ d: "M12 3.5 C12 3.5 18.5 12 18.5 16 A6.5 6.5 0 1 1 5.5 16 C5.5 12 12 3.5 12 3.5 Z", fill: true }],
  panic: [{ d: "M3 15 C6 7 8 20 12 12 C16 4 18 18 21 9" }],
  blush: [{ d: "M4 7 L9 9 M4 12 L9 14 M4 17 L9 19 M15 7 L20 9 M15 12 L20 14 M15 17 L20 19" }],
  attention: [{ d: "M5 20 V8 M12 20 V4 M19 20 V8" }],
  bulb: [{ d: "M12 3.5 A5.5 5.5 0 0 1 12 14.5 A5.5 5.5 0 0 1 12 3.5 M9.5 16 H14.5 M10.2 18.5 H13.8 M11 21 H13" }],
  scribble: [
    { d: "M7 17 C4 17 4 13 7 13 C7 9 12 9 13 12 C16 11 20 13 19 17 Z", fill: true },
    { d: "M8 15 C10 13 11 16 13 14 C15 12 16 16 18 14" },
  ],
  gloom: [{ d: "M6 4 C8 8 4 10 6 14 C8 18 4 20 6 22 M12 4 C14 8 10 10 12 14 C14 18 10 20 12 22 M18 4 C20 8 16 10 18 14 C20 18 16 20 18 22" }],
  ghost: [
    { d: "M7 12 C7 7 17 7 17 12 V20 L15 18 L12 20 L9 18 L7 20 Z", fill: true },
    { d: "M10 12.5 H10.8 M13.6 12.5 H14.4" },
  ],
  sleep: [{ d: "M3 8 H11 L3 13 H11 M13 4 H19 L13 8 H19 M15 11 H21 L15 15 H21" }],
  question: [{ d: "M8 9 C8 5 17 5 17 9.5 C17 13 12 12.5 12 16 M12 19.5 V20.5" }],
  bang: [
    { d: "M11 3 H13 L12.4 15 H11.6 Z", fill: true },
    { d: "M11 18 H13 V20.5 H11 Z", fill: true },
  ],
  dots: [
    { d: "M5 14 m-2 0 a2 2 0 1 0 4 0 a2 2 0 1 0 -4 0", fill: true },
    { d: "M12 14 m-2 0 a2 2 0 1 0 4 0 a2 2 0 1 0 -4 0", fill: true },
    { d: "M19 14 m-2 0 a2 2 0 1 0 4 0 a2 2 0 1 0 -4 0", fill: true },
  ],
};

export function markPaths(mark: OverlayMark): string {
  if (mark === "none") return "";
  return DRAWS[mark].map((part) => part.d).join(" ");
}

export function MarkGlyph({ mark }: { mark: OverlayMark }) {
  if (mark === "none") return null;
  return (
    <g strokeLinejoin="round" strokeLinecap="round">
      {DRAWS[mark].map((part, index) =>
        part.fill ? (
          <path
            key={index}
            d={part.d}
            fill="var(--ink-primary)"
            stroke="var(--bg-surface)"
            strokeWidth={2.2}
            paintOrder="stroke fill"
          />
        ) : (
          <g key={index}>
            <path d={part.d} fill="none" stroke="var(--bg-surface)" strokeWidth={5} />
            <path d={part.d} fill="none" stroke="var(--ink-primary)" strokeWidth={2.2} />
          </g>
        ),
      )}
    </g>
  );
}

/** Translate a box fraction into the block view box and scale the 24-unit glyph. */
export function markGroupTransform(place: MarkPlace): string {
  const vx = -S / 2 + place.x * S;
  const vy = -S / 2 + place.y * S;
  const vs = place.s * S;
  return `translate(${vx.toFixed(4)} ${vy.toFixed(4)}) scale(${(vs / 24).toFixed(5)})`;
}
