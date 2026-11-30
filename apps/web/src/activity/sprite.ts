/** How a sprite sheet steps through its cells. The media stays in the face record. */

export const DEFAULT_SPRITE_FPS = 8;

export function spriteFrames(cols: number, rows: number, frames?: number): number {
  const cells = Math.max(1, cols * rows);
  if (!frames || frames < 1) return cells;
  return Math.min(Math.floor(frames), cells);
}

/** Background-position percentages for one cell. A 1-wide strip stays at 0. */
export function spriteOrigin(index: number, cols: number, rows: number): { x: number; y: number } {
  const safeCols = Math.max(1, cols);
  const safeRows = Math.max(1, rows);
  const count = safeCols * safeRows;
  const cell = ((Math.floor(index) % count) + count) % count;
  const col = cell % safeCols;
  const row = Math.floor(cell / safeCols) % safeRows;
  return {
    x: safeCols <= 1 ? 0 : (col / (safeCols - 1)) * 100,
    y: safeRows <= 1 ? 0 : (row / (safeRows - 1)) * 100,
  };
}

export function nextSpriteFrame(frame: number, count: number): number {
  if (count <= 1) return 0;
  return (Math.floor(frame) + 1) % count;
}
