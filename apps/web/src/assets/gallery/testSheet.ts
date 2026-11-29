/**
 * A small test sprite sheet: four frames of one shape.
 * The gallery shows the first cell. One row leaves stack motion on.
 * One row sets `motion: false`, so only these frames would move.
 */

const FRAMES = [22, 14, 22, 30];

export function testSheetSvg(): string {
  const cells = FRAMES.map((cy, index) => {
    const x = index * 64 + 32;
    return `<circle cx="${x}" cy="${cy + 8}" r="14" fill="#d8d8d8"/><circle cx="${x - 5}" cy="${cy + 4}" r="2" fill="#111"/><circle cx="${x + 5}" cy="${cy + 4}" r="2" fill="#111"/>`;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="64" viewBox="0 0 256 64">${cells}</svg>`;
}

export function testSheetUrl(): string {
  return `data:image/svg+xml,${encodeURIComponent(testSheetSvg())}`;
}
