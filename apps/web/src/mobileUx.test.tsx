import { until } from "./testing/until.ts";
import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Header } from "./components/Header.tsx";
import { AttentionCenter } from "./components/AttentionCenter.tsx";
import { ProviderModelPicker } from "./components/ProviderModelPicker.tsx";
import { shouldUseBottomSheet } from "./components/ui/AdaptivePopover.tsx";
import type { HostBinding, HostRow } from "./hostPicker.ts";
import type { KlankerInstance, NotificationItem } from "./types/klanker.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((res) => setTimeout(res, 30));
  });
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
  it("renders the mobile app bar with identity and one icon per action, without a second workspace picker", async () => {
    const r = await renderInDom(
      React.createElement(Header, {
        activeInstance: inst,
        selPersona: "default",
        personaLabel: "Nova Klanker",
        chatTitle: "a very long chat title that must not crowd the bar",
        onOpenSettings: () => {},
        onOpenWorkspace: () => {},
        onOpenNav: () => {},
        workspaceChip: () => React.createElement("button", { type: "button", "aria-label": "Workspace" }, "ws"),
        exportMenu: { onExport: () => {} },
        notificationCenter: React.createElement("button", { type: "button", "aria-label": "Attention center" }, "attention"),
      })
    );
    try {
      const html = r.html();
      assert.ok(html.includes('aria-label="Customize Klanker"'), "Klanker identity missing");
      assert.equal(document.querySelector('[data-testid="topbar-live-voice"]'), null, "pinned mobile live-voice button must stay removed");
      assert.equal(html.includes('aria-label="Open navigation"'), false, "legacy hamburger navigation resurrected");
      assert.equal(html.includes('aria-label="More actions"'), false, "every action has its own icon, no overflow menu");
      const bar = document.querySelector('[data-testid="main-client-topbar-identity"]')?.closest(".grid");
      const icons = Array.from(bar?.querySelectorAll("button") ?? []).slice(1).map((b) => b.getAttribute("aria-label"));
      assert.deepEqual(icons, ["Export chat", "Workspace", "Attention center", "App settings"]);
      assert.ok(html.includes("Nova Klanker"), "Klanker title missing");
      assert.ok(html.includes('data-testid="main-client-topbar-identity"'), "topbar Klanker identity hook missing");
      assert.equal(document.querySelector('[aria-label="Switch workspace"]'), null, "the workspaces are on the Chats page");
      const cluster = document.querySelector('[data-testid="mobile-notification-cluster"]') as HTMLElement;
      assert.ok(cluster, "notification cluster missing");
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
    const opened: unknown[][] = [];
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
            session: "ses_1",
            persona: "nora",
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
        onOpenChat={(...target) => opened.push(target)}
      />
    );
    try {
      const bell = await until(() => {
        const el = document.querySelector('[data-testid="attention-bell"]') as HTMLButtonElement;
        return el && (document.querySelector('[data-testid="attention-badge"]')?.textContent || "").trim() === "2" ? el : null;
      }, "unified attention bell with combined badge");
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
      await click(document.querySelector('[data-testid="attention-tab-action-required"]') as Element);
      await click(document.querySelector('[data-testid="needsyou-open-chat-ny1"]') as Element);
      assert.deepEqual(opened, [["alpha", "ses_1", "nora"]], "the chat opens with the agent it belongs to");
      assert.ok(!document.querySelector('[data-testid="attention-center"]'), "the sheet still covers the chat");
    } finally {
      r.unmount();
      (globalThis as { fetch: unknown }).fetch = origFetch;
    }
  });

  it("keeps host switching inside the shared model picker without crowding mobile chrome", async () => {
    const switches: string[] = [];
    const rows: HostRow[] = [
      { deviceId: "dev-a", label: "laptop", online: true, self: true, role: "owner", uid: "u-owner", leased: false },
      { deviceId: "dev-b", label: "vps", online: true, self: false, role: "member", uid: "u-owner", leased: false },
      { deviceId: "dev-c", label: "phone", online: false, self: false, role: "member", uid: "u-guest", leased: false },
    ];
    const binding: HostBinding = { kind: "bound", host: "dev-a", label: "laptop", online: true };
    const notificationCenter = React.createElement("button", { type: "button", "aria-label": "Attention center", className: "h-11 w-11" }, "attention");
    const header = await renderInDom(
      React.createElement(Header, {
        activeInstance: inst,
        onOpenSettings: () => {},
        onOpenWorkspace: () => {},
        onOpenNav: () => {},
        notificationCenter,
        mobileHost: null,
      })
    );
    try {
      assert.ok(document.querySelector('button[aria-label="Attention center"]'), "attention button missing");
      assert.ok(document.querySelector('[data-testid="mobile-settings"]'), "settings button missing");
      assert.equal(document.querySelector('button[aria-label="Switch host"]'), null, "host picker still occupies mobile topbar chrome");
    } finally {
      header.unmount();
    }

    const picker = await renderInDom(
      React.createElement(ProviderModelPicker, {
        providers: [],
        favorites: [],
        pick: { provider: "", model: "" },
        stale: false,
        disabled: false,
        onPick: () => {},
        onStar: () => {},
        hostSelector: {
          rows,
          binding,
          switching: false,
          note: "bound: laptop · klanker/s-ses_1",
          onSwitch: (id: string) => switches.push(id),
        },
      })
    );
    try {
      await click(document.querySelector('button[aria-label="Choose provider and model"]') as HTMLElement);
      const section = document.querySelector('[data-testid="model-picker-host-section"]') as HTMLElement;
      assert.ok(section, "model-picker host section missing");
      assert.ok(section.textContent?.includes("laptop") && section.textContent.includes("vps"), "host choices missing");
      assert.ok(section.textContent?.includes("bound: laptop · klanker/s-ses_1"), "switch note missing");
      const current = document.querySelector('[data-testid="model-picker-host-dev-a"]') as HTMLButtonElement;
      const target = document.querySelector('[data-testid="model-picker-host-dev-b"]') as HTMLButtonElement;
      assert.ok(current?.disabled, "current host row must stay disabled");
      assert.ok(target && !target.disabled, "online host row is not clickable");
      await click(target);
      assert.deepEqual(switches, ["dev-b"], "host row click did not reach onSwitch");
    } finally {
      picker.unmount();
    }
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

  it("routes mobile attention bell to a full-screen page while keeping chat export as a sheet", async () => {
    const old = Object.getOwnPropertyDescriptor(window, "innerWidth");
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
    let mobilePageOpened = 0;
    const origFetch = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async () =>
      new Response(JSON.stringify({ ok: true, items: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    const r = await renderInDom(
      <Header
        activeInstance={inst}
        onOpenSettings={() => {}}
        onOpenWorkspace={() => {}}
        onOpenNav={() => {}}
        exportMenu={{ disabled: false, chatEmpty: false, onExport: () => {} }}
        notificationCenter={
          <AttentionCenter
            instance={inst}
            items={[]}
            unreadCount={0}
            onMarkRead={() => {}}
            onDismiss={() => {}}
            onMarkAllRead={() => {}}
            onOpenSettings={() => {}}
            onOpenMobilePage={() => { mobilePageOpened += 1; }}
          />
        }
        mobileHost={null}
      />
    );
    try {
      await click(document.querySelector('[data-testid="attention-bell"]') as HTMLElement);
      assert.equal(mobilePageOpened, 1, "mobile bell should open dedicated full-screen page");
      assert.equal(document.querySelector('[data-testid="attention-center"]'), null, "mobile bell must not mount a bottom sheet");

      await click(document.querySelector('[data-testid="mobile-export"]') as HTMLElement);
      assert.ok(document.querySelector('[data-testid="mobile-export-menu"]'), "chat export must remain a sheet menu on mobile");
    } finally {
      r.unmount();
      (globalThis as { fetch: unknown }).fetch = origFetch;
      if (old) Object.defineProperty(window, "innerWidth", old);
    }
  });

});
