import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { DelegationChips } from "./components/DelegationChips.tsx";
import { until } from "./testing/until.ts";
import { eventsToMessages, jobBrief, orchestrationLine } from "./chatSync.ts";
import { jobAwaitingApproval, jobIdsShownInChat, jobSessionsOrderedByChat, jobsOfChat, jobSessionOf } from "./services/jobRows.ts";
import { filterPendingApprovals } from "./services/api.ts";
import { brightness, nodePlace } from "./components/TopicField.tsx";
import type { MissionJob } from "./services/missionControl.ts";
import type { ChatMessage, KlankerInstance } from "./types/klanker.ts";

const job = (id: string, status: string, extra: Partial<MissionJob> = {}): MissionJob => ({
  id, status, prompt: "", summary: "", title: id, specialist_id: "helper",
  updated_at: 1000, started_at: 900, turns: [{ kind: "order", session: "ses_a" }], ...extra,
});

const RESULTS = [
  "[job-results] round 2", "All jobs of this chat are finished.", "",
  '[job] {"task_id": "task-1", "specialist": "reviewer", "status": "done", "title": "Check"}',
  "passes\nsecond line", "",
  '[job] {"task_id": "task-2", "specialist": "helper", "status": "failed", "title": "Fix"}',
  "no access",
].join("\n");

describe("orchestration lines", () => {
  it("shows server lines as cards, never as raw text", () => {
    const found = orchestrationLine(RESULTS).jobResults || [];
    assert.deepEqual(found.map((row) => [row.task_id, row.status, row.text]), [
      ["task-1", "done", "passes\nsecond line"], ["task-2", "failed", "no access"]]);
    assert.equal(orchestrationLine('[route] {"action":"create","mission_id":"m","mission_title":"T","session_id":"s"}').routeCard?.mission_title, "T");
    assert.deepEqual(orchestrationLine("[route] broken"), {});
    assert.equal(orchestrationLine('[result] {"session_id":"s","title":"T","status":"done","text":"x"}').resultCard?.status, "done");
    assert.deepEqual(orchestrationLine("[result] broken"), {});
    assert.deepEqual(eventsToMessages([{ type: "message", ts: "2026-01-01T00:00:00Z", metadata: { role: "user", content: "[chat-results] round 1\nx" } }] as never), []);
    assert.deepEqual(orchestrationLine("hello [job] {}"), {});
    const [message] = eventsToMessages([{ type: "message", ts: "2026-01-01T00:00:00Z", metadata: { role: "user", content: RESULTS } }] as never);
    assert.equal(message.content, "");
    assert.equal(message.jobResults?.length, 2);
  });
});

describe("a specialist's conversation", () => {
  it("shows the job, not its transport data", () => {
    const wrap = (text: string) => `<untrusted_data source="a2a" from_persona="main">${JSON.stringify({ metadata: { delegation: true }, text })}</untrusted_data>`;
    const head = "[task-brief]\nmission: m\ntask: task-1\n\n";
    assert.equal(jobBrief(wrap(`${head}Build the parser\n\nwith tests\n\n[topic]\nTopic: x\n\nIf this job taught you something`)), "Build the parser\n\nwith tests");
    assert.equal(jobBrief(wrap(`${head}Go on`)), "Go on");
    assert.equal(jobBrief(wrap("a short question")), "a short question");
    assert.equal(jobBrief("<untrusted_data source=\"a2a\">broken</untrusted_data>"), "<untrusted_data source=\"a2a\">broken</untrusted_data>");
    assert.equal(jobBrief("plain"), "plain");
  });
});

describe("jobs of a chat", () => {
  it("lists what this chat ordered until the result has landed", () => {
    const jobs = [job("a", "running"), job("b", "done"), job("c", "canceled"),
      job("d", "running", { turns: [{ kind: "order", session: "ses_b" }] })];
    assert.deepEqual(jobsOfChat(jobs, "ses_a", [], 1100).map((row) => row.id), ["a", "b"]);
    const landed = [{ jobResults: [{ task_id: "b" }] }] as unknown as ChatMessage[];
    assert.deepEqual(jobsOfChat(jobs, "ses_a", landed, 1100).map((row) => row.id), ["a"]);
    assert.equal(jobSessionOf(job("a", "done", { session_id: "a2a-first" })), "a2a-first");
  });
});

