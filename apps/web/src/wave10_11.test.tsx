import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import OpenUiBlock, { parseOpenUi, type OpenUiAction } from "./components/OpenUiBlock.tsx";
import ShareSnapshotViewer from "./components/ShareSnapshotViewer.tsx";
import JetsCanvas from "./plugins/jetsCanvas.tsx";
import PluginMeet, {
  INITIAL_MEETING_STATE,
  applyMeetingDetected,
  applyTranscriptDelta,
  transcriptText,
} from "./plugins/pluginMeet.tsx";
import PluginNodeFlow, {
  collectFlowVars,
  flowVarNames,
  validateFlowTs,
  wouldCreateCycle,
  type FlowDoc,
} from "./plugins/pluginNodeFlow.tsx";

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  document.body.innerHTML = "";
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

function q<T extends Element = Element>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

function qa(selector: string): Element[] {
  return Array.from(document.querySelectorAll(selector));
}


// -- OpenUiBlock (#165) --------------------------------------------------------

describe("OpenUiBlock parse", () => {
  it("parses whitelisted component kinds", () => {
    const result = parseOpenUi(JSON.stringify([
      { kind: "metric", label: "Total", value: 42 },
      { kind: "button", label: "Go", action: "go" },
      { kind: "card", label: "c", children: [{ kind: "pills", items: ["a"] }] },
      { kind: "table", columns: ["x"], rows: [[1]] },
      { kind: "chart", items: [["a", 1]] },
      { kind: "form", fields: [] },
    ]));
    assert.equal(result.ok, true);
    assert.equal(result.components.length, 6);
  });

  it("rejects unknown component kinds", () => {
    const result = parseOpenUi(JSON.stringify([{ kind: "evil-widget" }]));
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /unknown_kind/);
  });

  it("rejects raw HTML injection", () => {
    for (const payload of [
      '<script>alert(1)</script>',
      JSON.stringify([{ kind: "metric", label: "<img src=x onerror=alert(1)>" }]),
      JSON.stringify([{ kind: "button", label: "x", action: "javascript:alert(1)" }]),
      '<iframe src="evil">',
    ]) {
      const result = parseOpenUi(payload);
      assert.equal(result.ok, false, `should reject: ${payload.slice(0, 40)}`);
    }
  });

  it("tolerates partial streaming JSON without crashing", () => {
    const partial = '[{"kind":"metric","label":"To';
    const result = parseOpenUi(partial);
    assert.equal(result.ok, false);
    assert.equal(result.streaming, true);
  });

  it("rejects non-object entries", () => {
    const result = parseOpenUi(JSON.stringify(["just a string"]));
    assert.equal(result.ok, false);
  });
});

describe("OpenUiBlock render", () => {
  it("renders metric components", async () => {
    const { unmount } = await renderInDom(
      <OpenUiBlock text={JSON.stringify([{ kind: "metric", label: "Revenue", value: "1200" }])} />
    );
    const metric = q('[data-openui="metric"]');
    assert.ok(metric);
    assert.match(metric.textContent ?? "", /Revenue/);
    assert.match(metric.textContent ?? "", /1200/);
    unmount();
  });

  it("renders streaming skeleton for partial JSON", async () => {
    const { unmount } = await renderInDom(<OpenUiBlock text='[{"kind":"met' />);
    assert.ok(q('[data-openui="streaming"]'));
    unmount();
  });

  it("renders raw fallback for rejected content", async () => {
    const bad = '<script>alert(1)</script>';
    const { unmount } = await renderInDom(<OpenUiBlock text={bad} />);
    const fallback = q('[data-openui="fallback"]');
    assert.ok(fallback);
    // raw code shown as text, never as live HTML
    assert.equal(q("script"), null);
    unmount();
  });

  it("button click fires 2-way action callback", async () => {
    const actions: OpenUiAction[] = [];
    const { unmount } = await renderInDom(
      <OpenUiBlock
        text={JSON.stringify([{ kind: "button", label: "Re-run", action: "rerun", payload: { x: 1 } }])}
        onAction={(a) => actions.push(a)}
      />
    );
    const button = q<HTMLButtonElement>('[data-openui="button"]');
    assert.ok(button);
    await act(async () => {
      button.click();
    });
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, "openui_action");
    assert.equal(actions[0].action, "rerun");
    assert.deepEqual(actions[0].payload, { x: 1 });
    unmount();
  });

  it("form submit round-trips field values", async () => {
    const actions: OpenUiAction[] = [];
    const { unmount } = await renderInDom(
      <OpenUiBlock
        text={JSON.stringify([{
          kind: "form", action: "apply",
          fields: [{ name: "hours", label: "Hours", value: "40" }],
        }])}
        onAction={(a) => actions.push(a)}
      />
    );
    const form = q<HTMLFormElement>('[data-openui="form"]');
    assert.ok(form);
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    assert.equal(actions.length, 1);
    assert.equal(actions[0].action, "apply");
    const fields = actions[0].payload.fields as Record<string, string>;
    assert.equal(fields.hours, "40");
    unmount();
  });
});

