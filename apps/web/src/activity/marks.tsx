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
  /** Ink width in the 24-unit box. */
  ink?: number;
  halo?: number;
  color?: string;
}

/** Four separate arcs. Each bows toward an empty centre. The set is turned about 18°. */
const ANGER_INK = "var(--danger)";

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
  closed: [{ d: "M4 7 L10 12 L4 17 M20 7 L14 12 L20 17", ink: 3.2, halo: 4.4 }],
  anger: [
    { d: "M10.67 3.16 Q13.17 8.39 18.28 5.63", ink: 3.4, halo: 4.4, color: ANGER_INK },
    { d: "M5.72 18.37 Q10.83 15.61 13.33 20.84", ink: 3.4, halo: 4.4, color: ANGER_INK },
    { d: "M5.63 5.72 Q8.39 10.83 3.16 13.33", ink: 3.4, halo: 4.4, color: ANGER_INK },
    { d: "M20.84 10.67 Q15.61 13.17 18.37 18.28", ink: 3.4, halo: 4.4, color: ANGER_INK },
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
            fill={part.color ?? "var(--ink-primary)"}
            stroke="var(--bg-surface)"
            strokeWidth={part.halo ?? 2.2}
            paintOrder="stroke fill"
          />
        ) : (
          <g key={index} data-part={index}>
            <path d={part.d} fill="none" stroke="var(--bg-surface)" strokeWidth={part.halo ?? 5} />
            <path d={part.d} fill="none" stroke={part.color ?? "var(--ink-primary)"} strokeWidth={part.ink ?? 2.2} />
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
