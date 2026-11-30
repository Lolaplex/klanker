/**
 * Gallery sprite. Four cells in each row, seven rows:
 * idle, asleep, thinking, listening, done, error, waiting.
 * The pixels are a transparent PNG (`test-sheet.png`).
 */
export const TEST_SHEET_COLS = 4;
export const TEST_SHEET_ROWS = 7;
export const TEST_SHEET_FPS = 6;

export const TEST_SHEET_TRACKS = {
  idle: { row: 0, frames: 4, fps: 6 },
  asleep: { row: 1, frames: 4, fps: 4 },
  connecting: { row: 1, frames: 4, fps: 4 },
  offline: { row: 1, frames: 4, fps: 4 },
  thinking: { row: 2, frames: 4, fps: 8 },
  "tool-running": { row: 2, frames: 4, fps: 8 },
  streaming: { row: 3, frames: 4, fps: 8 },
  done: { row: 4, frames: 4, fps: 8 },
  error: { row: 5, frames: 4, fps: 8 },
  "waiting-for-user": { row: 6, frames: 4, fps: 8 },
  incompatible: { row: 6, frames: 4, fps: 8 },
} as const;
