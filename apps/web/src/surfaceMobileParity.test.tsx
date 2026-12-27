import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { KlankerInstance } from "./types/klanker.ts";
import { clearSWRCache } from "./services/swrCache.ts";
import { SurfaceShell } from "./components/SurfaceShell.tsx";
import { SpecialistsTab } from "./components/SpecialistsTab.tsx";
import { MissionsOverview } from "./components/missions/MissionsOverview.tsx";
import { MissionDetail } from "./components/missions/MissionDetail.tsx";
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
const CROSS_WS = "ws_beta12345678";
const CROSS_LABEL = "sidecar";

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

function wireMission(workspace = WS, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mission_id: "m1",
    entity: "mission:m1",
    workspace,
    meta: {
      title: "labeled mission",
      goal: "ship labels",
      status: "active",
      workspace_id: workspace,
      title_locked: false,
      status_locked: false,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-02T00:00:00Z",
    },
    summary: { decisions: [], outcomes: [], open_questions: [], next_action: "" },
    participants: [],
    milestones: [],
    links: [],
    ...over,
  };
}

function missionStub(missions: Record<string, unknown>[]) {
  return stubFetch((url) => {
    if (url.endsWith("/v1/missions/m1")) return jsonRes({ ok: true, mission: missions[0] });
    if (url.includes("/v1/missions?") || url.endsWith("/v1/missions")) return jsonRes({ ok: true, missions });
    if (url.includes("/jobs")) return jsonRes({ ok: true, jobs: [] });
    if (url.includes("/a2a/threads")) return jsonRes({ ok: true, threads: [] });
    return null;
  });
}

const labelOf = (workspaceId: string) => {
  if (workspaceId === WS) return LABEL;
  if (workspaceId === CROSS_WS) return CROSS_LABEL;
  return workspaceId;
};

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

