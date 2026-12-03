import { S } from "../klanker/geometry.ts";

/**
 * Schema 1 body. Every field is a small integer. Two instances that
 * share these numbers draw the same outline. Paths are not stored.
 *
 * `n`       corners, 3..8
 * `depth`   0 = short points (inner radius 0.58), 255 = no indent
 * `round`   0 = sharp, 255 = the sides are fully consumed. A square
 *           at 255 is a circle.
 * `turn`    0..255. 0 puts a corner at the top. 32 turns a square
 *           so its sides are level (45 degrees).
 * `aspect`  64..192. 128 is square. Lower is taller.
 * `wobble`  0 = regular. Higher varies each radius.
 */
export const BODY_VERSION = 1;

export interface BodyRecord {
  v: 1;
  n: number;
  depth: number;
  round: number;
  turn: number;
  aspect: number;
  wobble: number;
}

interface Pt {
  x: number;
  y: number;
}

const f = (n: number) => (Math.abs(n) < 1e-6 ? "0" : n.toFixed(4));

/** Logo block: flat sides, corner radius 0.31 of the side. */
const SQUARE: BodyRecord = { v: 1, n: 4, depth: 255, round: 158, turn: 32, aspect: 128, wobble: 0 };

export const BODY_PRESETS = {
  square: SQUARE,
  circle: { ...SQUARE, round: 255 },
  tilt: { ...SQUARE, round: 158, turn: 44 },
  triangle: { v: 1, n: 3, depth: 255, round: 150, turn: 6, aspect: 128, wobble: 0 },
  pentagon: { v: 1, n: 5, depth: 255, round: 150, turn: 0, aspect: 128, wobble: 0 },
  hexagon: { v: 1, n: 6, depth: 255, round: 140, turn: 0, aspect: 128, wobble: 0 },
  star4: { v: 1, n: 4, depth: 95, round: 185, turn: 8, aspect: 128, wobble: 0 },
  star5: { v: 1, n: 5, depth: 80, round: 170, turn: 0, aspect: 128, wobble: 0 },
  star6: { v: 1, n: 6, depth: 80, round: 165, turn: 0, aspect: 128, wobble: 0 },
  star8: { v: 1, n: 8, depth: 100, round: 175, turn: 0, aspect: 128, wobble: 0 },
  clover: { v: 1, n: 4, depth: 18, round: 240, turn: 0, aspect: 128, wobble: 0 },
  pill: { v: 1, n: 4, depth: 255, round: 255, turn: 32, aspect: 76, wobble: 0 },
  blob: { v: 1, n: 6, depth: 255, round: 155, turn: 6, aspect: 148, wobble: 220 },
  bean: { v: 1, n: 3, depth: 255, round: 200, turn: 18, aspect: 96, wobble: 140 },
} as const satisfies Record<string, BodyRecord>;

export const PRESET_IDS = Object.keys(BODY_PRESETS) as (keyof typeof BODY_PRESETS)[];

export const DEFAULT_BODY: BodyRecord = BODY_PRESETS.square;

/** Old shape names. `star` becomes the 5-point preset. */
const LEGACY_SHAPE: Record<string, keyof typeof BODY_PRESETS> = {
  circle: "circle",
  triangle: "triangle",
  star: "star5",
  square: "square",
  pill: "pill",
  blob: "blob",
};

function clampInt(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.floor(value)));
}

/** Clamp a stored record. A value that is not a record returns null. */
export function clampBody(value: unknown): BodyRecord | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (row.v !== 1 && row.v !== "1") return null;
  const num = (key: string) => {
    const raw = row[key];
    if (typeof raw === "boolean") return Number.NaN;
    return typeof raw === "number" ? raw : Number(raw);
  };
  const n = num("n");
  const depth = num("depth");
  const round = num("round");
  const turn = num("turn");
  const aspect = num("aspect");
  const wobble = num("wobble");
  if (![n, depth, round, turn, aspect, wobble].every(Number.isFinite)) return null;
  return {
    v: 1,
    n: clampInt(n, 3, 8),
    depth: clampInt(depth, 0, 255),
    round: clampInt(round, 0, 255),
    turn: clampInt(turn, 0, 255),
    aspect: clampInt(aspect, 64, 192),
    wobble: clampInt(wobble, 0, 255),
  };
}

export function bodyFromShape(shape: unknown): BodyRecord {
  const name = typeof shape === "string" ? LEGACY_SHAPE[shape] : undefined;
  return name ? { ...BODY_PRESETS[name] } : { ...DEFAULT_BODY };
}

/** Body from a stored look. A body record wins. A shape name is a preset. */
export function bodyFromLook(value: { body?: unknown; shape?: unknown } | null | undefined): BodyRecord {
  const parsed = clampBody(value?.body);
  if (parsed) return parsed;
  if (value && "shape" in value && value.shape) return bodyFromShape(value.shape);
  return { ...DEFAULT_BODY };
}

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

/** Deterministic 0..1 from integers. The same inputs always match. */
function unitAt(index: number, wobble: number, corners: number): number {
  let x = Math.imul(index + 1, 374761393) + Math.imul(wobble + 1, 668265263) + Math.imul(corners, 1274126177);
  x = (x ^ (x >> 13)) | 0;
  x = Math.imul(x, 2246822519);
  x = (x ^ (x >> 16)) | 0;
  return (Math.abs(x) % 1000) / 1000;
}

