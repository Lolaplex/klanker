import React, { useEffect, useId, useMemo, useRef } from "react";
import { activityLabel } from "../activity/copy.ts";
import {
  MARK_CELLS,
  cubePaths,
  cubeTransform,
  facetCenter,
  paletteFor,
  poseAt,
  stillPose,
  type AvatarPose,
} from "../activity/pose.ts";
import { drawnRenderer, traitsFor } from "../activity/traits.ts";
import { ANIMATION_MANIFEST_TYPE, type ActivityState, type AnimationManifest } from "../activity/types.ts";

/**
 * Procedural persona mark.
 *
 * SVG, not canvas: the mark is a handful of vectors, a test can read the
 * markup, and a reduced-motion frame is just the still pose. The frame
 * loop writes a few attributes. It runs only while the mark is on screen
 * and the page is visible. Offline and reduced motion stay on the still
 * frame, so they do not schedule a frame.
 */

export interface PersonaAvatarProps {
  personaId: string;
  personaName: string;
  state: ActivityState;
  size?: number;
  /** `orb` fills the name-card slot. */
  slot?: "orb" | "header" | "thinking";
  manifest?: AnimationManifest;
  label?: string;
}

const UNIT = 2.2;
const PITCH = 2.5;
const MARK_W = 3 * PITCH + UNIT;
const MARK_H = 4 * PITCH + UNIT;
const MARK_OX = (24 - MARK_W) / 2;
const MARK_OY = (24 - MARK_H) / 2;

function applyPose(pose: AvatarPose, nodes: {
  cube: SVGGElement | null;
  glow: SVGCircleElement | null;
  flash: SVGCircleElement | null;
  shimmer: SVGRectElement | null;
  facet: SVGRectElement | null;
}): void {
  nodes.cube?.setAttribute("transform", cubeTransform(pose));
  if (nodes.glow) nodes.glow.setAttribute("opacity", pose.glow.toFixed(3));
  if (nodes.flash) nodes.flash.setAttribute("opacity", pose.flash.toFixed(3));
  if (nodes.shimmer) {
    const show = pose.shimmer >= 0;
    nodes.shimmer.setAttribute("opacity", show ? "0.55" : "0");
    nodes.shimmer.setAttribute("x", show ? (6 + pose.shimmer * 42).toFixed(2) : "0");
  }
  if (nodes.facet) {
    if (pose.facet == null) {
      nodes.facet.setAttribute("opacity", "0");
    } else {
      const at = facetCenter(pose.facet);
      nodes.facet.setAttribute("opacity", "1");
      nodes.facet.setAttribute("x", (at.x - 2.6).toFixed(2));
      nodes.facet.setAttribute("y", (at.y - 2.6).toFixed(2));
    }
  }
}