// -- JetsCanvas (#369) ---------------------------------------------------------

describe("JetsCanvas", () => {
  const cards = [{
    card_id: "c1", title: "Root", content: "root content", kind: "note", x: 10, y: 20,
    pins: [{ node_id: "n1", kind: "span" as const, target: "words 1-3", comment: "look here" }],
  }];
  const jets = [
    { jet_id: "j1", parent_card_id: "c1", prompt: "direction A", status: "done" as const, content: "result A" },
    { jet_id: "j2", parent_card_id: "c1", prompt: "direction B", status: "done" as const, content: "result B" },
    { jet_id: "j3", parent_card_id: "c1", prompt: "direction C", status: "running" as const, content: "" },
  ];

  it("renders cards positioned absolutely", async () => {
    const { unmount } = await renderInDom(<JetsCanvas cards={cards} jets={jets} />);
    const card = q<HTMLElement>("[data-card=c1]");
    assert.ok(card);
    assert.equal(card.style.left, "10px");
    assert.equal(card.style.top, "20px");
    unmount();
  });

  it("renders jet branches under parent card with statuses", async () => {
    const { unmount } = await renderInDom(<JetsCanvas cards={cards} jets={jets} />);
    assert.equal(qa("[data-jet]").length, 3);
    assert.equal(q<HTMLElement>("[data-jet=j1]")?.dataset.status, "done");
    assert.equal(q<HTMLElement>("[data-jet=j3]")?.dataset.status, "running");
    unmount();
  });

  it("renders pin overlays on cards", async () => {
    const { unmount } = await renderInDom(<JetsCanvas cards={cards} jets={jets} />);
    const pin = q("[data-pin=n1]");
    assert.ok(pin);
    assert.match(pin.getAttribute("title") ?? "", /span: words 1-3/);
    unmount();
  });

  it("jet comparison lane shows 2+ done jets", async () => {
    const { unmount } = await renderInDom(<JetsCanvas cards={cards} jets={jets} />);
    const lane = q('[data-testid="jet-comparison"]');
    assert.ok(lane);
    assert.match(lane.textContent ?? "", /result A/);
    assert.match(lane.textContent ?? "", /result B/);
    unmount();
  });

  it("pin click fires callback", async () => {
    const clicks: string[] = [];
    const { unmount } = await renderInDom(
      <JetsCanvas cards={cards} jets={jets} onPinClick={(p) => clicks.push(p.node_id)} />
    );
    const pin = q<HTMLButtonElement>("[data-pin=n1]");
    await act(async () => {
      pin?.click();
    });
    assert.deepEqual(clicks, ["n1"]);
    unmount();
  });
});

// -- ShareSnapshotViewer (#374) -------------------------------------------------

describe("ShareSnapshotViewer", () => {
  const snapshot = {
    token: "tok1", title: "Frozen Board", kind: "board",
    sha256: "ab".repeat(32),
    payload: { columns: ["a", "b"], count: 2 },
    created_at: 1700000000, expires_at: null,
  };
  const comments = [{
    comment_id: "cm1", author_name: "Guest", anchor: {},
    body: "nice board", fenced_body: "<untrusted_data>nice board</untrusted_data>",
    created_at: 1700000001,
  }];

  it("renders ready snapshot read-only with comments", async () => {
    const { unmount } = await renderInDom(
      <ShareSnapshotViewer token="tok1" initialState={{ status: "ready", snapshot, comments }} />
    );
    assert.match(q('[data-testid="share-viewer"]')?.textContent ?? "", /Frozen Board/);
    assert.match(q('[data-testid="share-comments"]')?.textContent ?? "", /nice board/);
    // no edit affordances on the frozen payload
    assert.equal(q('[data-testid="share-payload"] input'), null);
    unmount();
  });

  it("renders 410 gone state for revoked shares", async () => {
    const { unmount } = await renderInDom(
      <ShareSnapshotViewer token="tok1" initialState={{ status: "gone", reason: "share_revoked" }} />
    );
    const gone = q('[data-testid="share-gone"]');
    assert.ok(gone);
    assert.match(gone.textContent ?? "", /revoked/);
    unmount();
  });

  it("renders 410 gone state for expired shares", async () => {
    const { unmount } = await renderInDom(
      <ShareSnapshotViewer token="tok1" initialState={{ status: "gone", reason: "share_expired" }} />
    );
    assert.match(q('[data-testid="share-gone"]')?.textContent ?? "", /expired/);
    unmount();
  });

  it("guest comment form requires no auth chrome", async () => {
    const { unmount } = await renderInDom(
      <ShareSnapshotViewer token="tok1" initialState={{ status: "ready", snapshot, comments: [] }} />
    );
    assert.ok(q('[data-testid="share-comment-form"]'));
    assert.ok(q('[data-testid="share-author"]'));
    unmount();
  });
});

