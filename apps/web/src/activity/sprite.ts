/** How a sprite sheet steps through its cells. The media stays in the face record. */

export const DEFAULT_SPRITE_FPS = 8;

/** States a sheet may name. `asleep` is a quiet idle. */
export const SPRITE_CUES = [
  "idle",
  "asleep",
  "connecting",
  "thinking",
  "tool-running",
  "streaming",
  "waiting-for-user",
  "done",
  "error",
  "offline",
  "incompatible",
] as const;

export type SpriteCue = (typeof SPRITE_CUES)[number];

export interface SpriteTrack {
  row: number;
  frames: number;
  fps: number;
}

/** One row for this state. A missing cue stays on row 0. */
export function resolveTrack(
  cue: string,
  tracks: Partial<Record<string, SpriteTrack>> | undefined,
  cols: number,
  rowCount: number,
  fallbackFrames?: number,
  fallbackFps?: number,
): SpriteTrack {
  const hit = tracks?.[cue];
  const rows = Math.max(1, rowCount);
  const width = Math.max(1, cols);
  const row = hit && Number.isInteger(hit.row) ? Math.min(rows - 1, Math.max(0, hit.row)) : 0;
  const frames = hit && hit.frames > 0 ? Math.min(width, Math.floor(hit.frames)) : Math.min(width, fallbackFrames && fallbackFrames > 0 ? Math.floor(fallbackFrames) : width);
  const fps = hit && hit.fps > 0 ? hit.fps : fallbackFps && fallbackFps > 0 ? fallbackFps : DEFAULT_SPRITE_FPS;
  return { row, frames, fps };
}

/** Background-position percentages for one cell of a grid. */
export function spriteCell(col: number, row: number, cols: number, rows: number): { x: number; y: number } {
  const width = Math.max(1, cols);
  const height = Math.max(1, rows);
  const colN = ((Math.floor(col) % width) + width) % width;
  const rowN = ((Math.floor(row) % height) + height) % height;
  return {
    x: width <= 1 ? 0 : (colN / (width - 1)) * 100,
    y: height <= 1 ? 0 : (rowN / (height - 1)) * 100,
  };
}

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
