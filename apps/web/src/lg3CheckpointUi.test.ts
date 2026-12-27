import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { readFileSync } from "node:fs";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { AgentModePicker } from "./components/AgentModePicker.tsx";
import { CheckpointCard, CHECKPOINT_ACTION_TEXT, type CheckpointAction } from "./components/CheckpointCard.tsx";
import {
  applyUnboundedPayload,
  readUnbounded,
  TURN_MODES,
  writeUnbounded,
} from "./services/turnMode.ts";
import { applyTurnTelemetry } from "./turnStream.ts";

async function renderInDom(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    host,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const flush = async (ms = 30) => act(async () => new Promise((res) => setTimeout(res, ms)));

async function click(el: Element | null) {
  assert.ok(el, "click target missing");
  await act(async () => {
    (el as HTMLElement).dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  window.localStorage.clear();
  document.body.innerHTML = "";
});

describe("LG-3 checkpoint and compaction turn telemetry", () => {
  it("projects checkpoint SSE frames onto the active assistant turn without cloning repeated state", () => {
    const base = { id: "assistant-1", content: "working" } as {
      id: string;
      content: string;
      checkpoint?: { round: number; quantum: number; stall_score: number; progress_rounds: number; status: string };
      compaction_count?: number;
    };
    const frame = {
      type: "checkpoint",
      round: 30,
      quantum: 10,
      stall_score: 0,
      progress_rounds: 25,
      status: "extending",
    };
    const updated = applyTurnTelemetry(base, frame);
    assert.notEqual(updated, base);
    assert.deepEqual(updated.checkpoint, {
      round: 30,
      quantum: 10,
      stall_score: 0,
      progress_rounds: 25,
      status: "extending",
    });
    assert.equal(updated.content, "working");

    const repeated = applyTurnTelemetry(updated, { ...frame });
    assert.equal(repeated, updated, "an unchanged checkpoint must preserve object identity so memoized bubbles skip re-rendering");
  });

  it("counts compaction SSE frames on the same turn and keeps the latest checkpoint attached", () => {
    const start = applyTurnTelemetry({ id: "assistant-1" }, {
      type: "checkpoint",
      round: 30,
      quantum: 10,
      stall_score: 1,
      progress_rounds: 25,
      status: "extending",
    });
    const once = applyTurnTelemetry(start, {
      type: "compaction",
      tier: 1,
      before_tokens: 12_000,
      after_tokens: 6_000,
      messages_compacted: 9,
    });
    assert.equal(once.compaction_count, 1);
    assert.equal(once.checkpoint?.round, 30);
    const twice = applyTurnTelemetry(once, {
      type: "compaction",
      tier: 2,
      before_tokens: 11_000,
      after_tokens: 5_500,
      messages_compacted: 7,
    });
    assert.equal(twice.compaction_count, 2);
    assert.equal(twice.checkpoint?.status, "extending");

    const malformed = applyTurnTelemetry(twice, { type: "compaction" });
    assert.equal(malformed, twice, "malformed compaction frames must not paint phantom telemetry");
  });
});

describe("LG-3 CheckpointCard", () => {
  it("renders the extending state as a quiet collapsible pill with compaction count", async () => {
    const r = await renderInDom(React.createElement(CheckpointCard, {
      checkpoint: { round: 30, quantum: 10, stall_score: 0, progress_rounds: 25, status: "extending" },
      compactionCount: 1,
    }));
    try {
      const pill = document.querySelector('[data-testid="checkpoint-pill"]');
      assert.ok(pill, "extending checkpoint must render as a timeline pill");
      assert.equal(pill.tagName.toLowerCase(), "details", "pill must be natively collapsible");
      const text = pill.textContent || "";
      assert.ok(text.includes("Round 30"));
      assert.ok(text.includes("Progress OK"));
      assert.ok(text.includes("Auto-extending"));
      assert.ok(text.includes("Compacted 1x"));
      assert.equal(document.querySelector('[data-testid="checkpoint-action-continue"]'), null, "auto-extending pill must not interrupt with actions");
    } finally {
      r.unmount();
    }
  });

  it("renders interactive checkin actions and emits one-click steering choices", async () => {
    const actions: CheckpointAction[] = [];
    const r = await renderInDom(React.createElement(CheckpointCard, {
      checkpoint: { round: 40, quantum: 10, stall_score: 0, progress_rounds: 31, status: "checkin" },
      compactionCount: 2,
      onAction: (action) => { actions.push(action); },
    }));
    try {
      const card = document.querySelector('[data-testid="checkpoint-card"]');
      assert.ok(card, "checkin checkpoint must render an inline action card");
      assert.ok((card.textContent || "").includes("Compacted 2x"));
      const labels = [...document.querySelectorAll('[data-testid^="checkpoint-action-"]')].map((el) => (el.textContent || "").trim());
      assert.deepEqual(labels, ["Weiter (+Quantum)", "Durcharbeiten", "Abschließen"]);
      for (const action of ["continue", "unbounded", "finish"] as const) {
        await click(document.querySelector(`[data-testid="checkpoint-action-${action}"]`));
      }
      assert.deepEqual(actions, ["continue", "unbounded", "finish"]);
      assert.ok(CHECKPOINT_ACTION_TEXT.unbounded.toLowerCase().includes("durcharbeiten"));
      assert.ok(CHECKPOINT_ACTION_TEXT.finish.toLowerCase().includes("stop cleanly"));
    } finally {
      r.unmount();
    }
  });

  it("uses stall_score >= 2 as an interactive checkpoint even when the governor still says extending", async () => {
    const r = await renderInDom(React.createElement(CheckpointCard, {
      checkpoint: { round: 41, quantum: 10, stall_score: 2, progress_rounds: 31, status: "extending" },
      onAction: () => {},
    }));
    try {
      assert.ok(document.querySelector('[data-testid="checkpoint-card"]'), "high stall score must escalate the pill into an action card");
      assert.ok(document.querySelector('[data-testid="checkpoint-action-unbounded"]'));
    } finally {
      r.unmount();
    }
  });
});

describe("LG-3 unbounded Durcharbeiten control", () => {
  it("adds an independent long-horizon row to the agent-mode menu without replacing execution modes", async () => {
    const changes: boolean[] = [];
    const r = await renderInDom(React.createElement(AgentModePicker, {
      modes: [...TURN_MODES],
      value: "auto",
      onChange: () => {},
      unbounded: false,
      onUnboundedChange: (enabled) => changes.push(enabled),
    }));
    try {
      await click(document.querySelector('[data-testid="agent-mode-trigger"]'));
      await flush();
      const menu = document.querySelector('[data-testid="agent-mode-menu"]');
      assert.ok(menu, "mode menu did not open");
      for (const mode of TURN_MODES) {
        assert.ok(menu.querySelector(`[data-testid="agent-mode-row-${mode}"]`), `execution mode ${mode} missing`);
      }
      const row = menu.querySelector('[data-testid="agent-mode-row-unbounded"]') as HTMLButtonElement | null;
      assert.ok(row, "Durcharbeiten row missing");
      assert.ok((row.textContent || "").includes("Work through"), "the unbounded row must expose its visible label to the user");
      assert.equal(row.getAttribute("aria-pressed"), "false");
      await click(row);
      assert.deepEqual(changes, [true]);
    } finally {
      r.unmount();
    }
  });

  it("persists Durcharbeiten and projects exactly unbounded:true into the turn payload", () => {
    writeUnbounded(true);
    assert.equal(readUnbounded(), true);
    const body = applyUnboundedPayload({ text: "keep going", run: "run-lg3", turn_mode: "auto" as const });
    assert.equal(body.unbounded, true);
    assert.equal(body.text, "keep going");
    assert.equal(body.turn_mode, "auto");

    writeUnbounded(false);
    const bounded = applyUnboundedPayload({ text: "bounded", run: "run-lg3", turn_mode: "auto" as const });
    assert.equal("unbounded" in bounded, false, "disabled mode must leave older-relay payloads byte-identical");

    const app = readFileSync("src/App.tsx", "utf-8");
    assert.ok(app.includes("sendBody = applyUnboundedPayload(sendBody)"), "live turn POST path must use the tested unbounded payload projection");
  });
});
