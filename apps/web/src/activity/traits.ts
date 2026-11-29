import type { AnimationManifest, PersonaTraits } from "./types.ts";
import { ANIMATION_MANIFEST_TYPE } from "./types.ts";

/** FNV-1a, 32-bit. Same string, same number, in every runtime. */
export function hashText(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * One persona keeps one look. The seed is the id and the name, so two
 * personas do not share a hue by accident. No asset file is read.
 */
export function traitsFor(personaId: string, personaName: string): PersonaTraits {
  const h = hashText(`${personaId}\0${personaName}`);
  const unit = (shift: number) => ((h >>> shift) & 0xff) / 255;
  return {
    hue: h % 360,
    spin: 0.45 + unit(8) * 0.9,
    softness: unit(16),
    wobble: 0.2 + unit(24) * 0.6,
    facet: unit(4),
  };
}

export function proceduralManifest(personaId: string, personaName: string): AnimationManifest {
  return {
    type: ANIMATION_MANIFEST_TYPE,
    renderer: "procedural",
    procedural: { base: "cube", personaId, personaName },
  };
}

/** This build draws the cube. A sprite or an upload keeps its manifest
 *  value and still uses the cube until a later card draws that renderer. */
export function drawnRenderer(_manifest: AnimationManifest | undefined): "procedural" {
  return "procedural";
}