describe("T3 workspace labels", () => {
  it("renders human labels in the missions overview subtitle, active row badge, and cross-workspace row badge", async () => {
    const cross = wireMission(CROSS_WS, {
      mission_id: "m-cross",
      entity: "mission:m-cross",
      meta: { ...(wireMission(CROSS_WS).meta as object), title: "cross mission" },
    });
    const stub = missionStub([wireMission(), cross]);
    const rendered = await renderInDom(
      <MissionsOverview instance={inst} workspace={WS} workspaceLabel={LABEL} workspaceLabelOf={labelOf} />
    );
    try {
      const titleBlock = await until(() => {
        const el = document.querySelector("[data-testid='surface-title-block']");
        return el?.textContent?.includes(LABEL) ? el : null;
      }, "overview subtitle with workspace label");
      assert.ok(titleBlock?.textContent?.includes(LABEL), "overview subtitle did not resolve the active workspace label");
      assert.ok(!titleBlock?.textContent?.includes(WS), "overview subtitle still exposes the raw workspace id");

      const activeBadge = await until(() => {
        const el = document.querySelector("[data-mission-row='m1'] [data-workspace-id]") as HTMLElement | null;
        return el?.textContent === LABEL ? el : null;
      }, "active row badge with workspace label");
      assert.equal(activeBadge?.textContent, LABEL);
      assert.equal(activeBadge?.getAttribute("title"), WS);

      await act(async () => {
        (document.querySelector("[data-testid='mission-all-workspaces']") as HTMLButtonElement).click();
      });
      const crossBadge = await until(() => {
        const el = document.querySelector("[data-mission-row='m-cross'] [data-workspace-id]") as HTMLElement | null;
        return el?.textContent === CROSS_LABEL ? el : null;
      }, "cross-workspace row badge with workspace label");
      assert.equal(crossBadge?.textContent, CROSS_LABEL);
      assert.equal(crossBadge?.getAttribute("title"), CROSS_WS);
      assert.ok(!(document.body.textContent || "").includes(WS), "visible overview copy still contains the active raw workspace id");
      assert.ok(!(document.body.textContent || "").includes(CROSS_WS), "visible overview copy still contains the cross-workspace raw id");
    } finally {
      rendered.unmount();
      stub.restore();
    }
  });

  it("renders human labels in mission detail while preserving the raw id as a debug affordance", async () => {
    const stub = missionStub([wireMission()]);
    const rendered = await renderInDom(
      <MissionDetail instance={inst} workspace={WS} missionId="m1" onBack={() => {}} workspaceLabel={LABEL} workspaceLabelOf={labelOf} />
    );
    try {
      const titleBlock = await until(() => {
        const el = document.querySelector("[data-testid='surface-title-block']");
        return el?.textContent?.includes(LABEL) ? el : null;
      }, "detail subtitle with workspace label");
      assert.ok(titleBlock?.textContent?.includes(LABEL), "detail subtitle did not resolve the workspace label");
      assert.ok(!titleBlock?.textContent?.includes(WS), "detail subtitle still exposes the raw workspace id");

      const badge = document.querySelector("[data-testid='mission-workspace-badge']") as HTMLElement | null;
      assert.equal(badge?.textContent, LABEL);
      assert.equal(badge?.getAttribute("title"), WS);
      assert.equal(badge?.getAttribute("data-workspace-id"), WS);
      assert.ok(!(document.body.textContent || "").includes(WS), "visible detail copy still contains the raw workspace id");
    } finally {
      rendered.unmount();
      stub.restore();
    }
  });

  it("renders the active workspace label in specialists empty state and create copy", async () => {
    const rendered = await renderInDom(
      <SpecialistsTab instance={inst} workspace={WS} workspaceLabel={LABEL} workspaceLabelOf={labelOf} specialists={[]} />
    );
    try {
      await until(
        () => (document.body.textContent || "").includes(`No specialists in ${LABEL} yet.`),
        "specialists empty state with workspace label"
      );
      assert.ok((document.body.textContent || "").includes(`No specialists in ${LABEL} yet.`), "empty state did not use the workspace label");
      assert.ok(!(document.body.textContent || "").includes(WS), "specialists empty state exposes the raw workspace id");

      await act(async () => {
        (document.querySelector("[data-testid='new-specialist-btn']") as HTMLButtonElement).click();
      });
      const dialog = document.querySelector("[role='dialog']");
      assert.ok(dialog?.textContent?.includes(`Workspace — only ${LABEL}`), "create copy did not use the workspace label");
      assert.ok(!dialog?.textContent?.includes(WS), "specialists create copy exposes the raw workspace id");
    } finally {
      rendered.unmount();
    }
  });

  it("fails loud with the raw id for an unlabelled workspace instead of rendering a blank label", async () => {
    const raw = "ws_unlabelled123";
    const rendered = await renderInDom(<SpecialistsTab instance={inst} workspace={raw} specialists={[]} />);
    try {
      await until(
        () => (document.body.textContent || "").includes(`No specialists in ${raw} yet.`),
        "unlabelled empty state with raw id"
      );
      assert.ok((document.body.textContent || "").includes(`No specialists in ${raw} yet.`), "unlabelled empty state did not fall back to the raw id");
      await act(async () => {
        (document.querySelector("[data-testid='new-specialist-btn']") as HTMLButtonElement).click();
      });
      assert.ok(document.querySelector("[role='dialog']")?.textContent?.includes(`Workspace — only ${raw}`), "unlabelled create copy did not fall back to the raw id");
    } finally {
      rendered.unmount();
    }
  });
});

describe("T3 responsive surface shell", () => {
  it("stacks actions onto their own row below md and removes truncation as a layout dependency", async () => {
    const rendered = await renderInDom(
      <SurfaceShell title="Specialists" subtitle="workspace roles plus personal specialists" actions={<><button type="button">Refresh</button><button type="button">New Specialist</button></>}>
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
      <SurfaceShell title="Missions" subtitle="mainpc" actions={<button type="button">Refresh</button>}>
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
