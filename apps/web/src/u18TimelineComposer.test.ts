import "./testing/domSetup.ts";
import { until } from "./testing/until.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { readFileSync } from "node:fs";
import { applyLiveTurnEvent, groupEventsByTurn, resolveToolLabel, stepsFromSessionEvents, usageFromSessionEvents, usageFromTurnEvent, ToolTimeline } from "./components/ToolTimeline.tsx";
import { formatMessageMetrics } from "./components/ChatConsole.tsx";
import { mentionQuery, slashMatches, SLASH_COMMANDS } from "./components/PowerComposer.tsx";

async function htmlOf(el: React.ReactElement): Promise<string> {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return document.body.innerHTML;
}

describe("U18 ordered tool timeline projection", () => {
  it("keeps historical tool_call/file_edit/llm_call/error rows in trace order", () => {
    const steps = stepsFromSessionEvents([
      { type: "message", ts: "2026-01-01T00:00:00Z" },
      { type: "tool_call", ts: "2026-01-01T00:00:01Z", tool: "read", args: { path: "a" }, status: "ok", duration_ms: 5, result: "ok" },
      { type: "file_edit", ts: "2026-01-01T00:00:02Z", file: "a.ts", lines_added: 3, lines_removed: 1 },
      { type: "llm_call", ts: "2026-01-01T00:00:03Z", model: "m", tokens_in: 10, tokens_out: 4, cost_usd: 0.001 },
      { type: "error", ts: "2026-01-01T00:00:04Z", tool: "write", error: "denied" },
    ] as never);
    assert.deepEqual(steps.map((s) => s.kind), ["tool", "file", "llm", "error"]);
    assert.equal(steps[0].title, "read");
    assert.equal(steps[3].error, "denied");
  });

  it("reduces live tool_start/tool_end into an ordered completed step", () => {
    let steps = applyLiveTurnEvent([], { type: "tool_start", id: "t1", tool: "mcp.terminal", args_preview: "git diff" });
    assert.equal(steps[0].status, "running");
    steps = applyLiveTurnEvent(steps, { type: "tool_end", id: "t1", tool: "mcp.terminal", ok: false, duration_ms: 42, result_preview: "bad", error: "exit 1" });
    assert.equal(steps.length, 1);
    assert.equal(steps[0].status, "error");
    assert.equal(steps[0].durationMs, 42);
    assert.equal(steps[0].result, "bad");
  });

  it("usage uses the real U13 wire fields tokens_in/tokens_out/est_cost_usd", () => {
    const usage = usageFromTurnEvent({ tokensIn: 0, tokensOut: 0, costUsd: 0 }, { type: "usage", tokens_in: 12, tokens_out: 8, est_cost_usd: 0.002, model: "m" });
    assert.deepEqual(usage, { tokensIn: 12, tokensOut: 8, costUsd: 0.002, model: "m" });
  });

  it("renders collapsible steps with status, duration, args and error detail", async () => {
    await htmlOf(React.createElement(ToolTimeline, {
      steps: [{ id: "1", kind: "tool", title: "grep", status: "error", args: "pat", result: "none", error: "exit 2", durationMs: 9 }],
      usage: { tokensIn: 3, tokensOut: 2, costUsd: 0.1, model: "m" },
      defaultOpen: true,
    }));
    await until(() => document.body.innerHTML.includes("args: pat"), "the step details");
    const html = document.body.innerHTML;
    assert.ok(html.includes("tool-timeline"));
    assert.ok(html.includes("grep"));
    assert.ok(html.includes("9ms"));
    assert.ok(html.includes("args: pat"));
    assert.ok(html.includes("exit 2"));
    assert.ok(html.includes("5 tok"));
  });

  it("hides ToolTimeline when only bare llm_call steps exist with zero real tools", async () => {
    const html = await htmlOf(React.createElement(ToolTimeline, {
      steps: [{ id: "llm:1", kind: "llm", title: "deepseek-v4.1-flash", status: "ok", durationMs: 350 }],
      defaultOpen: true,
    }));
    assert.equal(html.includes("tool-timeline"), false, "bare LLM turn must not render a Tool timeline box");
  });
});

