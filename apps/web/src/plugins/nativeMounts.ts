import type { ReactNode } from "react";

/** Native tab mounts — first-party plugin surfaces that render as React
 *  components inside the plugin host rather than shadow-wc JS modules.
 *  Same contract as any tab contribution (manifest → ribbon → strip →
 *  scope lifetime); the renderer is just host-native, the way Obsidian's
 *  core plugins mount internal views. Keyed `pluginId:tabId`. */
export type NativeTabFactory = (props: Record<string, unknown>) => ReactNode;

const nativeTabs = new Map<string, NativeTabFactory>();

export function registerNativeTab(pluginId: string, tabId: string, factory: NativeTabFactory): void {
  nativeTabs.set(`${pluginId}:${tabId}`, factory);
}

export function nativeTabMount(key: string): NativeTabFactory | undefined {
  return nativeTabs.get(key);
}
