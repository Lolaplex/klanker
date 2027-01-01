import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { eventsToMessages, mergeMessages } from "./chatSync.ts";
import { wsSyncBadge } from "./wsTree.ts";
import { wsSyncDiagnostic } from "./syncDiagnostic.ts";
import { SyncDiagnosticPopover } from "./components/SyncDiagnosticPopover.tsx";
import { OverviewNotes } from "./components/OverviewNotes.tsx";
import { WorkspacePanel } from "./components/workspace/WorkspacePanel.tsx";
import { PowerComposer } from "./components/PowerComposer.tsx";
import { ChatConsole } from "./components/ChatConsole.tsx";
import { clearSWRCache } from "./services/swrCache.ts";
import { until } from "./testing/until.ts";
import type { ChatMessage, KlankerInstance, SessionEvent, SyncStatus, WorkspaceHosts, WorkspaceRow } from "./types/klanker.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  clearSWRCache();
});

const inst: KlankerInstance = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "ws-alpha",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const sampleWs: WorkspaceRow = {
  id: "ws-alpha",
  label: "Agent Test",
  sync_policy: "synced",
  sync_hosts: ["dev-1", "dev-2"],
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
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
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

describe("thinking hydration and partial stream-error preservation", () => {
  it("hydrates metadata.thinking (string and array) and retains partial failed replies across merge", () => {
    const events: SessionEvent[] = [
      {
        ts: "2027-01-01T10:00:00Z",
        type: "message",
        event_id: "evt_u1",
        metadata: { role: "user", content: "Compare EU rules" },
      },
      {
        ts: "2027-01-01T10:00:05Z",
        type: "message",
        event_id: "evt_a1",
        metadata: {
          role: "assistant",
          content: "| Country | Rule |\n| --- | --- |\n| NL | Banned |",
          thinking: ["Step 1: read Tagesschau", "Step 2: verify EVZ"],
        },
      },
    ];
    const hydrated = eventsToMessages(events);
    assert.equal(hydrated.length, 2);
    assert.equal(hydrated[1].thinking, "Step 1: read Tagesschau\n\nStep 2: verify EVZ");

    const localPartial: ChatMessage = {
      id: "local-partial-1",
      role: "klanker",
      content: "| Country | Rule |\n| --- | --- |\n| IE | Banned |",
      thinking: "Checked sources before timeout",
      streamError: "Turn failed: timeout",
      interrupted: "failed",
      timestamp: "2027-01-01T10:01:00Z",
    };
    const merged = mergeMessages([...hydrated, localPartial], hydrated);
    assert.equal(merged.length, 3, "partial failed reply newer than server must survive merge");
    assert.equal(merged[2].content, localPartial.content);
    assert.equal(merged[2].streamError, "Turn failed: timeout");
    assert.equal(merged[2].thinking, "Checked sources before timeout");
  });

  it("renders partial markdown content alongside non-destructive streamError banner and collapsible thinking", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, events: [], artifacts: [] }), { status: 200 })) as typeof fetch;
    const resent: string[] = [];
    const userMsg: ChatMessage = {
      id: "m-user",
      role: "user",
      content: "Compare European rules",
      timestamp: "2027-01-01T10:01:55Z",
    };
    const partialMsg: ChatMessage = {
      id: "m-partial",
      role: "klanker",
      content: "| Country | Rule |\n| --- | --- |\n| Netherlands | Nationwide ban |",
      thinking: "Verified official sources before stream drop.",
      streamError: "Turn failed: connection reset",
      interrupted: "failed",
      timestamp: "2027-01-01T10:02:00Z",
    };
    const r = await render(
      <ChatConsole
        instance={inst}
        workspace="ws-alpha"
        persona="default"
        messages={[userMsg, partialMsg]}
        input=""
        onInput={() => {}}
        onStop={() => {}}
        isLoading={false}
        sendHold={false}
        pending={null}
        deciding={false}
        decideError={null}
        onDecide={async () => {}}
        onSendMessage={(text) => { resent.push(text); }}
      />
    );
    try {
      await until(() => r.host.querySelector('[data-testid="turn-stream-error"]'), "stream error banner");
      const errBanner = r.host.querySelector('[data-testid="turn-stream-error"]');
      assert.ok(errBanner?.textContent?.includes("Turn failed: connection reset"));
      assert.equal(r.host.querySelector('[data-testid="turn-error-message"]'), null, "must not replace markdown with hard error box");
      assert.ok(r.host.textContent?.includes("Netherlands"), "partial table content must stay visible");

      const retryBtn = r.host.querySelector<HTMLButtonElement>('[data-testid="turn-stream-retry"]');
      assert.ok(retryBtn, "retry button should render on stream error banner");
      await act(async () => { retryBtn.click(); });
      assert.deepEqual(resent, ["/retry"]);

      await until(() => r.host.querySelector('button[aria-label="Toggle thinking"]'), "thinking accordion toggle");
      const thinkToggle = r.host.querySelector<HTMLButtonElement>('button[aria-label="Toggle thinking"]');
      assert.ok(thinkToggle, "persisted thinking should render after completion");
      assert.equal(thinkToggle.getAttribute("aria-expanded"), "false", "thinking starts collapsed");
      await act(async () => { thinkToggle.click(); });
      assert.equal(thinkToggle.getAttribute("aria-expanded"), "true", "thinking expands on click");
      assert.ok(r.host.textContent?.includes("Verified official sources before stream drop."));
    } finally {
      await r.unmount();
    }
  });
});

