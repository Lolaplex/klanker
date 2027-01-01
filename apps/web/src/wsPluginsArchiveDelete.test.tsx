import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PluginGalleryPanel } from "./components/PluginGalleryPanel.tsx";
import { WorkspaceSettings } from "./components/workspace/WorkspaceSettings.tsx";
import { WorkspacePanel } from "./components/workspace/WorkspacePanel.tsx";
import { ChatsPage } from "./components/ChatsPage.tsx";
import { AgentsSection, type AgentRow } from "./components/AgentsSection.tsx";
import { ArchivePanel } from "./components/ArchivePanel.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { buildPolicyPatch } from "./wsShare.ts";
import { api } from "./services/api.ts";
import { clearSWRCache } from "./services/swrCache.ts";
import { currentDialog, resolveDialog } from "./services/dialogs.ts";
import { until } from "./testing/until.ts";
import type { KlankerInstance, WorkspaceRow } from "./types/klanker.ts";
import type { SessionRow } from "./components/KlankerList.tsx";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  clearSWRCache();
});

const localInst: KlankerInstance = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const sampleWs: WorkspaceRow = {
  id: "ws-alpha",
  label: "Alpha",
  sync_policy: "synced",
  sync_hosts: ["dev-1"],
  default_host: "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH",
  execution: { owner: "dev-1", failover: "none", guest_mode: true } as unknown as WorkspaceRow["execution"],
  folders: ["/tmp/example-folder"],
  workdir: "/tmp/example-work",
  browser_profile: "default",
  approval_mode: "ask",
};

