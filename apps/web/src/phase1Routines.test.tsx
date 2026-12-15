import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { WsSkillsRoutinesTab } from "./components/WsManageTabs.tsx";
import { api } from "./services/api.ts";
import type { KlankerInstance, RoutineRow } from "./types/klanker.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

async function flush(ms = 30) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe("Phase 1 routines surface", () => {
  it("separates personal/workspace routines and renders run status plus history", async () => {
    const oldSkills = api.listSkills;
    const oldRoutines = api.listRoutines;
    const rows: RoutineRow[] = [
      {
        name: "morning-briefing",
        scope: "user",
        prompt: "brief me",
        cron: "0 8 * * *",
        last_run: { status: "delivered", fired_at: new Date().toISOString(), fired_by: "host-a", reply_summary: "briefing sent" },
        recent_runs: [{ status: "delivered", fired_at: new Date().toISOString(), fired_by: "host-a", reply_summary: "briefing sent" }],
      },
      {
        name: "repo-check",
        scope: "workspace",
        workspace: "alpha",
        prompt: "check repo",
        cron: "0 9 * * *",
        last_run: null,
        recent_runs: [],
      },
    ];
    api.listSkills = async () => [];
    api.listRoutines = async () => rows;
    document.body.innerHTML = "";
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(React.createElement(WsSkillsRoutinesTab, { instance: inst, workspace: "alpha" }));
      });
      await flush(80);
      const text = document.body.textContent || "";
      assert.ok(text.includes("personal"), "personal section missing");
      assert.ok(text.includes("workspace"), "workspace section missing");
      assert.ok(text.includes("morning-briefing"));
      assert.ok(text.includes("repo-check"));
      assert.equal(document.querySelector('[data-testid="routine-last-run-status"]')?.textContent, "delivered");
      assert.ok(document.querySelector('[data-testid="routine-run-history"]'), "run history disclosure missing");
      assert.ok((document.body.textContent || "").includes("host-a"));
      assert.ok(document.querySelector('select[aria-label="routine scope"]'), "personal/workspace creation selector missing");
    } finally {
      act(() => root.unmount());
      host.remove();
      api.listSkills = oldSkills;
      api.listRoutines = oldRoutines;
    }
  });
});
