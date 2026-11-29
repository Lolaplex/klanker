import { mulberry32 } from "../klanker/behavior.ts";
import { ANIMATION_MANIFEST_TYPE, type AnimationManifest, type AnimationRenderer } from "./types.ts";

/**
 * Chosen look for one persona. Generated once, then stored on the
 * instance. A rename does not roll it again. The seed drives ambient
 * motion. Hue and eye size are the visible parameters.
 */
export interface BlockLook {
  seed: number;
  /** 0..359 */
  hue: number;
  /** Eye-size multiplier, about 0.9..1.25 */
  eye: number;
}

/** One uploaded picture. `data` is base64, without a data: prefix. */
export interface PersonaPicture {
  renderer: "image" | "sprite";
  mime: string;
  data: string;
  cols?: number;
  rows?: number;
}

export interface PersonaFace {
  appearance: BlockLook;
  avatar: PersonaPicture | null;
}

export const AVATAR_BYTE_LIMIT = 512 * 1024;
export const AVATAR_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

const listeners = new Set<() => void>();
const memory = new Map<string, PersonaFace>();

export function subscribeLooks(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publish() {
  for (const listener of listeners) listener();
}

/** One face per persona on this instance. The workspace does not split the cache. */
export function faceKey(workspace: string, personaId: string): string {
  return workspace ? personaId : personaId;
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
  const hueN = ((Math.floor(hue) % 360) + 360) % 360;
  const eyeN = Math.min(1.6, Math.max(0.7, eye));
  return { seed: Math.floor(seed) || 1, hue: hueN, eye: eyeN };
}

export function parsePicture(value: unknown): PersonaPicture | null {
  if (!value || typeof value !== "object") return null;
  const row = value as { renderer?: unknown; mime?: unknown; data?: unknown; cols?: unknown; rows?: unknown };
  if (row.renderer !== "image" && row.renderer !== "sprite") return null;
  if (typeof row.mime !== "string" || !AVATAR_MIMES.includes(row.mime as (typeof AVATAR_MIMES)[number])) return null;
  if (typeof row.data !== "string" || !row.data) return null;
  const picture: PersonaPicture = { renderer: row.renderer, mime: row.mime, data: row.data };
  if (row.renderer === "sprite") {
    const cols = Number(row.cols);
    const rows = Number(row.rows);
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || cols > 12 || rows < 1 || rows > 12) return null;
    picture.cols = cols;
    picture.rows = rows;
  }
  return picture;
}

export function pictureSrc(picture: PersonaPicture): string {
  return `data:${picture.mime};base64,${picture.data}`;
}

/** Remember a face for this session. The instance store is the record. */
export function rememberFace(workspace: string, personaId: string, face: PersonaFace): void {
  if (!personaId) return;
  memory.set(faceKey(workspace, personaId), face);
  publish();
}

export function currentFace(workspace: string, personaId: string): PersonaFace | null {
  return memory.get(faceKey(workspace, personaId)) ?? null;
}

/** Take a server row. A missing look does not invent a stored one. */
export function noteServerFace(workspace: string, personaId: string, appearance: unknown, avatar: unknown): PersonaFace | null {
  const look = parseLook(appearance);
  if (!look) return null;
  const face = { appearance: look, avatar: parsePicture(avatar) };
  rememberFace(workspace, personaId, face);
  return face;
}

export function blocksManifest(look?: BlockLook): AnimationManifest {
  return {
    type: ANIMATION_MANIFEST_TYPE,
    renderer: "blocks",
    blocks: look ? { seed: look.seed, hue: look.hue, eye: look.eye } : { seed: 1, hue: 0, eye: 1 },
  };
}

export function manifestFor(face: PersonaFace | null, fallback?: BlockLook): AnimationManifest {
  const look = face?.appearance || fallback;
  if (face?.avatar?.renderer === "image") {
    return {
      type: ANIMATION_MANIFEST_TYPE,
      renderer: "image",
      image: { src: pictureSrc(face.avatar) },
      blocks: look,
    };
  }
  if (face?.avatar?.renderer === "sprite" && face.avatar.cols && face.avatar.rows) {
    return {
      type: ANIMATION_MANIFEST_TYPE,
      renderer: "sprite",
      sprite: { src: pictureSrc(face.avatar), cols: face.avatar.cols, rows: face.avatar.rows },
      blocks: look,
    };
  }
  return blocksManifest(look);
}

/** This build draws blocks unless the manifest names a sprite sheet or a still image. */
export function drawnRenderer(manifest: AnimationManifest | undefined): AnimationRenderer {
  if (manifest?.renderer === "sprite" || manifest?.renderer === "image") return manifest.renderer;
  return "blocks";
}

function magicOk(mime: string, bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  if (mime === "image/png") return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  if (mime === "image/jpeg") return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mime === "image/gif") return bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46;
  if (mime === "image/webp") {
    return bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
  }
  return false;
}

export function pictureFromBytes(
  bytes: Uint8Array,
  mime: string,
  kind: "image" | "sprite",
  cols = 1,
  rows = 1,
): PersonaPicture {
  if (!AVATAR_MIMES.includes(mime as (typeof AVATAR_MIMES)[number]) || !magicOk(mime, bytes)) {
    throw new Error("Use a PNG, JPEG, WebP, or GIF file.");
  }
  if (bytes.byteLength > AVATAR_BYTE_LIMIT) {
    throw new Error("The file is too large. The limit is 512 KB.");
  }
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  const picture: PersonaPicture = { renderer: kind, mime, data: btoa(binary) };
  if (kind === "sprite") {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || cols > 12 || rows < 1 || rows > 12) {
      throw new Error("Set the columns and the rows.");
    }
    picture.cols = cols;
    picture.rows = rows;
  }
  return picture;
}
