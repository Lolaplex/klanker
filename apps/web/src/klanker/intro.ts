/**
 * Launch intro timeline. A pure function of time.
 *
 *   0.00  full-bleed solid block, no eyes (reads as the app icon)
 *   0.35  eyes pop open, blink, look left / right / up
 *   2.45  shrink and start tilting toward 45°
 *   3.20  nine blocks dock (right arms, then the spine from top and bottom);
 *         every docking ripples outward through the docking chain
 *   4.75  zoom out to the final mark, tilt lands at 45° (5.75)
 *   6.05  diagonal wave blink, unison blink at 6.75, end 7.2
 *
 * `sampleIntro(t)` returns render-ready SVG strings, so the React component
 * and a frame capture share one model.
 */
import { S, tilePath, type EyeState } from "./geometry.ts";
import {
  blink,
  clamp,
  easeIn,
  easeIO,
  easeOutBack,
  keyframes,
  lerp,
  seg,
  smooth,
  spring,
  type V2,
} from "./ease.ts";

export const INTRO_VIEW = 480;
export const INTRO_DURATION = 7.2;

type Cell = readonly [number, number];
const HUB: Cell = [0, 0];

/** target cell, approach direction (unit, grid space), impact time */
const ARRIVALS: ReadonlyArray<readonly [Cell, V2, number]> = [
  [[1, -1], [1, 0], 3.2],
  [[1, 1], [1, 0], 3.38],
  [[2, -2], [1, 0], 3.56],
  [[2, 2], [1, 0], 3.72],
  [[-1, 0], [0, -1], 3.98],
  [[-1, -1], [0, -1], 4.14],
  [[-1, 1], [0, 1], 4.24],
  [[-1, -2], [0, -1], 4.4],
  [[-1, 2], [0, 1], 4.5],
];
const FLIGHT = 0.3;
const FLY_DIST = 5;
const T_ROT1 = 5.75;
const T_ZOOM0 = 4.75;
const WAVE_T = 6.05;

const key = (c: Cell) => `${c[0]},${c[1]}`;

/** Each docking kicks its parent, then travels hop by hop through the docking tree. */
type Ripple = readonly [V2, number, number];
const RIPPLES: Map<string, Ripple[]> = (() => {
  const rip = new Map<string, Ripple[]>();
  const landed: Cell[] = [HUB];
  const adj = new Map<string, Cell[]>([[key(HUB), []]]);
  for (const [tgt, d, ti] of ARRIVALS) {
    const edge = landed.filter((n) => Math.abs(n[0] - tgt[0]) + Math.abs(n[1] - tgt[1]) === 1);
    const diag = landed.filter((n) => Math.max(Math.abs(n[0] - tgt[0]), Math.abs(n[1] - tgt[1])) === 1);
    const parent = (edge.length ? edge : diag)[0];
    adj.set(key(tgt), [parent]);
    adj.get(key(parent))!.push(tgt);
    const dist = new Map<string, number>([[key(tgt), 0]]);
    const q: Cell[] = [tgt];
    while (q.length) {
      const c = q.shift()!;
      for (const n of adj.get(key(c)) ?? []) {
        if (!dist.has(key(n))) {
          dist.set(key(n), dist.get(key(c))! + 1);
          q.push(n);
        }
      }
    }
    for (const [k, h] of dist) {
      if (h === 0) continue;
      const list = rip.get(k) ?? [];
      list.push([d, ti + 0.075 * (h - 1), 0.17 * 0.5 ** (h - 1)]);
      rip.set(k, list);
    }
    landed.push(tgt);
  }
  return rip;
})();

function camera(t: number) {
  const W = INTRO_VIEW;
  const sBig = W / S;
  const sMid = 0.135 * W;
  const sFin = 0.104 * W;
  const sh = easeIO(seg(t, 2.45, 3.1));
  const zo = easeIO(seg(t, T_ZOOM0, T_ROT1));
  const scale = Math.exp(lerp(lerp(Math.log(sBig), Math.log(sMid), sh), Math.log(sFin), zo));
  const cx = lerp(0, 0.5, easeIO(seg(t, 2.45, 3.6)));
  const rot = 45 * easeIO(seg(t, 2.45, T_ROT1));
  return { scale, cx, cy: 0, rot };
}

