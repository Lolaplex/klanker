/**
 * Single-block behaviour engine.
 *
 * Three layers, composed every frame:
 *   mood    — continuous base pose (breathing, reading scan, closed eyes)
 *   ambient — random clips the mood schedules while nothing is queued
 *   queue   — clips the app plays explicitly; a queued clip pre-empts
 *             ambient ones and runs in order
 *
 * Gaze, eye openness, eye size and opacity are smoothed, so mood changes
 * and look targets do not jump. Blinks are applied after smoothing so
 * they stay crisp.
 */
import { S, tilePath } from "./geometry.ts";
import { blink, BLINK_DUR, lerp, smooth, spring, type V2 } from "./ease.ts";

export type Mood = "idle" | "listening" | "thinking" | "working" | "happy" | "alert" | "sleeping" | "offline";

export const MOODS: readonly Mood[] = [
  "idle",
  "listening",
  "thinking",
  "working",
  "happy",
  "alert",
  "sleeping",
  "offline",
];

export type ActionName =
  | "blink"
  | "doubleBlink"
  | "winkLeft"
  | "winkRight"
  | "lookLeft"
  | "lookRight"
  | "lookUp"
  | "lookDown"
  | "lookCenter"
  | "glance"
  | "hop"
  | "shake"
  | "nod"
  | "squish"
  | "surprise"
  | "wake";

export type Action = ActionName | { look: V2; hold?: number } | { wait: number };

export interface Pose {
  l: number;
  r: number;
  gx: number;
  gy: number;
  size: number;
  sx: number;
  sy: number;
  tx: number;
  ty: number;
  rot: number;
  alpha: number;
}

interface Clip {
  dur: number;
  gaze?: V2;
  apply?: (u: number, p: Pose) => void;
}

type Rng = () => number;
export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const range = (rng: Rng, a: number, b: number) => a + (b - a) * rng();
const squashY = (p: Pose, amt: number) => {
  p.sy *= 1 - amt;
  p.sx *= 1 / (1 - amt);
};

const look = (g: V2, hold = 0.8): Clip => ({ dur: hold, gaze: g });

function clipFor(a: Action, rng: Rng): Clip {
  if (typeof a !== "string") {
    if ("wait" in a) return { dur: a.wait };
    return look(a.look, a.hold);
  }
  switch (a) {
    case "blink":
      return {
        dur: BLINK_DUR,
        apply: (u, p) => {
          const b = blink(u, 0);
          p.l *= b;
          p.r *= b;
        },
      };
    case "doubleBlink":
      return {
        dur: 0.42,
        apply: (u, p) => {
          const b = Math.min(blink(u, 0), blink(u, 0.22));
          p.l *= b;
          p.r *= b;
        },
      };
    case "winkLeft":
    case "winkRight":
      return {
        dur: 0.36,
        apply: (u, p) => {
          const b = blink(u, 0, 0.08, 0.14, 0.13);
          if (a === "winkLeft") p.l *= b;
          else p.r *= b;
          squashY(p, 0.04 * Math.sin(Math.PI * Math.min(u / 0.36, 1)));
        },
      };
    case "lookLeft":
      return look([-1, 0.05]);
    case "lookRight":
      return look([1, 0.05]);
    case "lookUp":
      return look([0.15, -0.9]);
    case "lookDown":
      return look([0, 0.9]);
    case "lookCenter":
      return look([0, 0], 0.3);
    case "glance": {
      const ang = range(rng, 0, Math.PI * 2);
      return look([Math.cos(ang), Math.sin(ang) * 0.8], range(rng, 0.5, 1.3));
    }
    case "hop":
      return {
        dur: 0.66,
        apply: (u, p) => {
          if (u < 0.12) squashY(p, 0.14 * smooth(u / 0.12));
          else if (u < 0.42) {
            const q = (u - 0.12) / 0.3;
            p.ty -= 0.24 * S * 4 * q * (1 - q);
            squashY(p, -0.12 * Math.abs(1 - 2 * q));
          } else squashY(p, spring(u, 0.42, 0.16, 9, 24));
          const b = blink(u, 0.42);
          p.l *= b;
          p.r *= b;
        },
      };
    case "shake":
      return {
        dur: 0.5,
        apply: (u, p) => {
          const decay = 1 - u / 0.5;
          const w = Math.sin(u * Math.PI * 2 * 7) * decay;
          p.tx += 0.07 * S * w;
          p.rot += 5 * w;
          p.l *= 0.7;
          p.r *= 0.7;
        },
      };
    case "nod":
      return {
        dur: 0.6,
        gaze: [0, 0.5],
        apply: (u, p) => {
          p.ty += 0.05 * S * Math.max(0, Math.sin((2 * Math.PI * u) / 0.3));
          squashY(p, 0.04 * Math.max(0, Math.sin((2 * Math.PI * u) / 0.3)));
        },
      };
    case "squish":
      return { dur: 0.6, apply: (u, p) => squashY(p, spring(u, 0, 0.18, 8, 24)) };
    case "surprise":
      return {
        dur: 0.8,
        gaze: [0, -0.2],
        apply: (u, p) => {
          p.size *= 1 + 0.35 * Math.sin(Math.PI * Math.min(u / 0.5, 1));
          if (u < 0.3) p.ty -= 0.08 * S * Math.sin((Math.PI * u) / 0.3);
          squashY(p, -0.08 * Math.sin(Math.PI * Math.min(u / 0.3, 1)));
        },
      };
    case "wake":
      return {
        dur: 1.0,
        apply: (u, p) => {
          const o = lerp(0.08, 1, smooth(u / 0.3));
          const b = Math.min(blink(u, 0.45), blink(u, 0.68));
          p.l = Math.max(p.l, o) * b;
          p.r = Math.max(p.r, o) * b;
          squashY(p, -0.07 * Math.sin(Math.PI * Math.min(u / 0.4, 1)));
        },
      };
  }
}

