import { lazy, Suspense, type ComponentType } from "react";
import { registerNativeTab } from "../nativeMounts";
import type { NativePluginProps } from "./kit";

/** Our own plugins are a part of the app: same look, same keyboard, no window
 *  in a window. Each is loaded when it is opened. The ids are those of the
 *  plugins' manifests; a plugin somebody built themselves never lands here,
 *  whatever its id is (`PluginTabSurface`). */
function native(pluginId: string, tabId: string, load: () => Promise<{ default: ComponentType<NativePluginProps> }>): void {
  const Panel = lazy(load);
  registerNativeTab(pluginId, tabId, (props) => (
    <Suspense fallback={null}>
      <Panel {...(props as unknown as NativePluginProps)} />
    </Suspense>
  ));
}

native("notes", "notes", () => import("./NotesPanel"));
native("mail", "mail", () => import("./MailPanel"));
native("image", "image", () => import("./ImagesPanel"));
native("calendar", "calendar", () => import("./CalendarPanel"));
