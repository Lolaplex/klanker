import type { NavEntry } from "../plugins/host";
import { RibbonGlyph } from "../plugins/mounts";
import { MessageSquare, PanelLeft, Plus } from "lucide-react";
import { CORE_ENTRIES, PLUGIN_MANAGER_ENTRY, navEntryAssetBase, type PrimaryView } from "./PrimaryRail";
import { t as tr, useI18n } from "../i18n";
import type { ShellMode } from "../shellMode";

interface MobileTabBarProps {
  active: PrimaryView;
  onSelect: (view: PrimaryView) => void;
  shellMode?: ShellMode;
  onOpenChatsSheet?: () => void;
  onNewChat?: () => void;
  /** Live background work shown as the Chat status dot. */
  herderActive?: boolean;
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
  herderActive = false,
  activeMissionCount = 0,
  pluginEntries = [],
}: MobileTabBarProps) {
  const { t } = useI18n();
  const favorite = pluginEntries[0];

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

  const chatSlotClass = (isActive: boolean) =>
    `relative flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 min-h-[44px] transition-colors ${
      isActive ? "text-ink-primary" : "text-ink-dim hover:text-ink-secondary"
    }`;

  return (
    <nav
      aria-label="Primary"
      data-testid="mobile-tabbar"
      className="flex md:hidden shrink-0 overflow-hidden border-t border-subtle bg-main"
      style={{ paddingBottom: "var(--sab, env(safe-area-inset-bottom, 0px))" }}
    >
      <div className="flex h-14 w-full items-stretch">
        {shellMode === "chat" ? (
          <>
            <button
              type="button"
              data-testid="mobile-tab-chats"
              aria-label={tr("Chats")}
              onClick={() => onOpenChatsSheet?.()}
              className={chatSlotClass(false)}
            >
              <span className="relative inline-flex">
                <PanelLeft className="h-5 w-5" />
              </span>
              <span className="max-w-full truncate text-[9px] font-medium leading-none">{tr("Chats")}</span>
            </button>
            <button
              type="button"
              data-testid="mobile-tab-herder"
              aria-label={tr("Chat")}
              aria-current={active === "herder" ? "page" : undefined}
              onClick={() => onSelect("herder")}
              className={chatSlotClass(active === "herder")}
            >
              <span className="relative inline-flex">
                <MessageSquare className="h-5 w-5" />
                {active === "herder" && herderActive ? (
                  <span aria-label="background work active" data-testid="mobile-herder-active-dot" className="absolute -right-1 -top-0.5 h-1.5 w-1.5 rounded-full bg-accent" />
                ) : null}
              </span>
              <span className="max-w-full truncate text-[9px] font-medium leading-none">{tr("Chat")}</span>
            </button>
            <button
              type="button"
              data-testid="mobile-tab-new-chat"
              aria-label={tr("New chat")}
              onClick={() => { onNewChat?.(); onSelect("herder"); }}
              className={chatSlotClass(false)}
            >
              <span className="relative inline-flex">
                <Plus className="h-5 w-5" />
              </span>
              <span className="max-w-full truncate text-[9px] font-medium leading-none">{`+ ${tr("New")}`}</span>
            </button>
            {favorite ? renderTab({ id: favorite.viewId, label: favorite.label, navEntry: favorite }) : null}
            {renderTab({ id: PLUGIN_MANAGER_ENTRY.id, label: t("navMore"), icon: PLUGIN_MANAGER_ENTRY.icon })}
          </>
        ) : (
          <>
            {CORE_ENTRIES.map((tab) => renderTab({ id: tab.id, label: t(tab.key), icon: tab.icon }))}
            {favorite ? renderTab({ id: favorite.viewId, label: favorite.label, navEntry: favorite }) : null}
            {renderTab({ id: PLUGIN_MANAGER_ENTRY.id, label: t("navMore"), icon: PLUGIN_MANAGER_ENTRY.icon })}
          </>
        )}
      </div>
    </nav>
  );
}
