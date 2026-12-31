/** plugin/v1 manifest + contribution types — TS mirror of
 *  docs/spec/schemas/abi-v1/plugin.schema.json (wire-authoritative) plus the
 *  render contract fields from docs/plans/klanker-plugin-architecture.md
 *  (contributions, entry, element, icon, state, csp). The kernel validates
 *  the required four; the shell consumes the rest. */

export type TrustTier = "L0" | "L1" | "L2";
export type RenderKind = "css-only" | "shadow-wc" | "iframe-mcp";

export interface PluginIcon {
  kind: "symbol" | "svg" | "image";
  value: string;
}

export interface TabContribution {
  id: string;
  title: string;
  /** Name of a symbol, for a plugin without an icon of its own. */
  icon?: string;
  retainWhenHidden?: boolean;
}

export interface SidebarItemContribution {
  id: string;
  tooltip?: string;
  action?: string;
  icon?: PluginIcon;
}

export interface OverlayContribution {
  id: string;
  title?: string;
  draggable?: boolean;
  resizable?: boolean;
  defaultAnchor?: string;
  shortcut?: string;
}

export interface NativeMountContribution {
  slot: string;
  id?: string;
  key?: string;
}

export interface CommandContribution {
  id: string;
  label: string;
  action?: string;
}

export interface PluginContributions {
  theme?: { stylesheet?: string; colorScheme?: string };
  background?: { stylesheet?: string; respectReducedMotion?: boolean };
  avatar?: { target?: string; image?: string };
  overlays?: OverlayContribution[];
  tabs?: TabContribution[];
  sidebarItems?: SidebarItemContribution[];
  nativeMounts?: NativeMountContribution[];
  commands?: CommandContribution[];
  hostTools?: Array<{ name: string; description?: string; readOnly?: boolean }>;
  /** Declared slots a tab/overlay plugin does NOT want an auto ribbon icon for. */
  sidebarDefault?: boolean;
}

export interface PluginManifest {
  schema: "plugin/v1";
  id: string;
  name?: string;
  version: string;
  trust_tier: TrustTier;
  render?: RenderKind;
  entry?: string;
  element?: string;
  icon?: PluginIcon;
  contributions?: PluginContributions;
  provides?: Array<Record<string, unknown>>;
  needs?: string[];
  approved_capabilities?: string[];
  state?: { persist?: boolean; maxBytes?: number; schemaVersion?: number };
  csp?: { connectSrc?: string[]; imgSrc?: string[] };
  ir_sha256?: string;
}

export interface PluginRow {
  id: string;
  version: string;
  trust_tier: string;
  enabled: boolean;
  origin?: string;
  name?: string;
  /** Name of its symbol. */
  icon?: string;
  /** It came with an installed package, not from this person. */
  packaged?: boolean;
  /** It runs something, and its files are no longer those agreed to. */
  changed?: boolean;
  /** Another version its package offers. */
  update?: string;
  /** A part of the app itself. It keeps nothing of its own. */
  builtIn?: boolean;
  /** Switched on, but its program still needs a yes on this computer. */
  waiting?: boolean;
}

export type PluginOrigin = "first-party" | "workspace";

export interface LoadedPlugin {
  row: PluginRow;
  manifest: PluginManifest;
  origin: PluginOrigin;
}

const PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const TRUST_TIERS: readonly string[] = ["L0", "L1", "L2"];
const RENDER_KINDS: readonly string[] = ["css-only", "shadow-wc", "iframe-mcp"];

/** Mirrors PluginManager.validate_manifest — same failures, same order. */
export function validateManifest(m: unknown): PluginManifest {
  if (typeof m !== "object" || m === null) throw new Error("plugin manifest must be an object");
  const manifest = m as PluginManifest;
  for (const key of ["schema", "id", "version", "trust_tier"] as const) {
    if (!(key in manifest)) throw new Error(`plugin manifest missing ${key}`);
  }
  if (manifest.schema !== "plugin/v1") throw new Error("plugin manifest schema must be plugin/v1");
  if (!TRUST_TIERS.includes(manifest.trust_tier)) {
    throw new Error("plugin manifest trust_tier must be L0, L1, or L2");
  }
  if (typeof manifest.id !== "string" || !PLUGIN_ID_RE.test(manifest.id)) {
    throw new Error("plugin manifest id contains unsafe characters");
  }
  if (manifest.render !== undefined && !RENDER_KINDS.includes(manifest.render)) {
    throw new Error("plugin manifest render must be css-only, shadow-wc, or iframe-mcp");
  }
  return manifest;
}

/** The render kind a mount uses: explicit `render`, else derived from the
 *  trust tier (L0/L1 → shadow-wc, L2 → iframe-mcp per abi/v1 §3.4). */
export function renderKind(manifest: PluginManifest): RenderKind {
  if (manifest.render) return manifest.render;
  if (manifest.trust_tier === "L2") return "iframe-mcp";
  if (manifest.trust_tier === "L0") return "css-only";
  return "shadow-wc";
}

/** Contribution kinds a render tier may mount (doc §3 allowed-tiers table). */
export function tierAllows(kind: RenderKind, contribution: "theme" | "background" | "avatar" | "overlay" | "tab" | "sidebarItem" | "nativeMount"): boolean {
  switch (contribution) {
    case "theme": return kind === "css-only";
    case "background": return true;
    case "avatar": return kind !== "iframe-mcp";
    case "overlay": return kind !== "css-only";
    case "tab": return kind !== "css-only";
    case "sidebarItem": return true;
    case "nativeMount": return kind !== "css-only";
  }
}
