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
  [/bypass|unchecked|yolo/, ShieldOff],
  [/ask|question|confirm/, CircleHelp],
  [/accept|edit|write/, SquarePen],
  [/smart|brain|think|auto/, Brain],
  [/fast|quick|turbo/, Zap],
];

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
  [/bypass|unchecked|yolo|permission|danger/, "auto-approve all tool calls"],
  [/plan|architect|design/, "plan changes before implementing"],
  [/ask|question|confirm|chat|answer/, "answer questions without code changes"],
  [/code|build|develop/, "write and edit code"],
  [/accept|edit|write/, "auto-accept file edits"],
  [/smart|brain|think|auto/, "auto-approve actions the model judges safe"],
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
  if (!clean) return "";
  if (clean === "ultrafast") return "UF";
  const letters = clean.replace(/[^a-z0-9]/g, "").toUpperCase();
  return letters.slice(0, 4);
}