interface Base {
  eyes: number;
  gaze: V2;
  size: number;
  alpha: number;
  sy: number;
  ty: number;
}

function moodBase(m: Mood, t: number): Base {
  const breath = (period: number, amp: number) => 1 + amp * Math.sin((2 * Math.PI * t) / period);
  switch (m) {
    case "idle":
      return { eyes: 1, gaze: [0, 0], size: 1, alpha: 1, sy: 1, ty: 0 };
    case "listening":
      return { eyes: 1, gaze: [0, -0.1], size: 1.14, alpha: 1, sy: breath(2.6, 0.025), ty: 0 };
    case "thinking":
      return {
        eyes: 0.8,
        gaze: [0.55 + 0.15 * Math.sin(t * 1.3), -0.78],
        size: 1,
        alpha: 1,
        sy: breath(3, 0.015),
        ty: 0,
      };
    case "working": {
      const period = 1.4;
      const p = (t % period) / period;
      const line = Math.floor(t / period) % 3;
      const x = p < 0.8 ? lerp(-0.8, 0.8, p / 0.8) : lerp(0.8, -0.8, smooth((p - 0.8) / 0.2));
      const bob = p > 0.8 ? -0.02 * S * Math.sin((Math.PI * (p - 0.8)) / 0.2) : 0;
      return { eyes: 0.85, gaze: [x, 0.05 + 0.28 * line], size: 1, alpha: 1, sy: 1, ty: bob };
    }
    case "happy":
      return { eyes: 1, gaze: [0, -0.15], size: 1.05, alpha: 1, sy: breath(1.6, 0.02), ty: 0 };
    case "alert":
      return { eyes: 1, gaze: [0, 0], size: 1.22, alpha: 1, sy: 1, ty: 0 };
    case "sleeping":
      return { eyes: 0.08, gaze: [0, 0.45], size: 1, alpha: 1, sy: breath(3.8, 0.045), ty: 0 };
    case "offline":
      return { eyes: 0, gaze: [0, 0], size: 1, alpha: 0.38, sy: 1, ty: 0 };
  }
}

/** Ambient clip for a mood plus the delay until the next one (null = none). */
function ambient(m: Mood, rng: Rng): [Action | null, number] {
  const r = rng();
  switch (m) {
    case "idle":
      if (r < 0.5) return ["blink", range(rng, 1.8, 4.2)];
      if (r < 0.62) return ["doubleBlink", range(rng, 2, 4.5)];
      return ["glance", range(rng, 1.2, 3)];
    case "listening":
      return [r < 0.82 ? "blink" : "nod", range(rng, 2, 4)];
    case "thinking":
      return r < 0.7 ? ["blink", range(rng, 2.5, 5)] : [{ look: [-0.55, -0.78], hold: range(rng, 1, 2) }, 1.5];
    case "working":
      return ["blink", range(rng, 2.4, 4.8)];
    case "happy":
      return [r < 0.75 ? "hop" : "doubleBlink", range(rng, 1.3, 2.4)];
    case "alert":
      if (r < 0.45) return ["shake", range(rng, 1.2, 2.2)];
      return [{ look: [r < 0.72 ? -1 : 1, 0], hold: 0.35 }, range(rng, 0.6, 1.4)];
    case "sleeping":
      return [r < 0.5 ? "squish" : null, range(rng, 6, 12)];
    case "offline":
      return [null, 5];
  }
}

interface Running {
  clip: Clip;
  t0: number;
  resolve?: () => void;
}

const follow = (cur: number, target: number, dt: number, rate: number) =>
  cur + (target - cur) * (1 - Math.exp(-dt * rate));

