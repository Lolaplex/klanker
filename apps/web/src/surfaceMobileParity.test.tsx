import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { KlankerInstance, WorkspaceRow } from "./types/klanker.ts";
import { clearSWRCache } from "./services/swrCache.ts";
import { SurfaceShell } from "./components/SurfaceShell.tsx";
import { AgentsSection } from "./components/AgentsSection.tsx";
import { until } from "./testing/until.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const WS = "ws_0458a6092b45";
const LABEL = "mainpc";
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

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

describe("T3 workspace labels", () => {
  it("uses the active workspace label in agent create copy", async () => {
    const rendered = await renderInDom(
      <AgentsSection instance={inst} workspace={WS} workspaces={[{ id: WS, label: LABEL } as WorkspaceRow]} agents={[]} teams={[]} />
    );
    try {
      await act(async () => {
        (document.querySelector("[data-testid='new-agent-btn']") as HTMLButtonElement).click();
      });
      const dialog = await until(() => document.querySelector("[role='dialog']"), "the create agent dialog");
      const workspaceChoice = dialog.querySelector("input[value='workspace']")?.closest("label");
      assert.ok(workspaceChoice?.textContent?.includes(LABEL), "create copy did not use the workspace label");
      assert.ok(!workspaceChoice?.textContent?.includes(WS), "agent create copy exposes the raw workspace id");
    } finally {
      rendered.unmount();
    }
  });

  it("fails loud with the raw id for an unlabelled workspace instead of rendering a blank label", async () => {
    const raw = "ws_unlabelled123";
    const rendered = await renderInDom(<AgentsSection instance={inst} workspace={raw} workspaces={[]} agents={[]} teams={[]} />);
    try {
      await act(async () => {
        (document.querySelector("[data-testid='new-agent-btn']") as HTMLButtonElement).click();
      });
      const dialog = await until(() => document.querySelector("[role='dialog']"), "the create agent dialog");
      const workspaceChoice = dialog.querySelector("input[value='workspace']")?.closest("label");
      assert.ok(workspaceChoice?.textContent?.includes(raw), "unlabelled create copy did not fall back to the raw id");
    } finally {
      rendered.unmount();
    }
  });
});

describe("T3 responsive surface shell", () => {
  it("stacks actions onto their own row below md and removes truncation as a layout dependency", async () => {
    const rendered = await renderInDom(
      <SurfaceShell title="Agents" subtitle="workspace roles plus personal agents" actions={<><button type="button">Refresh</button><button type="button">New Agent</button></>}>
        <div>content</div>
      </SurfaceShell>
    );
    try {
      const layout = document.querySelector("[data-testid='surface-header-layout']") as HTMLElement | null;
      const actions = document.querySelector("[data-testid='surface-action-cluster']") as HTMLElement | null;
      const title = document.querySelector("[data-testid='surface-title-block'] h1") as HTMLElement | null;
      const subtitle = document.querySelector("[data-testid='surface-title-block'] p") as HTMLElement | null;

      assert.ok(layout?.className.includes("flex-col"), "mobile header is not explicitly stacked");
      assert.ok(actions?.className.includes("flex-wrap"), "mobile action cluster cannot wrap within its own row");
      assert.ok(!title?.className.includes("truncate"), "title still depends on truncation");
      assert.ok(!subtitle?.className.includes("truncate"), "subtitle still depends on truncation");
    } finally {
      rendered.unmount();
    }
  });

  it("keeps the desktop md+ single-row title/actions contract", async () => {
    const rendered = await renderInDom(
      <SurfaceShell title="Details" subtitle="mainpc" actions={<button type="button">Refresh</button>}>
        <div>content</div>
      </SurfaceShell>
    );
    try {
      const layout = document.querySelector("[data-testid='surface-header-layout']") as HTMLElement | null;
      const actions = document.querySelector("[data-testid='surface-action-cluster']") as HTMLElement | null;
      assert.ok(layout?.className.includes("md:flex-row"), "desktop header no longer uses one row");
      assert.ok(layout?.className.includes("md:items-center"), "desktop header no longer centers the row");
      assert.ok(layout?.className.includes("md:justify-between"), "desktop header no longer separates title and actions");
      assert.ok(actions?.className.includes("md:flex-nowrap"), "desktop action cluster no longer stays in one row");
      assert.ok(actions?.className.includes("md:shrink-0"), "desktop action cluster no longer keeps its measured width");
    } finally {
      rendered.unmount();
    }
  });
});