interface Corner {
  a: Pt;
  c: Pt;
  center: Pt;
  r: number;
  sweep: 0 | 1;
}

function sweepShorter(a: Pt, c: Pt, center: Pt): 0 | 1 {
  const angA = Math.atan2(a.y - center.y, a.x - center.x);
  const angC = Math.atan2(c.y - center.y, c.x - center.x);
  let delta = (angC - angA) % (Math.PI * 2);
  if (delta > Math.PI) delta -= Math.PI * 2;
  if (delta < -Math.PI) delta += Math.PI * 2;
  return delta >= 0 ? 1 : 0;
}

function cornersOf(points: Pt[], round: number): Corner[] {
  const n = points.length;
  return points.map((curr, i) => {
    const prev = points[(i + n - 1) % n];
    const next = points[(i + 1) % n];
    const toPrev = norm(sub(prev, curr));
    const toNext = norm(sub(next, curr));
    const dot = Math.max(-1, Math.min(1, toPrev.x * toNext.x + toPrev.y * toNext.y));
    const half = Math.max(Math.acos(dot) / 2, 1e-3);
    const edge = Math.min(len(sub(prev, curr)), len(sub(next, curr)));
    const dist = (round / 255) * edge * 0.5;
    const arc = Math.max(dist * Math.tan(half), 1e-4);
    const a = add(curr, mul(toPrev, dist));
    const c = add(curr, mul(toNext, dist));
    const center = add(curr, mul(norm(add(toPrev, toNext)), arc / Math.sin(half)));
    return { a, c, center, r: arc, sweep: sweepShorter(a, c, center) };
  });
}

function sampleCorner(corner: Corner, steps: number): Pt[] {
  const angA = Math.atan2(corner.a.y - corner.center.y, corner.a.x - corner.center.x);
  const angC = Math.atan2(corner.c.y - corner.center.y, corner.c.x - corner.center.x);
  let delta = (angC - angA) % (Math.PI * 2);
  if (delta > Math.PI) delta -= Math.PI * 2;
  if (delta < -Math.PI) delta += Math.PI * 2;
  const pts: Pt[] = [];
  for (let s = 0; s <= steps; s += 1) {
    const t = angA + delta * (s / steps);
    pts.push({ x: corner.center.x + Math.cos(t) * corner.r, y: corner.center.y + Math.sin(t) * corner.r });
  }
  return pts;
}

function rawPoints(body: BodyRecord): Pt[] {
  const starred = body.depth < 250;
  const count = starred ? body.n * 2 : body.n;
  const inner = 0.42 + 0.58 * (body.depth / 255);
  const amp = (body.wobble / 255) * 0.28;
  const yScale = 128 / body.aspect;
  const turn = (body.turn / 256) * Math.PI * 2;
  const pts: Pt[] = [];
  for (let i = 0; i < count; i += 1) {
    const base = starred && i % 2 === 1 ? inner : 1;
    const wob = amp === 0 ? 1 : 1 + (unitAt(i, body.wobble, body.n) * 2 - 1) * amp;
    const radius = base * wob;
    const angle = -Math.PI / 2 + turn + (i * Math.PI * 2) / count;
    pts.push({ x: Math.cos(angle) * radius, y: Math.sin(angle) * radius * yScale });
  }
  return pts;
}

export interface DrawnBody {
  d: string;
  eyes: [Pt & { r: number }, Pt & { r: number }];
  samples: Pt[];
}

/** Outline and eye anchors in the avatar view box. The fit is uniform. */
export function drawBody(value: BodyRecord): DrawnBody {
  const body = clampBody(value) ?? { ...DEFAULT_BODY };
  const corners = cornersOf(rawPoints(body), body.round);
  const samples = corners.flatMap((corner) => sampleCorner(corner, 8));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of samples) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const half = Math.max(maxX - minX, maxY - minY) / 2 || 1;
  const scale = (S * 0.47) / half;
  const map = (p: Pt): Pt => ({ x: (p.x - cx) * scale, y: (p.y - cy) * scale });
  const mapped = corners.map((corner) => ({
    a: map(corner.a),
    c: map(corner.c),
    center: map(corner.center),
    r: corner.r * scale,
    sweep: corner.sweep,
  }));
  let d = `M${f(mapped[0].a.x)} ${f(mapped[0].a.y)}`;
  for (let i = 0; i < mapped.length; i += 1) {
    const corner = mapped[i];
    const next = mapped[(i + 1) % mapped.length];
    d += `A${f(corner.r)} ${f(corner.r)} 0 0 ${corner.sweep} ${f(corner.c.x)} ${f(corner.c.y)}L${f(next.a.x)} ${f(next.a.y)}`;
  }
  d += "Z";
  const fitted = samples.map(map);
  const height = (maxY - minY) * scale;
  const width = (maxX - minX) * scale;
  const eyeY = (minY - cy) * scale + height * 0.4;
  const eyeDx = Math.min(width, height) * 0.16;
  const eyeR = Math.min(width, height) * 0.09;
  return {
    d,
    samples: fitted,
    eyes: [
      { x: -eyeDx, y: eyeY, r: eyeR },
      { x: eyeDx, y: eyeY, r: eyeR },
    ],
  };
}
