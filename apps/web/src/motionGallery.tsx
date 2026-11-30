import { KlankerIntro } from "./components/KlankerIntro.tsx";
import { ACTIVITY_STATES, type AnimationManifest } from "./activity/types.ts";
import { MARK_CATALOG, type OverlayMark } from "./activity/mood.ts";
import { PersonaAvatar } from "./components/PersonaAvatar.tsx";
import type { BlockLook } from "./activity/appearance.ts";
import { BODY_PRESETS, type BodyRecord } from "./activity/body.ts";
import { TEST_SHEET_COLS, TEST_SHEET_FPS, TEST_SHEET_ROWS, TEST_SHEET_TRACKS } from "./assets/gallery/testSheet.ts";
import sheet from "./assets/gallery/test-sheet.png";
import shcpy from "./assets/gallery/shcpy-avatar.webp";

const face = (seed: number, hue: number, body: BodyRecord): BlockLook => ({ seed, hue, eye: 1.05, body });

const SHEET = {
  type: "persona-animation/v1" as const,
  renderer: "sprite" as const,
  sprite: {
    src: sheet,
    cols: TEST_SHEET_COLS,
    rows: TEST_SHEET_ROWS,
    fps: TEST_SHEET_FPS,
    frames: TEST_SHEET_COLS,
    tracks: TEST_SHEET_TRACKS,
  },
};

const ROWS: Array<{ label: string; look: BlockLook; manifest?: AnimationManifest }> = [
  { label: "Rounded square", look: face(11, 132, BODY_PRESETS.square) },
  { label: "Circle", look: face(2, 198, BODY_PRESETS.circle) },
  { label: "Tilted square", look: face(7, 20, BODY_PRESETS.tilt) },
  { label: "Triangle", look: face(3, 28, BODY_PRESETS.triangle) },
  { label: "Pentagon", look: face(5, 160, BODY_PRESETS.pentagon) },
  { label: "Hexagon", look: face(6, 80, BODY_PRESETS.hexagon) },
  { label: "4-point star", look: face(9, 330, BODY_PRESETS.star4) },
  { label: "5-point star", look: face(10, 12, BODY_PRESETS.star5) },
  { label: "6-point star", look: face(12, 300, BODY_PRESETS.star6) },
  { label: "8-point star", look: face(13, 250, BODY_PRESETS.star8) },
  { label: "Clover", look: face(14, 140, BODY_PRESETS.clover) },
  { label: "Pill", look: face(15, 48, BODY_PRESETS.pill) },
  { label: "Blob", look: face(8, 262, BODY_PRESETS.blob) },
  { label: "Bean", look: face(16, 40, BODY_PRESETS.bean) },
  { label: "Sprite sheet", look: face(4, 0, BODY_PRESETS.square), manifest: SHEET },
  {
    label: "Sprite sheet, no added motion",
    look: face(4, 0, BODY_PRESETS.square),
    manifest: { ...SHEET, sprite: { ...SHEET.sprite, motion: false } },
  },
  {
    label: "Image",
    look: face(2, 0, BODY_PRESETS.square),
    manifest: { type: "persona-animation/v1", renderer: "image", image: { src: shcpy } },
  },
];

const HUES = [198, 28, 330, 132, 48, 262, 12, 80, 160, 300, 140, 40, 210, 90];
const LINEUP: BlockLook[] = Object.values(BODY_PRESETS).map((body, index) => face(index + 2, HUES[index] ?? 180, body));

const SWEEPS: Array<{ label: string; bodies: BodyRecord[] }> = [
  {
    label: "Corners",
    bodies: [3, 4, 5, 6, 7, 8].map((n) => ({ v: 1 as const, n, depth: 255, round: 150, turn: n === 4 ? 32 : 0, aspect: 128, wobble: 0 })),
  },
  {
    label: "Depth",
    bodies: [40, 80, 140, 200, 255].map((depth) => ({ v: 1 as const, n: 5, depth, round: 160, turn: 0, aspect: 128, wobble: 0 })),
  },
  {
    label: "Rounding",
    bodies: [20, 80, 158, 210, 255].map((round) => ({ v: 1 as const, n: 4, depth: 255, round, turn: 32, aspect: 128, wobble: 0 })),
  },
  {
    label: "Rotation",
    bodies: [32, 40, 48, 64, 96].map((turn) => ({ v: 1 as const, n: 4, depth: 255, round: 158, turn, aspect: 128, wobble: 0 })),
  },
];

