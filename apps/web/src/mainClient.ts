import { parseLook, parsePicture, type PersonaFace } from "./activity/appearance.ts";

/** User-plane Klanker profile helpers. The relay stores `avatar` as a
 *  string; the UI uses the same generated/uploaded Klanker face shape as
 *  workspace personas, serialized into that peer-compatible string. */
export interface MainClientProfile {
  id: string;
  name: string;
  avatar: string;
  default_model: string;
  system_prompt: string;
  voice_profile: Record<string, unknown>;
  created_at: string;
}

export const DEFAULT_MAIN_CLIENT: MainClientProfile = {
  id: "main_client",
  name: "Klanker",
  avatar: "",
  default_model: "",
  system_prompt: "",
  voice_profile: {},
  created_at: "",
};

const MAIN_CLIENT_FACE_TYPE = "klanker-face/v1";

export const DEFAULT_MAIN_CLIENT_FACE: PersonaFace = {
  appearance: { seed: 9931, hue: 205, eye: 1 },
  avatar: null,
};

function cloneDefaultFace(): PersonaFace {
  return {
    appearance: { ...DEFAULT_MAIN_CLIENT_FACE.appearance, ...(DEFAULT_MAIN_CLIENT_FACE.appearance.body ? { body: { ...DEFAULT_MAIN_CLIENT_FACE.appearance.body } } : {}) },
    avatar: null,
  };
}

export function serializeMainClientFace(face: PersonaFace): string {
  return JSON.stringify({
    type: MAIN_CLIENT_FACE_TYPE,
    appearance: face.appearance,
    avatar: face.avatar,
  });
}

/** Decode the user-plane face. Legacy values (including the short-lived
 *  icon/accent chrome) intentionally fall back to the generated Klanker
 *  face instead of preserving generic launcher-icon visuals. */
export function parseMainClientFace(rawValue: string | undefined | null): PersonaFace {
  const fallback = cloneDefaultFace();
  const raw = (rawValue || "").trim();
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as { type?: unknown; appearance?: unknown; avatar?: unknown; picture?: unknown };
    if (!parsed || typeof parsed !== "object") return fallback;
    if (parsed.type !== MAIN_CLIENT_FACE_TYPE && parsed.appearance === undefined) return fallback;
    const appearance = parseLook(parsed.appearance) ?? fallback.appearance;
    const avatar = parsePicture(parsed.avatar ?? parsed.picture) ?? null;
    return { appearance, avatar };
  } catch {
    return fallback;
  }
}

export function normalizeMainClientProfile(row: Partial<MainClientProfile> | null | undefined): MainClientProfile {
  return {
    ...DEFAULT_MAIN_CLIENT,
    ...(row || {}),
    id: "main_client",
    name: (row?.name || DEFAULT_MAIN_CLIENT.name).trim() || DEFAULT_MAIN_CLIENT.name,
    avatar: typeof row?.avatar === "string" ? row.avatar : "",
    default_model: typeof row?.default_model === "string" ? row.default_model : "",
    system_prompt: typeof row?.system_prompt === "string" ? row.system_prompt : "",
    voice_profile: row?.voice_profile && typeof row.voice_profile === "object" ? row.voice_profile : {},
    created_at: typeof row?.created_at === "string" ? row.created_at : "",
  };
}

export function mainClientVoiceName(profile: MainClientProfile): string {
  const voice = profile.voice_profile?.voice;
  return typeof voice === "string" ? voice : "default";
}
