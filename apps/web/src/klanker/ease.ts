export const clamp = (x: number, a = 0, b = 1) => Math.max(a, Math.min(b, x));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const smooth = (t: number) => {
  t = clamp(t);
  return t * t * (3 - 2 * t);
};
export const easeIO = (t: number) => {
  t = clamp(t);
  return t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
};
export const easeOutBack = (t: number, s = 1.9) => {
  t = clamp(t) - 1;
  return 1 + (s + 1) * t ** 3 + s * t ** 2;
};
export const easeIn = (t: number) => {
  t = clamp(t);
  return t * t;
};
export const seg = (t: number, a: number, b: number) => clamp((t - a) / (b - a));

/** Damped oscillation kicked at t0 (0 before). */
export function spring(t: number, t0: number, amp: number, k = 7, w = 26): number {
  if (t < t0) return 0;
  const d = t - t0;
  return d < 1.2 ? amp * Math.exp(-k * d) * Math.cos(w * d) : 0;
}

/** Eye openness for a blink starting at t0 (1 = open). */
export function blink(t: number, t0: number, close = 0.06, hold = 0.035, open = 0.09): number {
  const d = t - t0;
  if (d < 0 || d > close + hold + open) return 1;
  if (d < close) return lerp(1, 0.08, smooth(d / close));
  if (d < close + hold) return 0.08;
  return lerp(0.08, 1, smooth((d - close - hold) / open));
}
export const BLINK_DUR = 0.06 + 0.035 + 0.09;

export type V2 = readonly [number, number];

export function keyframes(t: number, keys: ReadonlyArray<readonly [number, V2]>): V2 {
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 0; i < keys.length - 1; i++) {
    const [t0, a] = keys[i];
    const [t1, b] = keys[i + 1];
    if (t <= t1) {
      const u = easeIO((t - t0) / (t1 - t0));
      return [lerp(a[0], b[0], u), lerp(a[1], b[1], u)];
    }
  }
  return keys[keys.length - 1][1];
}
