import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Header } from "./components/Header.tsx";
import { MobileTabBar } from "./components/MobileTabBar.tsx";
import type { NavEntry } from "./plugins/host.ts";

async function render(el: React.ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(el));
  return { host, unmount: () => act(() => { root.unmount(); host.remove(); }) };
}

const pinned = { key: "x:board", viewId: "plugin:x:board", label: "Board", icon: "layout-grid", pluginId: "x" } as unknown as NavEntry;
const pinned2 = { key: "x:notes", viewId: "plugin:x:notes", label: "Notes", icon: "layout-grid", pluginId: "x" } as unknown as NavEntry;
const pinned3 = { key: "x:stats", viewId: "plugin:x:stats", label: "Stats", icon: "layout-grid", pluginId: "x" } as unknown as NavEntry;

describe("mobile navigation", () => {
  it("lists Chats first, then Overview and Plugins last without plugins", async () => {
    const r = await render(<MobileTabBar active="overview" onSelect={() => {}} />);
    const ids = [...r.host.querySelectorAll("button")].map((b) => b.dataset.testid);
    r.unmount();
    assert.deepEqual(ids, [
      "mobile-tab-chats",
      "mobile-tab-overview",
      "mobile-tab-plugins",
    ]);
  });

  it("places one pinned entry after Overview and before Plugins", async () => {
    const r = await render(<MobileTabBar active="overview" onSelect={() => {}} pluginEntries={[pinned]} />);
    const ids = [...r.host.querySelectorAll("button")].map((b) => b.dataset.testid);
    r.unmount();
    assert.deepEqual(ids, [
      "mobile-tab-chats",
      "mobile-tab-overview",
      "mobile-tab-plugin-x:board",
      "mobile-tab-plugins",
    ]);
  });

  it("shows at most two pinned entries with Plugins last", async () => {
    const r = await render(<MobileTabBar active="overview" onSelect={() => {}} pluginEntries={[pinned, pinned2, pinned3]} />);
    const ids = [...r.host.querySelectorAll("button")].map((b) => b.dataset.testid);
    r.unmount();
    assert.deepEqual(ids, [
      "mobile-tab-chats",
      "mobile-tab-overview",
      "mobile-tab-plugin-x:board",
      "mobile-tab-plugin-x:notes",
      "mobile-tab-plugins",
    ]);
  });

  it("opens the chats as a page and marks its tab", async () => {
    const seen: string[] = [];
    const r = await render(<MobileTabBar active="chats" onSelect={(view) => seen.push(view)} />);
    const tab = r.host.querySelector<HTMLButtonElement>('[data-testid="mobile-tab-chats"]')!;
    assert.equal(tab.getAttribute("aria-current"), "page");
    await act(async () => tab.click());
    r.unmount();
    assert.deepEqual(seen, ["chats"]);
  });

  it("marks Overview only while it is open and routes its tap", async () => {
    const seen: string[] = [];
    const r = await render(<MobileTabBar active="overview" onSelect={(view) => seen.push(view)} />);
    const tab = r.host.querySelector<HTMLButtonElement>('[data-testid="mobile-tab-overview"]')!;
    assert.equal(tab.getAttribute("aria-current"), "page");
    await act(async () => tab.click());
    r.unmount();
    assert.deepEqual(seen, ["overview"]);
  });

  it("keeps the Klanker identity in the header without a mode switch", async () => {
    const r = await render(<Header {...({ mainClientName: "Klanker" } as unknown as React.ComponentProps<typeof Header>)} />);
    assert.equal(r.host.querySelector('[data-testid="mobile-shell-mode-switch"]'), null);
    assert.equal(r.host.querySelector('[data-testid="mobile-shell-mode-chat"]'), null);
    assert.equal(r.host.querySelector('[data-testid="mobile-shell-mode-orchestrator"]'), null);
    assert.ok(r.host.querySelector('[data-testid="main-client-topbar-identity"]'));
    r.unmount();
  });
});
