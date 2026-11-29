import type { ActivityState, PersonaTraits } from "./types.ts";

/**
 * Ten cells of the app mark, in a 4 by 5 grid. The same cells are drawn
 * on the cube face. The component does not load an image.
 */
export const MARK_CELLS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [0, 1],
  [0, 2],
  [0, 3],
  [0, 4],
  [1, 2],
  [2, 1],
  [2, 3],
  [3, 0],
  [3, 4],
];

export interface AvatarPalette {
  orb: string;
  ring: string;
  top: string;
  left: string;
  right: string;
  edge: string;
  mark: string;
  eye: string;
  flash: string;
  facet: string;
}

export interface AvatarPose {
  scale: number;
  /** Degrees around the cube center. */
  rot: number;
  tx: number;
  ty: number;
  glow: number;
  flash: number;
  /** 0..1 across the orb. Negative hides the band. */
  shimmer: number;
  /** Radians. Null hides the orbiting facet. */
  facet: number | null;
}

export interface CubePaths {
  top: string;
  left: string;
  right: string;
  /** Maps the 24-unit mark onto the right face. */
  mark: string;
}

const TOP: Array<[number, number]> = [
  [32, 16],
  [48, 24],
  [32, 32],
  [16, 24],
];
const LEFT: Array<[number, number]> = [
  [16, 24],
  [32, 32],
  [32, 50],
  [16, 42],
];
const RIGHT: Array<[number, number]> = [
  [32, 32],
  [48, 24],
  [48, 42],
  [32, 50],
];

function roundedPath(points: Array<[number, number]>, radius: number): string {
  if (radius <= 0.25) {
    return `${points.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join(" ")} Z`;
  }
  const n = points.length;
  let d = "";
  for (let i = 0; i < n; i++) {
    const prev = points[(i - 1 + n) % n];
    const cur = points[i];
    const next = points[(i + 1) % n];
    const v1x = cur[0] - prev[0];
    const v1y = cur[1] - prev[1];
    const v2x = next[0] - cur[0];
    const v2y = next[1] - cur[1];
    const l1 = Math.hypot(v1x, v1y) || 1;
    const l2 = Math.hypot(v2x, v2y) || 1;
    const r = Math.min(radius, l1 / 2.4, l2 / 2.4);
    const ax = cur[0] - (v1x / l1) * r;
    const ay = cur[1] - (v1y / l1) * r;
    const bx = cur[0] + (v2x / l2) * r;
    const by = cur[1] + (v2y / l2) * r;
    d += i === 0 ? `M${ax.toFixed(2)} ${ay.toFixed(2)} ` : `L${ax.toFixed(2)} ${ay.toFixed(2)} `;
    d += `Q${cur[0].toFixed(2)} ${cur[1].toFixed(2)} ${bx.toFixed(2)} ${by.toFixed(2)} `;
  }
  return `${d}Z`;
}

export function cubePaths(softness: number): CubePaths {
  const radius = 0.6 + softness * 7;
  const tl = RIGHT[0];
  const tr = RIGHT[1];
  const bl = RIGHT[3];
  const a = (tr[0] - tl[0]) / 24;
  const b = (tr[1] - tl[1]) / 24;
  const c = (bl[0] - tl[0]) / 24;
  const d = (bl[1] - tl[1]) / 24;
  return {
    top: roundedPath(TOP, radius),
    left: roundedPath(LEFT, radius),
    right: roundedPath(RIGHT, radius),
    mark: `matrix(${a.toFixed(4)} ${b.toFixed(4)} ${c.toFixed(4)} ${d.toFixed(4)} ${tl[0]} ${tl[1]})`,
  };
}

function hsla(h: number, s: number, l: number, a: number): string {
  return `hsla(${h} ${s}% ${l}% / ${a})`;
}

export function paletteFor(state: ActivityState, hue: number): AvatarPalette {
  if (state === "offline") {
    return {
      orb: "hsla(0 0% 40% / 0.16)",
      ring: "hsla(0 0% 62% / 0.45)",
      top: "hsla(0 0% 58% / 0.55)",
      left: "hsla(0 0% 36% / 0.8)",
      right: "hsla(0 0% 46% / 0.8)",
      edge: "hsla(0 0% 72% / 0.55)",
      mark: "var(--ink-primary)",
      eye: "var(--accent)",
      flash: "hsla(0 0% 100% / 0.4)",
      facet: "hsla(0 0% 80% / 0.9)",
    };
  }
  if (state === "error") {
    return {
      orb: "hsla(0 72% 48% / 0.22)",
      ring: "hsla(0 78% 58% / 0.85)",
      top: "hsla(0 70% 62% / 0.7)",
      left: "hsla(0 62% 36% / 0.88)",
      right: "hsla(0 68% 46% / 0.9)",
      edge: "hsla(0 85% 72% / 0.95)",
      mark: "var(--ink-primary)",
      eye: "var(--accent)",
      flash: "hsla(0 90% 70% / 0.7)",
      facet: "hsla(0 80% 70% / 0.95)",
    };
  }
  if (state === "incompatible") {
    return {
      orb: "hsla(38 90% 48% / 0.22)",
      ring: "hsla(38 92% 58% / 0.9)",
      top: "hsla(40 80% 62% / 0.75)",
      left: "hsla(32 70% 36% / 0.9)",
      right: "hsla(36 78% 46% / 0.9)",
      edge: "hsla(42 95% 70% / 0.95)",
      mark: "var(--ink-primary)",
      eye: "var(--accent)",
      flash: "hsla(40 100% 70% / 0.55)",
      facet: "hsla(42 90% 68% / 0.95)",
    };
  }
  const lift = state === "done" ? 8 : 0;
  return {
    orb: hsla(hue, 55, 52, state === "done" ? 0.34 : 0.18),
    ring: hsla(hue, 70, 68 + lift, 0.8),
    top: hsla(hue, 48, 64 + lift, 0.72),
    left: hsla(hue, 42, 38, 0.88),
    right: hsla(hue, 46, 50 + lift / 2, 0.9),
    edge: hsla(hue, 75, 78, 0.95),
    mark: "var(--ink-primary)",
    eye: "var(--accent)",
    flash: "hsla(0 0% 100% / 0.85)",
    facet: hsla(hue, 80, 72, 0.95),
  };
}