describe("non-blocking orchestrator delegation notes", () => {
  it("renders live delegated route pills immediately and opens target chat on click", async () => {
    const opened: Array<[string, string]> = [];
    const r = await render(
      <OverviewNotes
        messages={[]}
        workspaces={[sampleWs]}
        homeWorkspace="home"
        liveRoutes={[{ key: "live-ses_child", workspace: "ws-alpha", label: "Agent Test", session: "ses_child", action: "create" }]}
        onOpenChat={(ws, sid) => opened.push([ws, sid])}
        onMoveChat={() => {}}
        onShowHistory={() => {}}
      />
    );
    try {
      const btn = r.host.querySelector<HTMLButtonElement>('[data-testid="overview-note-open-ses_child"]');
      assert.ok(btn, "live delegated route pill should appear immediately");
      await act(async () => { btn.click(); });
      assert.deepEqual(opened, [["ws-alpha", "ses_child"]]);
    } finally {
      await r.unmount();
    }
  });
});

describe("mobile Send button vs virtual keyboard dismissal", () => {
  it("prevents textarea blur on mousedown and submits once on touch pointerup without double-submit", async () => {
    let submitted = 0;
    const textareaRef = React.createRef<HTMLTextAreaElement>();
    const fileRef = React.createRef<HTMLInputElement>();
    const r = await render(
      <PowerComposer
        instance={inst}
        input="hello mobile"
        onInput={() => {}}
        onSubmit={(e) => { e?.preventDefault(); submitted += 1; return true; }}
        onKeyDown={() => {}}
        onPaste={() => {}}
        onPickFiles={() => {}}
        onDrop={() => {}}
        onSteer={async () => {}}
        files={[]}
        setFiles={() => {}}
        textareaRef={textareaRef}
        fileRef={fileRef}
        isLoading={false}
        sendHold={false}
        displaySpeaker="Klanker"
        session="ses_1"
        workspace="ws-alpha"
        persona="default"
        providers={[]}
        pick={{ provider: "", model: "" }}
        onPick={() => {}}
        onOpenProviderSettings={() => {}}
      />
    );
    try {
      const submitBtn = r.host.querySelector<HTMLButtonElement>('button[type="submit"]');
      assert.ok(submitBtn, "submit button should render for non-empty draft");

      const md = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
      submitBtn.dispatchEvent(md);
      assert.equal(md.defaultPrevented, true, "mousedown must prevent textarea blur");

      const PointerEvt = (window as unknown as { PointerEvent?: typeof MouseEvent }).PointerEvent || MouseEvent;
      await act(async () => {
        const down = new PointerEvt("pointerdown", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 });
        Object.defineProperty(down, "pointerType", { value: "touch" });
        Object.defineProperty(down, "pointerId", { value: 7 });
        submitBtn.dispatchEvent(down);

        const up = new PointerEvt("pointerup", { bubbles: true, cancelable: true, clientX: 21, clientY: 20 });
        Object.defineProperty(up, "pointerType", { value: "touch" });
        Object.defineProperty(up, "pointerId", { value: 7 });
        submitBtn.dispatchEvent(up);

        // Synthetic click/submit following touch pointerup must be deduped.
        submitBtn.click();
      });
      assert.equal(submitted, 1, "must submit immediately on first touch tap and never double-send");
    } finally {
      await r.unmount();
    }
  });
});

describe("WS Config shared primitives and safe-area header", () => {
  it("renders WorkspacePanel with data-no-safe-top, PanelHeader without <header>, and shared overview tiles/rows", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, items: [], skills: [], is_git: false, dirty_files: [] }), { status: 200 })) as typeof fetch;
    const r = await render(
      <WorkspacePanel
        open
        instance={inst}
        workspace={sampleWs}
        workspaces={[sampleWs]}
        hosts={null}
        session=""
        notify={() => {}}
        onSelectWorkspace={() => {}}
        onClose={() => {}}
      />
    );
    try {
      const aside = r.host.querySelector<HTMLElement>('[data-testid="workspace-panel"]');
      assert.ok(aside, "workspace panel aside should render");
      assert.ok(aside.hasAttribute("data-no-safe-top"), "aside must disable duplicate top safe-area inset");
      assert.equal(aside.querySelector("header"), null, "panel header must not use bare <header> that double-applies safe-area");
      assert.ok(aside.querySelector('[data-panel-header]'), "shared PanelHeader must render");
      assert.ok(aside.querySelector('[data-testid="ws-fact-access"]'));
      assert.ok(aside.querySelector('[data-testid="ws-open-sharing"]'));
      assert.ok(aside.querySelector('[data-testid="ws-open-jobs"]'));
    } finally {
      await r.unmount();
    }
  });
});