export const PersonaAvatar: React.FC<PersonaAvatarProps> = React.memo(function PersonaAvatar({
  personaId,
  personaName,
  state,
  size = 64,
  slot,
  manifest,
  label,
}) {
  const reactId = useId().replace(/:/g, "");
  const seedId = manifest?.procedural?.personaId || personaId;
  const seedName = manifest?.procedural?.personaName || personaName;
  const traits = useMemo(() => traitsFor(seedId, seedName), [seedId, seedName]);
  const paths = useMemo(() => cubePaths(traits.softness), [traits.softness]);
  const colors = useMemo(() => paletteFor(state, traits.hue), [state, traits.hue]);
  const still = useMemo(() => stillPose(state, traits), [state, traits]);
  const rootRef = useRef<SVGSVGElement>(null);
  const cubeRef = useRef<SVGGElement>(null);
  const glowRef = useRef<SVGCircleElement>(null);
  const flashRef = useRef<SVGCircleElement>(null);
  const shimmerRef = useRef<SVGRectElement>(null);
  const facetRef = useRef<SVGRectElement>(null);
  const [reduced, setReduced] = React.useState(false);
  const [onScreen, setOnScreen] = React.useState(false);

  useEffect(() => {
    const node = rootRef.current;
    let stopMq = () => {};
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
      const apply = () => setReduced(mq.matches);
      apply();
      mq.addEventListener?.("change", apply);
      stopMq = () => mq.removeEventListener?.("change", apply);
    }
    let stopIo = () => {};
    if (node && typeof IntersectionObserver === "function") {
      const io = new IntersectionObserver((entries) => {
        setOnScreen(entries.some((entry) => entry.isIntersecting));
      });
      io.observe(node);
      stopIo = () => io.disconnect();
    } else {
      setOnScreen(true);
    }
    return () => {
      stopMq();
      stopIo();
    };
  }, []);

  useEffect(() => {
    const nodes = {
      cube: cubeRef.current,
      glow: glowRef.current,
      flash: flashRef.current,
      shimmer: shimmerRef.current,
      facet: facetRef.current,
    };
    const paintStill = () => applyPose(stillPose(state, traits), nodes);
    if (reduced || !onScreen || state === "offline") {
      paintStill();
      return;
    }
    let raf = 0;
    let dead = false;
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    const loop = (now: number) => {
      if (dead) return;
      applyPose(poseAt(state, traits, (now - t0) / 1000, false), nodes);
      raf = requestAnimationFrame(loop);
    };
    const stopLoop = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    };
    const start = () => {
      if (dead || raf) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      raf = requestAnimationFrame(loop);
    };
    const onVis = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        stopLoop();
        return;
      }
      start();
    };
    document.addEventListener("visibilitychange", onVis);
    start();
    return () => {
      dead = true;
      stopLoop();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [reduced, onScreen, state, traits]);

  const facetAt = still.facet == null ? null : facetCenter(still.facet);
  const motion = reduced || state === "offline" ? "static" : onScreen ? "live" : "paused";
  const clipId = `orb-${reactId}`;
  const fadeId = `fade-${reactId}`;

  return (
    <svg
      ref={rootRef}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      role="img"
      aria-label={label || activityLabel(state)}
      data-state={state}
      data-avatar-slot={slot}
      data-renderer={manifest?.renderer ?? "procedural"}
      data-draw={drawnRenderer(manifest)}
      data-manifest-type={manifest?.type ?? ANIMATION_MANIFEST_TYPE}
      data-base={manifest?.procedural?.base ?? "cube"}
      data-motion={motion}
      data-hue={traits.hue}
      data-softness={traits.softness.toFixed(3)}
      className="shrink-0"
    >
      <defs>
        <radialGradient id={fadeId} cx="32%" cy="28%" r="70%">
          <stop offset="0%" stopColor={colors.ring} stopOpacity="0.95" />
          <stop offset="46%" stopColor={colors.orb} stopOpacity="0.55" />
          <stop offset="100%" stopColor={colors.orb} stopOpacity="0" />
        </radialGradient>
        <clipPath id={clipId}>
          <circle cx="32" cy="32" r="29" />
        </clipPath>
      </defs>
      <circle cx="32" cy="32" r="29" fill={`url(#${fadeId})`} stroke={colors.ring} strokeWidth="1.25" />
      <circle ref={glowRef} cx="32" cy="32" r="22" fill="none" stroke={colors.edge} strokeWidth="1.4" opacity={still.glow} />
      <g clipPath={`url(#${clipId})`}>
        <g ref={cubeRef} data-cube="true" transform={cubeTransform(still)}>
          <path data-face="top" d={paths.top} fill={colors.top} stroke={colors.edge} strokeWidth="0.6" />
          <path data-face="left" d={paths.left} fill={colors.left} stroke={colors.edge} strokeWidth="0.6" />
          <path data-face="right" d={paths.right} fill={colors.right} stroke={colors.edge} strokeWidth="0.6" />
          <g transform={paths.mark}>
            <g transform="rotate(45 12 12)">
              {MARK_CELLS.map(([col, row]) => {
                const x = MARK_OX + col * PITCH;
                const y = MARK_OY + row * PITCH;
                const cy = y + UNIT * 0.42;
                return (
                  <g key={`${col}-${row}`} data-mark-cell="true">
                    <rect x={x} y={y} width={UNIT} height={UNIT} rx={UNIT * (0.22 + traits.softness * 0.2)} fill={colors.mark} />
                    <circle cx={x + UNIT * 0.32} cy={cy} r={UNIT * 0.08} fill={colors.eye} />
                    <circle cx={x + UNIT * 0.68} cy={cy} r={UNIT * 0.08} fill={colors.eye} />
                  </g>
                );
              })}
            </g>
          </g>
        </g>
        <rect
          ref={shimmerRef}
          data-shimmer="true"
          x={still.shimmer >= 0 ? 6 + still.shimmer * 42 : 0}
          y="12"
          width="12"
          height="40"
          rx="6"
          fill={colors.flash}
          opacity={still.shimmer >= 0 ? 0.55 : 0}
        />
      </g>
      <rect
        ref={facetRef}
        data-facet="true"
        x={facetAt ? facetAt.x - 2.6 : 0}
        y={facetAt ? facetAt.y - 2.6 : 0}
        width="5.2"
        height="5.2"
        rx={1 + traits.softness * 1.6}
        fill={colors.facet}
        opacity={facetAt ? 1 : 0}
      />
      <circle ref={flashRef} cx="32" cy="32" r="29" fill={colors.flash} opacity={still.flash} pointerEvents="none" />
    </svg>
  );
});
