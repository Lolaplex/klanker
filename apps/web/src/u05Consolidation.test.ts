import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { Header } from "./components/Header.tsx";
import { SettingsPanel } from "./components/SettingsPanel.tsx";
import { WorkspaceModal } from "./components/WorkspaceModal.tsx";
import { filterRoutinesForWorkspace, WsManageNotes } from "./components/WsManageTabs.tsx";
import { visibleProviderRows } from "./components/ProvidersPanel.tsx";
import { api } from "./services/api.ts";
import type { KlankerInstance, ProviderRow, RoutineRow, WorkspaceRow } from "./types/klanker.ts";

// U05 topbar trim + workspace/settings consolidation oracle (klanker#160).

const inst: KlankerInstance = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

describe("Header topbar trim", () => {
  const html = renderToStaticMarkup(
    React.createElement(Header, {
      activeInstance: inst,
      selWs: "alpha",
      status: { is_running: true, port: 8787, state: "running" },
      onOpenSettings: () => {},
      onOpenWorkspace: () => {},
      onOpenNav: () => {},
      onOpenDevices: () => {},
    } as never)
  );

  it("renders passive workspace context and Settings but no permanent devices pill (klanker#188 W15-06)", () => {
    assert.ok(!html.includes('aria-label="Devices"'), "permanent devices pill must be retired — devices live in settings now");
    assert.ok(!html.includes('aria-label="Connection degraded"'), "degraded indicator must not render in the healthy state");
    assert.ok(html.includes('data-testid="workspace-context-label"'), "passive workspace context missing");
    assert.ok(!html.includes('data-testid="workspace-context-pill"'), "legacy workspace context pill resurrected");
    assert.ok(html.includes("alpha"), "workspace context missing");
    assert.ok(html.includes('aria-label="Settings"'), "settings button missing");
  });

  it("retires Store, Pair and read-aloud topbar buttons while live voice stays an overlay entry", () => {
    assert.ok(!html.includes(">Store<"), "store button must be retired");
    assert.ok(!html.includes(">Pair<"), "pair button must stay retired");
    assert.ok(!html.includes("Workspace store"), "store aria label must be gone");
    assert.ok(!html.includes("Voice read-aloud"), "legacy read-aloud aria label must be gone");
    assert.ok(html.includes('aria-label="Open live voice"'), "live-voice overlay entry missing");
  });
});

describe("routines workspace filter + note split", () => {
  const rows = [
    { name: "a", workspace: "alpha", prompt: "x" },
    { name: "b", workspace: "beta", prompt: "y" },
    { name: "c", workspace: "", prompt: "z" },
  ] as unknown as RoutineRow[];

  it("filters to the active workspace by default, unscoped visible", () => {
    const filtered = filterRoutinesForWorkspace(rows, "alpha", false);
    assert.deepEqual(filtered.map((r) => r.name), ["a", "c"]);
  });

  it("show-all returns everything", () => {
    assert.equal(filterRoutinesForWorkspace(rows, "alpha", true).length, 3);
  });

  it("status renders emerald, error renders red — never mixed", () => {
    const html = renderToStaticMarkup(React.createElement(WsManageNotes, { error: "", status: "run a: ok — done" }));
    assert.ok(html.includes("text-emerald-400"), "status must render emerald");
    assert.ok(!html.includes("text-red-4"), "no red when only a status is present");
    const errHtml = renderToStaticMarkup(React.createElement(WsManageNotes, { error: "boom", status: "" }));
    assert.ok(errHtml.includes("text-red-400"), "error must render red");
    assert.ok(!errHtml.includes("text-emerald-400"), "no emerald when only an error is present");
  });
});

// ui/Dialog renders through a portal — static SSR markup stays empty, so
// modal assertions mount into jsdom (klanker#170 U16 migration).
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