describe("structured sync diagnostics, stale debounce, and interactive popover", () => {
  const hosts = (over: Partial<WorkspaceHosts> = {}): WorkspaceHosts => ({
    workspace: "ws-alpha",
    sync_policy: "synced",
    owner: "u1",
    default_host: "dev-1",
    hub_offline: false,
    hosts: [],
    ...over,
  });

  it("treats peers_offline as calm synced, debounces transient drops into amber stale, and reserves hard red for actionable failures", () => {
    const nowSec = 1_800_000_000;
    const peersOfflineStatus: SyncStatus = {
      ok: true,
      phase: "synced",
      hub_connected: true,
      synced_count: 1,
      total_count: 1,
      workspaces: {
        "ws-alpha": {
          state: "synced",
          reason_code: "peers_offline",
          last_ok_at: nowSec - 120,
          retryable: false,
          affected_devices: [{ device_id: "dev-mainpc", label: "mainpc", online: false, state: "offline" }],
        },
      },
    };
    assert.equal(wsSyncBadge(sampleWs, hosts(), peersOfflineStatus).kind, "none");
    const diag = wsSyncDiagnostic(sampleWs, hosts(), peersOfflineStatus, nowSec);
    assert.equal(diag.severity, "ok");
    assert.equal(diag.reasonCode, "peers_offline");
    assert.equal(diag.retryable, false);
    assert.equal(diag.affectedDevices.length, 1);

    const transientStatus: SyncStatus = {
      ok: true,
      phase: "offline",
      hub_connected: false,
      synced_count: 0,
      total_count: 1,
      workspaces: {
        "ws-alpha": {
          state: "offline",
          reason_code: "transient_network",
          last_ok_at: nowSec - 30,
          retryable: true,
        },
      },
    };
    assert.equal(wsSyncBadge(sampleWs, hosts(), transientStatus).kind, "stale");
    assert.equal(wsSyncDiagnostic(sampleWs, hosts(), transientStatus, nowSec).severity, "stale");

    const authStatus: SyncStatus = {
      ok: true,
      phase: "error",
      hub_connected: true,
      synced_count: 0,
      total_count: 1,
      workspaces: {
        "ws-alpha": {
          state: "error",
          reason_code: "auth_failed",
          error: "HTTP 401 unauthorized",
          retryable: false,
        },
      },
    };
    assert.equal(wsSyncBadge(sampleWs, hosts(), authStatus).kind, "offline");
    const authDiag = wsSyncDiagnostic(sampleWs, hosts(), authStatus, nowSec);
    assert.equal(authDiag.severity, "error");
    assert.equal(authDiag.reasonCode, "auth_failed");
    assert.equal(authDiag.retryable, false);
  });

  it("renders SyncDiagnosticPopover with cause, affected devices, working retry, and deep links", async () => {
    const retried: string[] = [];
    const opened: Array<[string, string]> = [];
    let closed = 0;
    const r = await render(
      <SyncDiagnosticPopover
        workspaceId="ws-alpha"
        workspaceLabel="Agent Test"
        diagnostic={{
          severity: "stale",
          reasonCode: "peers_offline",
          summary: "Waiting for other devices",
          detail: "Other paired devices are currently offline.",
          lastOkAt: Math.floor(Date.now() / 1000) - 90,
          affectedDevices: [
            { device_id: "dev-1", label: "mainpc", online: false, state: "offline" },
            { device_id: "dev-2", label: "macbook", online: false, state: "offline", pending_ops: 2 },
          ],
          retryable: true,
        }}
        onRetry={async (id) => { retried.push(id); }}
        onOpenSection={(id, sec) => opened.push([id, sec])}
        onClose={() => { closed += 1; }}
      />
    );
    try {
      const pop = r.host.querySelector('[data-testid="sync-diagnostic-popover"]');
      assert.equal(pop?.getAttribute("data-reason-code"), "peers_offline");
      assert.equal(r.host.textContent?.includes("peers_offline"), false, "internal snake_case token must not render visibly");
      assert.ok(r.host.textContent?.includes("Waiting for other devices"));
      assert.ok(r.host.textContent?.includes("mainpc"));
      assert.ok(r.host.textContent?.includes("macbook"));

      await act(async () => {
        r.host.querySelector<HTMLButtonElement>('[data-testid="sync-diag-retry"]')?.click();
      });
      assert.deepEqual(retried, ["ws-alpha"]);

      await act(async () => {
        r.host.querySelector<HTMLButtonElement>('[data-testid="sync-diag-devices"]')?.click();
        r.host.querySelector<HTMLButtonElement>('[data-testid="sync-diag-jobs"]')?.click();
      });
      assert.deepEqual(opened, [["ws-alpha", "sharing"], ["ws-alpha", "jobs"]]);
      assert.equal(closed, 2);
    } finally {
      await r.unmount();
    }
  });
});
