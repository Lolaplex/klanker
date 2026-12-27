import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ToolTimeline, applyLiveTurnEvent, type TimelineStep } from "./components/ToolTimeline";

test("the todo list of an agent is one row and shows its latest state while the timeline is closed", () => {
  let steps: TimelineStep[] = [];
  for (const list of ["→ red\n○ blue", "✓ red\n→ blue"]) {
    steps = applyLiveTurnEvent(steps, { type: "tool_end", id: "plan", tool: "todo_list", ok: true, result_preview: list });
  }
  assert.equal(steps.length, 1);
  const html = renderToStaticMarkup(<ToolTimeline steps={steps} />);
  assert.ok(html.includes("✓ red\n→ blue"));
  assert.ok(!html.includes("○ blue"));
});