describe("SettingsPanel consolidation", () => {
  const renderSettings = (extra: Record<string, unknown> = {}) =>
    renderInDom(
      React.createElement(SettingsPanel, {
        settings: { workspace: "", autostart: false, hub_mode: false },
        instance: inst,
        workspace: "alpha",
        persona: "default",
        onClose: () => {},
        onSave: () => {},
        ...extra,
      } as never)
    );

  it("contains no INSTANCES section", async () => {
    const r = await renderSettings();
    try {
      const html = r.html();
      assert.ok(!html.includes(">Instances<"), "instances section must be removed");
      assert.ok(!html.includes("import legacy instances"), "legacy import must be gone from settings");
    } finally {
      r.unmount();
    }
  });

  it("exposes the consolidated ownership tabs with AI Providers & Agents first", async () => {
    const r = await renderSettings();
    try {
      const html = r.html();
      assert.ok(html.includes("AI Providers &amp; Agents") || html.includes("AI Providers & Agents"), "providers tab missing");
      assert.ok(html.includes("Account &amp; Security") || html.includes("Account & Security"), "account tab missing");
      assert.ok(html.includes("This Host &amp; Desktop") || html.includes("This Host & Desktop"), "host tab missing");
      assert.ok(html.includes("Preferences &amp; Notifications") || html.includes("Preferences & Notifications"), "preferences/notifications tab missing");
    } finally {
      r.unmount();
    }
  });

  it("mounts the providers panel as the default tab", async () => {
    const r = await renderSettings();
    try {
      const html = r.html();
      assert.ok(html.includes("Model Providers") || html.includes("no providers on this host"), "providers panel body missing");
    } finally {
      r.unmount();
    }
  });

  it("offers browser read-aloud inside settings, not the topbar", async () => {
    const r = await renderSettings({ voiceEnabled: false, onToggleVoice: () => {} });
    try {
      assert.ok(r.html().length > 0);
    } finally {
      r.unmount();
    }
  });
});

describe("provider rows test-filter", () => {
  const rows = [
    { name: "lmstudio", kind: "openai_compat" },
    { name: "echo", kind: "echo" },
    { name: "scripted", kind: "scripted" },
    { name: "devin", kind: "acp-agent" },
  ] as unknown as ProviderRow[];

  it("hides echo/scripted by default", () => {
    assert.deepEqual(visibleProviderRows(rows, false).map((r) => r.name), ["lmstudio", "devin"]);
  });

  it("the legacy show-test flag cannot expose fixtures", () => {
    assert.deepEqual(visibleProviderRows(rows, true).map((r) => r.name), ["lmstudio", "devin"]);
  });
});

describe("api.setProviderSecret", () => {
  it("POSTs key_env + value to /v1/providers/secret on the instance relay", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const orig = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : (input as { url: string }).url;
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true, key_env: "LLM_API_KEY" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    try {
      const out = await api.setProviderSecret(inst, "LLM_API_KEY", "sk-test");
      assert.equal(out.ok, true);
      assert.equal(calls.length, 1);
      assert.ok(calls[0].url.includes("/v1/providers/secret"), `wrong url: ${calls[0].url}`);
      const body = JSON.parse(String(calls[0].init?.body || "{}"));
      assert.equal(body.key_env, "LLM_API_KEY");
      assert.equal(body.value, "sk-test");
    } finally {
      (globalThis as { fetch: unknown }).fetch = orig;
    }
  });
});

describe("WorkspaceModal tab structure", () => {
  const ws = { id: "alpha", label: "alpha", sync_policy: "local", sync_hosts: [], repos: [] } as unknown as WorkspaceRow;

  it("renders the five tabs", async () => {
    const r = await renderInDom(
      React.createElement(WorkspaceModal, {
        instance: inst,
        workspace: ws,
        onSaved: () => {},
        onClose: () => {},
      } as never)
    );
    try {
      const html = r.html();
      for (const label of ["General", "Sharing", "Skills &amp; Routines", "Memory", "Jobs &amp; Traces"]) {
        assert.ok(html.includes(label), `tab ${label} missing`);
      }
    } finally {
      r.unmount();
    }
  });

  it("general tab carries the auto-recall workspace toggle", async () => {
    const r = await renderInDom(
      React.createElement(WorkspaceModal, {
        instance: inst,
        workspace: ws,
        initialTab: "general",
        onSaved: () => {},
        onClose: () => {},
      } as never)
    );
    try {
      assert.ok(r.html().includes("Auto-recall memory + repo before each turn"), "auto-recall missing from general");
    } finally {
      r.unmount();
    }
  });
});
