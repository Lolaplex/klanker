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
import type { KlankerInstance, NotificationItem, WorkspaceRow } from "./types/klanker.ts";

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
        selWs: "alpha",
        onOpenSettings: () => {},
        onOpenWorkspace: () => {},
        onOpenNav: () => {},
        onOpenPalette: () => {},
        onToggleWorkbench: () => {},
        notificationCenter,
        mobileHost: null,
      })
    );
    try {
      assert.ok(document.querySelector('button[aria-label="Attention center"]'), "attention button missing");
      assert.ok(document.querySelector('button[aria-label="More actions"]'), "overflow button missing");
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
      const list = await until(() => document.querySelector('[data-testid="workspace-switcher-list"]'), "the workspace menu");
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





});
