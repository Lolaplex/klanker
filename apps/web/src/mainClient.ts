/** User-plane Main-Klanker profile helpers. The relay stores `avatar` as a
 *  string; the UI uses a compact JSON string so icon and accent stay inside
 *  the peer-compatible wire shape. Legacy plain avatar strings still render. */
export interface MainClientProfile {
  id: string;
  name: string;
  avatar: string;
  default_model: string;
  system_prompt: string;
  voice_profile: Record<string, unknown>;
  created_at: string;
}

export type MainClientIcon = "bot" | "sparkles" | "brain" | "hexagon" | "cpu" | "orbit" | "zap" | "star";
export type MainClientAccent = "cyan" | "violet" | "amber" | "emerald" | "rose" | "blue";

export interface MainClientLook {
  icon: MainClientIcon;
  accent: MainClientAccent;
}

export const MAIN_CLIENT_ICONS: MainClientIcon[] = ["bot", "sparkles", "brain", "hexagon", "cpu", "orbit", "zap", "star"];
export const MAIN_CLIENT_ACCENTS: Record<MainClientAccent, { label: string; hex: string }> = {
  cyan: { label: "Cyan", hex: "#22d3ee" },
  violet: { label: "Violet", hex: "#a78bfa" },
  amber: { label: "Amber", hex: "#fbbf24" },
  emerald: { label: "Emerald", hex: "#34d399" },
  rose: { label: "Rose", hex: "#fb7185" },
  blue: { label: "Blue", hex: "#60a5fa" },
};

export const DEFAULT_MAIN_CLIENT: MainClientProfile = {
  id: "main_client",
  name: "Klanker",
  avatar: "",
  default_model: "",
  system_prompt: "",
  voice_profile: {},
  created_at: "",
};

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? value as T : fallback;
}

export function serializeMainClientLook(look: MainClientLook): string {
  return JSON.stringify({ icon: look.icon, accent: look.accent });
}

export function parseMainClientLook(avatar: string | undefined | null): MainClientLook {
  const raw = (avatar || "").trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { icon?: unknown; accent?: unknown };
      if (parsed && typeof parsed === "object") {
        return {
          icon: oneOf(parsed.icon, MAIN_CLIENT_ICONS, "bot"),
          accent: oneOf(parsed.accent, Object.keys(MAIN_CLIENT_ACCENTS) as MainClientAccent[], "cyan"),
        };
      }
    } catch {
      // Legacy/plain token path below.
    }
    if (MAIN_CLIENT_ICONS.includes(raw as MainClientIcon)) return { icon: raw as MainClientIcon, accent: "cyan" };
  }
  return { icon: "bot", accent: "cyan" };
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
