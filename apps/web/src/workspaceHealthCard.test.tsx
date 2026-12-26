import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { KlankerInstance } from "./types/klanker.ts";
import { WorkspaceHealthCard, type SurfaceHealthPayload } from "./components/WorkspaceHealthCard.tsx";
import { clearSWRCache } from "./services/swrCache.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "alpha",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const basePayload: SurfaceHealthPayload = {
  ok: true,
  workspace: "alpha",
  healthy: true,
  hash: "abc123",
  entry_count: 4,
  error_count: 0,
  warning_count: 0,
  rules_budget: {
    lines: 4,
    max_lines: 30,
    chars: 120,
    max_chars: 1000,
  },
  quarantined: [],
  skill_warnings: [],
  issues: [],
};

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stubFetch(handler: (url: string) => Response | Promise<Response>) {
  const calls: string[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push(url);
    return handler(url);
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(el);
  });
  return {
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const settle = async (ms = 30) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

async function waitFor(check: () => boolean, timeoutMs = 1000): Promise<boolean> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) return false;
    await settle(15);
  }
  return true;
}

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

describe("WorkspaceHealthCard", () => {
  it("renders a healthy compact card with rules budget and no quarantined list", async () => {
    const fx = stubFetch((url) => {
      assert.ok(url.includes("/v1/klanker/surface/health?workspace=alpha"));
      return jsonRes(basePayload);
    });
    const rendered = await renderInDom(<WorkspaceHealthCard instance={inst} workspace="alpha" />);
    try {
      assert.equal(await waitFor(() => !!document.querySelector('[data-testid="workspace-health-card"]')), true);
      const text = document.body.textContent || "";
      assert.ok(text.includes("Workspace health"));
      assert.ok(text.includes("Healthy"));
      assert.ok((document.querySelector('[data-testid="health-rules-budget"]')?.textContent || "").includes("4/30 lines"));
      assert.equal(document.querySelector('[data-testid="health-quarantined-list"]'), null);
    } finally {
      rendered.unmount();
      fx.restore();
    }
  });

  it("renders degradation details, quarantined paths, skill warnings, and truncation", async () => {
    const degraded: SurfaceHealthPayload = {
      ...basePayload,
      healthy: false,
      warning_count: 1,
      rules_budget: { ...basePayload.rules_budget!, truncated: true },
      quarantined: ["skills/bad/SKILL.md"],
      skill_warnings: [{
        code: "skill-frontmatter",
        severity: "warning",
        path: "skills/bad/SKILL.md",
        message: "missing frontmatter",
      }],
    };
    const fx = stubFetch(() => jsonRes(degraded));
    const rendered = await renderInDom(<WorkspaceHealthCard instance={inst} workspace="alpha" />);
    try {
      assert.equal(await waitFor(() => !!document.querySelector('[data-testid="workspace-health-card"]')), true);
      const text = document.body.textContent || "";
      assert.ok(text.includes("Needs attention"));
      assert.ok((document.querySelector('[data-testid="health-quarantined-list"]')?.textContent || "").includes("skills/bad/SKILL.md"));
      assert.ok((document.querySelector('[data-testid="health-skill-warnings"]')?.textContent || "").includes("missing frontmatter"));
      assert.ok((document.querySelector('[data-testid="health-rules-budget"]')?.textContent || "").includes("Rules truncated in fast turns"));
    } finally {
      rendered.unmount();
      fx.restore();
    }
  });

  it("renders nothing when an older relay answers 404", async () => {
    const fx = stubFetch(() => jsonRes({ error: "not found" }, 404));
    const rendered = await renderInDom(<WorkspaceHealthCard instance={inst} workspace="alpha" />);
    try {
      assert.equal(await waitFor(() => fx.calls.length > 0), true);
      await settle(80);
      assert.equal(document.querySelector('[data-testid="workspace-health-card"]'), null);
      assert.equal((document.body.textContent || "").trim(), "");
    } finally {
      rendered.unmount();
      fx.restore();
    }
  });
});
