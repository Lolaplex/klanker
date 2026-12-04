import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectDeviceModal } from "./components/ConnectDeviceModal.tsx";
import { DevicesPanel } from "./components/DevicesPanel.tsx";
import { FirstPersonaCard } from "./components/FirstPersonaCard.tsx";
import { KlankerList, type SessionRow } from "./components/KlankerList.tsx";
import { PersonaEditorModal } from "./components/PersonaEditorModal.tsx";
import { WsInboxTab } from "./components/WsInboxTab.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { activityLabel } from "./activity/copy.ts";
import { ACTIVITY_STATES } from "./activity/types.ts";
import { clearSWRCache } from "./services/swrCache.ts";
import type { KlankerInstance } from "./types/klanker.ts";

const localInst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const publicInst = {
  ...localInst,
  id: "public",
  endpoint: { base_url: "https://klanker.example.com" },
} as unknown as KlankerInstance;

async function renderInDom(el: React.ReactElement): Promise<{ html: () => string; unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(el);
  });
  return {
    html: () => document.body.innerHTML,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const flush = async (ms = 40) => act(async () => new Promise((res) => setTimeout(res, ms)));

function stubFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    const out = handler(url, init);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out ?? { ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

function genericPayload(url: string): unknown {
  if (url.includes("/v1/hub/links")) {
    return {
      links: [{ hub_id: "relay-1", hub_url: "https://klanker.example.com", device_id: "dev-local", label: "Relay", connected_at: 1, connected: true }],
    };
  }
  if (url.includes("/v1/hub/devices")) {
    return {
      devices: [{ id: "dev-a", label: "Device A", host_id: "host-a", role: "device", created_at: 1, last_seen: 2, has_token: true, connected: true, workspaces: ["alpha"] }],
    };
  }
  if (url.includes("/v1/hub/leases")) return { leases: [] };
  if (url.includes("/v1/host")) return { ok: true, host_id: "host-local", host_label: "This Device" };
  if (url.includes("/v1/discover")) return { peers: [] };
  if (url.includes("/v1/pair/create")) {
    return { code: "ABCD-1234", token: "tok", pair_url: "https://klanker.example.com/#kind=remote&pair=tok", expires_in: 60 };
  }
  if (url.includes("/v1/personas")) {
    return { personas: [{ id: "nova", name: "Nova", role: "coder", system_append: "", notes: "", accepts_messages: true, allow_peers: true }] };
  }
  if (url.includes("/inbox")) return { personas: {}, recent: [] };
  return { ok: true };
}

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

function clickButton(text: string) {
  const button = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === text) as HTMLButtonElement | undefined;
  assert.ok(button, `${text} button missing`);
  button.click();
}

describe("W19 unified devices surface", () => {
  it("renders one connect action and one merged devices list", async () => {
    const fx = stubFetch(genericPayload);
    const r = await renderInDom(
      React.createElement(DevicesPanel, {
        instance: localInst,
        status: { is_running: true, port: 8787, state: "running" },
        instances: [localInst],
        onEditInstance: () => {},
        onConnect: () => {},
      } as never)
    );
    try {
      await flush(80);
      const html = r.html();
      assert.equal((html.match(/\+ Connect device/g) || []).length, 1, "exactly one unified connect action expected");
      assert.ok(html.includes('aria-label="Refresh devices"'), "refresh action missing");
      assert.ok(html.includes(">devices</div>"), "single devices heading missing");
      assert.ok(html.includes("This Device"), "this-device row missing");
      assert.ok(html.includes("this device"), "this-device badge missing");
      assert.ok(html.includes("Relay"), "outbound relay link missing");
      assert.ok(html.includes("Device A"), "inbound paired device missing");
      assert.ok(html.includes("relay"), "relay badge missing");
      assert.ok(html.includes("Disconnect"), "relay disconnect missing");
      assert.ok(html.includes("Revoke"), "device revoke missing");
      assert.ok(!html.includes("paired hub links"), "split hub-link heading remains");
      assert.ok(!html.includes("connected &amp; paired devices"), "split paired-device heading remains");
      assert.ok(!html.includes("Link a device") && !html.includes("Join a hub"), "split connect actions remain");
      for (const path of ["/v1/hub/links", "/v1/hub/devices", "/v1/hub/leases", "/v1/host"]) {
        assert.ok(fx.calls.some((c) => c.url.includes(path)), `${path} never fetched`);
      }
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("defaults to connect on loopback and switches cleanly to add", async () => {
    const fx = stubFetch(genericPayload);
    const r = await renderInDom(React.createElement(ConnectDeviceModal, { instance: localInst, onClose: () => {} }));
    try {
      await flush();
      assert.ok(r.html().includes('aria-label="Device address"'), "loopback default did not open the connect form");
      assert.ok(!r.html().includes("Desktop / Host"), "add form visible before tab switch");
      await act(async () => clickButton("Add another device"));
      await flush();
      assert.ok(r.html().includes("Phone / Browser"), "phone/browser mode missing after switching to add");
      assert.ok(r.html().includes("Desktop / Host"), "desktop/host mode missing after switching to add");
      assert.ok(fx.calls.some((c) => c.url.includes("/v1/pair/create")), "add tab never minted a pair code");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("defaults to add on a public origin and switches cleanly to connect", async () => {
    const fx = stubFetch(genericPayload);
    const r = await renderInDom(React.createElement(ConnectDeviceModal, { instance: publicInst, onClose: () => {} }));
    try {
      await flush();
      assert.ok(r.html().includes("Phone / Browser"), "public default did not open the add form");
      assert.ok(!r.html().includes('aria-label="Device address"'), "connect form visible before tab switch");
      await act(async () => clickButton("Connect to a device"));
      await flush();
      assert.ok(r.html().includes('aria-label="Device address"'), "connect form missing after tab switch");
      assert.ok(r.html().includes("Nearby Tailscale devices"), "tailscale discovery missing after tab switch");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});

describe("W19 Klanker terminology", () => {
  it("FirstPersonaCard uses Klanker copy without persona leakage", () => {
    const html = renderToStaticMarkup(
      React.createElement(FirstPersonaCard, {
        instance: localInst,
        workspaceId: "alpha",
        personaId: "scout",
        mode: "create",
        onNamed: () => {},
        onSkip: () => {},
      })
    );
    assert.ok(html.includes("Name this Klanker"), "create heading missing");
    assert.ok(html.includes("This Klanker helps you with your work."), "description missing");
    assert.ok(html.includes("Skip does not save this Klanker."), "skip helper missing");
    const visibleText = html.replace(/<[^>]+>/g, " ");
    assert.ok(!visibleText.includes("persona"), "lowercase persona copy leaked");
    assert.ok(!visibleText.includes("Persona"), "uppercase persona copy leaked");
    assert.ok(!visibleText.includes("The persona is"), "old activity-style persona copy leaked");
  });

  it("KlankerList renders Klanker empty/add/menu terminology", async () => {
    const baseProps = {
      workspaces: [{ id: "alpha", label: "Alpha", kind: "local" }],
      wsHostsOf: () => undefined,
      personasOf: () => [] as { id: string; name?: string; role?: string }[],
      sessionRowsOf: (): SessionRow[] => [],
      selWs: "alpha",
      selPersona: "default",
      openChatId: null,
      width: 260,
      collapsed: false,
      onResize: () => {},
      onToggleCollapse: () => {},
      onExpandWs: () => {},
      onExpandPersona: () => {},
      onSelectChat: () => {},
      onNewChat: () => {},
      onDeleteChat: () => {},
      onNewWorkspace: () => {},
      onDeleteWorkspace: () => {},
      onWorkspaceSettings: () => {},
      onNewPersona: () => {},
      onDeletePersona: () => {},
    };
    const empty = await renderInDom(
      React.createElement(ContextMenuProvider, null, React.createElement(KlankerList, { ...baseProps } as never))
    );
    try {
      assert.ok(empty.html().includes("no Klankers yet"), "empty state missing");
      assert.ok(empty.html().includes("new Klanker"), "add row missing");
      assert.ok(!empty.html().includes("persona"), "persona copy leaked in empty sidebar");
    } finally {
      empty.unmount();
    }

    document.body.innerHTML = "";
    const withPersona = await renderInDom(
      React.createElement(
        ContextMenuProvider,
        null,
        React.createElement(KlankerList, {
          ...baseProps,
          personasOf: () => [{ id: "nova", name: "Nova", role: "coder" }],
        } as never)
      )
    );
    try {
      const row = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").includes("Nova")) as HTMLButtonElement;
      assert.ok(row, "Klanker row missing");
      await act(async () => {
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
      });
      const menu = document.querySelector('[data-testid="context-menu"]') as HTMLElement;
      assert.ok(menu, "context menu missing");
      for (const label of ["New chat", "Edit Klanker", "Archive Klanker"]) {
        assert.ok((menu.textContent || "").includes(label), `menu missing ${label}`);
      }
      assert.ok(!(menu.textContent || "").includes("persona"), "persona copy leaked in context menu");
    } finally {
      withPersona.unmount();
    }
  });

  it("PersonaEditorModal renders Klanker field labels", async () => {
    const fx = stubFetch(genericPayload);
    const r = await renderInDom(
      React.createElement(PersonaEditorModal, {
        instance: localInst,
        workspace: "alpha",
        persona: "nova",
        onSaved: () => {},
        onClose: () => {},
      } as never)
    );
    try {
      await flush(80);
      const html = r.html();
      assert.ok(html.includes("Klanker · nova"), "editor title missing");
      assert.ok(html.includes('aria-label="Klanker name"'), "name label missing");
      assert.ok(html.includes('aria-label="Klanker role"'), "role label missing");
      assert.ok(html.includes('aria-label="Klanker system prompt"'), "system prompt label missing");
      assert.ok(html.includes("rename this Klanker"), "look helper missing");
      assert.ok(!html.includes('aria-label="persona'), "persona aria label leaked");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("WsInboxTab renders Klanker handoff terminology", async () => {
    const fx = stubFetch(genericPayload);
    const r = await renderInDom(
      React.createElement(WsInboxTab, {
        instance: localInst,
        workspace: "alpha",
        personas: [{ id: "nova", name: "Nova" }],
      } as never)
    );
    try {
      await flush(80);
      assert.ok(r.html().includes("no handoffs yet — Klankers pass work to each other here."), "empty handoff copy missing");
      await act(async () => clickButton("new handoff"));
      const html = r.html();
      assert.ok(html.includes("to Klanker"), "handoff target label missing");
      assert.ok(html.includes("handoff target Klanker"), "handoff select aria label missing");
      assert.ok(!html.includes("to persona"), "persona handoff copy leaked");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("activity labels use Klanker for persona states and never the old noun", () => {
    for (const state of ACTIVITY_STATES) {
      const label = activityLabel(state);
      if (state === "incompatible") {
        assert.equal(label, "The relay is not compatible.");
      } else {
        assert.ok(label.startsWith("Klanker "), `${state} does not use Klanker`);
        assert.ok(!label.includes("persona"), `${state} leaked persona`);
      }
    }
  });
});
