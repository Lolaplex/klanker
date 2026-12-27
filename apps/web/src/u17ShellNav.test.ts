import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { readFileSync } from "node:fs";
import { Header } from "./components/Header.tsx";
import { PrimaryRail, type PrimaryView } from "./components/PrimaryRail.tsx";
import { MobileTabBar } from "./components/MobileTabBar.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { ChatConsole } from "./components/ChatConsole.tsx";
import { clipTitle } from "./chatBuckets.ts";
import { forkSession } from "./services/workbenchApi.ts";
import type { KlankerInstance } from "./types/klanker.ts";

// U17 oracle (klanker#171): single 44px shell header, searchable/resizable/
// collapsible sidebar, Cmd/Ctrl+K palette, toast notifications, centered
// readable chat transcript and workspace-aware onboarding empty state.

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

async function renderInDom(el: React.ReactElement): Promise<{ html: () => string; unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    html: () => document.body.innerHTML,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function installTauriWindow(platform: string, initialFullscreen: boolean) {
  const platformDescriptor = Object.getOwnPropertyDescriptor(navigator, "platform");
  let fullscreen = initialFullscreen;
  const resizeCallbacks = new Set<() => void>();
  const currentWindow = {
    minimize: async () => {},
    toggleMaximize: async () => {},
    close: async () => {},
    isFullscreen: async () => fullscreen,
    onResized: async (cb: () => void) => {
      resizeCallbacks.add(cb);
      return () => resizeCallbacks.delete(cb);
    },
  };
  Object.defineProperty(navigator, "platform", { value: platform, configurable: true });
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  Object.defineProperty(window, "__TAURI__", {
    value: { window: { getCurrentWindow: () => currentWindow } },
    configurable: true,
  });
  return {
    setFullscreen(value: boolean) {
      fullscreen = value;
    },
    emitResize() {
      for (const cb of [...resizeCallbacks]) cb();
      window.dispatchEvent(new Event("resize"));
    },
    restore() {
      if (platformDescriptor) Object.defineProperty(navigator, "platform", platformDescriptor);
      else delete (navigator as unknown as { platform?: string }).platform;
      delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
      delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
    },
  };
}

const flushTauriState = async () => act(async () => new Promise((res) => setTimeout(res, 0)));

describe("unified 44px shell header", () => {
  it("renders exactly one h-11 header row with left Klanker identity, palette and workbench commands", async () => {
    const r = await renderInDom(
      React.createElement(Header, {
        activeInstance: inst,
        selWs: "alpha",
        workspaceLabel: "Alpha",
        selPersona: "default",
        personaLabel: "Nova",
        chatTitle: "fix the shell navigation",
        onOpenSettings: () => {},
        onOpenWorkspace: () => {},
        onOpenNav: () => {},
        onOpenPalette: () => {},
        onToggleWorkbench: () => {},
        controls: React.createElement("button", { type: "button" }, "provider"),
      })
    );
    try {
      const html = r.html();
      assert.ok(html.includes('md:hidden" data-tauri-drag-region'), "mobile app bar missing");
      assert.ok(html.includes('hidden h-11'), "desktop header must stay exactly 44px (h-11)");
      assert.ok(html.includes('data-testid="topbar-identity-slot"'), "desktop topbar identity slot missing");
      assert.ok(html.includes('data-testid="klanker-identity-name"'), "desktop Klanker identity name missing");
      assert.ok(html.includes('data-testid="main-client-topbar-identity"'), "mobile Klanker identity missing");
      assert.ok(html.includes('min-w-0 flex-1'), "desktop header context must stay the shrinking element so controls never collide with it");
      assert.ok(html.includes('flex shrink-0 items-center gap-1'), "desktop header controls must never shrink into the context row");
      assert.ok(html.includes("Alpha"), "workspace context missing");
      assert.ok(html.includes("Nova"), "Klanker identity missing");
      assert.ok(!html.includes("fix the shell navigation"), "legacy chat breadcrumb resurrected");
      assert.ok(html.includes("Open command palette"), "palette trigger missing");
      assert.ok(html.includes("Toggle workbench"), "workbench trigger missing");
      assert.ok(html.includes("provider"), "host/provider controls slot missing");
    } finally {
      r.unmount();
    }
  });

  it("ChatConsole no longer renders the duplicate top toolbar", () => {
    const src = readFileSync("src/components/ChatConsole.tsx", "utf-8");
    assert.ok(!src.includes("Console Top Toolbar"), "duplicate chat toolbar remains");
    assert.ok(!src.includes("HostPicker"), "HostPicker must live in the unified header");
    assert.ok(!src.includes("Console Top Toolbar"), "duplicate chat toolbar remains");
    assert.ok(readFileSync("src/components/PowerComposer.tsx", "utf-8").includes("ProviderModelPicker"), "ProviderModelPicker must live in the composer");
  });

  it("grows the opaque header shell by the iOS safe-area inset while the inner row stays 44px", () => {
    const src = readFileSync("src/components/Header.tsx", "utf-8");
    assert.ok(src.includes("bg-main"), "header must stay opaque — no transparent overlay over chat text");
    assert.ok(src.includes('grid-cols-[minmax(0,1fr)_auto_44px]'), "MAIN-3B mobile header grid missing");
    assert.ok(src.includes('aria-label={tr("Customize Klanker")}'), "mobile Klanker identity missing");
    assert.equal(src.includes('aria-label="Open navigation"'), false, "legacy mobile navigation trigger resurrected");
    assert.ok(src.includes('aria-label={tr("More actions")}'), "mobile overflow trigger missing");
    assert.ok(src.includes("min-h-[44px]"), "mobile tap targets must be 44px");
    const css = readFileSync("src/index.css", "utf-8");
    assert.ok(/header\s*\{[^}]*padding-top:\s*env\(safe-area-inset-top/.test(css), "header safe-area padding missing in index.css");
  });
});

describe("macOS traffic-light identity geometry", () => {
  const headerProps = (over: Record<string, unknown> = {}) => ({
    activeInstance: inst,
    selWs: "alpha",
    onOpenSettings: () => {},
    onOpenPalette: () => {},
    onToggleWorkbench: () => {},
    ...over,
  });

  const identitySlot = () => {
    const row = document.querySelector('[data-testid="desktop-command-row"]') as HTMLElement | null;
    const slot = document.querySelector('[data-testid="topbar-identity-slot"]') as HTMLElement | null;
    assert.ok(row, "desktop command row missing");
    assert.ok(slot, "topbar identity slot missing");
    return { row, slot };
  };

  it("keeps macOS windowed expanded geometry at 224px with the 76px inset inside the slot", async () => {
    const tauri = installTauriWindow("MacIntel", false);
    const r = await renderInDom(React.createElement(Header, headerProps() as never));
    try {
      await flushTauriState();
      const { row, slot } = identitySlot();
      assert.ok(row.classList.contains("pl-0"), "desktop row no longer starts flush with the rail");
      assert.ok(!row.classList.contains("pl-[76px]"), "traffic-light inset still pads the whole desktop row");
      assert.equal(slot.style.width, "224px", "expanded identity slot does not mirror the 224px rail");
      assert.equal(slot.style.minWidth, "224px", "expanded identity slot min-width drifted");
      assert.ok(slot.classList.contains("pl-[76px]"), "windowed macOS traffic-light inset missing inside the slot");
      assert.ok(slot.classList.contains("border-r"), "expanded identity divider missing at x=224");
      assert.ok(slot.hasAttribute("data-tauri-drag-region"), "traffic-light inset is not part of the drag region");
    } finally {
      r.unmount();
      tauri.restore();
    }
  });

  it("uses a 128px collapsed macOS windowed slot and omits the misaligned right divider", async () => {
    const tauri = installTauriWindow("MacIntel", false);
    const r = await renderInDom(React.createElement(Header, headerProps({ sidebarCollapsed: true, onToggleSidebar: () => {} }) as never));
    try {
      await flushTauriState();
      const { slot } = identitySlot();
      assert.equal(slot.style.width, "128px", "collapsed windowed macOS slot must reserve 76px plus the 52px button lane");
      assert.ok(slot.classList.contains("pl-[76px]"), "collapsed windowed macOS inset missing");
      assert.ok(!slot.classList.contains("border-r"), "misaligned collapsed macOS divider stub rendered");
    } finally {
      r.unmount();
      tauri.restore();
    }
  });

  it("removes the macOS inset in fullscreen and re-applies it after a resize back to windowed", async () => {
    const tauri = installTauriWindow("MacIntel", true);
    const r = await renderInDom(React.createElement(Header, headerProps() as never));
    try {
      await flushTauriState();
      const { slot } = identitySlot();
      assert.ok(!slot.classList.contains("pl-[76px]"), "fullscreen macOS still reserves traffic-light space");
      assert.equal(slot.style.width, "224px", "fullscreen expanded identity slot does not mirror the rail");
      assert.ok(slot.classList.contains("border-r"), "fullscreen expanded identity divider missing");

      tauri.setFullscreen(false);
      await act(async () => {
        tauri.emitResize();
        await Promise.resolve();
      });
      await flushTauriState();
      assert.ok(slot.classList.contains("pl-[76px]"), "resize back to windowed macOS did not re-apply the inset");
    } finally {
      r.unmount();
      tauri.restore();
    }
  });

  it("keeps Windows/Linux collapsed geometry unchanged at 52px with fallback controls", async () => {
    const tauri = installTauriWindow("Win32", false);
    const r = await renderInDom(React.createElement(Header, headerProps({ sidebarCollapsed: true, onToggleSidebar: () => {} }) as never));
    try {
      await flushTauriState();
      const { slot } = identitySlot();
      assert.equal(slot.style.width, "52px", "Windows/Linux collapsed identity slot changed away from the rail width");
      assert.ok(!slot.classList.contains("pl-[76px]"), "macOS inset leaked into Windows/Linux");
      assert.ok(slot.classList.contains("border-r"), "Windows/Linux collapsed divider missing at x=52");
      assert.ok(document.querySelector('button[aria-label="Minimize"]'), "fallback minimize control missing on Windows/Linux");
    } finally {
      r.unmount();
      tauri.restore();
    }
  });
});

describe("MAIN-3B primary navigation", () => {
  const workspaces = [{ id: "alpha", label: "Alpha" }] as never[];
  const railProps = {
    active: "herder" as PrimaryView,
    onSelect: () => {},
    mainClientName: "Nova",
    mainClientAvatar: "",
    onCustomizeMainClient: () => {},
    workspaces,
    activeWs: workspaces[0],
    badgeOf: () => ({ kind: "local" as const, count: 0, tooltip: "" }),
    onSwitchWorkspace: () => {},
    onNewWorkspace: () => {},
    onWorkspaceSettings: () => {},
  };

  it("renders the labeled primary rail with direct surfaces and no duplicate Klanker identity", async () => {
    const r = await renderInDom(React.createElement(PrimaryRail, { ...railProps, activeMissionCount: 2 } as never));
    try {
      const html = r.html();
      assert.ok(html.includes('data-testid="primary-rail"'), "primary rail missing");
      assert.ok(!html.includes('data-testid="main-client-rail-identity"'), "duplicate Klanker identity rendered in the rail");
      assert.ok(!html.includes("Nova"), "Klanker name must stay in the topbar, not duplicate in the rail");
      assert.ok(html.includes("Chat"), "Chat nav label missing");
      for (const id of ["herder", "missions", "specialists", "plugins"]) {
        assert.ok(html.includes(`data-testid="primary-rail-${id}"`), `primary surface ${id} missing`);
      }
      assert.ok(!html.includes('data-testid="primary-rail-computer-use"'), "Computer Use must not consume primary rail chrome");
      assert.ok(html.includes('data-testid="missions-active-count"'), "active mission count missing");
      const workspaces = document.querySelector('[data-testid="primary-rail-workspaces"]') as HTMLElement;
      assert.ok(workspaces, "workspace navigation missing");
      assert.equal(workspaces.getAttribute("role"), "listitem");
      assert.ok((workspaces.textContent || "").includes("Workspaces"), "workspace navigation label missing");
      assert.ok(!html.includes('data-testid="continuum-mode-toggle"'), "continuum toggle must never render");
      assert.ok(!html.includes("+ new chat"), "legacy new-chat affordance still rendered");
    } finally {
      r.unmount();
    }
  });

  it("renders the mobile bottom bar with thumb-height Chat/Missions/Specialists/More targets", async () => {
    const r = await renderInDom(React.createElement(MobileTabBar, { active: "herder" as PrimaryView, onSelect: () => {} }));
    try {
      const html = r.html();
      assert.ok(html.includes('data-testid="mobile-tabbar"'), "mobile bottom bar missing");
      for (const id of ["herder", "missions", "specialists", "plugins"]) {
        assert.ok(html.includes(`data-testid="mobile-tab-${id}"`), `mobile tab ${id} missing`);
      }
      for (const label of ["Chat", "Topics", "Specialists", "More"]) {
        assert.ok(html.includes(label), `mobile label ${label} missing`);
      }
      assert.ok(html.includes("min-h-[44px]"), "mobile bottom-bar targets below 44px");
      assert.ok(!html.includes('data-testid="mobile-tab-voice"'), "voice must stay outside primary navigation");
    } finally {
      r.unmount();
    }
  });

  it("keeps the legacy sidebar tree, drawer and equal-rank persona navigation out of the shell", () => {
    const app = readFileSync("src/App.tsx", "utf-8");
    assert.ok(!app.includes("<KlankerList"), "legacy sidebar tree rendered by the shell");
    assert.ok(!app.includes("<NavDrawer"), "legacy drawer rendered by the shell");
    assert.ok(!app.includes("onSelectPersona:"), "equal-rank persona navigation still wired");
    assert.ok(app.includes("sidebarCollapsed"), "approved collapsible sidebar state missing");
    assert.ok(app.includes("onToggleSidebar"), "topbar sidebar toggle is not wired");
    const rail = readFileSync("src/components/PrimaryRail.tsx", "utf-8");
    assert.ok(rail.includes("hidden") && rail.includes("md:flex"), "desktop rail must yield to mobile bottom navigation");
    assert.ok(rail.includes("collapsed ? 52 : 224"), "dynamic 52/224 rail width missing");
    assert.equal(rail.includes("openEntryMenu"), false, "one-action rail entry context menu resurrected");
    const header = readFileSync("src/components/Header.tsx", "utf-8");
    assert.ok(header.includes("sidebarCollapsed ? (macTrafficInset ? 128 : 52) : 224"), "topbar identity width does not mirror the rail width — divider offset regression");
    assert.ok(header.includes("useLongPress"), "topbar identity long-press menu missing");
    assert.ok(header.includes("onContextMenu"), "topbar identity right-click menu missing");
  });
});

describe("command palette and shortcuts", () => {
  it("filters commands and invokes the active item with Enter", async () => {
    let ran = "";
    const items = [
      { id: "new", label: "New chat", section: "chat", run: () => { ran = "new"; } },
      { id: "theme", label: "Toggle dark / white theme", section: "shell", run: () => { ran = "theme"; } },
    ];
    const r = await renderInDom(React.createElement(CommandPalette, { open: true, onClose: () => {}, items }));
    try {
      const input = document.querySelector('input[aria-label="Command search"]') as HTMLInputElement;
      assert.ok(input, "palette input missing");
      await act(async () => {
        setInputValue(input, "theme");
      });
      await new Promise((res) => setTimeout(res, 20));
      assert.ok(!r.html().includes("New chat"), "filter did not hide unrelated command");
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      assert.equal(ran, "theme");
    } finally {
      r.unmount();
    }
  });

  it("App binds the required global shortcut keys", () => {
    const src = readFileSync("src/App.tsx", "utf-8");
    for (const key of ['key === "k"', 'key === "j"', 'key === "n"', 'key === "."', 'key === "/"']) {
      assert.ok(src.includes(key), `missing shortcut ${key}`);
    }
    assert.ok(src.includes("CommandPalette"), "palette not mounted");
    assert.ok(src.includes("ToastStack"), "toast stack not mounted");
  });
});

describe("chat readability, onboarding and shell hygiene", () => {
  it("centers the transcript in a max-w-3xl container and accepts an emptyState node", async () => {
    const r = await renderInDom(
      React.createElement(ChatConsole, {
        instance: inst,
        speakerName: "Nova",
        messages: [],
        input: "",
        onInput: () => {},
        onSendMessage: () => {},
        onStop: () => {},
        sendHold: false,
        pending: null,
        deciding: false,
        decideError: null,
        onDecide: () => {},
        emptyState: React.createElement("div", null, "workspace onboarding"),
      } as never)
    );
    try {
      const html = r.html();
      assert.ok(html.includes("max-w-3xl"), "centered readable transcript container missing");
      assert.ok(html.includes("workspace onboarding"), "emptyState node not rendered");
      assert.ok(!html.includes("Klanker is standby"), "fallback empty state rendered over onboarding");
    } finally {
      r.unmount();
    }
  });

  it("uses plain monochrome follow-up buttons in onboarding", () => {
    const src = readFileSync("src/components/OnboardingEmpty.tsx", "utf-8");
    assert.ok(!/@openuidev\//.test(src), "@openuidev import remains in onboarding");
    assert.ok(!src.includes("FollowUpBlock") && !src.includes("FollowUpItem"), "OpenUI follow-up primitives remain");
    assert.ok(src.includes('type="button"'), "follow-up prompts must render as plain buttons");
    assert.ok(src.includes("border-subtle") && src.includes("bg-surface"), "monochrome button styling missing");
    assert.ok(!/bg-\[#[01][0-9a-fA-F]{5}\]/.test(src), "hardcoded surface hex in onboarding");
  });

  it("does not harshly clip sidebar titles at 22 chars", () => {
    const long = "x".repeat(30);
    assert.equal(clipTitle(long), long);
    assert.equal(clipTitle("x".repeat(81)).length, 81);
  });

  it("replaces the inline wsNote banner with the toast stack", () => {
    const src = readFileSync("src/App.tsx", "utf-8");
    assert.ok(!src.includes("{wsNote && ("), "inline wsNote banner remains");
    assert.ok(src.includes("pushToast(wsNote"), "ws errors are not routed into toasts");
    assert.ok(!readFileSync("src/components/ToastStack.tsx", "utf-8").match(/bg-\[#[01][0-9a-fA-F]{5}\]/), "toast hardcoded surface hex");
  });
});

describe("U14 fork wire", () => {
  it("posts the exact fork contract with workspace query and source_session body", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const orig = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ ok: true, session: "ses_fork_1", source_session: "ses_a", workspace: "alpha" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    try {
      const out = await forkSession(inst, "alpha", "ses_a");
      assert.equal(out.session, "ses_fork_1");
      assert.equal(calls.length, 1);
      assert.ok(calls[0].url.endsWith("/v1/klanker/sessions/fork?workspace=alpha"), calls[0].url);
      assert.equal(calls[0].init?.method, "POST");
      assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { workspace: "alpha", source_session: "ses_a" });
    } finally {
      (globalThis as { fetch: unknown }).fetch = orig;
    }
  });
});