function hubGaze(t: number): V2 {
  let g = keyframes(t, [
    [0.95, [0, 0]],
    [1.15, [-1, 0.05]],
    [1.45, [-1, 0.05]],
    [1.75, [1, 0.05]],
    [2.0, [1, 0.05]],
    [2.15, [0.55, -0.8]],
    [2.35, [0.55, -0.8]],
    [2.5, [0, 0]],
  ]);
  if (t > 2.9 && t < 4.7) {
    g = [0, 0];
    for (const [tgt, d, ti] of ARRIVALS) {
      if (ti - FLIGHT - 0.12 <= t && t <= ti + 0.08) {
        const u = easeIn(seg(t, ti - FLIGHT, ti));
        const p: V2 = [tgt[0] + d[0] * FLY_DIST * (1 - u), tgt[1] + d[1] * FLY_DIST * (1 - u)];
        const n = Math.hypot(p[0], p[1]) || 1;
        g = [p[0] / n, p[1] / n];
        break;
      }
    }
  }
  if (t >= 4.7) {
    g = keyframes(t, [
      [4.7, [0, 0]],
      [5.0, [0.9, -0.15]],
      [5.5, [0.9, -0.15]],
      [5.8, [0, 0]],
    ]);
  }
  return g;
}

interface TileState {
  id: string;
  pos: V2;
  ax: V2;
  sq: number;
  eye: number;
  gaze: V2;
  ripples: Ripple[];
}

function tiles(t: number): TileState[] {
  const out: TileState[] = [];
  for (let i = 0; i < ARRIVALS.length; i++) {
    const [tgt, d, ti] = ARRIVALS[i];
    const t0 = ti - FLIGHT;
    if (t < t0) continue;
    const u = seg(t, t0, ti);
    const rem = FLY_DIST * (1 - easeIn(u));
    const pos: V2 = [tgt[0] + d[0] * rem, tgt[1] + d[1] * rem];
    const stretch = t < ti ? 0.32 * 2 * u : 0;
    const sq = spring(t, ti, 0.24);
    let eye = 1;
    if (t >= ti && t < ti + 0.12) eye = 0.15;
    else if (t >= ti + 0.12) eye = lerp(0.15, 1, smooth(seg(t, ti + 0.12, ti + 0.2)));
    eye = Math.min(eye, blink(t, ti + 0.45 + 0.05 * i));
    eye = Math.min(eye, blink(t, WAVE_T + 0.05 * (tgt[0] - tgt[1] + 3)));
    eye = Math.min(eye, blink(t, 6.75));
    let gaze: V2 = t < ti + 0.3 ? [-d[0] * 0.9, -d[1] * 0.9] : [0, 0];
    if (t >= 4.7) gaze = hubGaze(t);
    out.push({ id: key(tgt), pos, ax: d, sq: sq - stretch, eye, gaze, ripples: RIPPLES.get(key(tgt)) ?? [] });
  }
  let eyes = t < 0.35 ? 0 : easeOutBack(seg(t, 0.35, 0.5), 1.5);
  for (const b of [1.55, 2.28, WAVE_T, 6.75]) eyes = Math.min(eyes, blink(t, b));
  let sq = 0;
  sq += 0.08 * Math.sin(Math.PI * seg(t, 2.35, 2.55));
  sq -= 0.06 * Math.sin(Math.PI * seg(t, 2.55, 2.85));
  sq += 0.05 * Math.sin(Math.PI * seg(t, 1.5, 1.65));
  out.push({ id: key(HUB), pos: HUB, ax: [0, 1], sq, eye: eyes, gaze: hubGaze(t), ripples: RIPPLES.get(key(HUB)) ?? [] });
  return out;
}

const n4 = (n: number) => n.toFixed(4);

function axisSquash(ax: V2, amt: number): string {
  if (Math.abs(amt) < 1e-5) return "";
  const a = (Math.atan2(ax[1], ax[0]) * 180) / Math.PI;
  const k = clamp(1 - amt, 0.4, 1.8);
  return ` rotate(${n4(a)}) scale(${n4(k)} ${n4(1 / k)}) rotate(${n4(-a)})`;
}

export interface IntroTileFrame {
  id: string;
  transform: string;
  d: string;
}
export interface IntroFrame {
  camera: string;
  tiles: IntroTileFrame[];
}

export function sampleIntro(t: number): IntroFrame {
  t = clamp(t, 0, INTRO_DURATION);
  const c = camera(t);
  const h = INTRO_VIEW / 2;
  const cameraT = `translate(${h} ${h}) rotate(${n4(c.rot)}) scale(${n4(c.scale)}) translate(${n4(-c.cx)} ${n4(-c.cy)})`;
  return {
    camera: cameraT,
    tiles: tiles(t).map((s) => {
      let tr = `translate(${n4(s.pos[0])} ${n4(s.pos[1])})` + axisSquash(s.ax, s.sq);
      for (const [d, ti, amp] of s.ripples) tr += axisSquash(d, spring(t, ti, amp));
      const eyes: EyeState = { l: s.eye, r: s.eye, gx: s.gaze[0], gy: s.gaze[1], size: 1 };
      return { id: s.id, transform: tr, d: tilePath(eyes) };
    }),
  };
}

/** All tile ids in draw order (flyers first, hub last). */
export const INTRO_TILE_IDS: string[] = [...ARRIVALS.map(([c]) => key(c)), key(HUB)];
