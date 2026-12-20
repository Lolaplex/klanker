import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { ArchivePanel } from "./components/ArchivePanel.tsx";
import { SettingsPanel } from "./components/SettingsPanel.tsx";
import { WorkspaceModal } from "./components/WorkspaceModal.tsx";
import { api } from "./services/api.ts";
import { clearSWRCache } from "./services/swrCache.ts";
import { currentDialog, pendingDialogCount, resolveDialog } from "./services/dialogs.ts";
import type { KlankerInstance, WorkspaceRow } from "./types/klanker.ts";

const inst: KlankerInstance = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://relay.example" },
} as unknown as KlankerInstance;

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function stubFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    const out = handler(url, init);
    if (out instanceof Response) return out;
    return jsonRes(out ?? { ok: true });
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

const pathOf = (url: string): string => {
  try {
    return new URL(url).pathname;
  } catch {
    return url.split("?")[0];
  }
};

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

const flush = async (ms = 50) => act(async () => new Promise((res) => setTimeout(res, ms)));

function buttonIn(row: Element, text: string): HTMLButtonElement {
  const button = [...row.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === text) as HTMLButtonElement | undefined;
  assert.ok(button, `${text} button missing`);
  return button;
}

function cardContaining(text: string): Element {
  const row = [...document.querySelectorAll("div.border.border-subtle")].find((el) => (el.textContent || "").includes(text));
  assert.ok(row, `archive card containing ${text} missing`);
  return row;
}

const archivePayload = (url: string): unknown => {
  const path = pathOf(url);
  if (path === "/v1/workspaces/archived") {
    return {
      workspaces: [
        {
          archive_id: "arc_ws",
          id: "ws_old",
          label: "Old Workspace",
          origin_host_id: "host_abcdef1234567890abcdef1234567890",
          archived_at: "2026-01-02T03:04:05Z",
        },
      ],
    };
  }
  if (path === "/v1/workspaces/ws_alpha/personas/archived") {
    return {
      personas: [
        {
          archive_id: "arc_agent",
          id: "agent_old",
          name: "Old Klanker",
          role: "research",
          archived_at: "2026-01-03T04:05:06Z",
        },
      ],
    };
  }
  if (path === "/v1/host") return { ok: true, host_id: "host_local", host_label: "Local Box" };
  if (path === "/v1/hub/devices") return { devices: [] };
  if (path.endsWith("/hosts")) {
    return { workspace: "ws_alpha", sync_policy: "local", owner: "", default_host: "", hub_offline: false, hosts: [] };
  }
  if (path === "/v1/klanker/recall") return { recall: { enabled: false } };
  return { ok: true };
};

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
  while (pendingDialogCount()) resolveDialog(null);
});

describe("W19 workspace creation API", () => {
  it("createWorkspace sends a label and returns the relay-minted workspace id", async () => {
    const fx = stubFetch((url, init) => {
      assert.equal(pathOf(url), "/v1/workspaces");
      assert.equal(init?.method, "POST");
      assert.deepEqual(JSON.parse(String(init?.body)), { label: "Research" });
      return jsonRes({ ok: true, workspace: { id: "ws_0123456789ab", label: "Research" } });
    });
    try {
      const id = await api.createWorkspace(inst, "Research");
      assert.equal(id, "ws_0123456789ab");
      assert.equal(fx.calls.length, 1);
    } finally {
      fx.restore();
    }
  });

  it("archive API helpers use the relay archive routes", async () => {
    const fx = stubFetch((url) => {
      const path = pathOf(url);
      if (path === "/v1/workspaces/archived") return { workspaces: [] };
      if (path === "/v1/workspaces/ws_alpha/personas/archived") return { personas: [] };
      if (path === "/v1/workspaces/archived/arc_ws/restore") return { workspace: { id: "ws_old", label: "Old Workspace" } };
      if (path === "/v1/workspaces/ws_alpha/personas/archived/arc_agent/restore") return { persona: { id: "agent_old", name: "Old Klanker" } };
      return { ok: true };
    });
    try {
      assert.deepEqual(await api.listArchivedWorkspaces(inst), []);
      assert.deepEqual(await api.listArchivedPersonas(inst, "ws_alpha"), []);
      assert.equal((await api.restoreArchivedWorkspace(inst, "arc_ws"))?.id, "ws_old");
      assert.equal((await api.restoreArchivedPersona(inst, "ws_alpha", "arc_agent"))?.id, "agent_old");
      await api.purgeArchivedWorkspace(inst, "arc_ws");
      await api.purgeArchivedPersona(inst, "ws_alpha", "arc_agent");
      assert.deepEqual(
        fx.calls.map((c) => `${c.init?.method || "GET"} ${pathOf(c.url)}`),
        [
          "GET /v1/workspaces/archived",
          "GET /v1/workspaces/ws_alpha/personas/archived",
          "POST /v1/workspaces/archived/arc_ws/restore",
          "POST /v1/workspaces/ws_alpha/personas/archived/arc_agent/restore",
          "DELETE /v1/workspaces/archived/arc_ws",
          "DELETE /v1/workspaces/ws_alpha/personas/archived/arc_agent",
        ]
      );
    } finally {
      fx.restore();
    }
  });
});