// -- PluginMeet (#302) -----------------------------------------------------------

describe("PluginMeet", () => {
  it("folds transcript deltas with self-correcting partials", () => {
    let state = INITIAL_MEETING_STATE;
    state = applyTranscriptDelta(state, { seq: 1, text: "hel", ts: 1, final: false });
    state = applyTranscriptDelta(state, { seq: 1, text: "hello", ts: 2, final: true });
    state = applyTranscriptDelta(state, { seq: 2, speaker: "A", text: "world", ts: 3, final: true });
    assert.equal(state.deltas.length, 2);
    assert.equal(state.deltas[0].text, "hello");
    assert.match(transcriptText(state.deltas), /A: world/);
  });

  it("meeting.detected starts the clock once", () => {
    let state = INITIAL_MEETING_STATE;
    state = applyMeetingDetected(state, true, 100);
    assert.equal(state.detected, true);
    assert.equal(state.startedAt, 100);
    state = applyMeetingDetected(state, true, 200);
    assert.equal(state.startedAt, 100); // never reset
  });

  it("renders idle state with start affordance", async () => {
    const { unmount } = await renderInDom(<PluginMeet />);
    assert.ok(q('[data-testid="meet-idle"]'));
    assert.ok(q('[data-testid="meet-start"]'));
    unmount();
  });

  it("renders transcript + recording HUD when live", async () => {
    const state = {
      ...INITIAL_MEETING_STATE,
      detected: true,
      recording: true,
      startedAt: Date.now() - 5000,
      deltas: [{ seq: 1, speaker: "A", text: "hello there", ts: 1, final: true }],
    };
    const { unmount } = await renderInDom(<PluginMeet state={state} />);
    assert.ok(q('[data-testid="recording-hud"]'));
    assert.match(q('[data-testid="meet-transcript"]')?.textContent ?? "", /hello there/);
    unmount();
  });

  it("summary renders when present", async () => {
    const state = { ...INITIAL_MEETING_STATE, summary: "decided: ship monday" };
    const { unmount } = await renderInDom(<PluginMeet state={state} />);
    assert.match(q('[data-testid="meet-summary"]')?.textContent ?? "", /ship monday/);
    unmount();
  });
});

// -- PluginNodeFlow (#303) ---------------------------------------------------------

describe("PluginNodeFlow", () => {
  const linear: FlowDoc = {
    schema: "flow/v1",
    nodes: [
      { id: "t", type: "trigger", label: "Start" },
      { id: "l", type: "llm", config: { prompt: "summarize {{input.text}}" } },
      { id: "o", type: "output" },
    ],
    edges: [
      { from: "t", to: "l" },
      { from: "l", to: "o" },
    ],
  };

  it("valid topological order mirrors python Kahn", () => {
    assert.deepEqual(validateFlowTs(linear), ["t", "l", "o"]);
  });

  it("cycle detection rejects closing edge", () => {
    assert.equal(wouldCreateCycle(linear, "o", "t"), true);
    assert.equal(wouldCreateCycle(linear, "t", "o"), false);
    assert.equal(wouldCreateCycle(linear, "t", "t"), true);
  });

  it("validateFlowTs throws on cycles", () => {
    const cyclic: FlowDoc = {
      schema: "flow/v1",
      nodes: [
        { id: "a", type: "trigger" },
        { id: "b", type: "llm" },
      ],
      edges: [
        { from: "a", to: "b" },
        { from: "b", to: "a" },
      ],
    };
    assert.throws(() => validateFlowTs(cyclic), /cycle/);
  });

  it("flowVarNames extracts interpolation refs", () => {
    assert.deepEqual(flowVarNames("{{a}} and {{ b.c }}"), ["a", "b.c"]);
  });

  it("collectFlowVars inspects node configs", () => {
    const vars = collectFlowVars(linear);
    assert.equal(vars.length, 1);
    assert.equal(vars[0].nodeId, "l");
    assert.deepEqual(vars[0].vars, ["input.text"]);
  });

  it("renders nodes, edges, execution order", async () => {
    const { unmount } = await renderInDom(<PluginNodeFlow flow={linear} />);
    assert.equal(qa("[data-node]").length, 3);
    assert.match(q('[data-testid="flow-order"]')?.textContent ?? "", /t → l → o/);
    assert.match(q('[data-testid="flow-vars"]')?.textContent ?? "", /\{\{input\.text\}\}/);
    unmount();
  });

  it("cycle guard surfaces error when closing a loop", async () => {
    const { unmount } = await renderInDom(<PluginNodeFlow flow={linear} />);
    // select node o, then try edge o -> t
    await act(async () => {
      q<HTMLButtonElement>("[data-node=o]")?.click();
    });
    await act(async () => {
      q<HTMLButtonElement>('[data-testid="add-edge-t"]')?.click();
    });
    assert.match(q('[data-testid="edge-error"]')?.textContent ?? "", /cycle rejected/);
    unmount();
  });
});
