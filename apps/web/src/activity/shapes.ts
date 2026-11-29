import { EYE_DX, EYE_R, EYE_Y, LOOK, S, SOLID_TILE } from "../klanker/geometry.ts";
import type { Pose } from "../klanker/behavior.ts";
import type { PolygonShape } from "./types.ts";

const f = (n: number) => (Math.abs(n) < 1e-6 ? "0" : n.toFixed(4));

/** Solid outline in the block view box. Eyes are a layer above this path. */
export function shapePath(shape: PolygonShape): string {
  if (shape === "triangle") {
    return `M0 ${f(-S / 2)}L${f(S / 2)} ${f(S / 2)}L${f(-S / 2)} ${f(S / 2)}Z`;
  }
  if (shape === "star") return starPath();
  return SOLID_TILE;
}

function starPath(): string {
  const outer = S / 2;
  const inner = outer * 0.42;
  let d = "";
  for (let i = 0; i < 10; i += 1) {
    const radius = i % 2 === 0 ? outer : inner;
    const angle = -Math.PI / 2 + (i * Math.PI) / 5;
    const x = Math.cos(angle) * radius;
    const y = Math.sin(angle) * radius;
    d += `${i === 0 ? "M" : "L"}${f(x)} ${f(y)}`;
  }
  return `${d}Z`;
}

interface EyeSpot {
  x: number;
  y: number;
  r: number;
}

/** Eye centres in the same view box as the outline, so each shape looks right. */
function eyeSpots(shape: PolygonShape): [EyeSpot, EyeSpot] {
  if (shape === "triangle") {
    const r = 0.07 * S;
    const y = 0.14 * S;
    return [
      { x: -0.12 * S, y, r },
      { x: 0.12 * S, y, r },
    ];
  }
  if (shape === "star") {
    const r = 0.055 * S;
    const y = 0.02 * S;
    return [
      { x: -0.1 * S, y, r },
      { x: 0.1 * S, y, r },
    ];
  }
  return [
    { x: -EYE_DX, y: EYE_Y, r: EYE_R },
    { x: EYE_DX, y: EYE_Y, r: EYE_R },
  ];
}

export interface PlacedEye {
  ex: number;
  ey: number;
  rx: number;
  ry: number;
  open: number;
}

/** Blink and look, using the same gaze travel as the block engine. */
export function placedEyes(shape: PolygonShape, pose: Pick<Pose, "l" | "r" | "gx" | "gy" | "size">, eyeScale: number): [PlacedEye, PlacedEye] {
  return eyeSpots(shape).map((spot, index) => {
    const open = index === 0 ? pose.l : pose.r;
    const sign = spot.x < 0 ? -1 : 1;
    let ex = spot.x + pose.gx * LOOK;
    const ey = spot.y + pose.gy * LOOK * 0.8;
    if (sign * pose.gx > 0) ex += -pose.gx * LOOK * 0.15 * sign;
    const rx = spot.r * pose.size * eyeScale;
    const ry = rx * Math.max(open, 0.08);
    return { ex, ey, rx, ry, open };
  }) as [PlacedEye, PlacedEye];
}
