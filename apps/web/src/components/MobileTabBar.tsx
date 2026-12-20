import { Bot, Puzzle, Rocket, Users } from "lucide-react";
import type { PrimaryView } from "./PrimaryRail";

interface MobileTabBarProps {
  active: PrimaryView;
  onSelect: (view: PrimaryView) => void;
  /** Live background work shown as the Chat status dot. */
  herderActive?: boolean;
  /** Active/blocked mission count badge. */
  activeMissionCount?: number;
}

const TABS: { id: PrimaryView; label: string; icon: typeof Bot }[] = [
  { id: "herder", label: "Chat", icon: Bot },
  { id: "missions", label: "Missions", icon: Rocket },
  { id: "specialists", label: "Specialists", icon: Users },
  { id: "plugins", label: "More", icon: Puzzle },
];

/** Mobile bottom navigation — the only primary navigation on small screens.
 *  Voice is deliberately absent: live voice opens as an overlay from the
 *  composer/topbar, never as a tab. */
export function MobileTabBar({ active, onSelect, herderActive = false, activeMissionCount = 0 }: MobileTabBarProps) {
  return (
    <nav
      aria-label="Primary"
      data-testid="mobile-tabbar"
      className="flex md:hidden h-14 shrink-0 items-stretch border-t border-subtle bg-main"
      style={{ paddingBottom: "env(safe-area-inset-bottom, 0px)" }}
    >
      {TABS.map((tab) => {
        const Icon = tab.icon;
        const isActive = active === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            aria-label={tab.label}
            aria-current={isActive ? "page" : undefined}
            data-testid={`mobile-tab-${tab.id}`}
            onClick={() => onSelect(tab.id)}
            className={`relative flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 min-h-[44px] transition-colors ${
              isActive ? "text-ink-primary" : "text-ink-dim hover:text-ink-secondary"
            }`}
          >
            <span className="relative inline-flex">
              <Icon className="h-5 w-5" />
              {tab.id === "herder" && herderActive ? (
                <span aria-label="background work active" data-testid="mobile-herder-active-dot" className="absolute -right-1 -top-0.5 h-1.5 w-1.5 rounded-full bg-accent" />
              ) : null}
              {tab.id === "missions" && activeMissionCount > 0 ? (
                <span aria-label={`${activeMissionCount} active missions`} data-testid="mobile-missions-active-count" className="absolute -right-2 -top-1 min-w-4 rounded-full bg-accent px-1 text-center text-[8px] font-semibold leading-3 text-accent-ink">
                  {activeMissionCount}
                </span>
              ) : null}
            </span>
            <span className="text-[9px] font-medium leading-none">{tab.label}</span>
          </button>
        );
      })}
    </nav>
  );
}
