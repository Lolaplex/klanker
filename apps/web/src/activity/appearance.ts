import { mulberry32 } from "../klanker/behavior.ts";
import { BODY_PRESETS, bodyFromLook, type BodyRecord } from "./body.ts";
import { SPRITE_CUES, type SpriteTrack } from "./sprite.ts";
import {
  ANIMATION_MANIFEST_TYPE,
  type AnimationManifest,
  type AnimationRenderer,
} from "./types.ts";

/**
 * Chosen look for one persona. Generated once, then stored on the
 * instance. A rename does not roll it again. The seed drives ambient
 * motion. Hue, eye size, and the body record are the visible parameters.
 * A stored look with no body draws as the rounded square.
 */
export interface BlockLook {
  seed: number;
  /** 0..359 */
  hue: number;
  /** Eye-size multiplier, about 0.9..1.25 */
  eye: number;
  /** Missing body draws as the rounded square. A shape name migrates on read. */
  body?: BodyRecord;
}

/** One uploaded picture. `data` is base64, without a data: prefix. */
export interface PersonaPicture {
  renderer: "image" | "sprite";
  mime: string;
  data: string;
  cols?: number;
  rows?: number;
  /** False when shared squash and stretch should stay off. */
  motion?: boolean;
  /** Sprite only. Cells per second. */
  fps?: number;
  /** Sprite only. How many cells to play on row 0 when a state has no track. */
  frames?: number;
  /** Sprite only. One row, frame count, and rate per state. */
  tracks?: Partial<Record<(typeof SPRITE_CUES)[number], SpriteTrack>>;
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

/** One face per persona inside one workspace on this instance. */
export function faceKey(workspace: string, personaId: string): string {
  return `${workspace || "default"}:${personaId}`;
}

/** Face-store key for a persona that has no id yet — the id-free create
 *  flow names it only at save. The slug alphabet (a-z0-9-) can never
 *  produce this value, so it collides with no real persona. Memory-map
 *  only: never persisted to the instance store. */
export const DRAFT_PERSONA_ID = "__draft__";

const PRESET_LIST = Object.values(BODY_PRESETS);

export function rollLook(rng: () => number = Math.random): BlockLook {
  const seed = Math.floor(rng() * 0x7fffffff) || 1;
  const roll = mulberry32(seed);
  const body = PRESET_LIST[Math.floor(roll() * PRESET_LIST.length)] ?? BODY_PRESETS.square;
  return {
    seed,
    hue: Math.floor(roll() * 360),
    eye: 0.9 + roll() * 0.35,
    body: { ...body },
  };
}

/** Two agents with the same shape still lean differently. */
function lean(hash: number, turn: number): number {
  return (turn + [248, 0, 8][hash % 3] + 256) % 256;
}

/** Look of an agent nobody has given one: its id always picks the same shape. */
export function lookOf(id: string): BlockLook {
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const body = id === "default" ? BODY_PRESETS.square : PRESET_LIST[hash % PRESET_LIST.length] ?? BODY_PRESETS.square;
  return { seed: hash % 997 || 1, hue: hash % 360, eye: 1, body: { ...body, turn: lean(id === "default" ? 1 : hash >>> 8, body.turn) } };
}

export function parseLook(value: unknown): BlockLook | null {
  if (!value || typeof value !== "object") return null;
  const row = value as { seed?: unknown; hue?: unknown; eye?: unknown; shape?: unknown; body?: unknown };
  const seed = typeof row.seed === "number" ? row.seed : Number(row.seed);
  const hue = typeof row.hue === "number" ? row.hue : Number(row.hue);
  const eye = typeof row.eye === "number" ? row.eye : Number(row.eye);
  if (!Number.isFinite(seed) || !Number.isFinite(hue) || !Number.isFinite(eye)) return null;
  const hueN = ((Math.floor(hue) % 360) + 360) % 360;
  const eyeN = Math.min(1.6, Math.max(0.7, eye));
  return { seed: Math.floor(seed) || 1, hue: hueN, eye: eyeN, body: bodyFromLook(row) };
}

export function parsePicture(value: unknown): PersonaPicture | null {
  if (!value || typeof value !== "object") return null;
  const row = value as {
    renderer?: unknown;
    mime?: unknown;
    data?: unknown;
    cols?: unknown;
    rows?: unknown;
    motion?: unknown;
    fps?: unknown;
    frames?: unknown;
    tracks?: unknown;
  };
  if (row.renderer !== "image" && row.renderer !== "sprite") return null;
  if (typeof row.mime !== "string" || !AVATAR_MIMES.includes(row.mime as (typeof AVATAR_MIMES)[number])) return null;
  if (typeof row.data !== "string" || !row.data) return null;
  const picture: PersonaPicture = { renderer: row.renderer, mime: row.mime, data: row.data };
  if (row.motion === false) picture.motion = false;
  if (row.renderer === "sprite") {
    const cols = Number(row.cols);
    const rows = Number(row.rows);
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || cols > 12 || rows < 1 || rows > 12) return null;
    picture.cols = cols;
    picture.rows = rows;
    const fps = Number(row.fps);
    if (Number.isInteger(fps) && fps >= 1 && fps <= 24) picture.fps = fps;
    const frames = Number(row.frames);
    if (Number.isInteger(frames) && frames >= 1 && frames <= cols * rows) picture.frames = frames;
    if (row.tracks && typeof row.tracks === "object") {
      const tracks: NonNullable<PersonaPicture["tracks"]> = {};
      for (const cue of SPRITE_CUES) {
        const item = (row.tracks as Record<string, unknown>)[cue];
        if (!item || typeof item !== "object") continue;
        const cell = item as { row?: unknown; frames?: unknown; fps?: unknown };
        const trackRow = Number(cell.row);
        const trackFrames = Number(cell.frames);
        const trackFps = Number(cell.fps);
        if (!Number.isInteger(trackRow) || trackRow < 0 || trackRow >= rows) continue;
        if (!Number.isInteger(trackFrames) || trackFrames < 1 || trackFrames > cols) continue;
        if (!Number.isInteger(trackFps) || trackFps < 1 || trackFps > 24) continue;
        tracks[cue] = { row: trackRow, frames: trackFrames, fps: trackFps };
      }
      if (Object.keys(tracks).length) picture.tracks = tracks;
    }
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

/** Take a server row. A missing look does not invent a stored one. An
 *  avatar-less observation merges — persisted sidebar rows strip picture
 *  bytes for localStorage quota, so absence here never clears a picture
 *  already seen live. */
export function noteServerFace(workspace: string, personaId: string, appearance: unknown, avatar: unknown): PersonaFace | null {
  const look = parseLook(appearance);
  if (!look) return null;
  const picture = parsePicture(avatar) ?? memory.get(faceKey(workspace, personaId))?.avatar ?? null;
  const face = { appearance: look, avatar: picture };
  rememberFace(workspace, personaId, face);
  return face;
}

export function blocksManifest(look?: BlockLook): AnimationManifest {
  const body = look?.body ?? bodyFromLook(null);
  const blocks = look
    ? { seed: look.seed, hue: look.hue, eye: look.eye, body }
    : { seed: 1, hue: 0, eye: 1, body };
  return {
    type: ANIMATION_MANIFEST_TYPE,
    renderer: "blocks",
    blocks,
    layers: { base: "polygon", eyes: true, marks: true, motion: true },
  };
}

export function manifestFor(face: PersonaFace | null, fallback?: BlockLook): AnimationManifest {
  const look = face?.appearance || fallback;
  if (face?.avatar?.renderer === "image") {
    const motion = face.avatar.motion !== false;
    return {
      type: ANIMATION_MANIFEST_TYPE,
      renderer: "image",
      image: { src: pictureSrc(face.avatar) },
      blocks: look,
      layers: { base: "image", eyes: false, marks: true, motion },
    };
  }
  if (face?.avatar?.renderer === "sprite" && face.avatar.cols && face.avatar.rows) {
    const motion = face.avatar.motion !== false;
    return {
      type: ANIMATION_MANIFEST_TYPE,
      renderer: "sprite",
      sprite: {
        src: pictureSrc(face.avatar),
        cols: face.avatar.cols,
        rows: face.avatar.rows,
        ...(motion ? {} : { motion: false }),
        ...(face.avatar.fps ? { fps: face.avatar.fps } : {}),
        ...(face.avatar.frames ? { frames: face.avatar.frames } : {}),
        ...(face.avatar.tracks ? { tracks: face.avatar.tracks } : {}),
      },
      blocks: look,
      layers: { base: "sprite", eyes: false, marks: true, motion },
    };
  }
  return blocksManifest(look);
}

/** This build draws a polygon unless the manifest names a sprite sheet or a still image. */
export function drawnRenderer(manifest: AnimationManifest | undefined): AnimationRenderer {
  if (manifest?.renderer === "sprite" || manifest?.renderer === "image") return manifest.renderer;
  return "blocks";
}

/** A sprite sheet can turn stack motion off. Every other base moves. */
export function stackMoves(manifest: AnimationManifest | undefined): boolean {
  if (manifest?.layers?.motion === false) return false;
  if (manifest?.sprite?.motion === false) return false;
  return true;
}

export function resolveBody(look: BlockLook | undefined, manifest?: AnimationManifest): BodyRecord {
  if (look?.body) return look.body;
  return bodyFromLook(manifest?.blocks ?? null);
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
