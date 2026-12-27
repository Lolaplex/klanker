import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { OrchestratorAskDialog } from "./components/OrchestratorAskDialog.tsx";

let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

const candidates = [
  { id: "alpha", label: "Alpha", shared: false },
  { id: "team", label: "Team", shared: true },
];

async function open(onPick: (id: string) => void, onCancel: () => void) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(
    React.createElement(OrchestratorAskDialog, { text: "build the thing", candidates, onPick, onCancel }),
  ));
}

const click = (selector: string) => act(async () => {
  document.querySelector(selector)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
});

test("popup offers every workspace, shared ones included, and returns the pick", async () => {
  const picked: string[] = [];
  await open((id) => picked.push(id), () => {});
  assert.ok(document.querySelector('[role="dialog"]'), "must be a popup, not an inline card");
  assert.ok(document.querySelector('[data-testid="orchestrator-ask-team"] svg'), "shared workspace is not marked");
  await click('[data-testid="orchestrator-ask-team"]');
  assert.deepEqual(picked, ["team"]);
});

test("cancel sends nothing", async () => {
  let cancelled = 0;
  await open(() => assert.fail("picked"), () => { cancelled += 1; });
  await click('[data-testid="orchestrator-ask-cancel"]');
  assert.equal(cancelled, 1);
});

test("an unrouted input never falls back to the visible workspace", () => {
  const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf-8");
  assert.match(app, /if \(!routed && requested !== effectiveSelWs\) \{\s+restoreInput\(\);/);
  assert.match(app, /routed\?\.action === "ask"/);
});
