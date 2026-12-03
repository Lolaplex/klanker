import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from "react";
import { S } from "../klanker/geometry.ts";
import { BlockEngine, poseCarry, poseTransform, type Mood } from "../klanker/behavior.ts";
import { prefersReducedMotion, subscribe } from "../klanker/ticker.ts";
import type { OverlayMark } from "../activity/mood.ts";
import { MarkGlyph, markGroupTransform, type MarkPlace } from "../activity/marks.tsx";
import { drawBody, type BodyRecord } from "../activity/body.ts";
import { EYE_INK, EYE_STROKE, placedEyes } from "../activity/shapes.ts";
import type { BlockHandle } from "../klanker/types.ts";

interface FaceProps {
  body: BodyRecord;
  size: number;
  mood: Mood;
  seed: number;
  eye: number;
  animate: boolean;
  entryActions: boolean;
  mark: OverlayMark;
  place: MarkPlace;
}

/**
 * Polygon base, then the eyes, then the mood mark.
 * The body squashes. The mark only takes the same translation, and plays its own loop.
 */
export const PolygonFace = forwardRef<BlockHandle, FaceProps>(function PolygonFace(
  { body, size, mood, seed, eye, animate, entryActions, mark, place },
  ref,
) {
  const svgRef = useRef<SVGSVGElement>(null);
  const bodyRef = useRef<SVGGElement>(null);
  const carryRef = useRef<SVGGElement>(null);
  const fadeRef = useRef<SVGGElement>(null);
  const engineRef = useRef<BlockEngine | null>(null);
  if (!engineRef.current) engineRef.current = new BlockEngine(mood, seed);
  const eyeScale = (size <= 14 ? 1.45 : size <= 20 ? 1.25 : 1) * eye;
  const still = BlockEngine.still(mood);
  const drawn = useMemo(() => drawBody(body), [body]);
  const pinch = mark === "closed";
  const shown = pinch ? "none" : mark;
  const eyes = placedEyes(drawn.eyes, still, eyeScale, mood, pinch);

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
    const poseGroup = bodyRef.current;
    const carry = carryRef.current;
    const fade = fadeRef.current;
    const svg = svgRef.current;
    if (!poseGroup || !fade || !svg) return;
    const engine = engineRef.current!;
    const paint = (now: number, frozen = false) => {
      const pose = frozen ? BlockEngine.still(engine.mood) : engine.sample(now);
      poseGroup.setAttribute("transform", poseTransform(pose));
      carry?.setAttribute("transform", poseCarry(pose));
      fade.setAttribute("opacity", pose.alpha.toFixed(3));
      const next = placedEyes(drawn.eyes, pose, eyeScale, mood, pinch);
      svg.querySelectorAll("[data-eye]").forEach((node, index) => {
        const spot = next[index];
        if (!spot) return;
        node.setAttribute("d", spot.d);
        node.setAttribute("data-eye-style", spot.style);
        node.setAttribute("fill", spot.style === "oval" ? EYE_INK : "none");
        node.setAttribute("stroke", spot.style === "oval" ? "none" : EYE_INK);
        node.setAttribute("stroke-width", spot.width.toFixed(4));
      });
    };
    if (!animate || prefersReducedMotion()) {
      paint(0, true);
      return;
    }
    return subscribe((now) => paint(now));
  }, [animate, drawn, eyeScale, mark, mood, pinch]);

  return (
    <svg
      ref={svgRef}
      width="100%"
      height="100%"
      viewBox={`${-S / 2} ${-S / 2} ${S} ${S}`}
      overflow="visible"
      aria-hidden="true"
      data-n={body.n}
      data-depth={body.depth}
      data-round={body.round}
      data-turn={body.turn}
      data-aspect={body.aspect}
      data-wobble={body.wobble}
    >
      <g ref={fadeRef} opacity={still.alpha}>
        <g ref={bodyRef} data-body-pose="true" transform={poseTransform(still)}>
          <path data-layer="base" data-block="true" d={drawn.d} fill="currentColor" />
          <g data-layer="eyes">
            {eyes.map((spot, index) => (
              <path
                key={index}
                data-eye={index === 0 ? "l" : "r"}
                data-eye-style={spot.style}
              d={spot.d}
              fill={spot.style === "oval" ? EYE_INK : "none"}
              stroke={spot.style === "oval" ? "none" : EYE_INK}
              strokeWidth={spot.width || EYE_STROKE}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            ))}
          </g>
        </g>
        {shown !== "none" ? (
          <g ref={carryRef} data-mark-carry="true" transform={poseCarry(still)}>
            <g
              data-layer="marks"
              data-mark-x={place.x.toFixed(3)}
              data-mark-y={place.y.toFixed(3)}
              data-mark-size={place.s.toFixed(3)}
              transform={markGroupTransform(place)}
            >
              <MarkGlyph mark={shown} animate={animate && !prefersReducedMotion()} />
            </g>
          </g>
        ) : null}
      </g>
    </svg>
  );
});
