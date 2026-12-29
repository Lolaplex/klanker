import { t as tr } from "./i18n";
import {
  Brain,
  CircleDot,
  CircleHelp,
  ClipboardList,
  ShieldOff,
  SquarePen,
  Zap,
  type LucideIcon,
} from "lucide-react";

/** ACP agent-mode icon mapping (klanker#258): every mode an agent exposes in
 *  its probed `modes` capability gets a stable, distinguishable icon. The
 *  trigger shows only the icon of the active mode; dropdown rows pair the
 *  same icon with the mode name. Unknown/custom modes fall back to a neutral
 *  dot so agents inventing their own mode ids never render iconless. */
const MODE_ICON_RULES: [test: RegExp, icon: LucideIcon][] = [
  [/plan/, ClipboardList],
  [/bypass|unchecked|yolo|fullaccess/, ShieldOff],
  [/ask|question|confirm|readonly/, CircleHelp],
  [/accept|edit|write/, SquarePen],
  [/smart|brain|think|auto|^agent$/, Brain],
  [/fast|quick|turbo/, Zap],
];

export type PermissionLevel = "strict" | "smart" | "all";

const plain = (mode: string) => mode.toLowerCase().replace(/[^a-z]/g, "");

/** What a mode of any agent means as a permission level. Working styles such
 *  as "plan" are no level: the agent decides itself when to plan. A foreign
 *  agent's "ask" only answers questions, so it is no level there either.
 *  Codex calls its middle level "agent", which elsewhere is a working style:
 *  only the full-access mode beside it tells them apart. */
export function permissionLevel(mode: string, modes: string[] = []): PermissionLevel | null {
  const id = plain(mode);
  if (/bypass|yolo|unchecked|fullaccess|danger/.test(id)) return "all";
  if (id === "smart" || id === "auto" || (id === "agent" && modes.includes("agent-full-access"))) return "smart";
  if ((id === "ask" && ownLevels(modes)) || id === "acceptedits" || id === "default" || id === "readonly") return "strict";
  return null;
}

/** Klanker's own three levels, as opposed to the modes of a foreign agent. */
const ownLevels = (modes: string[]) => modes.length > 0 && modes.every((mode) => ["ask", "auto", "bypass"].includes(mode));

/** Name and meaning of a row in the picker. */
export function modeText(mode: string, modes: string[]): { label: string; hint: string } {
  const always = ownLevels(modes) || plain(mode) === "readonly";
  switch (permissionLevel(mode, modes)) {
    case "strict":
      return { label: tr("Strict"), hint: always ? tr("Asks before every change") : acpModeHint(mode) };
    case "smart":
      return { label: tr("Smart"), hint: tr("Asks only when a step is risky or goes beyond your task") };
    case "all":
      return { label: tr("Allow all"), hint: tr("Never asks") };
    default:
      return { label: acpModeLabel(mode), hint: acpModeHint(mode) };
  }
}

/** One mode per level, strictest first. An agent whose modes say nothing
 *  about permissions keeps its own list. */
export function permissionModes(modes: string[]): string[] {
  const found = (["strict", "smart", "all"] as const)
    .map((level) => modes.find((mode) => permissionLevel(mode, modes) === level))
    .filter((mode): mode is string => !!mode);
  return found.length > 1 ? found : modes;
}

export const FALLBACK_MODE_ICON: LucideIcon = CircleDot;

/** Icon for one agent-exposed mode id. Matching is case/separator-insensitive
 *  (`accept-edits`, `accept_edits`, `AcceptEdits` all hit the same rule). */
export function acpModeIcon(mode: string): LucideIcon {
  const normalized = mode.toLowerCase().replace(/[^a-z]/g, "");
  for (const [test, icon] of MODE_ICON_RULES) {
    if (test.test(normalized)) return icon;
  }
  return FALLBACK_MODE_ICON;
}

/** One-line mode descriptions by keyword, provider-agnostic (dev-stream mode
 *  menu copy): dropdown rows pair the mode name with what it actually does.
 *  Unknown modes fall back to the neutral hint — the copy never claims
 *  behavior a custom mode may not have. */
const MODE_HINT_RULES: [test: RegExp, hint: string][] = [
  [/bypass|unchecked|yolo|permission|danger|fullaccess/, "Never asks"],
  [/plan|architect|design/, "plan changes before implementing"],
  [/ask|question|confirm|chat|answer/, "answer questions without code changes"],
  [/code|build|develop/, "write and edit code"],
  [/accept|edit|write/, "Edits files itself, asks before commands"],
  [/smart|brain|think|auto/, "Asks only when a step is risky or goes beyond your task"],
];

export function acpModeHint(mode: string): string {
  const normalized = mode.toLowerCase().replace(/[^a-z]/g, "");
  for (const [test, hint] of MODE_HINT_RULES) {
    if (test.test(normalized)) return tr(hint);
  }
  return tr("session mode");
}


/** Display label for one mode id: canonical mode names translate through the
 *  active locale; unknown custom modes render verbatim so agents inventing
 *  their own ids never lose the exact wire name. */
export function acpModeLabel(mode: string): string {
  const normalized = mode.toLowerCase().replace(/_/g, "-");
  switch (normalized) {
    case "ask":
      return tr("Ask");
    case "plan":
      return tr("Plan");
    case "auto":
      return tr("Auto");
    case "bypass":
      return tr("Bypass");
    case "code":
      return tr("Code");
    case "accept-edits":
      return tr("Accept edits");
    default:
      return mode;
  }
}

/** Compact badge label for a non-standard execution speed on the model pill
 *  (klanker#257): ultrafast reads `UF`; other speed ids uppercase into a
 *  short alphanumeric tag. Cost-relevant state must never hide in a menu. */
export function speedBadgeLabel(speed: string): string {
  const clean = speed.trim().toLowerCase();
  if (!clean || clean === "off") return "";
  if (clean === "ultrafast") return "UF";
  const letters = clean.replace(/[^a-z0-9]/g, "").toUpperCase();
  return letters.slice(0, 4);
}
