import { Bot, Brain, Cpu, Hexagon, Orbit, Sparkles, Star, Zap } from "lucide-react";
import { MAIN_CLIENT_ACCENTS, parseMainClientLook, type MainClientIcon } from "../mainClient";

const ICONS: Record<MainClientIcon, typeof Bot> = {
  bot: Bot,
  sparkles: Sparkles,
  brain: Brain,
  hexagon: Hexagon,
  cpu: Cpu,
  orbit: Orbit,
  zap: Zap,
  star: Star,
};

/** Compact identity mark for the singular user-plane Main-Klanker. */
export function MainClientAvatar({ avatar, size = 28, testId = "main-client-avatar" }: { avatar?: string; size?: number; testId?: string }) {
  const look = parseMainClientLook(avatar);
  const Icon = ICONS[look.icon];
  const accent = MAIN_CLIENT_ACCENTS[look.accent].hex;
  return (
    <span
      role="img"
      aria-label="Main Klanker avatar"
      data-testid={testId}
      data-main-icon={look.icon}
      data-main-accent={look.accent}
      className="inline-flex shrink-0 items-center justify-center rounded-lg border bg-surface"
      style={{ width: size, height: size, borderColor: accent, color: accent, boxShadow: `inset 0 0 0 1px ${accent}22` }}
    >
      <Icon style={{ width: Math.max(12, size * 0.58), height: Math.max(12, size * 0.58) }} />
    </span>
  );
}

export default MainClientAvatar;
