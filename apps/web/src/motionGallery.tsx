import { KlankerIntro } from "./components/KlankerIntro.tsx";
import { ACTIVITY_STATES, type AnimationManifest } from "./activity/types.ts";
import { MARK_CATALOG, type OverlayMark } from "./activity/mood.ts";
import { PersonaAvatar } from "./components/PersonaAvatar.tsx";
import type { BlockLook } from "./activity/appearance.ts";
import { testSheetUrl } from "./assets/gallery/testSheet.ts";
import shcpy from "./assets/gallery/shcpy-avatar.webp";

const SHEET = testSheetUrl();

const ROWS: Array<{ label: string; look: BlockLook; manifest?: AnimationManifest }> = [
  { label: "Triangle", look: { seed: 3, hue: 28, eye: 1.05, shape: "triangle" } },
  { label: "Star", look: { seed: 9, hue: 210, eye: 1, shape: "star" } },
  { label: "Rounded square", look: { seed: 11, hue: 132, eye: 1.05, shape: "square" } },
  {
    label: "Sprite sheet",
    look: { seed: 4, hue: 0, eye: 1, shape: "square" },
    manifest: { type: "persona-animation/v1", renderer: "sprite", sprite: { src: SHEET, cols: 4, rows: 1 } },
  },
  {
    label: "Sprite sheet, no added motion",
    look: { seed: 4, hue: 0, eye: 1, shape: "square" },
    manifest: { type: "persona-animation/v1", renderer: "sprite", sprite: { src: SHEET, cols: 4, rows: 1, motion: false } },
  },
  {
    label: "Image",
    look: { seed: 2, hue: 0, eye: 1, shape: "square" },
    manifest: { type: "persona-animation/v1", renderer: "image", image: { src: shcpy } },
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

const SQUARE: BlockLook = { seed: 11, hue: 132, eye: 1.05, shape: "square" };

/** Dev-only stills. Open `#motion` while `pnpm dev` is running. */
export function MotionGallery() {
  return (
    <div className="min-h-screen bg-black text-ink-primary p-6 font-sans">
      <h1 className="text-sm mb-2">Motion</h1>
      <p className="text-[11px] text-ink-secondary mb-4">Each row is one base. Each column is one state.</p>
      <div className="overflow-x-auto mb-8">
        <div className="grid gap-3" style={{ gridTemplateColumns: `11rem repeat(${ACTIVITY_STATES.length}, 3.25rem)` }}>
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
      <p className="text-[11px] text-ink-secondary mb-3">Every mark, on the rounded square.</p>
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
          quiet={state === "idle"}
          manifest={row.manifest}
        />
      ))}
    </>
  );
}
