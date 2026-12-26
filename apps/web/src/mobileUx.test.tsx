import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { Header } from "./components/Header.tsx";
import { AttentionCenter } from "./components/AttentionCenter.tsx";
import { shouldUseBottomSheet } from "./components/ui/AdaptivePopover.tsx";
import type { HostBinding, HostRow } from "./hostPicker.ts";
import type { KlankerInstance, NotificationItem, WorkspaceRow } from "./types/klanker.ts";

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

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((res) => setTimeout(res, 30));
  });
}

async function settle(ms = 50) {
  await act(async () => {
    await new Promise((res) => setTimeout(res, ms));
  });
}

function workspaceRows(): WorkspaceRow[] {
  return [
    { id: "ws_0458a6092b45", label: "mainpc" } as WorkspaceRow,
    { id: "beta", label: "Beta" } as WorkspaceRow,
  ];
}

function workspaceMenuProps(rows: WorkspaceRow[], onSwitchWorkspace: (ws: string) => void = () => {}) {
  return {
    workspaces: rows,
    activeWs: rows[0] || null,
    badgeOf: () => ({ kind: "shared" as const, count: 2, tooltip: "Shared workspace" }),
    onSwitchWorkspace,
    onNewWorkspace: () => {},
    onJoinWorkspace: () => {},
    onWorkspaceSettings: () => {},
    onWorkspaceShare: () => {},
  };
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
  it("renders the mobile app bar with interactive workspace context, notifications and overflow", async () => {
    const rows = workspaceRows().slice(0, 1);
    const r = await renderInDom(
      React.createElement(Header, {
        activeInstance: inst,
        selWs: rows[0].id,
        workspaceLabel: "Alpha Workspace",
        selPersona: "default",
        personaLabel: "Nova Klanker",
        chatTitle: "a very long chat title that must not crowd the bar",
        onOpenSettings: () => {},
        onOpenWorkspace: () => {},
        onOpenNav: () => {},
        onOpenPalette: () => {},
        onToggleWorkbench: () => {},
        workspaceMenu: workspaceMenuProps(rows),
        notificationCenter: React.createElement("button", { type: "button", "aria-label": "Attention center" }, "attention"),
      })
    );
    try {
      const html = r.html();
      assert.ok(html.includes("grid-cols-[minmax(0,1fr)_auto_44px]"), "mobile grid must size the notification cluster to its content");
      assert.ok(html.includes('aria-label="Customize Klanker"'), "Klanker identity missing");
      assert.equal(document.querySelector('[data-testid="topbar-live-voice"]'), null, "pinned mobile live-voice button must stay removed");
      assert.equal(html.includes('aria-label="Open navigation"'), false, "legacy hamburger navigation resurrected");
      assert.ok(html.includes('aria-label="More actions"'), "overflow trigger missing");
      assert.ok(html.includes("Nova Klanker"), "Klanker title missing");
      assert.ok(html.includes('data-testid="main-client-topbar-identity"'), "topbar Klanker identity hook missing");
      const workspaceTrigger = document.querySelector('button[aria-label="Switch workspace"]') as HTMLButtonElement;
      assert.ok(workspaceTrigger, "interactive workspace trigger missing");
      assert.ok(workspaceTrigger.textContent?.includes("Alpha Workspace"), "workspace trigger does not show the active label");
      const cluster = document.querySelector('[data-testid="mobile-notification-cluster"]') as HTMLElement;
      assert.ok(cluster, "notification cluster missing");
      assert.equal(cluster.className.includes("w-11"), false, "notification cluster must not be boxed into one 44px column");
      assert.ok(html.includes("min-h-[44px]") && html.includes("min-w-[44px]"), "44px mobile target classes missing");
      assert.ok(html.includes("truncate"), "title/meta truncation missing");
    } finally {
      r.unmount();
    }
  });

  it("unifies action-required decisions and the activity feed behind one attention bell", async () => {
    const notification: NotificationItem = {
      id: "n1",
      ts: 1,
      created_at: new Date().toISOString(),
      type: "system",
      severity: "info",
      title: "Relay updated",
      body: "activity body",
      url: "",
      workspace: "alpha",
      read: false,
    };
    const origFetch = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown) => {
      const url = typeof input === "string" ? input : (input as { url: string }).url;
      if (url.includes("/v1/needs-you")) {
        return new Response(JSON.stringify({
          ok: true,
          items: [{
            id: "ny1",
            type: "approval",
            title: "Approve release migration",
            recommended_action: "inspect evidence, then approve",
            status: "open",
            workspace: "alpha",
            created_at: new Date().toISOString(),
          }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const r = await renderInDom(
      <AttentionCenter
        instance={inst}
        items={[notification]}
        unreadCount={1}
        onMarkRead={() => {}}
        onDismiss={() => {}}
        onMarkAllRead={() => {}}
        onOpenSettings={() => {}}
      />
    );
    try {
      await settle(80);
      const bell = document.querySelector('[data-testid="attention-bell"]') as HTMLButtonElement;
      assert.ok(bell, "unified attention bell missing");
      assert.equal((document.querySelector('[data-testid="attention-badge"]')?.textContent || "").trim(), "2", "combined urgent+unread badge count wrong");
      assert.equal((document.querySelector('[data-testid="attention-urgent-count"]')?.textContent || "").trim(), "1", "urgent NeedsYou count not highlighted");
      await click(bell);
      assert.ok(document.querySelector('[data-testid="attention-center"]'), "attention popover missing");
      assert.ok(document.querySelector('[data-testid="attention-action-panel"]'), "Action Required default tab missing");
      assert.ok(document.body.textContent?.includes("Approve release migration"), "NeedsYou item missing");
      for (const action of ["approve", "reject", "snooze", "reply"]) {
        assert.ok(document.querySelector(`[data-testid="needsyou-${action}-ny1"]`), `${action} action missing`);
      }
      await click(document.querySelector('[data-testid="attention-tab-activity"]') as Element);
      assert.ok(document.querySelector('[data-testid="attention-activity-panel"]'), "Activity tab missing");
      assert.ok(document.querySelector('[data-testid="notification-center"]'), "shared notification feed missing");
      assert.ok(document.body.textContent?.includes("Relay updated"), "activity item missing");
      assert.equal(document.querySelector('[data-testid="attention-action-panel"]'), null, "Action Required panel did not unmount");
    } finally {
      r.unmount();
      (globalThis as { fetch: unknown }).fetch = origFetch;
    }
  });

  it("promotes host switching to a compact shared picker without crowding notifications or overflow", async () => {
    const switches: string[] = [];
    const rows: HostRow[] = [
      { deviceId: "dev-a", label: "laptop", online: true, self: true, role: "owner", uid: "u-owner", leased: false },
      { deviceId: "dev-b", label: "vps", online: true, self: false, role: "member", uid: "u-owner", leased: false },
      { deviceId: "dev-c", label: "phone", online: false, self: false, role: "member", uid: "u-guest", leased: false },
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
    const notificationCenter = React.createElement("button", { type: "button", "aria-label": "Attention center", className: "h-11 w-11" }, "attention");
    const r = await renderInDom(
      React.createElement(Header, {
        ...headerProps,
        notificationCenter,
        mobileHost: {
          rows,
          binding,
          switching: false,
          note: "bound: laptop · klanker/s-ses_1",
          onSwitch: (id: string) => switches.push(id),
        },
      })
    );
    try {
      const html = r.html();
      assert.ok(html.includes("grid-cols-[minmax(0,1fr)_auto_44px_44px]"), "host-choice mobile grid missing");
      assert.equal(document.querySelector('[data-testid="topbar-live-voice"]'), null, "pinned mobile live-voice button must stay removed");
      for (const label of ["Attention center", "Switch host", "More actions"]) {
        const button = document.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement;
        assert.ok(button, `${label} button missing`);
        assert.equal(button.disabled, false, `${label} button is not clickable`);
      }
      const cluster = document.querySelector('[data-testid="mobile-notification-cluster"]') as HTMLElement;
      assert.ok(cluster, "notification cluster missing");
      assert.equal(cluster.className.includes("w-11"), false, "notification cluster boxed into 44px");
      assert.equal(cluster.querySelectorAll("button").length, 1, "unified one-button attention cluster missing");

      const trigger = document.querySelector('button[aria-label="Switch host"]') as HTMLButtonElement;
      await click(trigger);
      const menu = document.querySelector('[data-testid="mobile-host-menu"]');
      assert.ok(menu, "host switch popover did not open");
      assert.ok(menu.textContent?.includes("laptop") && menu.textContent.includes("vps"), "host rows missing");
      assert.ok(menu.textContent?.includes("offline"), "offline host state missing");
      assert.ok(menu.textContent?.includes("bound: laptop · klanker/s-ses_1"), "desktop switch note parity missing");
      assert.ok(document.querySelector('[data-testid="host-replica-group-u-owner"]'), "replica grouping missing");
      const target = document.querySelector('button[aria-label="Switch host to vps"]') as HTMLButtonElement;
      assert.ok(target, "vps switch row missing");
      const selected = document.querySelector('button[aria-label="Switch host to laptop"]') as HTMLButtonElement;
      assert.ok(selected?.disabled, "current host row must stay disabled");
      await click(target);
      assert.deepEqual(switches, ["dev-b"], "row tap did not reach onSwitch");

      const more = document.querySelector('button[aria-label="More actions"]') as HTMLButtonElement;
      await click(more);
      assert.equal(document.querySelector('[data-testid="mobile-action-live-voice"]'), null, "fake Live voice overflow row must stay removed");
      assert.equal(document.querySelector('[data-testid="mobile-plugin-section"]'), null, "plugin inventory must not render in the overflow sheet");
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
      assert.equal(solo.html().includes("grid-cols-[minmax(0,1fr)_auto_44px_44px]"), false, "self-only host list must not grow the grid");
      assert.equal(document.querySelector('button[aria-label="Switch host"]'), null, "self-only host list must hide the switch button");
    } finally {
      solo.unmount();
    }
  });

  it("opens the shared workspace switcher from the mobile label and reuses the desktop data path", async () => {
    const rows = workspaceRows();
    const switched: string[] = [];
    const r = await renderInDom(
      React.createElement(Header, {
        ...{
          activeInstance: inst,
          selWs: rows[0].id,
          workspaceLabel: "mainpc",
          onOpenSettings: () => {},
          onOpenPalette: () => {},
          onToggleWorkbench: () => {},
        },
        workspaceMenu: workspaceMenuProps(rows, (ws) => switched.push(ws)),
      })
    );
    try {
      const trigger = document.querySelector('button[aria-label="Switch workspace"]') as HTMLButtonElement;
      assert.ok(trigger, "mobile workspace switcher trigger missing");
      assert.ok(trigger.textContent?.includes("mainpc"), "trigger must render the workspace label");
      assert.equal(trigger.textContent?.includes(rows[0].id), false, "trigger leaked the raw workspace id");
      await click(trigger);
      const list = document.querySelector('[data-testid="workspace-switcher-list"]');
      assert.ok(list, "shared workspace switcher menu did not open");
      assert.ok(list.textContent?.includes("mainpc") && list.textContent.includes("Beta"), "workspace labels missing");
      assert.equal(list.textContent?.includes("ws_0458a6092b45"), false, "workspace row leaked the raw id when a label exists");
      const activeRow = document.querySelector(`[data-workspace-id="${rows[0].id}"]`) as HTMLElement;
      assert.equal(activeRow.getAttribute("data-active"), "true", "active workspace check state missing");
      assert.ok(document.querySelector('[aria-label="Shared workspace"]'), "workspace sync badge missing");
      for (const label of ["Workspace settings", "Share / Invite", "New workspace", "Join shared workspace"]) {
        assert.ok(document.body.textContent?.includes(label), `${label} action missing`);
      }
      const beta = document.querySelector('button[aria-label="Switch to workspace Beta"]') as HTMLButtonElement;
      assert.ok(beta, "Beta workspace row missing");
      await click(beta);
      assert.deepEqual(switched, ["beta"], "mobile row did not invoke the shared onSwitchWorkspace callback");
    } finally {
      r.unmount();
    }
  });

  it("uses a bottom sheet with 44px rows for the mobile workspace switcher", async () => {
    const rows = workspaceRows();
    const oldWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
    const r = await renderInDom(
      React.createElement(Header, {
        activeInstance: inst,
        selWs: rows[0].id,
        workspaceLabel: "mainpc",
        onOpenSettings: () => {},
        onOpenPalette: () => {},
        onToggleWorkbench: () => {},
        workspaceMenu: workspaceMenuProps(rows),
      })
    );
    try {
      await click(document.querySelector('button[aria-label="Switch workspace"]') as Element);
      const row = document.querySelector('[data-workspace-row="true"]') as HTMLElement;
      assert.ok(row, "mobile workspace row missing");
      assert.ok(row.className.includes("min-h-[44px]"), `sheet rows must use 44px targets: ${row.className}`);
    } finally {
      r.unmount();
      if (oldWidth) Object.defineProperty(window, "innerWidth", oldWidth);
    }
  });

  it("keeps the overflow sheet rows and actions in the native bottom-sheet contract", () => {
    const header = src("src/components/Header.tsx");
    for (const needle of [
      "BottomSheet open={mobileMenuOpen}",
      "Command palette / Search",
      "Export chat",
      "Workbench",
      "App settings",
    ]) assert.ok(header.includes(needle), `mobile overflow missing ${needle}`);
    assert.equal(header.includes("Workshop map"), false, "redundant workshop overflow row resurrected");
    assert.equal(header.includes("mobile-action-host"), false, "host switching must live in the app-bar monitor button, not the overflow sheet");
    assert.equal(header.includes("mobile-plugin-section"), false, "plugin inventory must stay out of the mobile overflow sheet");
    assert.equal(header.includes("pluginEntries"), false, "mobile pluginEntries pipeline still present in Header");
    assert.equal(header.includes("mobile-action-live-voice"), false, "fake Live voice overflow row still present");
    assert.equal(header.includes('data-testid="topbar-live-voice"'), false, "pinned mobile live-voice trigger still present");
    const app = src("src/App.tsx");
    assert.equal(app.includes("mobilePluginEntries"), false, "mobile pluginEntries pipeline still present in App");
    assert.equal(app.includes("pluginEntries={activeInstance ? mobilePluginEntries : []}"), false, "Header pluginEntries wiring still present");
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
    assert.ok(src("src/components/WorkspaceModal.tsx").includes("Activity / Agent Threads"), "operational inbox/A2A tab is not clearly separated from settings configuration");
  });

  it("keeps voice vocabulary honest: read-aloud speech controls, not a fake live-voice surface", () => {
    const voice = src("src/components/VoicePanel.tsx");
    assert.ok(voice.includes("Voice &amp; speech"), "VoicePanel is not labelled Voice & speech");
    assert.ok(voice.includes("Read replies aloud"), "read-aloud label missing");
    assert.equal(voice.includes("Live voice"), false, "Live voice vocabulary leaked into VoicePanel");
    const header = src("src/components/Header.tsx");
    assert.equal(header.includes("Live voice"), false, "Live voice chrome leaked into Header");
  });

  it("wires workspace labels into the native missions and specialists surfaces", () => {
    const app = src("src/App.tsx");
    assert.ok(app.includes("workspaceLabel: shownWorkspaceLabel"), "native missions workspaceLabel wiring missing");
    assert.ok(app.includes("workspaceLabelOf,"), "native missions workspaceLabelOf wiring missing");
    assert.ok(app.includes("workspaceLabel={shownWorkspaceLabel}"), "SpecialistsTab workspaceLabel wiring missing");
    assert.ok(app.includes("workspaceLabelOf={workspaceLabelOf}"), "SpecialistsTab workspaceLabelOf wiring missing");
  });

  it("keeps primary navigation in the mobile bottom bar and settings in the overflow menu", () => {
    const app = src("src/App.tsx");
    assert.ok(app.includes("<MobileTabBar"), "mobile bottom bar missing");
    assert.equal(app.includes("<NavDrawer"), false, "legacy drawer resurrected");
    assert.equal(app.includes("navOpen"), false, "legacy drawer state still present");
    assert.equal(app.includes("<KlankerList"), false, "legacy sidebar tree resurrected");
    const tabs = src("src/components/MobileTabBar.tsx");
    assert.ok(tabs.includes('CORE_ENTRIES') && tabs.includes('from "./PrimaryRail"'), "MobileTabBar must import CORE_ENTRIES from PrimaryRail");
    assert.ok(tabs.includes("PLUGIN_MANAGER_ENTRY"), "MobileTabBar must reuse PLUGIN_MANAGER_ENTRY from PrimaryRail");
    for (const key of ["navChat", "navMissions", "navSpecialists", "navMore"]) {
      assert.ok(src("src/components/PrimaryRail.tsx").includes(key) || key === "navMore", `core nav key ${key} missing from PrimaryRail`);
    }
    assert.equal(tabs.includes('label: "Chat"'), false, "duplicate local core tab definitions resurrected");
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