/** A still frame. Reduced motion and the first paint use this. */
export function stillPose(state: ActivityState, traits: PersonaTraits): AvatarPose {
  const base: AvatarPose = { scale: 1, rot: 0, tx: 0, ty: 0, glow: 0.42, flash: 0, shimmer: -1, facet: null };
  switch (state) {
    case "idle":
      return { ...base, scale: 1 + traits.wobble * 0.03, glow: 0.4 };
    case "connecting":
      return { ...base, scale: 1.05, glow: 0.85 };
    case "thinking":
      return { ...base, rot: 16 + traits.facet * 18, glow: 0.5 };
    case "tool-running":
      return { ...base, rot: 8, glow: 0.55, facet: traits.facet * Math.PI * 2 };
    case "streaming":
      return { ...base, glow: 0.6, shimmer: 0.45 + traits.facet * 0.2 };
    case "waiting-for-user":
      return { ...base, ty: -2.4, scale: 1.03, glow: 0.9 };
    case "done":
      return { ...base, scale: 1.07, glow: 0.95, flash: 0.82 };
    case "error":
      return { ...base, glow: 0.7 };
    case "offline":
      return { ...base, glow: 0.2 };
    case "incompatible":
      return { ...base, glow: 0.62 };
  }
}

/** Motion for one second-clock reading. `reduced` keeps the still frame. */
export function poseAt(state: ActivityState, traits: PersonaTraits, t: number, reduced: boolean): AvatarPose {
  if (reduced || state === "offline") return stillPose(state, traits);
  const still = stillPose(state, traits);
  const wobble = 0.35 + traits.wobble;
  switch (state) {
    case "idle":
      return {
        ...still,
        scale: 1 + Math.sin(t * 1.6) * 0.035 * wobble,
        rot: Math.sin(t * 0.7) * 4 * wobble,
        glow: 0.34 + (Math.sin(t * 1.6) * 0.5 + 0.5) * 0.16,
      };
    case "connecting":
      return {
        ...still,
        scale: 1 + (Math.sin(t * 4.2) * 0.5 + 0.5) * 0.08,
        glow: 0.35 + (Math.sin(t * 4.2) * 0.5 + 0.5) * 0.6,
      };
    case "thinking":
      return {
        ...still,
        rot: t * traits.spin * 36,
        glow: 0.45 + Math.sin(t * 1.4) * 0.08,
      };
    case "tool-running":
      return {
        ...still,
        rot: t * traits.spin * 22,
        facet: t * (1.4 + traits.facet),
        glow: 0.5,
      };
    case "streaming":
      return {
        ...still,
        rot: Math.sin(t * 1.2) * 3,
        shimmer: (t * 0.55) % 1,
        glow: 0.5 + Math.sin(t * 6) * 0.12,
      };
    case "waiting-for-user":
      return {
        ...still,
        ty: Math.sin(t * 2.4) * 2.4,
        scale: 1.02 + Math.sin(t * 2.4) * 0.02,
        glow: 0.55 + (Math.sin(t * 2.4) * 0.5 + 0.5) * 0.4,
      };
    case "done": {
      const flash = Math.max(0, 1 - t * 1.5);
      return { ...still, scale: 1 + flash * 0.08, glow: 0.45 + flash * 0.5, flash };
    }
    case "error":
      return { ...still, tx: Math.sin(t * 28) * 1.5, glow: 0.65 };
    case "incompatible":
      return { ...still, glow: 0.45 + (Math.sin(t * 1.3) * 0.5 + 0.5) * 0.25 };
    default:
      return still;
  }
}

export function facetCenter(angle: number): { x: number; y: number } {
  return {
    x: 32 + Math.cos(angle) * 16,
    y: 33 + Math.sin(angle) * 11,
  };
}

export function cubeTransform(pose: AvatarPose): string {
  return `translate(${pose.tx.toFixed(2)} ${pose.ty.toFixed(2)}) translate(32 34) rotate(${pose.rot.toFixed(2)}) scale(${pose.scale.toFixed(3)}) translate(-32 -34)`;
}
