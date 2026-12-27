import type { NavEntry } from "../plugins/host";
import { RibbonGlyph } from "../plugins/mounts";
import { PanelLeft, Plus } from "lucide-react";
import { CORE_ENTRIES, PLUGIN_MANAGER_ENTRY, navEntryAssetBase, type PrimaryView } from "./PrimaryRail";
import { t as tr, useI18n } from "../i18n";
import type { ShellMode } from "../shellMode";

interface MobileTabBarProps {
  active: PrimaryView;
  onSelect: (view: PrimaryView) => void;
  shellMode?: ShellMode;
  onOpenChatsSheet?: () => void;
  onNewChat?: () => void;
  /** Active/blocked mission count badge. */
  activeMissionCount?: number;
  /** Pinned plugin entries. Mobile intentionally uses at most one favorite so
   *  the bar stays within five thumb-stable slots. */
  pluginEntries?: NavEntry[];
}

/** Mobile bottom navigation — the only primary navigation on small screens.
 *  Voice is deliberately absent: live voice opens as an overlay from the
 *  composer/topbar, never as a tab. Five slots maximum, never scrolling. */
export function MobileTabBar({
  active,
  onSelect,
  shellMode,
  onOpenChatsSheet,
  onNewChat,
  activeMissionCount = 0,
  pluginEntries = [],
}: MobileTabBarProps) {
  const { t } = useI18n();
  // Chats, Chat and More keep their place in both modes; only what sits between
  // them changes. A pinned favorite gets the fifth slot when it is free.
  const core = shellMode === "chat" ? CORE_ENTRIES.filter((tab) => tab.id === "herder") : CORE_ENTRIES;
  const favorite = shellMode !== "chat" && onOpenChatsSheet ? undefined : pluginEntries[0];

  const renderTab = ({ id, label, icon, navEntry }: {
    id: PrimaryView;
    label: string;
    icon?: typeof CORE_ENTRIES[number]["icon"];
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
          {id === "missions" && activeMissionCount > 0 ? (
            <span aria-label={tr("{count} topics with news", { count: activeMissionCount })} data-testid="mobile-missions-active-count" className="absolute -right-2 -top-1 min-w-4 rounded-full bg-accent px-1 text-center text-[8px] font-semibold leading-3 text-accent-ink">
              {activeMissionCount}
            </span>
          ) : null}
        </span>
        <span className="max-w-full truncate text-[10px] font-medium leading-none">{label}</span>
      </button>
    );
  };

  const actionTab = (testid: string, label: string, Icon: typeof Plus, onClick: () => void, short = label) => (
    <button
      type="button"
      data-testid={testid}
      aria-label={label}
      onClick={onClick}
      className="relative flex min-h-[44px] min-w-0 flex-1 flex-col items-center justify-center gap-0.5 text-ink-dim transition-colors hover:text-ink-secondary"
    >
      <Icon className="h-5 w-5" />
      <span className="max-w-full truncate text-[10px] font-medium leading-none">{short}</span>
    </button>
  );

  return (
    <nav
      aria-label="Primary"
      data-testid="mobile-tabbar"
      className="flex md:hidden shrink-0 overflow-hidden border-t border-subtle bg-main"
      style={{ paddingBottom: "var(--sab, env(safe-area-inset-bottom, 0px))" }}
    >
      <div className="flex h-14 w-full items-stretch">
        {onOpenChatsSheet ? actionTab("mobile-tab-chats", tr("Chats"), PanelLeft, onOpenChatsSheet) : null}
        {core.map((tab) => renderTab({ id: tab.id, label: t(tab.key), icon: tab.icon }))}
        {shellMode === "chat"
          ? actionTab("mobile-tab-new-chat", tr("New chat"), Plus, () => { onNewChat?.(); onSelect("herder"); }, tr("New"))
          : null}
        {favorite ? renderTab({ id: favorite.viewId, label: favorite.label, navEntry: favorite }) : null}
        {renderTab({ id: PLUGIN_MANAGER_ENTRY.id, label: t("navMore"), icon: PLUGIN_MANAGER_ENTRY.icon })}
      </div>
    </nav>
  );
}
