import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { CheckpointCard, type CheckpointAction } from "./components/CheckpointCard.tsx";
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
      for (const action of ["continue", "finish"] as const) {
        await click(document.querySelector(`[data-testid="checkpoint-action-${action}"]`));
      }
      assert.deepEqual(actions, ["continue", "finish"]);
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
    } finally {
      r.unmount();
    }
  });
});