describe("ArchivePanel", () => {
  const panelProps = (extra: Record<string, unknown> = {}) => ({
    instance: inst,
    workspace: "ws_alpha",
    workspaceLabel: "Alpha",
    onWorkspaceRestored: () => {},
    onPersonaRestored: () => {},
    ...extra,
  });

  it("renders archived workspaces and archived Klankers", async () => {
    const fx = stubFetch(archivePayload);
    const r = await renderInDom(React.createElement(ArchivePanel, panelProps() as never));
    try {
      await flush(90);
      const html = r.html();
      assert.ok(html.includes("Archived workspaces"), "workspace section missing");
      assert.ok(html.includes("Archived Klankers"), "Klanker section missing");
      assert.ok(html.includes("Old Workspace"), "archived workspace row missing");
      assert.ok(html.includes("Old Klanker"), "archived Klanker row missing");
      assert.ok(html.includes("research"), "role pill missing");
      assert.ok(html.includes("created on host·abcdef"), "friendly origin missing");
      assert.ok(!html.includes("host_abcdef1234567890abcdef1234567890"), "raw host id rendered");
      assert.ok(html.includes('aria-label="Refresh archive"'), "manual refresh missing");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("renders empty states", async () => {
    const fx = stubFetch((url) => {
      if (pathOf(url) === "/v1/workspaces/archived") return { workspaces: [] };
      if (pathOf(url) === "/v1/workspaces/ws_alpha/personas/archived") return { personas: [] };
      return { ok: true };
    });
    const r = await renderInDom(React.createElement(ArchivePanel, panelProps() as never));
    try {
      await flush(90);
      assert.ok(r.html().includes("No archived workspaces."), "workspace empty state missing");
      assert.ok(r.html().includes("No archived Klankers in this workspace."), "Klanker empty state missing");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("restores rows and calls the reload callbacks", async () => {
    let workspacesReloaded = 0;
    let personasReloaded = 0;
    const fx = stubFetch((url, init) => {
      const path = pathOf(url);
      if (init?.method === "POST" && path === "/v1/workspaces/archived/arc_ws/restore") {
        return { ok: true, workspace: { id: "ws_old", label: "Old Workspace" } };
      }
      if (init?.method === "POST" && path === "/v1/workspaces/ws_alpha/personas/archived/arc_agent/restore") {
        return { ok: true, persona: { id: "agent_old", name: "Old Klanker" } };
      }
      return archivePayload(url);
    });
    const r = await renderInDom(
      React.createElement(ArchivePanel, panelProps({
        onWorkspaceRestored: () => { workspacesReloaded += 1; },
        onPersonaRestored: () => { personasReloaded += 1; },
      }) as never)
    );
    try {
      await flush(90);
      await act(async () => buttonIn(cardContaining("Old Workspace"), "Restore").click());
      await flush(90);
      await act(async () => buttonIn(cardContaining("Old Klanker"), "Restore").click());
      await flush(90);
      assert.equal(workspacesReloaded, 1, "workspace reload callback missing");
      assert.equal(personasReloaded, 1, "Klanker reload callback missing");
      assert.ok(fx.calls.some((c) => c.init?.method === "POST" && pathOf(c.url) === "/v1/workspaces/archived/arc_ws/restore"), "workspace restore route missing");
      assert.ok(fx.calls.some((c) => c.init?.method === "POST" && pathOf(c.url) === "/v1/workspaces/ws_alpha/personas/archived/arc_agent/restore"), "Klanker restore route missing");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("purges only after the danger confirmation", async () => {
    let workspacesReloaded = 0;
    const fx = stubFetch((url) => archivePayload(url));
    const r = await renderInDom(
      React.createElement(ArchivePanel, panelProps({ onWorkspaceRestored: () => { workspacesReloaded += 1; } }) as never)
    );
    try {
      await flush(90);
      await act(async () => buttonIn(cardContaining("Old Workspace"), "Delete permanently").click());
      await flush(20);
      const dialog = currentDialog();
      assert.ok(dialog, "danger confirmation missing");
      assert.match(dialog?.req.message || "", /Permanently delete workspace "Old Workspace"\? This cannot be undone\./);
      assert.equal(fx.calls.some((c) => c.init?.method === "DELETE"), false, "purge fired before confirmation");
      await act(async () => resolveDialog(true));
      await flush(90);
      assert.ok(
        fx.calls.some((c) => c.init?.method === "DELETE" && pathOf(c.url) === "/v1/workspaces/archived/arc_ws"),
        "workspace purge DELETE missing"
      );
      assert.equal(workspacesReloaded, 1, "workspace reload callback missing after purge");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("surfaces a 409 restore conflict cleanly", async () => {
    const fx = stubFetch((url, init) => {
      const path = pathOf(url);
      if (init?.method === "POST" && path === "/v1/workspaces/archived/arc_ws/restore") {
        return jsonRes({ error: "active workspace exists" }, 409);
      }
      return archivePayload(url);
    });
    const r = await renderInDom(React.createElement(ArchivePanel, panelProps() as never));
    try {
      await flush(90);
      await act(async () => buttonIn(cardContaining("Old Workspace"), "Restore").click());
      await flush(90);
      assert.ok(r.html().includes("An active workspace with this ID already exists."), "clean 409 copy missing");
      assert.ok(!r.html().includes("active workspace exists"), "raw backend error leaked");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("degrades calmly on older relays without archive routes", async () => {
    const fx = stubFetch(() => jsonRes({ error: "not found" }, 404));
    const r = await renderInDom(React.createElement(ArchivePanel, panelProps() as never));
    try {
      await flush(90);
      assert.ok(r.html().includes("Archive management requires a newer agents-relay."), "compatibility note missing");
      assert.ok(!r.html().includes("not found"), "raw 404 detail leaked");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});

describe("Settings archive tab", () => {
  it("includes Archive and mounts ArchivePanel", async () => {
    const fx = stubFetch(archivePayload);
    const r = await renderInDom(
      React.createElement(SettingsPanel, {
        settings: { workspace: "", autostart: false, hub_mode: false },
        instance: inst,
        workspace: "ws_alpha",
        workspaceLabel: "Alpha",
        persona: "default",
        initialTab: "archive",
        onClose: () => {},
        onSave: () => {},
      } as never)
    );
    try {
      await flush(100);
      const tab = [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent === "Archive") as HTMLElement | undefined;
      assert.ok(tab, "Archive tab missing");
      assert.equal(tab.getAttribute("aria-selected"), "true", "Archive tab not selected");
      assert.ok(r.html().includes("Archived workspaces"), "ArchivePanel not mounted");
      assert.ok(r.html().includes("Old Workspace"), "archived rows not mounted");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});

describe("WorkspaceModal origin provenance", () => {
  it("renders workspace id and a friendly origin host, never the raw host id", async () => {
    const rawHost = "host_abcdef1234567890abcdef1234567890";
    const ws = {
      id: "ws_0123456789ab",
      label: "Alpha",
      origin_host_id: rawHost,
      sync_policy: "local",
      sync_hosts: [],
      repos: [],
    } as unknown as WorkspaceRow;
    const fx = stubFetch(archivePayload);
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
      await flush(100);
      const html = r.html();
      assert.ok(html.includes("workspace id: ws_0123456789ab"), "workspace id metadata missing");
      assert.ok(html.includes("created on: host·abcdef"), "friendly origin metadata missing");
      assert.ok(!html.includes(rawHost), "raw 37-char host id rendered");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});

describe("W19 App archive/create copy", () => {
  it("uses workspace names and points archive destructive actions at Settings → Archive", () => {
    const src = readFileSync("src/App.tsx", "utf-8");
    assert.ok(src.includes("NewWorkspaceModal"), "workspace creation modal missing");
    assert.ok(!src.includes('dialogs.prompt("New workspace name")'), "bare mini prompt for workspace creation remains");
    assert.ok(!src.includes('dialogs.prompt("new workspace id")'), "old id prompt remains");
    assert.ok(src.includes('You can restore or permanently delete it in Settings → Archive.'), "archive destination copy missing");
    assert.equal(src.includes('Delete chat "${row.label || row.session}"? This cannot be undone.'), false, "legacy direct delete-chat confirmation remains after the MAIN-3B navigation cleanup");
  });
});
