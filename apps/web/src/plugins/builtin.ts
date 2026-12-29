import type { LoadedPlugin } from "./types";
import "./builtinMissions";

/** First-party plugins bundled with the shell — same manifest + slot
 *  contract as workspace plugins (`origin: "first-party"`, assets under
 *  `public/builtin/<id>/`). `builtin.probe` is the host's own instrument:
 *  a shadow-wc tab exercising state.set/get, synced state, and
 *  stream.subscribe — the end-to-end proof the mount path works before
 *  real plugins land on it. */
/*  Shown names and ids differ on purpose: `builtin.workshop` is the Workbench
 *  (build plugins), `builtin.map` is the Workshop (all workspaces). The ids stay
 *  because pins, order and plate positions are saved under them. */
export const BUILTIN_PLUGINS: LoadedPlugin[] = [
  {
    origin: "first-party",
    row: { id: "builtin.workshop", version: "0.1.0", trust_tier: "L0", enabled: true, origin: "first-party" },
    manifest: {
      schema: "plugin/v1",
      id: "builtin.workshop",
      name: "Workbench",
      version: "0.1.0",
      trust_tier: "L0",
      icon: { kind: "symbol", value: "hammer" },
      contributions: { tabs: [{ id: "workshop", title: "Workbench" }] },
    },
  },
  {
    origin: "first-party",
    row: { id: "builtin.map", version: "0.1.0", trust_tier: "L0", enabled: true, origin: "first-party" },
    manifest: {
      schema: "plugin/v1",
      id: "builtin.map",
      name: "Workshop",
      version: "0.1.0",
      trust_tier: "L0",
      icon: { kind: "symbol", value: "map" },
      contributions: {
        tabs: [{ id: "map", title: "Workshop", retainWhenHidden: true }],
      },
      state: { persist: true, maxBytes: 65536, schemaVersion: 1 },
    },
  },
  {
    origin: "first-party",
    row: { id: "builtin.missions", version: "0.1.0", trust_tier: "L0", enabled: true, origin: "first-party" },
    manifest: {
      schema: "plugin/v1",
      id: "builtin.missions",
      name: "Missions",
      version: "0.1.0",
      trust_tier: "L0",
      icon: { kind: "symbol", value: "monitor" },
      contributions: {
        tabs: [{ id: "missions", title: "Missions", retainWhenHidden: true }],
        sidebarDefault: false,
      },
    },
  },
  {
    origin: "first-party",
    row: { id: "builtin.meet", version: "0.1.0", trust_tier: "L0", enabled: true, origin: "first-party" },
    manifest: {
      schema: "plugin/v1",
      id: "builtin.meet",
      name: "Meet",
      version: "0.1.0",
      trust_tier: "L0",
      icon: { kind: "symbol", value: "mic" },
      contributions: {
        tabs: [{ id: "meet", title: "Meet", retainWhenHidden: true }],
      },
      approved_capabilities: [
        "ears.status",
        "ears.capture",
        "meeting.status",
        "meeting.watch",
        "meeting.events",
        "stt.transcribe",
      ],
      state: { persist: true, maxBytes: 32768, schemaVersion: 1 },
    },
  },
  {
    origin: "first-party",
    row: { id: "builtin.probe", version: "0.1.0", trust_tier: "L0", enabled: true, origin: "first-party" },
    manifest: {
      schema: "plugin/v1",
      id: "builtin.probe",
      name: "Probe",
      version: "0.1.0",
      trust_tier: "L0",
      render: "shadow-wc",
      entry: "./index.js",
      element: "klanker-probe",
      icon: { kind: "symbol", value: "activity" },
      contributions: {
        tabs: [{ id: "probe", title: "Probe" }],
      },
      approved_capabilities: ["workspace.state.rw", "stream.subscribe:ui-state"],
      state: { persist: true, maxBytes: 32768, schemaVersion: 1 },
    },
  },
];

/** Builtin registry visible in normal user chrome. Probe is a developer
 *  instrument, not a user-facing app; callers pass debug mode explicitly so
 *  tests can enable it without weakening the default shell. */
export function builtinPluginsForMode(debugMode: boolean): LoadedPlugin[] {
  return BUILTIN_PLUGINS.filter((plugin) => debugMode || plugin.manifest.id !== "builtin.probe");
}
