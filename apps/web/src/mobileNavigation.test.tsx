import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Header } from "./components/Header.tsx";
import { MobileTabBar } from "./components/MobileTabBar.tsx";
import type { ShellMode } from "./shellMode.ts";
import type { NavEntry } from "./plugins/host.ts";

async function render(el: React.ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(el));
  return { host, unmount: () => act(() => { root.unmount(); host.remove(); }) };
}

const pinned = { key: "x:board", viewId: "plugin:x:board", label: "Board", icon: "layout-grid", pluginId: "x" } as unknown as NavEntry;

async function tabs(shellMode: ShellMode) {
  const r = await render(
    <MobileTabBar active="herder" onSelect={() => {}} shellMode={shellMode} onNewChat={() => {}} pluginEntries={[pinned]} />,
  );
  const ids = [...r.host.querySelectorAll("button")].map((b) => b.dataset.testid);
  r.unmount();
  return ids;
}

describe("mobile navigation", () => {
  it("lists the chats only in chat mode, topics and specialists only for the orchestrator", async () => {
    assert.deepEqual(await tabs("chat"), [
      "mobile-tab-chats", "mobile-tab-herder", "mobile-tab-new-chat", "mobile-tab-plugin-x:board", "mobile-tab-plugins",
    ]);
    assert.deepEqual(await tabs("orchestrator"), [
      "mobile-tab-herder", "mobile-tab-missions", "mobile-tab-specialists", "mobile-tab-plugin-x:board", "mobile-tab-plugins",
    ]);
  });

  it("opens the chats as a page and marks its tab", async () => {
    const seen: string[] = [];
    const r = await render(<MobileTabBar active="chats" onSelect={(view) => seen.push(view)} shellMode="chat" onNewChat={() => {}} />);
    const tab = r.host.querySelector<HTMLButtonElement>('[data-testid="mobile-tab-chats"]')!;
    assert.equal(tab.getAttribute("aria-current"), "page");
    await act(async () => tab.click());
    r.unmount();
    assert.deepEqual(seen, ["chats"]);
  });

  it("switches the mode from the header with one tap, in both directions", async () => {
    const seen: ShellMode[] = [];
    for (const mode of ["chat", "orchestrator"] as const) {
      const r = await render(<Header {...({ shellMode: mode, onChangeShellMode: (m: ShellMode) => seen.push(m) } as unknown as React.ComponentProps<typeof Header>)} />);
      const button = (m: ShellMode) => r.host.querySelector<HTMLButtonElement>(`[data-testid="mobile-shell-mode-${m}"]`)!;
      assert.equal(button(mode).getAttribute("aria-selected"), "true");
      await act(async () => button(mode === "chat" ? "orchestrator" : "chat").click());
      r.unmount();
    }
    assert.deepEqual(seen, ["orchestrator", "chat"]);
  });
});
