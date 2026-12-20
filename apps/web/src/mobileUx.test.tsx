import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { Header } from "./components/Header.tsx";
import { shouldUseBottomSheet } from "./components/ui/AdaptivePopover.tsx";
import type { HostBinding, HostRow } from "./hostPicker.ts";
import type { KlankerInstance } from "./types/klanker.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

function src(path: string): string {
  return readFileSync(path, "utf-8");
}

async function renderInDom(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    html: () => host.innerHTML + document.body.innerHTML,
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

describe("mobile native shell regression", () => {
  it("renders the MAIN-3C mobile app bar with Klanker context, voice, notifications and overflow", async () => {
    const r = await renderInDom(
      React.createElement(Header, {
        activeInstance: inst,
        selWs: "alpha",
        workspaceLabel: "Alpha Workspace",
        selPersona: "default",
        personaLabel: "Nova Klanker",
        chatTitle: "a very long chat title that must not crowd the bar",
        onOpenSettings: () => {},
        onOpenWorkspace: () => {},
        onOpenNav: () => {},
        onOpenPalette: () => {},
        onToggleWorkbench: () => {},
        notificationCenter: React.createElement("button", { type: "button", "aria-label": "Notifications" }, "bell"),
      })
    );
    try {
      const html = r.html();
      assert.ok(html.includes("grid-cols-[minmax(0,1fr)_44px_44px_44px]"), "MAIN-3B mobile grid missing");
      assert.ok(html.includes('aria-label="Customize Klanker"'), "Klanker identity missing");
      assert.ok(html.includes('aria-label="Open live voice"'), "live-voice action missing");
      assert.equal(html.includes('aria-label="Open navigation"'), false, "legacy hamburger navigation resurrected");
      assert.ok(html.includes('aria-label="More actions"'), "overflow trigger missing");
      assert.ok(html.includes("Nova Klanker"), "Klanker title missing");
      assert.ok(html.includes('data-testid="main-client-topbar-identity"'), "topbar Klanker identity hook missing");
      assert.ok(html.includes("Alpha Workspace"), "workspace meta missing");
      assert.ok(html.includes("min-h-[44px]") && html.includes("min-w-[44px]"), "44px mobile target classes missing");
      assert.ok(html.includes("truncate"), "title/meta truncation missing");
    } finally {
      r.unmount();
    }
  });

  it("promotes host switching to a monitor button in the mobile app bar when a real choice exists", async () => {
    const switches: string[] = [];
    const rows: HostRow[] = [
      { deviceId: "dev-a", label: "laptop", online: true, self: true, role: "owner", leased: false },
      { deviceId: "dev-b", label: "vps", online: true, self: false, role: "member", leased: false },
    ];
    const binding: HostBinding = { kind: "bound", host: "dev-a", label: "laptop", online: true };
    const headerProps = {
      activeInstance: inst,
      selWs: "alpha",
      onOpenSettings: () => {},
      onOpenWorkspace: () => {},
      onOpenNav: () => {},
      onOpenPalette: () => {},
      onToggleWorkbench: () => {},
    };
    const r = await renderInDom(
      React.createElement(Header, {
        ...headerProps,
        mobileHost: { rows, binding, switching: false, onSwitch: (id: string) => switches.push(id) },
      })
    );
    try {
      const html = r.html();
      assert.ok(html.includes("grid-cols-[minmax(0,1fr)_44px_44px_44px_44px]"), "host-choice mobile grid missing");
      const trigger = document.querySelector('button[aria-label="Switch host"]') as HTMLButtonElement;
      assert.ok(trigger, "app-bar host switch trigger missing");
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        await new Promise((res) => setTimeout(res, 30));
      });
      const menu = document.querySelector('[data-testid="mobile-host-menu"]');
      assert.ok(menu, "host switch popover did not open");
      assert.ok(menu.textContent?.includes("laptop") && menu.textContent.includes("vps"), "host rows missing");
      const target = document.querySelector('button[aria-label="Switch host to vps"]') as HTMLButtonElement;
      assert.ok(target, "vps switch row missing");
      const selected = document.querySelector('button[aria-label="Switch host to laptop"]') as HTMLButtonElement;
      assert.ok(selected?.disabled, "current host row must stay disabled");
      await act(async () => {
        target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        await new Promise((res) => setTimeout(res, 30));
      });
      assert.deepEqual(switches, ["dev-b"], "row tap did not reach onSwitch");
    } finally {
      r.unmount();
    }

    const solo = await renderInDom(
      React.createElement(Header, {
        ...headerProps,
        mobileHost: { rows: rows.slice(0, 1), binding, switching: false, onSwitch: () => {} },
      })
    );
    try {
      assert.equal(solo.html().includes("grid-cols-[minmax(0,1fr)_44px_44px_44px_44px]"), false, "self-only host list must not grow the grid");
      assert.equal(document.querySelector('button[aria-label="Switch host"]'), null, "self-only host list must hide the switch button");
    } finally {
      solo.unmount();
    }
  });

  it("keeps the overflow sheet rows and actions in the native bottom-sheet contract", () => {
    const header = src("src/components/Header.tsx");
    for (const needle of [
      "BottomSheet open={mobileMenuOpen}",
      "Command palette / Search",
      "Export chat",
      "Workshop map",
      "Workbench",
      "Settings",
    ]) assert.ok(header.includes(needle), `mobile overflow missing ${needle}`);
    assert.equal(header.includes("mobile-action-host"), false, "host switching must live in the app-bar monitor button, not the overflow sheet");
    assert.ok((header.match(/min-h-\[44px\]/g) || []).length >= 4, "overflow rows are not consistently 44px");
  });

  it("uses bottom sheets on narrow viewports even for mouse/precise pointers", () => {
    const old = Object.getOwnPropertyDescriptor(window, "innerWidth");
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
    try {
      assert.equal(shouldUseBottomSheet("mouse"), true);
      assert.equal(shouldUseBottomSheet(""), true);
    } finally {
      if (old) Object.defineProperty(window, "innerWidth", old);
    }
    assert.equal(shouldUseBottomSheet("mouse"), false);
  });

  it("makes settings and workspace dialogs mobile-fullscreen with opaque solid chrome", () => {
    const dialog = src("src/components/ui/Dialog.tsx");
    assert.ok(dialog.includes("mobileFullScreen?: boolean"), "mobileFullScreen prop missing");
    assert.ok(dialog.includes("h-[100dvh]") && dialog.includes("rounded-none") && dialog.includes("bg-surface"), "full-screen opaque mobile geometry missing");
    assert.ok(dialog.includes("bg-black/75 backdrop-blur-[2px]"), "strong opaque scrim missing");
    assert.ok(src("src/components/SettingsPanel.tsx").includes("mobileFullScreen"), "SettingsPanel does not opt into mobile fullscreen");
    assert.ok(src("src/components/WorkspaceModal.tsx").includes("mobileFullScreen"), "WorkspaceModal does not opt into mobile fullscreen");
  });

  it("keeps primary navigation in the mobile bottom bar and settings in the overflow menu", () => {
    const app = src("src/App.tsx");
    assert.ok(app.includes("<MobileTabBar"), "mobile bottom bar missing");
    assert.equal(app.includes("<NavDrawer"), false, "legacy drawer resurrected");
    assert.equal(app.includes("navOpen"), false, "legacy drawer state still present");
    assert.equal(app.includes("<KlankerList"), false, "legacy sidebar tree resurrected");
    const tabs = src("src/components/MobileTabBar.tsx");
    for (const label of ["Chat", "Missions", "Specialists", "More"]) {
      assert.ok(tabs.includes(`label: "${label}"`), `mobile bottom-bar label ${label} missing`);
    }
    assert.equal(tabs.includes('id: "voice"'), false, "voice must stay an overlay, never a bottom-bar tab");
    assert.equal(tabs.includes("mobile-tab-voice"), false, "voice bottom-bar test hook resurrected");
    const header = src("src/components/Header.tsx");
    assert.ok(header.includes("Settings"), "settings missing from the overflow menu");
    assert.equal(header.includes('aria-label="Open navigation"'), false, "legacy hamburger trigger resurrected");
  });

  it("keeps settings cards, empty state, markdown, and composer mobile-safe", () => {
    const providers = src("src/components/ProvidersPanel.tsx");
    assert.ok(providers.includes("flex-col gap-3 sm:flex-row"), "provider cards do not stack on mobile");
    assert.ok(providers.includes("grid-cols-3 gap-2"), "provider actions lack mobile grid row");
    assert.ok(providers.includes("whitespace-nowrap shrink-0"), "provider status pills can wrap");
    const notifications = src("src/components/NotificationSettings.tsx");
    assert.ok(notifications.includes("min-[480px]:flex-row"), "messenger rows do not stack under 480px");
    assert.ok(notifications.includes("whitespace-nowrap"), "messenger status pills can wrap");
    const empty = src("src/components/OnboardingEmpty.tsx");
    assert.ok(empty.includes("grid-cols-1 gap-2.5 sm:grid-cols-2"), "empty-state starter chips must stack cleanly on mobile");
    assert.ok(empty.includes("KlankerMark"), "empty-state fallback mark missing");
    assert.equal(empty.toLowerCase().includes("local shell"), false, "redundant local shell badge must stay removed");
    const md = src("src/assistantMarkdownRuntime.ts");
    assert.ok(md.includes("max-w-full overflow-x-auto"), "markdown table scroll wrapper missing");
    const css = src("src/index.css");
    for (const needle of ["height: 100dvh", "touch-action: manipulation", "-webkit-tap-highlight-color: transparent", "overscroll-behavior: none"]) {
      assert.ok(css.includes(needle), `native CSS missing ${needle}`);
    }
    const composer = src("src/components/PowerComposer.tsx");
    assert.ok(composer.includes("h-10 w-10"), "composer mobile targets below 40px");
    assert.ok(css.includes("padding-bottom: max(0.75rem, var(--sab))"), "composer safe-area padding missing");
  });
});
