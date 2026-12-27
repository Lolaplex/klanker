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
    <MobileTabBar active="herder" onSelect={() => {}} shellMode={shellMode} onOpenChatsSheet={() => {}} onNewChat={() => {}} pluginEntries={[pinned]} />,
  );
  const ids = [...r.host.querySelectorAll("button")].map((b) => b.dataset.testid);
  r.unmount();
  return ids;
}

describe("mobile navigation", () => {
  it("keeps Chats, Chat and More in the same place in both modes, five slots at most", async () => {
    const chat = await tabs("chat");
    const orchestrator = await tabs("orchestrator");
    for (const ids of [chat, orchestrator]) {
      assert.equal(ids.length, 5);
      assert.deepEqual([ids[0], ids[1], ids.at(-1)], ["mobile-tab-chats", "mobile-tab-herder", "mobile-tab-plugins"]);
    }
    assert.ok(chat.includes("mobile-tab-plugin-x:board"));
    assert.deepEqual(orchestrator.slice(2, 4), ["mobile-tab-missions", "mobile-tab-specialists"]);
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