const MARK_LABEL: Record<OverlayMark, string> = {
  none: "None",
  joy: "Joy",
  sparkle: "Sparkle",
  hearts: "Hearts",
  dollar: "Dollar",
  flame: "Flame",
  closed: "Closed eyes",
  anger: "Anger",
  steam: "Steam",
  shock: "Shock",
  sweat: "Sweat",
  panic: "Panic",
  blush: "Blush",
  attention: "Attention",
  bulb: "Light bulb",
  scribble: "Scribble",
  gloom: "Gloom",
  ghost: "Ghost",
  sleep: "Sleep",
  question: "Question",
  bang: "Exclamation",
  dots: "Dots",
};

const SQUARE: BlockLook = face(11, 132, BODY_PRESETS.square);

/** Dev-only stills. Open `#motion` while `pnpm dev` is running. */
export function MotionGallery() {
  return (
    <div className="min-h-screen bg-black text-ink-primary p-6 font-sans">
      <h1 className="text-sm mb-2">Motion</h1>
      <p className="text-[11px] text-ink-secondary mb-4">Each row is one base. Each column is one state.</p>
      <p className="text-[11px] text-ink-secondary mb-2">The body sits on the line. The mark sits above it.</p>
      <p className="text-[11px] text-ink-secondary mb-2">The mark follows the hop and the shake. It keeps its own shape.</p>
      <div className="mb-8 flex items-end gap-10 pt-8">
        <PersonaAvatar state="done" look={SQUARE} size={96} animate />
        <PersonaAvatar state="error" look={SQUARE} size={96} animate />
        <PersonaAvatar state="thinking" look={SQUARE} size={96} animate />
        <PersonaAvatar state="idle" look={SQUARE} size={96} animate quiet />
      </div>
      <div className="mb-8 flex items-end gap-8 border-b border-neutral-700 px-2 pb-1 pt-10">
        {LINEUP.map((look) => (
          <PersonaAvatar key={`${look.body?.n}-${look.body?.round}-${look.body?.depth}-${look.hue}`} state="done" look={look} size={56} animate={false} />
        ))}
      </div>
      {SWEEPS.map((sweep) => (
        <div key={sweep.label} className="mb-4">
          <p className="text-[11px] text-ink-secondary mb-2">{sweep.label}</p>
          <div className="flex items-end gap-4">
            {sweep.bodies.map((body) => (
              <PersonaAvatar
                key={`${sweep.label}-${body.n}-${body.depth}-${body.round}-${body.turn}`}
                state="idle"
                look={face(1, 180, body)}
                size={48}
                animate={false}
                quiet={false}
              />
            ))}
          </div>
        </div>
      ))}
      <div className="overflow-x-auto mb-8 pt-6">
        <div className="grid gap-x-3 gap-y-6" style={{ gridTemplateColumns: `11rem repeat(${ACTIVITY_STATES.length}, 4.5rem)` }}>
          <span />
          {ACTIVITY_STATES.map((state) => (
            <span key={state} className="text-[10px] text-ink-secondary">
              {state}
            </span>
          ))}
          {ROWS.map((row) => (
            <Row key={row.label} row={row} />
          ))}
        </div>
      </div>
      <p className="text-[11px] text-ink-secondary mb-3">Sizes for one polygon and for the image.</p>
      <div className="flex items-end gap-4 mb-3">
        {[14, 16, 28, 48, 96].map((size) => (
          <PersonaAvatar key={`poly-${size}`} state="error" look={SQUARE} size={size} animate={false} />
        ))}
      </div>
      <div className="flex items-end gap-4 mb-8">
        {[14, 16, 28, 48, 96].map((size) => (
          <PersonaAvatar
            key={`image-${size}`}
            state="error"
            look={SQUARE}
            size={size}
            animate={false}
            manifest={{ type: "persona-animation/v1", renderer: "image", image: { src: shcpy } }}
          />
        ))}
      </div>
      <p className="text-[11px] text-ink-secondary mb-3">Each mark plays its own motion.</p>
      <div className="flex flex-wrap gap-4 mb-8">
        {MARK_CATALOG.filter((mark) => mark !== "none").map((mark) => (
          <div key={mark} className="flex flex-col items-center gap-1 text-[10px] text-ink-secondary">
            <PersonaAvatar state="idle" look={SQUARE} size={48} animate mark={mark} />
            <span>{MARK_LABEL[mark]}</span>
          </div>
        ))}
      </div>
      <KlankerIntro size={280} at={7.2} />
    </div>
  );
}

function Row({ row }: { row: (typeof ROWS)[number] }) {
  return (
    <>
      <span className="text-[11px] text-ink-secondary self-center">{row.label}</span>
      {ACTIVITY_STATES.map((state) => (
        <PersonaAvatar
          key={`${row.label}-${state}`}
          state={state}
          look={row.look}
          size={44}
          animate
          quiet={state === "idle" && !row.manifest}
          manifest={row.manifest}
        />
      ))}
    </>
  );
}
