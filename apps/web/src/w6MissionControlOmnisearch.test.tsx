import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { MissionControlPanel } from "./components/MissionControlPanel.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import type { KlankerInstance } from "./types/klanker.ts";
import { clearSWRCache } from "./services/swrCache.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stubFetch(handler: (url: string, init?: RequestInit) => Response | null) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    return handler(url, init) || jsonRes({ ok: true });
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function settle(ms = 80): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  assert.ok(setter, "input value setter missing");
  setter.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

function buttonWithText(text: string): HTMLButtonElement {
  const button = Array.from(document.querySelectorAll("button")).find((candidate) =>
    (candidate.textContent || "").toLowerCase().includes(text.toLowerCase())
  ) as HTMLButtonElement | undefined;
  assert.ok(button, `button missing: ${text}`);
  return button;
}

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

describe("Wave 6 Mission Control", () => {
  it("renders jobs, status badges, A2A summary and cancels an active job", async () => {
    let cancelled = false;
    const jobs = [{
      id: "job-1", status: "running", prompt: "repair the flaky sync lane",
      summary: "draining frames", created_at: "2026-01-01T00:00:00Z", persona: "nova",
    }];
    const stub = stubFetch((url, init) => {
      if (url.includes("/v1/workspaces/alpha/jobs/job-1/cancel") && init?.method !== "GET") {
        cancelled = true;
        jobs[0].status = "cancelled";
        return jsonRes({ ok: true, job: { ...jobs[0], status: "cancelled" } });
      }
      if (url.includes("/v1/workspaces/alpha/jobs")) return jsonRes({ ok: true, workspace: "alpha", jobs });
      if (url.includes("/v1/workspaces/alpha/a2a/threads")) return jsonRes({
        ok: true,
        workspace: "alpha",
        paused: false,
        threads: [
          { conversation_id: "conv-open", status: "pending", subject: "inspect result", messages: [] },
          { conversation_id: "conv-done", status: "done", subject: "done", messages: [] },
        ],
      });
      return null;
    });
    const rendered = await renderInDom(<MissionControlPanel instance={inst} workspace="alpha" />);
    try {
      await settle();
      assert.ok(document.body.textContent?.includes("repair the flaky sync lane"), "job prompt missing");
      assert.ok(document.body.textContent?.includes("running"), "running badge missing");
      assert.ok(document.body.textContent?.includes("1 open thread"), "A2A open count missing");
      assert.ok(document.body.textContent?.includes("live"), "kill-switch state missing");
      await act(async () => {
        buttonWithText("cancel").click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await settle();
      assert.equal(cancelled, true, "cancel endpoint was not called");
      assert.ok(stub.calls.some((call) => call.url.includes("/jobs/job-1/cancel")), "cancel URL missing");
      assert.ok(document.body.textContent?.includes("cancelled"), "cancelled job did not render after refresh");
    } finally {
      rendered.unmount();
      stub.restore();
    }
  });

  it("keeps clean empty states when both planes are empty", async () => {
    const stub = stubFetch((url) => {
      if (url.includes("/v1/workspaces/alpha/jobs")) return jsonRes({ ok: true, jobs: [] });
      if (url.includes("/v1/workspaces/alpha/a2a/threads")) return jsonRes({ ok: true, paused: false, threads: [] });
      return null;
    });
    const rendered = await renderInDom(<MissionControlPanel instance={inst} workspace="alpha" />);
    try {
      await settle();
      assert.ok(document.body.textContent?.includes("no active jobs."), "empty jobs state missing");
      assert.ok(document.body.textContent?.includes("no inter-persona swarm traffic yet."), "empty swarm state missing");
    } finally {
      rendered.unmount();
      stub.restore();
    }
  });
});

describe("Wave 6 Ctrl+K omnisearch", () => {
  it("debounces workspace omnisearch and renders source badges plus snippets", async () => {
    const stub = stubFetch((url) => {
      if (url.includes("/v1/workspaces/alpha/omnisearch")) {
        return jsonRes({ ok: true, results: [
          { source: "memory", title: "Release memory", path: "memory/release", snippet: "mission control ships", score: 0.8 },
          { source: "traces", title: "Trace hit", path: "trace/1", snippet: "run.done", score: 0.3 },
        ] });
      }
      return null;
    });
    const rendered = await renderInDom(
      <CommandPalette open onClose={() => {}} items={[]} instance={inst} workspace="alpha" />
    );
    try {
      await settle(30);
      const input = document.querySelector('input[aria-label="Command search"]') as HTMLInputElement;
      assert.ok(input, "palette input missing");
      await act(async () => setInputValue(input, "re"));
      await settle(20);
      assert.equal(stub.calls.filter((call) => call.url.includes("omnisearch")).length, 0, "search fired without debounce");
      await settle(420);
      const searches = stub.calls.filter((call) => call.url.includes("omnisearch"));
      assert.equal(searches.length, 1, "omnisearch did not fire exactly once");
      assert.ok(searches[0].url.includes("q=re"), "query missing from endpoint");
      assert.ok(document.querySelector('[data-testid="omnisearch-section"]'), "omnisearch section missing");
      assert.ok(document.querySelector('[data-omnisource="memory"]'), "memory source badge missing");
      assert.ok(document.querySelector('[data-omnisource="traces"]'), "traces source badge missing");
      assert.ok(document.body.textContent?.includes("mission control ships"), "snippet missing");
    } finally {
      rendered.unmount();
      stub.restore();
    }
  });

  it("does not search single-character queries", async () => {
    const stub = stubFetch(() => null);
    const rendered = await renderInDom(
      <CommandPalette open onClose={() => {}} items={[]} instance={inst} workspace="alpha" />
    );
    try {
      await settle(30);
      const input = document.querySelector('input[aria-label="Command search"]') as HTMLInputElement;
      await act(async () => setInputValue(input, "r"));
      await settle(320);
      assert.equal(stub.calls.filter((call) => call.url.includes("omnisearch")).length, 0);
      assert.equal(document.querySelector('[data-testid="omnisearch-section"]'), null);
    } finally {
      rendered.unmount();
      stub.restore();
    }
  });
});

describe("Wave 6 SSE poller consolidation", () => {
  it("relaxes fallback polls only while SSE is healthy and invalidates mission state on run events", () => {
    const approvals = readFileSync("src/hooks/useApprovals.ts", "utf-8");
    const instances = readFileSync("src/hooks/useInstances.ts", "utf-8");
    const tree = readFileSync("src/hooks/useSidebarTree.ts", "utf-8");
    const app = readFileSync("src/App.tsx", "utf-8");
    assert.ok(approvals.includes("sseHealthy ? 120_000 : 3_000"), "approval fallback did not relax to 120s");
    assert.ok(instances.includes("sseHealthy ? 120_000 : 8_000"), "instance health fallback did not relax to 120s");
    assert.ok(instances.includes("sseHealthy ? 120_000 : 10_000"), "serve fallback did not relax to 120s");
    assert.ok(tree.includes("sseHealthy ? 120_000 : 30_000"), "sidebar fallback did not relax to 120s");
    assert.ok(app.includes('ev.kind === "run.started" || ev.kind === "run.done"'), "run SSE invalidation missing");
    assert.ok(app.includes('ev.kind === "peer.status"'), "peer.status SSE refresh missing");
    assert.ok(app.includes('"mission-jobs"'), "mission jobs SWR invalidation missing");
  });
});
