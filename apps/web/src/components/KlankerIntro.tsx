import React, { useEffect, useRef, useState } from "react";
import { INTRO_DURATION, INTRO_TILE_IDS, INTRO_VIEW, sampleIntro } from "../klanker/intro.ts";
import { prefersReducedMotion, subscribe } from "../klanker/ticker.ts";

interface IntroProps {
  /** Stage edge in CSS px. The first frame's block fills it. */
  size?: number | string;
  /** Called once the timeline ends, or after a skip. */
  onDone?: () => void;
  /** Playback speed multiplier. */
  speed?: number;
  /** Render a fixed time instead of playing. */
  at?: number;
  className?: string;
}

/**
 * The launch intro as live SVG. One path per block. Transforms and eye
 * holes update on the DOM each frame. Colour is `currentColor`. Eyes are holes.
 */
export const KlankerIntro: React.FC<IntroProps> = ({ size = 320, onDone, speed = 1, at, className }) => {
  const camRef = useRef<SVGGElement>(null);
  const pathRefs = useRef<Record<string, SVGPathElement | null>>({});
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(() => {
    const paint = (t: number) => {
      const fr = sampleIntro(t);
      camRef.current?.setAttribute("transform", fr.camera);
      const seen = new Set<string>();
      for (const tile of fr.tiles) {
        const el = pathRefs.current[tile.id];
        if (!el) continue;
        seen.add(tile.id);
        el.setAttribute("transform", tile.transform);
        el.setAttribute("d", tile.d);
        el.style.display = "";
      }
      for (const id of INTRO_TILE_IDS) {
        if (!seen.has(id)) {
          const el = pathRefs.current[id];
          if (el) el.style.display = "none";
        }
      }
    };
    if (at !== undefined) {
      paint(at);
      return;
    }
    if (prefersReducedMotion()) {
      paint(INTRO_DURATION);
      const id = window.setTimeout(() => doneRef.current?.(), 700);
      return () => window.clearTimeout(id);
    }
    let start = -1;
    let finished = false;
    paint(0);
    return subscribe((now) => {
      if (start < 0) start = now;
      const t = (now - start) * speed;
      paint(t);
      if (!finished && t >= INTRO_DURATION) {
        finished = true;
        doneRef.current?.();
      }
    });
  }, [at, speed]);

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${INTRO_VIEW} ${INTRO_VIEW}`}
      overflow="visible"
      className={className}
      role="img"
      aria-label="The persona is starting."
      data-intro="blocks"
    >
      <g ref={camRef} fill="currentColor" fillRule="evenodd">
        {INTRO_TILE_IDS.map((id) => (
          <path
            key={id}
            ref={(el) => {
              pathRefs.current[id] = el;
            }}
            style={{ display: "none" }}
          />
        ))}
      </g>
    </svg>
  );
};

export const LAUNCH_KEY = "persona.launch.played";

export interface LaunchStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** True only before the intro has ever finished or been skipped. */
export function shouldPlayLaunch(store: LaunchStore | null | undefined = browserLocalStore()): boolean {
  if (!store) return false;
  try {
    return store.getItem(LAUNCH_KEY) !== "1";
  } catch {
    return false;
  }
}

export function markLaunchPlayed(store: LaunchStore | null | undefined = browserLocalStore()): void {
  if (!store) return;
  try {
    store.setItem(LAUNCH_KEY, "1");
  } catch {
    /* A store that refuses the write can show the intro again. That is safe. */
  }
}

export function browserLocalStore(): LaunchStore | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

/**
 * Full-window launch overlay. The first-launch frame decides when the
 * intro plays. This component only runs the SVG: click or any key skips,
 * and reduced motion shows the final still. `shouldPlayLaunch` is a
 * legacy browser hint. The host record is the gate.
 */
export const LaunchOverlay: React.FC<{ onDone: () => void }> = ({ onDone }) => {
  const [leaving, setLeaving] = useState(false);
  const left = useRef(false);
  const leave = useRef(() => {});
  leave.current = () => {
    if (left.current) return;
    left.current = true;
    markLaunchPlayed();
    setLeaving(true);
    window.setTimeout(onDone, prefersReducedMotion() ? 0 : 380);
  };

  useEffect(() => {
    const skip = (event: KeyboardEvent) => {
      event.preventDefault();
      window.removeEventListener("keydown", skip);
      leave.current();
    };
    window.addEventListener("keydown", skip);
    return () => window.removeEventListener("keydown", skip);
  }, []);

  return (
    <div
      onClick={() => leave.current()}
      data-launch-overlay="true"
      role="dialog"
      aria-label="The start animation is playing. Click to skip."
      className={`fixed inset-0 z-[100] flex items-center justify-center bg-black text-ink-primary transition-opacity duration-[380ms] ease-out ${
        leaving ? "opacity-0 pointer-events-none" : "opacity-100"
      }`}
    >
      <KlankerIntro size="min(52vmin, 420px)" onDone={() => leave.current()} />
    </div>
  );
};
