import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { canonicalWorkspaceHostRows, hostLabelFor, hostPickerRows, hostPickerVisible } from "./hostPicker.ts";
import type { WorkspaceHost, WorkspaceHosts } from "./types/klanker.ts";

const row = (over: Partial<WorkspaceHost>): WorkspaceHost => ({
  device_id: "dev-a", label: "Macbook", role: "host", self: false, online: false,
  via: "hub", last_seen: 0, status: "offline", leases: [], ...over,
});
const payload = (hosts: WorkspaceHost[]): WorkspaceHosts => ({
  workspace: "w1", sync_policy: "synced", owner: "dev-a", default_host: "dev-a", hub_offline: false, hosts,
});
const self = row({ self: true, online: true });
const src = (path: string) => readFileSync(new URL(path, import.meta.url), "utf-8");

test("ghost members never reach the execution-device strip", () => {
  const hosts = payload([
    self,
    row({ device_id: "dev-pc", label: "Office PC" }),
    row({ device_id: "5f4e3d2c1b0a", label: "5f4e3d2c1b0a", stale: "orphaned" }),
    row({ device_id: "0a1b2c3d4e5f", label: "Old PC", stale: "revoked" }),
  ]);
  assert.deepEqual(hostPickerRows(hosts).map((r) => r.label), ["Macbook", "Office PC"]);
  // Membership and labels stay intact for the share sheet and old bindings.
  assert.equal(canonicalWorkspaceHostRows(hosts).length, 4);
  assert.equal(hostLabelFor(hosts, "0a1b2c3d4e5f"), "Old PC");
});

test("ghosts alone do not make the host switcher visible, and self always stays", () => {
  assert.equal(hostPickerVisible(payload([self, row({ device_id: "x", stale: "revoked" })])), false);
  assert.equal(hostPickerRows(payload([{ ...self, stale: "revoked" }])).length, 1);
});

test("composer strip order: mode, model | attach, live voice, mic, send", () => {
  const all = src("./components/PowerComposer.tsx");
  const strip = all.slice(all.indexOf('<div className="composer-strip'));
  const order = ["<AgentModePicker", "<ProviderModelPicker", "ml-auto", "composerAttach", "composer-live-voice", "composerVoiceInput", "{sendButton}"]
    .map((needle) => strip.indexOf(needle));
  assert.ok(!all.includes("hostControl"), "workspace picker is back in the composer");
  assert.ok(order.every((at) => at >= 0), `missing control: ${order}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
});

test("model picker popover fits the window and keeps its alignment", () => {
  const picker = src("./components/ProviderModelPicker.tsx");
  // The exact width is a restyle detail; the user-facing contract is that the
  // popover never overflows the viewport (width is capped at 92vw) and stays
  // anchored to the picker instead of drifting when it flips sides.
  assert.match(picker, /widthClass="[^"]*max-w-\[92vw\]/);
  assert.match(picker, /align="start"\s+lockAlign/);
  assert.match(src("./components/ui/Popover.tsx"), /align: "shift", fallbackAxisSide: "none"/);
});
