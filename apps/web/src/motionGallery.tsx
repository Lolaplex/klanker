import { MOODS } from "./klanker/behavior.ts";
import { Klanker } from "./components/Klanker.tsx";
import { KlankerIntro } from "./components/KlankerIntro.tsx";
import { ACTIVITY_STATES } from "./activity/types.ts";
import { PersonaAvatar } from "./components/PersonaAvatar.tsx";
import type { BlockLook } from "./activity/appearance.ts";

const LOOK: BlockLook = { seed: 11, hue: 210, eye: 1.05 };
const STILL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** Dev-only stills. Open `#motion` while `pnpm dev` is running. */
export function MotionGallery() {
  return (
    <div className="min-h-screen bg-black text-ink-primary p-6 font-sans">
      <h1 className="text-sm mb-4">Motion</h1>
      <div className="flex flex-wrap gap-4 mb-8">
        {MOODS.map((mood) => (
          <div key={mood} className="flex flex-col items-center gap-1 text-[10px] text-ink-secondary">
            <Klanker size={48} mood={mood} seed={LOOK.seed} eye={LOOK.eye} title={mood} />
            <span>{mood}</span>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-4 mb-8">
        {ACTIVITY_STATES.map((state) => (
          <div key={state} className="flex flex-col items-center gap-1 text-[10px] text-ink-secondary">
            <PersonaAvatar state={state} look={LOOK} size={48} animate={false} quiet={state === "idle" ? true : undefined} />
            <span>{state}</span>
          </div>
        ))}
      </div>
      <div className="flex items-end gap-4 mb-8">
        {[14, 16, 28, 48, 96].map((size) => (
          <PersonaAvatar key={size} state="error" look={LOOK} size={size} animate={false} />
        ))}
      </div>
      <div className="flex items-end gap-4 mb-8">
        {([14, 16, 48, 96] as const).map((size) => (
          <PersonaAvatar
            key={`image-${size}`}
            state={size === 14 ? "thinking" : size === 16 ? "waiting-for-user" : "error"}
            look={LOOK}
            size={size}
            animate={false}
            manifest={{ type: "persona-animation/v1", renderer: "image", image: { src: STILL } }}
          />
        ))}
        {([14, 16, 48, 96] as const).map((size) => (
          <PersonaAvatar
            key={`sprite-${size}`}
            state={size === 96 ? "error" : "thinking"}
            look={LOOK}
            size={size}
            animate={false}
            manifest={{ type: "persona-animation/v1", renderer: "sprite", sprite: { src: STILL, cols: 2, rows: 2 } }}
          />
        ))}
      </div>
      <KlankerIntro size={280} at={7.2} />
    </div>
  );
}
