import { LOOK, S } from "../klanker/geometry.ts";
import type { Mood, Pose } from "../klanker/behavior.ts";

const f = (n: number) => (Math.abs(n) < 1e-6 ? "0" : n.toFixed(4));

export interface EyeSpot {
  x: number;
  y: number;
  r: number;
}

export type EyeStyle = "oval" | "shut" | "smile";

export interface PlacedEye {
  d: string;
  style: EyeStyle;
}

function ellipsePath(cx: number, cy: number, rx: number, ry: number): string {
  return (
    `M${f(cx - rx)} ${f(cy)}` +
    `A${f(rx)} ${f(ry)} 0 1 0 ${f(cx + rx)} ${f(cy)}` +
    `A${f(rx)} ${f(ry)} 0 1 0 ${f(cx - rx)} ${f(cy)}Z`
  );
}

/** A short stroke. Smile bows up. A shut eye is almost flat. */
function arcPath(cx: number, cy: number, rx: number, up: boolean): string {
  const lift = up ? -rx * 0.95 : rx * 0.22;
  return `M${f(cx - rx)} ${f(cy)}Q${f(cx)} ${f(cy + lift)} ${f(cx + rx)} ${f(cy)}`;
}

function eyeStyle(mood: Mood, open: number): EyeStyle {
  if (mood === "happy") return "smile";
  if (mood === "sleeping" || mood === "offline" || open <= 0.22) return "shut";
  return "oval";
}

/** Small dark vertical ovals. Asleep and happy close them into arcs. */
export function placedEyes(
  spots: readonly EyeSpot[],
  pose: Pick<Pose, "l" | "r" | "gx" | "gy" | "size">,
  eyeScale: number,
  mood: Mood,
): [PlacedEye, PlacedEye] {
  return spots.map((spot, index) => {
    const open = index === 0 ? pose.l : pose.r;
    const sign = spot.x < 0 ? -1 : 1;
    let ex = spot.x + pose.gx * LOOK;
    const ey = spot.y + pose.gy * LOOK * 0.8;
    if (sign * pose.gx > 0) ex += -pose.gx * LOOK * 0.15 * sign;
    const scale = spot.r * pose.size * eyeScale;
    const style = eyeStyle(mood, open);
    if (style === "oval") {
      const ry = scale * Math.max(open, 0.35);
      const rx = scale * 0.38;
      return { d: ellipsePath(ex, ey, rx, ry), style };
    }
    return { d: arcPath(ex, ey, scale * 0.72, style === "smile"), style };
  }) as [PlacedEye, PlacedEye];
}

export const EYE_INK = "#161616";
export const EYE_STROKE = 0.045 * S;
