import { S } from "../klanker/geometry.ts";
import type { OverlayMark } from "./mood.ts";

/**
 * Top-left of the mark, as a fraction of the 1:1 body.
 * A negative y puts the mark above the body. The body box does not grow.
 */
const ANCHOR: Record<"polygon" | "image", { x: number; y: number; s: number }> = {
  polygon: { x: 0.64, y: -0.24, s: 0.52 },
  image: { x: 0.62, y: -0.22, s: 0.5 },
};

export interface MarkPlace {
  x: number;
  y: number;
  s: number;
}

/** Upper right of this base. The mark may leave the layout box. */
export function markPlace(base: "polygon" | "image" | "sprite", box: number): MarkPlace {
  const anchor = ANCHOR[base === "polygon" ? "polygon" : "image"];
  if (box > 0 && anchor.s * box < 8) return { ...anchor, s: Math.min(0.62, 8 / box) };
  return anchor;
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
  anger: [
    { d: "M12.5 12.7 L12.8 13.3 L13.2 13.9 L13.5 14.6 L14.0 15.1 L14.6 15.7 L15.3 16.1 L16.1 16.3 L16.9 16.3 L17.8 16.2 L18.6 16.0 L19.3 15.8 L20.0 15.6 L20.7 15.0 L21.0 14.3 L21.1 13.4 L20.8 12.6 L20.2 12.0 L19.5 11.6 L18.6 11.6 L17.8 11.9 L17.4 12.4 L16.9 12.8 L16.6 13.1 L16.3 13.3 L16.1 13.5 L15.9 13.6 L15.6 13.7 L15.3 13.6 L14.9 13.3 L14.5 13.0 L14.1 12.5 L13.7 11.9 L13.5 11.7 L13.3 11.6 L13.0 11.6 L12.7 11.7 L12.5 11.9 L12.4 12.1 L12.4 12.4 Z", fill: true },
    { d: "M11.3 12.5 L10.7 12.8 L10.1 13.2 L9.4 13.5 L8.9 14.0 L8.3 14.6 L7.9 15.3 L7.7 16.1 L7.7 16.9 L7.8 17.8 L8.0 18.6 L8.2 19.3 L8.4 20.0 L9.0 20.7 L9.7 21.0 L10.6 21.1 L11.4 20.8 L12.0 20.2 L12.4 19.5 L12.4 18.6 L12.1 17.8 L11.6 17.4 L11.2 16.9 L10.9 16.6 L10.7 16.3 L10.5 16.1 L10.4 15.9 L10.3 15.6 L10.4 15.3 L10.7 14.9 L11.0 14.5 L11.5 14.1 L12.1 13.7 L12.3 13.5 L12.4 13.3 L12.4 13.0 L12.3 12.7 L12.1 12.5 L11.9 12.4 L11.6 12.4 Z", fill: true },
    { d: "M11.5 11.3 L11.2 10.7 L10.8 10.1 L10.5 9.4 L10.0 8.9 L9.4 8.3 L8.7 7.9 L7.9 7.7 L7.1 7.7 L6.2 7.8 L5.4 8.0 L4.7 8.2 L4.0 8.4 L3.3 9.0 L3.0 9.7 L2.9 10.6 L3.2 11.4 L3.8 12.0 L4.5 12.4 L5.4 12.4 L6.2 12.1 L6.6 11.6 L7.1 11.2 L7.4 10.9 L7.7 10.7 L7.9 10.5 L8.1 10.4 L8.4 10.3 L8.7 10.4 L9.1 10.7 L9.5 11.0 L9.9 11.5 L10.3 12.1 L10.5 12.3 L10.7 12.4 L11.0 12.4 L11.3 12.3 L11.5 12.1 L11.6 11.9 L11.6 11.6 Z", fill: true },
    { d: "M12.7 11.5 L13.3 11.2 L13.9 10.8 L14.6 10.5 L15.1 10.0 L15.7 9.4 L16.1 8.7 L16.3 7.9 L16.3 7.1 L16.2 6.2 L16.0 5.4 L15.8 4.7 L15.6 4.0 L15.0 3.3 L14.3 3.0 L13.4 2.9 L12.6 3.2 L12.0 3.8 L11.6 4.5 L11.6 5.4 L11.9 6.2 L12.4 6.6 L12.8 7.1 L13.1 7.4 L13.3 7.7 L13.5 7.9 L13.6 8.1 L13.7 8.4 L13.6 8.7 L13.3 9.1 L13.0 9.5 L12.5 9.9 L11.9 10.3 L11.7 10.5 L11.6 10.7 L11.6 11.0 L11.7 11.3 L11.9 11.5 L12.1 11.6 L12.4 11.6 Z", fill: true },
  ],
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
  sleep: [
    { d: "M3 8 H11 L3 13 H11" },
    { d: "M13 4 H19 L13 8 H19" },
    { d: "M15 11 H21 L15 15 H21" },
  ],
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

/** Idle loop for one mark. The body does not drive it. */
const MARK_MOTION: Record<Exclude<OverlayMark, "none">, string> = {
  joy: "flicker",
  sparkle: "twinkle",
  hearts: "float",
  dollar: "bob",
  flame: "flicker",
  closed: "deny",
  anger: "throb",
  steam: "puff",
  shock: "radiate",
  sweat: "drip",
  panic: "flicker",
  blush: "pulse",
  attention: "radiate",
  bulb: "flash",
  scribble: "jitter",
  gloom: "droop",
  ghost: "sway",
  sleep: "rise",
  question: "rock",
  bang: "pop",
  dots: "wave",
};

export function markMotion(mark: OverlayMark): string {
  return mark === "none" ? "still" : MARK_MOTION[mark];
}

export function markPaths(mark: OverlayMark): string {
  if (mark === "none") return "";
  return DRAWS[mark].map((part) => part.d).join(" ");
}

export function MarkGlyph({ mark, animate = false }: { mark: OverlayMark; animate?: boolean }) {
  if (mark === "none") return null;
  const motion = animate ? markMotion(mark) : "still";
  return (
    <g strokeLinejoin="round" strokeLinecap="round" data-mark-motion={motion}>
      {DRAWS[mark].map((part, index) =>
        part.fill ? (
          <path
            key={index}
            data-part={index}
            d={part.d}
            fill="var(--ink-primary)"
            stroke="var(--bg-surface)"
            strokeWidth={2.2}
            paintOrder="stroke fill"
          />
        ) : (
          <g key={index} data-part={index}>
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
