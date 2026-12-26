import "../testing/domSetup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { OrchestratorWorkspacesView } from "./OrchestratorWorkspacesView.tsx";
import type { WorkspaceRow } from "../types/klanker";
import type { WsBadge } from "../wsTree";

const lsStore = new Map<string, string>();
if (!globalThis.localStorage) {
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (k: string) => lsStore.get(k) ?? null,
      setItem: (k: string, v: string) => void lsStore.set(k, String(v)),
      removeItem: (k: string) => void lsStore.delete(k),
      clear: () => lsStore.clear(),
    },
    configurable: true,
  });
}

const noop = () => {};

const badge: WsBadge = { kind: "synced" as WsBadge["kind"], count: 0, tooltip: "synced" };
const badgeOf = () => ({ kind: "none", count: 0, tooltip: "" }) as WsBadge;
void badge;

function ws(id: string, extra: Partial<WorkspaceRow> = {}): WorkspaceRow {
  return { id, label: `WS ${id}`, ...extra };
}

function renderView(overrides: Partial<Parameters<typeof OrchestratorWorkspacesView>[0]> = {}): string {
  return renderToStaticMarkup(
    <OrchestratorWorkspacesView
      workspaces={[ws("home", { is_home: true }), ws("proj"), ws("shared")]}
      activeWsId="proj"
      badgeOf={badgeOf}
      onSwitchWorkspace={noop}
      onOpenSettings={noop}
      onShareWorkspace={noop}
      onDeleteWorkspace={noop}
      onNewWorkspace={noop}
      onJoinWorkspace={noop}
      {...overrides}
    />,
  );
}

test("renders header, New and Join buttons", () => {
  const html = renderView();
  assert.match(html, /data-testid="orchestrator-workspaces-view"/);
  assert.match(html, /data-testid="ws-view-new"/);
  assert.match(html, /data-testid="ws-view-join"/);
  assert.match(html, /New workspace/);
  assert.match(html, /Join workspace/);
});

test("renders one card per workspace with active indicator only on the active one", () => {
  const html = renderView();
  for (const id of ["home", "proj", "shared"]) {
    assert.match(html, new RegExp(`data-testid="ws-view-card-${id}"`));
  }
  // Active pill on the active workspace only; Select button on inactive ones.
  assert.match(html, /data-testid="ws-view-select-home"/);
  assert.match(html, /data-testid="ws-view-select-shared"/);
  assert.ok(!html.includes('data-testid="ws-view-select-proj"'));
  assert.match(html, />active</i);
});

test("renders settings, share and delete buttons per workspace", () => {
  const html = renderView();
  for (const id of ["home", "proj", "shared"]) {
    assert.match(html, new RegExp(`data-testid="ws-view-settings-${id}"`));
    assert.match(html, new RegExp(`data-testid="ws-view-share-${id}"`));
    assert.match(html, new RegExp(`data-testid="ws-view-delete-${id}"`));
  }
  assert.match(html, /aria-label="Workspace settings"/);
});

test("delete button is disabled on the home workspace only", () => {
  const html = renderView();
  const homeDelete = html.match(/<button[^>]*data-testid="ws-view-delete-home"[^>]*>/)?.[0] ?? "";
  const projDelete = html.match(/<button[^>]*data-testid="ws-view-delete-proj"[^>]*>/)?.[0] ?? "";
  assert.match(homeDelete, /\sdisabled(?:="")?(?=[ >])/);
  assert.ok(!/\sdisabled(?:="")?(?=[ >])/.test(projDelete));
});

test("share and delete buttons are omitted when handlers are not provided", () => {
  const html = renderView({ onShareWorkspace: undefined, onDeleteWorkspace: undefined });
  assert.ok(!html.includes("ws-view-share-"));
  assert.ok(!html.includes("ws-view-delete-"));
  assert.match(html, /ws-view-settings-proj/);
});
