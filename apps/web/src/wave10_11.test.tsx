import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import OpenUiBlock, { parseOpenUi, type OpenUiAction } from "./components/OpenUiBlock.tsx";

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
