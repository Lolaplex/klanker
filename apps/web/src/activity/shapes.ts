import { LOOK, S } from "../klanker/geometry.ts";
import type { Mood, Pose } from "../klanker/behavior.ts";
import type { PolygonShape } from "./types.ts";

const f = (n: number) => (Math.abs(n) < 1e-6 ? "0" : n.toFixed(4));

interface Pt {
  x: number;
  y: number;
}

const R = S / 2;

function add(a: Pt, b: Pt): Pt {
  return { x: a.x + b.x, y: a.y + b.y };
}

function sub(a: Pt, b: Pt): Pt {
  return { x: a.x - b.x, y: a.y - b.y };
}

function mul(a: Pt, k: number): Pt {
  return { x: a.x * k, y: a.y * k };
}

function len(a: Pt): number {
  return Math.hypot(a.x, a.y);
}

function norm(a: Pt): Pt {
  const d = len(a) || 1;
  return { x: a.x / d, y: a.y / d };
}

/** Circular fillet. The sides stay, and every corner is an arc. */
function roundedPath(points: Pt[], radius: number): string {
  const n = points.length;
  const corners = points.map((curr, i) => {
    const prev = points[(i + n - 1) % n];
    const next = points[(i + 1) % n];
    const toPrev = norm(sub(prev, curr));
    const toNext = norm(sub(next, curr));
    const dot = Math.max(-1, Math.min(1, toPrev.x * toNext.x + toPrev.y * toNext.y));
    const half = Math.max(Math.acos(dot) / 2, 1e-3);
    const dist = Math.min(radius / Math.tan(half), len(sub(prev, curr)) * 0.46, len(sub(next, curr)) * 0.46);
    const arc = Math.max(dist * Math.tan(half), 1e-4);
    const a = add(curr, mul(toPrev, dist));
    const c = add(curr, mul(toNext, dist));
    const sweep = sweepShorter(a, c, add(curr, mul(norm(add(toPrev, toNext)), arc / Math.sin(half))));
    return { a, c, arc, sweep };
  });
  let d = `M${f(corners[0].a.x)} ${f(corners[0].a.y)}`;
  for (let i = 0; i < n; i += 1) {
    const corner = corners[i];
    const next = corners[(i + 1) % n];
    d += `A${f(corner.arc)} ${f(corner.arc)} 0 0 ${corner.sweep} ${f(corner.c.x)} ${f(corner.c.y)}L${f(next.a.x)} ${f(next.a.y)}`;
  }
  return `${d}Z`;
}

/** SVG sweep for the shorter arc. Positive atan2 is clockwise in this y-down space. */
function sweepShorter(a: Pt, c: Pt, center: Pt): 0 | 1 {
  const angA = Math.atan2(a.y - center.y, a.x - center.x);
  const angC = Math.atan2(c.y - center.y, c.x - center.x);
  let delta = (angC - angA) % (Math.PI * 2);
  if (delta > Math.PI) delta -= Math.PI * 2;
  if (delta < -Math.PI) delta += Math.PI * 2;
  return delta >= 0 ? 1 : 0;
}

function regular(count: number, radius: number, turn: number): Pt[] {
  return Array.from({ length: count }, (_, i) => {
    const angle = turn - Math.PI / 2 + (i * 2 * Math.PI) / count;
    return { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius };
  });
}

function starPoints(count: number, outer: number, inner: number, turn: number): Pt[] {
  const pts: Pt[] = [];
  for (let i = 0; i < count * 2; i += 1) {
    const radius = i % 2 === 0 ? outer : inner;
    const angle = turn - Math.PI / 2 + (i * Math.PI) / count;
    pts.push({ x: Math.cos(angle) * radius, y: Math.sin(angle) * radius });
  }
  return pts;
}

/**
 * Soft blobs. Corners are round, points are shallow, and most outlines
 * tilt a little. The body stays large inside the box.
 */
export function shapePath(shape: PolygonShape): string {
  const body = R * 0.94;
  if (shape === "circle") {
    return `M${f(body)} 0A${f(body)} ${f(body)} 0 1 0 ${f(-body)} 0A${f(body)} ${f(body)} 0 1 0 ${f(body)} 0Z`;
  }
  if (shape === "triangle") return roundedPath(regular(3, body, -0.18), body * 0.38);
  if (shape === "star") return roundedPath(starPoints(4, body, body * 0.58, -0.22), body * 0.2);
  if (shape === "pill") return roundedPath(
    [
      { x: -body * 0.58, y: -body },
      { x: body * 0.58, y: -body },
      { x: body * 0.58, y: body },
      { x: -body * 0.58, y: body },
    ],
    body * 0.56,
  );
  if (shape === "blob") {
    const radii = [1, 0.86, 0.98, 0.8, 0.96, 0.84, 1.02, 0.88];
    const pts = radii.map((scale, i) => {
      const angle = -0.2 - Math.PI / 2 + (i * 2 * Math.PI) / radii.length;
      return { x: Math.cos(angle) * body * scale, y: Math.sin(angle) * body * scale };
    });
    return roundedPath(pts, body * 0.28);
  }
  return roundedPath(regular(4, body * 0.92, -0.14), body * 0.38);
}

interface EyeSpot {
  x: number;
  y: number;
  r: number;
}

function eyeSpots(shape: PolygonShape): [EyeSpot, EyeSpot] {
  const r = 0.1 * S;
  const dx = 0.13 * S;
  const y =
    shape === "triangle" ? 0.08 * S : shape === "pill" ? -0.1 * S : shape === "star" ? 0.01 * S : -0.02 * S;
  return [
    { x: -dx, y, r },
    { x: dx, y, r },
  ];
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
  shape: PolygonShape,
  pose: Pick<Pose, "l" | "r" | "gx" | "gy" | "size">,
  eyeScale: number,
  mood: Mood,
): [PlacedEye, PlacedEye] {
  return eyeSpots(shape).map((spot, index) => {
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