describe("call_job envelope label resolution", () => {
  it("extracts the inner module from object args of an envelope tool", () => {
    assert.equal(resolveToolLabel("call_job", { name: "mcp.memory.read", arguments: { key: "x" } }), "mcp.memory.read");
    assert.equal(resolveToolLabel("call_job", { module: "mcp.terminal.run" }), "mcp.terminal.run");
    assert.equal(resolveToolLabel("load_schema", { name: "mcp.memory.write" }), "mcp.memory.write");
  });

  it("extracts the inner module from a JSON args string", () => {
    assert.equal(resolveToolLabel("call_job", '{"name":"mcp.memory.read","arguments":{"key":"x"}}'), "mcp.memory.read");
  });

  it("degrades gracefully on truncated args_preview via regex", () => {
    // live tool_start frames clip args_preview at 300 chars — no closing brace
    assert.equal(resolveToolLabel("call_job", '{"name":"mcp.memory.read","arguments":{"key":"some very long val'), "mcp.memory.read");
    // python-repr dicts (single quotes) when raw_args was already a dict
    assert.equal(resolveToolLabel("call_job", "{'name': 'mcp.terminal.run', 'arguments': {'cmd': 'git"), "mcp.terminal.run");
  });

  it("falls back to the raw tool name when args carry no inner name", () => {
    assert.equal(resolveToolLabel("call_job", '{"arguments":{'), "call_job");
    assert.equal(resolveToolLabel("call_job", undefined), "call_job");
    assert.equal(resolveToolLabel("", undefined), "tool");
  });

  it("never rewrites non-envelope tool names even when args have a name key", () => {
    assert.equal(resolveToolLabel("mcp.memory.write", { name: "notes/today" }), "mcp.memory.write");
    assert.equal(resolveToolLabel("read", { path: "a" }), "read");
  });

  it("stepsFromSessionEvents titles call_job rows with the inner module", () => {
    const steps = stepsFromSessionEvents([
      { type: "tool_call", ts: "2026-01-01T00:00:01Z", tool: "call_job", args: { name: "mcp.memory.read", arguments: {} }, status: "ok" },
    ] as never);
    assert.equal(steps[0].title, "mcp.memory.read");
  });

  it("applyLiveTurnEvent resolves the envelope label from args_preview", () => {
    const steps = applyLiveTurnEvent([], {
      type: "tool_start", id: "t1", tool: "call_job",
      args_preview: '{"name":"mcp.memory.read","arguments":{"key":"x"}',
    });
    assert.equal(steps[0].title, "mcp.memory.read");
    // tool_end without args keeps the resolved start title
    const done = applyLiveTurnEvent(steps, { type: "tool_end", id: "t1", tool: "call_job", ok: true, duration_ms: 3 });
    assert.equal(done[0].title, "mcp.memory.read");
  });
});

describe("per-turn event grouping and metrics derivation", () => {
  const turnEvents = [
    { type: "message", ts: "2026-01-01T00:00:00Z", metadata: { role: "user", content: "hi" } },
    { type: "llm_call", ts: "2026-01-01T00:00:01Z", model: "m", tokens_in: 1000, tokens_out: 400, cost_usd: 0.003 },
    { type: "tool_call", ts: "2026-01-01T00:00:02Z", tool: "call_job", args: { name: "mcp.memory.read" }, status: "ok" },
    { type: "llm_call", ts: "2026-01-01T00:00:03Z", model: "m", tokens_in: 200, tokens_out: 100, cost_usd: 0.001 },
    { type: "message", ts: "2026-01-01T00:00:04Z", metadata: { role: "assistant", content: "answer" } },
    { type: "message", ts: "2026-01-01T00:00:10Z", metadata: { role: "user", content: "again" } },
    { type: "llm_call", ts: "2026-01-01T00:00:11Z", model: "m", tokens_in: 50, tokens_out: 20, cost_usd: 0.0005 },
    { type: "message", ts: "2026-01-01T00:00:12Z", metadata: { role: "assistant", content: "answer two" } },
  ] as never;

  it("groups events per turn keyed by the closing assistant message ts", () => {
    const groups = groupEventsByTurn(turnEvents);
    assert.equal(groups.size, 2);
    const first = groups.get("2026-01-01T00:00:04Z");
    assert.ok(first, "first turn keyed by assistant message ts");
    assert.equal(first.steps.filter((s) => s.kind !== "llm").length, 1);
    assert.equal(first.steps.find((s) => s.kind === "tool")?.title, "mcp.memory.read");
    const second = groups.get("2026-01-01T00:00:12Z");
    assert.ok(second);
    assert.equal(second.steps.filter((s) => s.kind === "tool").length, 0, "second turn must not inherit first-turn tools");
  });

  it("aggregates llm_call usage and derives elapsed ms from event timestamps", () => {
    const groups = groupEventsByTurn(turnEvents);
    const first = groups.get("2026-01-01T00:00:04Z");
    assert.equal(first.usage.tokensIn, 1200);
    assert.equal(first.usage.tokensOut, 500);
    assert.ok(Math.abs(first.usage.costUsd - 0.004) < 1e-9);
    assert.equal(first.elapsedMs, 3000, "first event 00:00:01 → assistant close 00:00:04");
    assert.equal(usageFromSessionEvents([]).tokensIn, 0);
  });

  it("drops orphaned events of a turn that never closed and ignores trailing in-progress rows", () => {
    const groups = groupEventsByTurn([
      { type: "tool_call", ts: "2026-01-01T00:00:01Z", tool: "call_job", args: { name: "x.y" } },
      { type: "message", ts: "2026-01-01T00:00:05Z", metadata: { role: "user", content: "interrupt" } },
      { type: "llm_call", ts: "2026-01-01T00:00:06Z", tokens_in: 1, tokens_out: 1 },
      { type: "message", ts: "2026-01-01T00:00:07Z", metadata: { role: "assistant", content: "ok" } },
      { type: "tool_call", ts: "2026-01-01T00:00:08Z", tool: "call_job", args: { name: "in.progress" } },
    ] as never);
    assert.equal(groups.size, 1);
    const g = groups.get("2026-01-01T00:00:07Z");
    assert.equal(g.steps.filter((s) => s.kind === "tool").length, 0, "orphaned pre-user tool row must not leak into the next turn");
  });

  it("formatMessageMetrics falls back to per-turn usage when the row lacks its own", () => {
    const bare = { id: "m", role: "klanker", content: "a", timestamp: "t" } as never;
    assert.equal(formatMessageMetrics(bare), null);
    assert.equal(
      formatMessageMetrics(bare, { elapsed_ms: 4321, tokens_in: 1000, tokens_out: 500, cost_usd: 0.0042 }),
      "4321ms · 1.5k tok · $0.0042"
    );
    // message's own fields win over the fallback
    const own = { id: "m", role: "klanker", content: "a", timestamp: "t", elapsed_ms: 100, tokens_in: 5 } as never;
    assert.equal(formatMessageMetrics(own, { elapsed_ms: 9999, tokens_in: 5000, tokens_out: 1 }), "100ms · 6 tok");
  });
});

