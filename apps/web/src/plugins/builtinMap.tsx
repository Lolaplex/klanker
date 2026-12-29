import { lazy, Suspense } from "react";
import type { WorkshopMapProps } from "../components/workshop/WorkshopMap";
import { registerNativeTab } from "./nativeMounts";

const WorkshopMap = lazy(() =>
  import("../components/workshop/WorkshopMap").then((m) => ({ default: m.WorkshopMap }))
);

export const MAP_TAB_KEY = "builtin.map:map";

/** builtin.map's tab surface — the map of workspaces and computers as a host-native
 *  mount. The props bundle is the bridge surface (docs/plans/
 *  klanker-plugin-architecture.md host.* section for first-party
 *  plugins): the shell passes exactly the props the in-tree view got. */
registerNativeTab("builtin.map", "map", (props) => (
  <Suspense fallback={
    <div className="flex flex-1 items-center justify-center font-mono text-xs text-ink-dim">loading map…</div>
  }>
    <WorkshopMap {...(props as unknown as WorkshopMapProps)} />
  </Suspense>
));
