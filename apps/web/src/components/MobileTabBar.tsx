import { Bot, Puzzle, Rocket, Users } from "lucide-react";
import type { NavEntry } from "../plugins/host";
import { RibbonGlyph } from "../plugins/mounts";
import { navEntryAssetBase, type PrimaryView } from "./PrimaryRail";

interface MobileTabBarProps {
  active: PrimaryView;
  onSelect: (view: PrimaryView) => void;
  /** Live background work shown as the Chat status dot. */
  herderActive?: boolean;
  /** Active/blocked mission count badge. */
  activeMissionCount?: number;
  /** Pinned plugin entries. Mobile intentionally uses at most one favorite so
   *  the bar stays within five thumb-stable slots. */
  pluginEntries?: NavEntry[];
}

const CORE_TABS: { id: PrimaryView; label: string; icon: typeof Bot }[] = [
  { id: "herder", label: "Chat", icon: Bot },
  { id: "missions", label: "Missions", icon: Rocket },
  { id: "specialists", label: "Specialists", icon: Users },
];

const MORE_TAB: { id: PrimaryView; label: string; icon: typeof Bot } = {
  id: "plugins",
  label: "More",
  icon: Puzzle,
};

/** Mobile bottom navigation — the only primary navigation on small screens.
 *  Voice is deliberately absent: live voice opens as an overlay from the
 *  composer/topbar, never as a tab. Five slots maximum, never scrolling. */
export function MobileTabBar({
  active,
  onSelect,
  herderActive = false,
  activeMissionCount = 0,
  pluginEntries = [],
}: MobileTabBarProps) {
  const favorite = pluginEntries[0];

  const renderTab = ({ id, label, icon, navEntry }: {
    id: PrimaryView;
    label: string;
    icon?: typeof Bot;
    navEntry?: NavEntry;
  }) => {
    const Icon = icon;
    const isActive = active === id;
    const view = navEntry?.viewId ?? id;
    return (
      <button
        key={navEntry?.key ?? id}
        type="button"
        aria-label={label}
        aria-current={isActive ? "page" : undefined}
        data-testid={navEntry ? `mobile-tab-plugin-${navEntry.key}` : `mobile-tab-${id}`}
        data-nav-key={navEntry?.key}
        onClick={() => onSelect(view)}
        className={`relative flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 min-h-[44px] transition-colors ${
          isActive ? "text-ink-primary" : "text-ink-dim hover:text-ink-secondary"
        }`}
      >
        <span className="relative inline-flex">
          {navEntry ? (
            <RibbonGlyph icon={navEntry.icon} className="h-5 w-5" assetBase={navEntryAssetBase(navEntry)} />
          ) : Icon ? (
            <Icon className="h-5 w-5" />
          ) : null}
          {id === "herder" && herderActive ? (
            <span aria-label="background work active" data-testid="mobile-herder-active-dot" className="absolute -right-1 -top-0.5 h-1.5 w-1.5 rounded-full bg-accent" />
          ) : null}
          {id === "missions" && activeMissionCount > 0 ? (
            <span aria-label={`${activeMissionCount} active missions`} data-testid="mobile-missions-active-count" className="absolute -right-2 -top-1 min-w-4 rounded-full bg-accent px-1 text-center text-[8px] font-semibold leading-3 text-accent-ink">
              {activeMissionCount}
            </span>
          ) : null}
        </span>
        <span className="max-w-full truncate text-[9px] font-medium leading-none">{label}</span>
      </button>
    );
  };

  return (
    <nav
      aria-label="Primary"
      data-testid="mobile-tabbar"
      className="flex md:hidden h-14 shrink-0 items-stretch overflow-hidden border-t border-subtle bg-main"
      style={{ paddingBottom: "env(safe-area-inset-bottom, 0px)" }}
    >
      {CORE_TABS.map((tab) => renderTab({ ...tab }))}
      {favorite ? renderTab({ id: favorite.viewId, label: favorite.label, navEntry: favorite }) : null}
      {renderTab({ ...MORE_TAB })}
    </nav>
  );
}
