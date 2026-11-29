/**
 * Block geometry. One source of truth for the launch intro and the
 * single-block icon. Units: 1 = one grid pitch of the mark.
 *
 * Measured from the mark (310 px master): pitch 32.3 px, tile side 28 px,
 * eye diameter ~4.5 px, eye spacing 10 px, eyes slightly above centre.
 */
export const S = 0.87; // tile side
export const R = 0.31 * S; // corner radius
export const EYE_DX = 0.18 * S; // eye offset from centre (x)
export const EYE_Y = -0.05 * S; // eye height (y, negative = up)
export const EYE_R = 0.08 * S; // eye radius
export const LOOK = 0.11 * S; // gaze travel

/** Spine at u=-1, hub at origin, two arms. The grid is rotated 45° on screen. */
export const MARK_CELLS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [1, -1],
  [1, 1],
  [2, -2],
  [2, 2],
  [-1, 0],
  [-1, -1],
  [-1, 1],
  [-1, -2],
  [-1, 2],
];

export interface EyeState {
  /** openness 0..1 (0 = no eyes at all, 0.08 = shut slit) */
  l: number;
  r: number;
  /** gaze direction, roughly unit range */
  gx: number;
  gy: number;
  /** eye size multiplier */
  size: number;
}

const f = (n: number) => (Math.abs(n) < 1e-6 ? "0" : n.toFixed(4));

function ellipse(cx: number, cy: number, rx: number, ry: number): string {
  return (
    `M${f(cx - rx)} ${f(cy)}` +
    `A${f(rx)} ${f(ry)} 0 1 0 ${f(cx + rx)} ${f(cy)}` +
    `A${f(rx)} ${f(ry)} 0 1 0 ${f(cx - rx)} ${f(cy)}Z`
  );
}

const TILE =
  `M${f(-S / 2 + R)} ${f(-S / 2)}H${f(S / 2 - R)}` +
  `A${f(R)} ${f(R)} 0 0 1 ${f(S / 2)} ${f(-S / 2 + R)}V${f(S / 2 - R)}` +
  `A${f(R)} ${f(R)} 0 0 1 ${f(S / 2 - R)} ${f(S / 2)}H${f(-S / 2 + R)}` +
  `A${f(R)} ${f(R)} 0 0 1 ${f(-S / 2)} ${f(S / 2 - R)}V${f(-S / 2 + R)}` +
  `A${f(R)} ${f(R)} 0 0 1 ${f(-S / 2 + R)} ${f(-S / 2)}Z`;

/**
 * Tile path centred on (0,0) with the eyes cut out (use fill-rule="evenodd").
 * Eyes are real holes, so the block works on any background.
 */
export function tilePath(e: EyeState): string {
  let d = TILE;
  const { gx, gy } = e;
  [-1, 1].forEach((sx) => {
    const open = sx < 0 ? e.l : e.r;
    if (open <= 0) return;
    let ex = sx * EYE_DX + gx * LOOK;
    const ey = EYE_Y + gy * LOOK * 0.8;
    if (sx * gx > 0) ex += -gx * LOOK * 0.15 * sx;
    const rx = EYE_R * e.size;
    d += ellipse(ex, ey, rx, rx * Math.max(open, 0.08));
  });
  return d;
}

export const SOLID_TILE = TILE;
