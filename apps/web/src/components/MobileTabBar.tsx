import type { NavEntry } from "../plugins/host";
import { RibbonGlyph } from "../plugins/ribbonGlyph";
import { MessagesSquare } from "lucide-react";
import { CORE_ENTRIES, PLUGIN_MANAGER_ENTRY, navEntryAssetBase, type PrimaryView } from "./PrimaryRail";
import { t as tr, useI18n } from "../i18n";

interface MobileTabBarProps {
  active: PrimaryView;
  onSelect: (view: PrimaryView) => void;
  /** Pinned plugin entries. Mobile intentionally uses at most two favorites so
   *  the bar stays within five thumb-stable slots. */
  pluginEntries?: NavEntry[];
}

/** Maximum number of pinned plugin entries shown in the mobile bottom bar. */
export const MOBILE_BAR_PLUGINS = 2;

/** Mobile bottom navigation — Chats first, then Overview, up to two pinned
 *  plugins and the plugin manager last. Five slots maximum, never scrolling. */
export function MobileTabBar({
  active,
  onSelect,
  pluginEntries = [],
}: MobileTabBarProps) {
  const { t } = useI18n();
  const favorites = pluginEntries.slice(0, MOBILE_BAR_PLUGINS);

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
        </span>
        <span className="max-w-full truncate text-[10px] font-medium leading-tight">{label}</span>
      </button>
    );
  };

  return (
    <nav
      aria-label="Primary"
      data-testid="mobile-tabbar"
      className="mobile-tab-bar flex md:hidden shrink-0 overflow-hidden border-t border-subtle bg-main"
      style={{ paddingBottom: "var(--sab, env(safe-area-inset-bottom, 0px))" }}
    >
      <div className="mobile-tab-row flex h-14 w-full items-stretch">
        {renderTab({ id: "chats", label: tr("Chats"), icon: MessagesSquare })}
        {renderTab({ id: "overview", label: t("navOverview"), icon: CORE_ENTRIES[0].icon })}
        {favorites.map((fav) => renderTab({ id: fav.viewId, label: tr(fav.label), navEntry: fav }))}
        {renderTab({ id: PLUGIN_MANAGER_ENTRY.id, label: t("navPlugins"), icon: PLUGIN_MANAGER_ENTRY.icon })}
      </div>
    </nav>
  );
}