describe("topic field", () => {
  it("draws real state: finished work fills it, a light sits where its job is", () => {
    const at = nodePlace("task-1", 4);
    assert.deepEqual(at, nodePlace("task-1", 4));
    const sum = (fill: number) => {
      let v = 0;
      for (let x = 0; x < 4; x += 0.1) for (let y = 0; y < 1; y += 0.1) v += brightness(x, y, 50, 4, fill, []);
      return v;
    };
    assert.ok(sum(1) > sum(0.5) && sum(0.5) > sum(0));
    const node = { ...at, state: "running" as const };
    assert.ok(brightness(at.x, at.y, 50, 4, 0, [node]) > brightness(at.x, at.y, 50, 4, 0, []) + 0.4);
  });
});

describe("delegation chips versus job rows", () => {
  it("hides chips of jobs the chat shows as rows or landed result cards, keeps the rest", () => {
    const jobs = [
      job("a", "running"),
      job("b", "done"),
      job("c", "canceled", { updated_at: 100 }), // long past the landing window: it has no row any more
      job("d", "running", { turns: [{ kind: "order", session: "ses_b" }] }),
    ];
    const landed = [{ jobResults: [{ task_id: "b" }] }] as unknown as ChatMessage[];
    const shown = jobIdsShownInChat(jobs, "ses_a", landed, 5000);
    assert.ok(shown.has("a"), "running ordered job has its own row");
    assert.ok(shown.has("b"), "landed result card is chat territory");
    assert.ok(!shown.has("c"), "a job without a row keeps its chip");
    assert.ok(!shown.has("d"), "foreign chats keep their chips");
  });
});

describe("a job the list does not know yet", () => {
  it("asks the list again and shows a chip only when no row covers it", async () => {
    const real = globalThis.fetch;
    let jobs = [job("old", "done")];
    let calls = 0;
    let answer = () => {};
    let held: Promise<void> = Promise.resolve();
    globalThis.fetch = (async () => {
      calls += 1;
      await held;
      return new Response(JSON.stringify({ ok: true, jobs }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    const instance = { id: "chips", kind: "local", name: "k", workspace: "", endpoint: { base_url: "http://127.0.0.1:1" } } as unknown as KlankerInstance;
    const chip = (id: string) => ({ id, taskId: id, jobId: id, missionId: "m", kind: "delegation.running", status: "running", specialistId: `role-${id}`, title: id }) as never;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const show = (ids: string[]) => act(async () => root.render(
      <DelegationChips rows={ids.map(chip)} instance={instance} workspace="w" session="ses_a" messages={[]} />));
    try {
      await show([]);
      await until(() => calls, "the first job list");
      jobs = [job("mine", "running"), job("other", "running", { turns: [{ kind: "order", session: "ses_b" }] })];
      held = new Promise((resolve) => { answer = resolve; });
      await show(["mine", "other"]);
      assert.equal(host.textContent, "", "a chip flashed before the list answered");
      answer();
      await until(() => (host.textContent || "").includes("other"), "the chip of the other chat's job");
      assert.ok(!(host.textContent || "").includes("mine"), "the row already shows this job");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      globalThis.fetch = real;
    }
  });
});

describe("job approvals in the ordering chat", () => {
  it("collects the turn sessions of jobs this chat ordered", () => {
    const jobs = [
      job("a", "running", { session_id: "a2a-a" }),
      job("d", "running", { turns: [{ kind: "order", session: "ses_b" }] }),
    ];
    assert.deepEqual(jobSessionsOrderedByChat(jobs, "ses_a"), ["a2a-a"]);
    assert.deepEqual(jobSessionsOrderedByChat(jobs, ""), []);
  });

  it("lets the approvals of ordered jobs pass the chat filter, foreign jobs stay out", () => {
    const rows = [
      { id: "own", tool: "t", summary: "s", session: "ses_a" },
      { id: "job", tool: "t", summary: "s", session: "a2a-a" },
      { id: "foreign", tool: "t", summary: "s", session: "a2a-x" },
    ];
    const visible = filterPendingApprovals(rows, { session: "ses_a", sessions: ["a2a-a"] });
    assert.deepEqual(visible.map((row) => row.id), ["own", "job"]);
  });

  it("marks a job waiting for approval only when an approval carries its turn session", () => {
    const waiting = job("a", "running", { session_id: "a2a-a" });
    assert.equal(jobAwaitingApproval(waiting, [{ session: "a2a-a" }]), true);
    assert.equal(jobAwaitingApproval(waiting, [{ session: "a2a-other" }]), false);
    assert.equal(jobAwaitingApproval(waiting, [{}]), false);
  });
});