export class BlockEngine {
  mood: Mood;
  private rng: Rng;
  private queue: Array<{ clip: Clip; resolve: () => void }> = [];
  private cur: Running | null = null;
  private amb: Running | null = null;
  private nextAmb = 0;
  private last = -1;
  private g: [number, number] = [0, 0];
  private eyes: number;
  private size = 1;
  private alpha = 1;
  /** optional gaze override (pointer follow); unit-ish vector or null */
  attention: V2 | null = null;

  constructor(mood: Mood = "idle", seed = 1) {
    this.mood = mood;
    this.rng = mulberry32(seed);
    const b = moodBase(mood, 0);
    this.eyes = b.eyes;
    this.alpha = b.alpha;
    this.size = b.size;
    this.g = [b.gaze[0], b.gaze[1]];
  }

  setMood(m: Mood, now: number, entry = true) {
    if (m === this.mood) return;
    const was = this.mood;
    this.mood = m;
    this.amb = null;
    this.nextAmb = now + 0.6;
    if (!entry) return;
    if ((was === "sleeping" || was === "offline") && m !== "sleeping" && m !== "offline") this.play(["wake"]);
    if (m === "alert") this.play(["surprise"]);
  }

  play(actions: Action[]): Promise<void> {
    let p: Promise<void> = Promise.resolve();
    for (const a of actions) {
      const clip = clipFor(a, this.rng);
      p = new Promise<void>((resolve) => this.queue.push({ clip, resolve }));
    }
    this.amb = null;
    return p;
  }

  clear() {
    this.queue.splice(0).forEach((q) => q.resolve());
    this.cur?.resolve?.();
    this.cur = null;
  }

  get busy() {
    return this.cur !== null || this.queue.length > 0;
  }

  sample(now: number): Pose {
    const dt = this.last < 0 ? 1 / 60 : Math.min(0.1, Math.max(0, now - this.last));
    this.last = now;

    if (this.cur && now - this.cur.t0 >= this.cur.clip.dur) {
      this.cur.resolve?.();
      this.cur = null;
    }
    if (!this.cur && this.queue.length) {
      const q = this.queue.shift()!;
      this.cur = { clip: q.clip, t0: now, resolve: q.resolve };
    }
    if (this.amb && now - this.amb.t0 >= this.amb.clip.dur) this.amb = null;
    if (!this.cur && !this.amb && now >= this.nextAmb) {
      const [a, wait] = ambient(this.mood, this.rng);
      const clip = a ? clipFor(a, this.rng) : null;
      if (clip) this.amb = { clip, t0: now };
      this.nextAmb = now + (clip ? clip.dur : 0) + wait;
    }

    const base = moodBase(this.mood, now);
    const active = this.cur ?? this.amb;
    const gazeTarget =
      active?.clip.gaze ??
      (this.attention && (this.mood === "idle" || this.mood === "listening" || this.mood === "happy")
        ? this.attention
        : base.gaze);
    this.g[0] = follow(this.g[0], gazeTarget[0], dt, 20);
    this.g[1] = follow(this.g[1], gazeTarget[1], dt, 20);
    this.eyes = follow(this.eyes, base.eyes, dt, 9);
    this.size = follow(this.size, base.size, dt, 10);
    this.alpha = follow(this.alpha, base.alpha, dt, 8);

    const eyes = this.eyes < 0.02 ? 0 : this.eyes;
    const pose: Pose = {
      l: eyes,
      r: eyes,
      gx: this.g[0],
      gy: this.g[1],
      size: this.size,
      sx: 1 / base.sy,
      sy: base.sy,
      tx: 0,
      ty: base.ty,
      rot: 0,
      alpha: this.alpha,
    };
    if (active?.clip.apply) active.clip.apply(now - active.t0, pose);
    return pose;
  }

  /** Static pose for reduced motion and a non-animated use. */
  static still(mood: Mood): Pose {
    const b = moodBase(mood, 0);
    return {
      l: b.eyes,
      r: b.eyes,
      gx: b.gaze[0],
      gy: b.gaze[1],
      size: b.size,
      sx: 1,
      sy: 1,
      tx: 0,
      ty: 0,
      rot: 0,
      alpha: b.alpha,
    };
  }
}

const n4 = (n: number) => n.toFixed(4);

/** Transform for a block pose. Squash and stretch pivot on the bottom edge. */
export function poseTransform(p: Pose): string {
  return (
    `translate(${n4(p.tx)} ${n4(p.ty)}) rotate(${n4(p.rot)}) ` +
    `translate(0 ${n4(S / 2)}) scale(${n4(p.sx)} ${n4(p.sy)}) translate(0 ${n4(-S / 2)})`
  );
}

/** Translation only. A mark rides the hop, the bob, and the shake, and keeps its shape. */
export function poseCarry(p: Pose): string {
  return `translate(${n4(p.tx)} ${n4(p.ty)})`;
}

export function posePath(p: Pose, eyeScale = 1): string {
  return tilePath({ l: p.l, r: p.r, gx: p.gx, gy: p.gy, size: p.size * eyeScale });
}