async function render(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 25)); });
  await act(async () => { root.render(el); });
  await settle();
  return {
    host,
    settle,
    async unmount() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

async function click(el: Element | null) {
  assert.ok(el, "expected clickable element");
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

async function setInputValue(input: HTMLInputElement, value: string) {
  const proto = Object.getPrototypeOf(input);
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  await act(async () => {
    if (setter) setter.call(input, value);
    else input.value = value;
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
}

describe("PluginGalleryPanel pool error, retry, and empty-pool without built_in", () => {
  it("keeps Plugin pool visible with error and working Retry when plugin.list fails", async () => {
    let attempt = 0;
    globalThis.fetch = (async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response(JSON.stringify({ ok: false, error: { code: "not_found", message: "unknown workspace" } }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        ok: true,
        result: {
          plugins: [],
          available: [{ id: "notes", name: "Notes", version: "1.0.0", icon: "file-text" }],
          built_in: [{ id: "builtin.meet", name: "Meet", icon: "mic", enabled: false }],
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const r = await render(
      <PluginGalleryPanel entries={[]} order={[]} plugins={[]} onAction={() => {}} inst={localInst} workspaceId="ws-alpha" />,
    );
    try {
      const errBox = await until(() => r.host.querySelector('[data-testid="plugin-pool-error"]'), "pool error box");
      assert.ok(errBox.textContent?.includes("unknown workspace"), "error message should surface");
      const retryBtn = r.host.querySelector('[data-testid="plugin-pool-retry"]');
      assert.ok(retryBtn, "retry button should render");
      await click(retryBtn);
      await until(() => r.host.querySelector('[data-testid="plugin-row-notes"]'), "pool row after retry");
      assert.ok(r.host.querySelector('[data-testid="plugin-row-builtin.meet"]'), "built-in pool row after retry");
    } finally {
      await r.unmount();
    }
  });

  it("shows empty Plugin pool without fabricated plugins when the server omits built_in", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, result: { plugins: [], available: [] } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    ) as typeof fetch;

    const r = await render(
      <PluginGalleryPanel entries={[]} order={[]} plugins={[]} onAction={() => {}} inst={localInst} workspaceId="ws-alpha" />,
    );
    try {
      await until(() => r.host.querySelector('[data-testid="plugin-pool-empty"]'), "empty pool notice");
      assert.ok(r.host.querySelector('[data-testid="plugin-pool-retry"]'), "retry button in empty pool");
      assert.ok(!r.host.querySelector('[data-testid^="plugin-row-"]'), "no fabricated pool rows");
    } finally {
      await r.unmount();
    }
  });
});

describe("wsShare policy patch & WorkspaceSettings diff-only save", () => {
  it("strips legacy guest_mode from execution and accepts did:key default_host", () => {
    const res = buildPolicyPatch(
      {
        sync_policy: "synced",
        sync_hosts: ["dev-1"],
        default_host: "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH",
        failover: "standby",
        repos: [],
      },
      { execution: { owner: "dev-1", lease_sec: 120, guest_mode: true } },
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal("guest_mode" in (res.patch.execution || {}), false, "guest_mode must be stripped");
      assert.equal(res.patch.execution?.owner, "dev-1");
      assert.equal(res.patch.execution?.failover, "standby");
      assert.equal(res.patch.default_host, "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH");
    }
  });

  it("sends ONLY { label } on workspace rename and skips putRepoPaths", async () => {
    const patches: Record<string, unknown>[] = [];
    let repoPathWrites = 0;
    const origUpdate = api.updateWorkspace;
    const origPutPaths = api.putRepoPaths;
    const origFetchPaths = api.fetchRepoPaths;
    const origFetchHosts = api.fetchWorkspaceHosts;
    const origHubDevices = api.fetchHubDevices;
    const origHostInfo = api.fetchHostInfo;
    const origRecall = api.getRecall;

    (api as { updateWorkspace: typeof api.updateWorkspace }).updateWorkspace = async (_inst, _id, patch) => {
      patches.push(patch as Record<string, unknown>);
      return { ...sampleWs, label: String((patch as Record<string, unknown>).label || sampleWs.label) };
    };
    (api as { putRepoPaths: typeof api.putRepoPaths }).putRepoPaths = async () => {
      repoPathWrites += 1;
    };
    (api as { fetchRepoPaths: typeof api.fetchRepoPaths }).fetchRepoPaths = async () => ({});
    (api as { fetchWorkspaceHosts: typeof api.fetchWorkspaceHosts }).fetchWorkspaceHosts = async () => ({
      workspace: "ws-alpha",
      sync_policy: "synced",
      owner: "dev-1",
      default_host: sampleWs.default_host || "",
      hosts: [{ device_id: "dev-self", label: "Self", role: "host", self: true, online: true, via: "local", status: "online" }],
    } as never);
    (api as { fetchHubDevices: typeof api.fetchHubDevices }).fetchHubDevices = async () => [];
    (api as { fetchHostInfo: typeof api.fetchHostInfo }).fetchHostInfo = async () => ({ host_id: "dev-self", host_label: "Self" } as never);
    (api as { getRecall: typeof api.getRecall }).getRecall = async () => true;

    const archived: string[] = [];
    const deleted: string[] = [];
    const saved: WorkspaceRow[] = [];
    const r = await render(
      <WorkspaceSettings
        instance={localInst}
        workspace={sampleWs}
        section="general"
        onSaved={(row) => saved.push(row)}
        onDeleteWorkspace={(id) => archived.push(id)}
        onDeleteWorkspacePermanently={(id) => deleted.push(id)}
      />,
    );
    try {
      const labelInput = r.host.querySelector('input[placeholder="ws-alpha"]') as HTMLInputElement;
      assert.ok(labelInput, "label input missing");
      await setInputValue(labelInput, "Renamed Alpha");

      const saveBtn = Array.from(r.host.querySelectorAll("button")).find((b) => b.textContent?.trim().toLowerCase() === "save");
      assert.ok(saveBtn, "save button missing");
      await click(saveBtn);
      await until(() => patches.length === 1, "diff-only updateWorkspace call");

      assert.deepEqual(patches[0], { label: "Renamed Alpha" }, "rename must ONLY send label");
      assert.equal(repoPathWrites, 0, "rename must NOT call putRepoPaths");
      assert.equal(saved[0]?.label, "Renamed Alpha");

      // Side-by-side Archive & Delete buttons
      const archiveBtn = r.host.querySelector('[data-testid="workspace-modal-archive"]');
      const deleteBtn = r.host.querySelector('[data-testid="workspace-modal-delete"]');
      assert.ok(archiveBtn && deleteBtn, "side-by-side archive and delete buttons missing");
      await click(archiveBtn);
      await click(deleteBtn);
      assert.deepEqual(archived, ["ws-alpha"]);
      assert.deepEqual(deleted, ["ws-alpha"]);
    } finally {
      (api as { updateWorkspace: typeof api.updateWorkspace }).updateWorkspace = origUpdate;
      (api as { putRepoPaths: typeof api.putRepoPaths }).putRepoPaths = origPutPaths;
      (api as { fetchRepoPaths: typeof api.fetchRepoPaths }).fetchRepoPaths = origFetchPaths;
      (api as { fetchWorkspaceHosts: typeof api.fetchWorkspaceHosts }).fetchWorkspaceHosts = origFetchHosts;
      (api as { fetchHubDevices: typeof api.fetchHubDevices }).fetchHubDevices = origHubDevices;
      (api as { fetchHostInfo: typeof api.fetchHostInfo }).fetchHostInfo = origHostInfo;
      (api as { getRecall: typeof api.getRecall }).getRecall = origRecall;
      await r.unmount();
    }
  });
});

describe("WorkspacePanel unsaved-changes prompt", () => {
  it("prompts Cancel / Discard / Save before closing dirty settings", async () => {
    const patches: Record<string, unknown>[] = [];
    let closedCount = 0;
    const origUpdate = api.updateWorkspace;
    const origFetchPaths = api.fetchRepoPaths;
    const origFetchHosts = api.fetchWorkspaceHosts;
    const origHubDevices = api.fetchHubDevices;
    const origHostInfo = api.fetchHostInfo;
    const origRecall = api.getRecall;

    (api as { updateWorkspace: typeof api.updateWorkspace }).updateWorkspace = async (_inst, _id, patch) => {
      patches.push(patch as Record<string, unknown>);
      return { ...sampleWs, label: String((patch as Record<string, unknown>).label || sampleWs.label) };
    };
    (api as { fetchRepoPaths: typeof api.fetchRepoPaths }).fetchRepoPaths = async () => ({});
    (api as { fetchWorkspaceHosts: typeof api.fetchWorkspaceHosts }).fetchWorkspaceHosts = async () => ({
      workspace: "ws-alpha",
      sync_policy: "local",
      owner: "",
      default_host: "",
      hosts: [],
    } as never);
    (api as { fetchHubDevices: typeof api.fetchHubDevices }).fetchHubDevices = async () => [];
    (api as { fetchHostInfo: typeof api.fetchHostInfo }).fetchHostInfo = async () => ({ host_id: "h1", host_label: "Host" } as never);
    (api as { getRecall: typeof api.getRecall }).getRecall = async () => false;

    const r = await render(
      <WorkspacePanel
        instance={localInst}
        workspace={sampleWs}
        workspaces={[sampleWs]}
        session=""
        section="general"
        onClose={() => { closedCount += 1; }}
        notify={() => {}}
        settings={{ onSaved: () => {} }}
      />,
    );
    try {
      const labelInput = await until(() => r.host.querySelector('input[placeholder="ws-alpha"]') as HTMLInputElement | null, "lazy settings input");
      await setInputValue(labelInput, "Dirty Name");

      const closeBtn = r.host.querySelector('button[aria-label="Close workspace panel"]');
      await click(closeBtn);
      await until(() => r.host.querySelector('[data-testid="workspace-unsaved-dialog"]'), "unsaved dialog on close");
      assert.equal(closedCount, 0, "must not close immediately while dirty");

      // Cancel stays open and preserves dirty input
      await click(r.host.querySelector('[data-testid="ws-unsaved-cancel"]'));
      assert.equal(r.host.querySelector('[data-testid="workspace-unsaved-dialog"]'), null);
      assert.equal(closedCount, 0);
      assert.equal(labelInput.value, "Dirty Name");

      // Save persists and closes
      await click(closeBtn);
      await until(() => r.host.querySelector('[data-testid="workspace-unsaved-dialog"]'), "unsaved dialog before save");
      await click(r.host.querySelector('[data-testid="ws-unsaved-save"]'));
      await until(() => closedCount === 1, "panel closes after save succeeds");
      assert.deepEqual(patches[0], { label: "Dirty Name" });

      // Edit again and Discard
      await setInputValue(labelInput, "Discard Me");
      await click(closeBtn);
      await until(() => r.host.querySelector('[data-testid="workspace-unsaved-dialog"]'), "unsaved dialog before discard");
      await click(r.host.querySelector('[data-testid="ws-unsaved-discard"]'));
      assert.equal(closedCount, 2);
      assert.equal(patches.length, 1, "discard must not trigger another save");
    } finally {
      (api as { updateWorkspace: typeof api.updateWorkspace }).updateWorkspace = origUpdate;
      (api as { fetchRepoPaths: typeof api.fetchRepoPaths }).fetchRepoPaths = origFetchPaths;
      (api as { fetchWorkspaceHosts: typeof api.fetchWorkspaceHosts }).fetchWorkspaceHosts = origFetchHosts;
      (api as { fetchHubDevices: typeof api.fetchHubDevices }).fetchHubDevices = origHubDevices;
      (api as { fetchHostInfo: typeof api.fetchHostInfo }).fetchHostInfo = origHostInfo;
      (api as { getRecall: typeof api.getRecall }).getRecall = origRecall;
      await r.unmount();
    }
  });
});

describe("Side-by-side Archive & Permanent Delete on Chats, Agents, Teams & ArchivePanel", () => {
  it("ChatsPage exposes side-by-side Archive and Delete buttons per chat row with workspace id", async () => {
    const selected: string[] = [];
    const archived: Array<{ id: string; ws?: string }> = [];
    const deleted: Array<{ id: string; ws?: string }> = [];
    const row: SessionRow = { chatId: "s1", session: "s1", label: "Deploy check", pending: false, last_active: new Date().toISOString() };

    const r = await render(
      <ContextMenuProvider>
        <ChatsPage
          workspaces={[sampleWs]}
          activeWsId="ws-alpha"
          sessions={[row]}
          onSelectSession={(s) => selected.push(s.session)}
          onNewChat={() => {}}
          onSwitchWorkspace={() => {}}
          onArchiveSession={(s, ws) => archived.push({ id: s.session, ws })}
          onDeleteSession={(s, ws) => deleted.push({ id: s.session, ws })}
        />
      </ContextMenuProvider>,
    );
    try {
      const archiveBtn = await until(() => r.host.querySelector('[data-testid="chat-archive-s1"]'), "chat archive button");
      const deleteBtn = r.host.querySelector('[data-testid="chat-delete-s1"]');
      assert.ok(deleteBtn, "chat delete button missing");
      await click(archiveBtn);
      await click(deleteBtn);
      assert.deepEqual(archived, [{ id: "s1", ws: "ws-alpha" }]);
      assert.deepEqual(deleted, [{ id: "s1", ws: "ws-alpha" }]);
      assert.deepEqual(selected, [], "clicking archive/delete must not select chat");
    } finally {
      await r.unmount();
    }
  });

  it("AgentsSection renders side-by-side Archive (hard=false) and Delete (hard=1) for agents and teams", async () => {
    const deleteCalls: string[] = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : (input as { url: string }).url;
      if (init?.method === "DELETE") deleteCalls.push(url);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const agentA: AgentRow = { id: "qa", name: "QA", role: "specialist", scope: "workspace", accepts_messages: true };
    const agentB: AgentRow = { id: "ops", name: "Ops", role: "specialist", scope: "personal", accepts_messages: true };
    const teamA: AgentRow = { id: "t1", name: "Reviewers", team: { members: ["qa", "ops"], lead: "qa", limit: 10 }, scope: "workspace" };

    const r = await render(
      <ContextMenuProvider>
        <AgentsSection
          instance={localInst}
          workspace="ws-alpha"
          workspaces={[sampleWs]}
          agents={[agentA, agentB]}
          teams={[teamA]}
        />
      </ContextMenuProvider>,
    );
    try {
      // Archive agentA (no hard=1)
      await click(await until(() => r.host.querySelector('[data-testid="agent-archive-qa"]'), "agent archive btn"));
      await until(() => currentDialog() !== null, "archive confirm dialog");
      await act(async () => resolveDialog(true));
      await until(() => deleteCalls.some((u) => u.includes("/v1/specialists/qa") && !u.includes("hard=1")), "agent archive request");

      // Permanently delete agentB (hard=1)
      await click(r.host.querySelector('[data-testid="agent-delete-ops"]'));
      await until(() => currentDialog() !== null, "hard delete confirm dialog");
      await act(async () => resolveDialog(true));
      await until(() => deleteCalls.some((u) => u.includes("/v1/specialists/ops") && u.includes("hard=1")), "agent hard delete request");

      // Permanently delete teamA (hard=1)
      await click(r.host.querySelector('[data-testid="team-delete-t1"]'));
      await until(() => currentDialog() !== null, "team hard delete confirm dialog");
      await act(async () => resolveDialog(true));
      await until(() => deleteCalls.some((u) => u.includes("/v1/workspaces/ws-alpha/personas/t1?hard=1")), "team hard delete request");
    } finally {
      await r.unmount();
    }
  });

  it("ArchivePanel displays Archived chats & personal agents and degrades cleanly on 404 endpoints", async () => {
    const origListWs = api.listArchivedWorkspaces;
    const origListPersonas = api.listArchivedPersonas;
    const origListSessions = api.listArchivedSessions;
    const origListPersonal = api.listArchivedPersonalSpecialists;
    const origRestoreSession = api.restoreArchivedSession;
    const origPurgePersonal = api.purgeArchivedPersonalSpecialist;
    const origHosts = api.fetchWorkspaceHosts;
    const origHostInfo = api.fetchHostInfo;

    const restoredSessions: string[] = [];
    const purgedPersonal: string[] = [];
    (api as { listArchivedWorkspaces: typeof api.listArchivedWorkspaces }).listArchivedWorkspaces = async () => [];
    (api as { listArchivedPersonas: typeof api.listArchivedPersonas }).listArchivedPersonas = async () => [];
    (api as { listArchivedSessions: typeof api.listArchivedSessions }).listArchivedSessions = async () => [
      { id: "ses_1", persona: "default", title: "Archived chat 1", archived_at: new Date().toISOString() },
    ];
    (api as { listArchivedPersonalSpecialists: typeof api.listArchivedPersonalSpecialists }).listArchivedPersonalSpecialists = async () => [
      { archive_id: "ops-2026", id: "ops", name: "Ops Bot", scope: "personal", archived_at: new Date().toISOString() },
    ];
    (api as { restoreArchivedSession: typeof api.restoreArchivedSession }).restoreArchivedSession = async (_i, _w, sid) => {
      restoredSessions.push(sid);
    };
    (api as { purgeArchivedPersonalSpecialist: typeof api.purgeArchivedPersonalSpecialist }).purgeArchivedPersonalSpecialist = async (_i, aid) => {
      purgedPersonal.push(aid);
    };
    (api as { fetchWorkspaceHosts: typeof api.fetchWorkspaceHosts }).fetchWorkspaceHosts = async () => ({ hosts: [] } as never);
    (api as { fetchHostInfo: typeof api.fetchHostInfo }).fetchHostInfo = async () => ({ host_id: "h1", host_label: "Host" } as never);

    let r = await render(<ArchivePanel instance={localInst} workspace="ws-alpha" workspaceLabel="Alpha" />);
    try {
      await until(() => r.host.textContent?.includes("Archived chat 1"), "archived chat row");
      assert.ok(r.host.textContent?.includes("Ops Bot"), "archived personal agent row");
      const chatSection = r.host.querySelector('section[aria-label="Archived chats"]');
      const restoreBtn = Array.from(chatSection?.querySelectorAll("button") || []).find((b) => b.textContent?.trim() === "Restore");
      await click(restoreBtn || null);
      await until(() => restoredSessions.includes("ses_1"), "restore archived chat call");

      const agentSection = r.host.querySelector('section[aria-label="Archived personal agents"]');
      const purgeBtn = Array.from(agentSection?.querySelectorAll("button") || []).find((b) => b.textContent?.includes("Delete permanently"));
      await click(purgeBtn || null);
      await until(() => currentDialog() !== null, "purge personal agent confirm");
      await act(async () => resolveDialog(true));
      await until(() => purgedPersonal.includes("ops-2026"), "purge archived personal agent call");
      await r.unmount();

      // Older relay returning 404 for new archive endpoints must NOT break workspaces/Klankers archive view
      clearSWRCache();
      (api as { listArchivedSessions: typeof api.listArchivedSessions }).listArchivedSessions = async () => {
        throw new Error("404 Not Found");
      };
      (api as { listArchivedPersonalSpecialists: typeof api.listArchivedPersonalSpecialists }).listArchivedPersonalSpecialists = async () => {
        throw new Error("404 Not Found");
      };
      r = await render(<ArchivePanel instance={localInst} workspace="ws-alpha" workspaceLabel="Alpha" />);
      await until(() => r.host.textContent?.includes("No archived workspaces."), "archive panel stays usable on 404");
      assert.ok(!r.host.textContent?.includes("Archive management requires a newer server version."));
    } finally {
      (api as { listArchivedWorkspaces: typeof api.listArchivedWorkspaces }).listArchivedWorkspaces = origListWs;
      (api as { listArchivedPersonas: typeof api.listArchivedPersonas }).listArchivedPersonas = origListPersonas;
      (api as { listArchivedSessions: typeof api.listArchivedSessions }).listArchivedSessions = origListSessions;
      (api as { listArchivedPersonalSpecialists: typeof api.listArchivedPersonalSpecialists }).listArchivedPersonalSpecialists = origListPersonal;
      (api as { restoreArchivedSession: typeof api.restoreArchivedSession }).restoreArchivedSession = origRestoreSession;
      (api as { purgeArchivedPersonalSpecialist: typeof api.purgeArchivedPersonalSpecialist }).purgeArchivedPersonalSpecialist = origPurgePersonal;
      (api as { fetchWorkspaceHosts: typeof api.fetchWorkspaceHosts }).fetchWorkspaceHosts = origHosts;
      (api as { fetchHostInfo: typeof api.fetchHostInfo }).fetchHostInfo = origHostInfo;
      await r.unmount();
    }
  });
});