describe("U18 power composer contracts", () => {
  it("slash menu exposes retry undo compress plan fork clear", () => {
    assert.deepEqual(SLASH_COMMANDS.map((c) => c.cmd), ["/retry", "/undo", "/compress", "/plan", "/fork", "/clear"]);
    assert.deepEqual(slashMatches("/re").map((c) => c.cmd), ["/retry"]);
    assert.deepEqual(slashMatches("hello /re"), []);
  });

  it("mention query recognizes workspace files, memory and skill suffixes", () => {
    assert.equal(mentionQuery("read @src/app"), "src/app");
    assert.equal(mentionQuery("@memory:arc"), "memory:arc");
    assert.equal(mentionQuery("plain text"), null);
  });

  it("ChatConsole wires live thought text, steer, jump-to-latest, modes and voice controls", () => {
    const cc = readFileSync("src/components/ChatConsole.tsx", "utf-8");
    const pc = readFileSync("src/components/PowerComposer.tsx", "utf-8");
    const ts = readFileSync("src/turnStream.ts", "utf-8");
    assert.ok(ts.includes('TURN_EVENT_NAME = "klanker:turn-event"'));
    assert.ok(cc.includes('ev.type === "thought" && ev.text'));
    assert.ok(!cc.includes("ev.delta"), "thought uses text, not delta");
    assert.ok(cc.includes("jump to latest"));
    assert.ok(cc.includes("klanker:fork-session"), "fork must be an App-owned CustomEvent intent");
    assert.ok(cc.includes("injectSteer"), "steer API call must be owned by ChatConsole");
    assert.ok(pc.includes('aria-label={t("composerSteer")}') || pc.includes('aria-label="Steer turn"'));
    assert.ok(pc.includes('aria-label={t("composerSendAria")}') || pc.includes('aria-label="Send message"'));
    assert.ok(pc.includes('aria-label={t("composerStopAria")}') || pc.includes('aria-label="Stop current turn"'));
    assert.ok(pc.includes("AgentModePicker"), "klanker#258: agent mode is the icon-only dropdown control");
    assert.ok(!pc.includes('ariaLabel="ACP mode"'), "klanker#257: the ACP pill-row selects are gone");
    assert.ok(readFileSync("src/components/AgentModePicker.tsx", "utf-8").includes('data-testid="agent-mode-trigger"'), "icon-only mode trigger missing");
    const picker = readFileSync("src/components/ProviderModelPicker.tsx", "utf-8");
    assert.ok(picker.includes("onRefresh") && picker.includes("RefreshCw"), "provider refresh lives inside the picker");
    assert.ok(!pc.includes("refreshProviders"), "duplicate composer refresh button returned");
    assert.ok(readFileSync("src/services/streamExtrasApi.ts", "utf-8").includes("/v1/providers?refresh=1"));
    assert.ok(pc.includes("transcribeVoice"));
    assert.ok(!pc.includes("speakText"), "composer-level read-aloud button returned");
    assert.ok(readFileSync("src/services/streamExtrasApi.ts", "utf-8").includes("speechSynthesis"), "browser fallback on 503/unconfigured voice");
    assert.ok(pc.includes("data:") && pc.includes("image attachment"), "image thumbnails in composer staging");
    assert.ok(cc.includes("imageCacheRef"), "sent image thumbnail lookup survives attachment clearing");
  });
});
