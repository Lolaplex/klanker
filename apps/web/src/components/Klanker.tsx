import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { S } from "../klanker/geometry.ts";
import { BlockEngine, poseTransform, posePath, type Action, type Mood } from "../klanker/behavior.ts";
import { prefersReducedMotion, subscribe } from "../klanker/ticker.ts";

export type { Action, Mood } from "../klanker/behavior.ts";

export interface BlockHandle {
  /** Queue actions. Resolves when the last one finished. */
  play: (...actions: Action[]) => Promise<void>;
  /** Drop everything queued. */
  clear: () => void;
}

interface BlockProps {
  /** Rendered edge length in px. The block fills it. */
  size?: number;
  mood?: Mood;
  /** false = render the mood's still pose, no animation loop. */
  animate?: boolean;
  /** Eyes track the pointer while idle, listening, or happy. */
  followPointer?: boolean;
  /** Deterministic ambient behaviour. */
  seed?: number;
  /** Extra eye-size multiplier from the saved look. */
  eye?: number;
  /**
   * When false, a mood change does not queue wake or surprise.
   * The activity view plays those actions itself, once.
   */
  entryActions?: boolean;
  className?: string;
  title?: string;
}

const pointer = { x: 0, y: 0, seen: false };
let pointerBound = false;
function bindPointer() {
  if (pointerBound || typeof window === "undefined") return;
  pointerBound = true;
  window.addEventListener(
    "pointermove",
    (e) => {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      pointer.seen = true;
    },
    { passive: true },
  );
}

/**
 * One block in place of an icon. Colour is `currentColor`. The eyes are
 * holes, so the block sits on any background. Small sizes get larger eyes
 * so they still read at 12–16 px.
 */
export const Klanker = forwardRef<BlockHandle, BlockProps>(function Klanker(
  { size = 16, mood = "idle", animate = true, followPointer = false, seed = 1, eye = 1, entryActions = true, className, title },
  ref,
) {
  const svgRef = useRef<SVGSVGElement>(null);
  const bodyRef = useRef<SVGPathElement>(null);
  const engineRef = useRef<BlockEngine | null>(null);
  if (!engineRef.current) engineRef.current = new BlockEngine(mood, seed);
  const eyeScale = (size <= 14 ? 1.45 : size <= 20 ? 1.25 : 1) * eye;

  useImperativeHandle(
    ref,
    () => ({
      play: (...actions) => engineRef.current!.play(actions),
      clear: () => engineRef.current!.clear(),
    }),
    [],
  );

  useEffect(() => {
    engineRef.current!.setMood(mood, typeof performance !== "undefined" ? performance.now() / 1000 : 0, entryActions);
  }, [mood, entryActions]);

  useEffect(() => {
    if (followPointer) bindPointer();
  }, [followPointer]);

  useEffect(() => {
    const body = bodyRef.current;
    const svg = svgRef.current;
    if (!body || !svg) return;
    const engine = engineRef.current!;
    const paint = (now: number, still = false) => {
      const p = still ? BlockEngine.still(engine.mood) : engine.sample(now);
      body.setAttribute("d", posePath(p, eyeScale));
      body.setAttribute("transform", poseTransform(p));
      body.setAttribute("opacity", p.alpha.toFixed(3));
    };
    if (!animate || prefersReducedMotion()) {
      paint(0, true);
      return;
    }
    return subscribe((now) => {
      if (followPointer && pointer.seen) {
        const r = svg.getBoundingClientRect();
        const dx = pointer.x - (r.left + r.width / 2);
        const dy = pointer.y - (r.top + r.height / 2);
        const dist = Math.hypot(dx, dy);
        engine.attention = dist < r.width * 25 && dist > r.width * 0.4 ? [dx / dist, dy / dist] : null;
      } else engine.attention = null;
      paint(now);
    });
  }, [animate, followPointer, eyeScale, mood]);

  const still = BlockEngine.still(mood);
  return (
    <svg
      ref={svgRef}
      width={size}
      height={size}
      viewBox={`${-S / 2} ${-S / 2} ${S} ${S}`}
      overflow="visible"
      className={className}
      role="img"
      aria-label={title}
      data-mood={mood}
    >
      {title ? <title>{title}</title> : null}
      <path ref={bodyRef} d={posePath(still, eyeScale)} fill="currentColor" fillRule="evenodd" opacity={still.alpha} data-block="true" />
    </svg>
  );
});
