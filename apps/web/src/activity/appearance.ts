import { mulberry32 } from "../klanker/behavior.ts";
import { ANIMATION_MANIFEST_TYPE, type AnimationManifest, type AnimationRenderer } from "./types.ts";

/**
 * Chosen look for one persona. Generated once, then stored. A rename does
 * not roll it again. The seed drives ambient motion. Hue and eye size are
 * the visible parameters.
 */
export interface BlockLook {
  seed: number;
  /** 0..359 */
  hue: number;
  /** Eye-size multiplier, about 0.9..1.25 */
  eye: number;
}

export interface LookStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const listeners = new Set<() => void>();
const memory = new Map<string, BlockLook>();

export function subscribeLooks(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publish() {
  for (const listener of listeners) listener();
}

export function lookKey(workspace: string, personaId: string): string {
  return `persona.look:${workspace}\u0000${personaId}`;
}

export function rollLook(rng: () => number = Math.random): BlockLook {
  const seed = Math.floor(rng() * 0x7fffffff) || 1;
  const roll = mulberry32(seed);
  return {
    seed,
    hue: Math.floor(roll() * 360),
    eye: 0.9 + roll() * 0.35,
  };
}

export function parseLook(value: unknown): BlockLook | null {
  if (!value || typeof value !== "object") return null;
  const row = value as { seed?: unknown; hue?: unknown; eye?: unknown };
  const seed = typeof row.seed === "number" ? row.seed : Number(row.seed);
  const hue = typeof row.hue === "number" ? row.hue : Number(row.hue);
  const eye = typeof row.eye === "number" ? row.eye : Number(row.eye);
  if (!Number.isFinite(seed) || !Number.isFinite(hue) || !Number.isFinite(eye)) return null;
  return {
    seed: Math.floor(seed) || 1,
    hue: ((Math.floor(hue) % 360) + 360) % 360,
    eye: Math.min(1.6, Math.max(0.7, eye)),
  };
}

export function readLook(store: LookStore | null | undefined, workspace: string, personaId: string): BlockLook | null {
  if (!store || !personaId) return null;
  try {
    const raw = store.getItem(lookKey(workspace, personaId));
    if (!raw) return null;
    return parseLook(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writeLook(store: LookStore | null | undefined, workspace: string, personaId: string, look: BlockLook): void {
  if (!personaId) return;
  memory.set(lookKey(workspace, personaId), look);
  if (store) {
    try {
      store.setItem(lookKey(workspace, personaId), JSON.stringify(look));
    } catch {
      /* The in-memory copy still paints this session. */
    }
  }
  publish();
}

export function browserLookStore(): LookStore | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

/** Return the saved look, or roll one and save it. A later call with the same id returns the same look. */
export function ensureLook(
  workspace: string,
  personaId: string,
  store: LookStore | null | undefined = browserLookStore(),
  rng?: () => number,
): BlockLook {
  const key = lookKey(workspace, personaId);
  const cached = memory.get(key);
  if (cached) return cached;
  const saved = readLook(store, workspace, personaId);
  if (saved) {
    memory.set(key, saved);
    return saved;
  }
  const look = rollLook(rng);
  writeLook(store, workspace, personaId, look);
  return look;
}

export function rerollLook(
  workspace: string,
  personaId: string,
  store: LookStore | null | undefined = browserLookStore(),
  rng?: () => number,
): BlockLook {
  const look = rollLook(rng);
  writeLook(store, workspace, personaId, look);
  return look;
}

/** A server copy wins when the relay kept the field. Otherwise the local look stays. */
export function adoptServerLook(
  workspace: string,
  personaId: string,
  value: unknown,
  store: LookStore | null | undefined = browserLookStore(),
): BlockLook | null {
  const parsed = parseLook(value);
  if (!parsed) return readLook(store, workspace, personaId);
  writeLook(store, workspace, personaId, parsed);
  return parsed;
}

export function blocksManifest(look?: BlockLook): AnimationManifest {
  return {
    type: ANIMATION_MANIFEST_TYPE,
    renderer: "blocks",
    blocks: look ? { seed: look.seed, hue: look.hue, eye: look.eye } : { seed: 1, hue: 0, eye: 1 },
  };
}

/** This build draws blocks unless the manifest names a sprite sheet or a still image. */
export function drawnRenderer(manifest: AnimationManifest | undefined): AnimationRenderer {
  if (manifest?.renderer === "sprite" || manifest?.renderer === "image") return manifest.renderer;
  return "blocks";
}
