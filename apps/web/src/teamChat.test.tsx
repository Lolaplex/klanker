import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ChatConsole } from "./components/ChatConsole.tsx";
import { eventsToMessages } from "./chatSync.ts";
import { turnEventPersona } from "./turnStream.ts";
import { createTeamSpeakerSplitter } from "./teamTurn.ts";
import { until } from "./testing/until.ts";
import type { ChatMessage, KlankerInstance } from "./types/klanker.ts";

const instance = {
  id: "team-test",
  kind: "local",
  name: "Klanker",
  slug: "team-test",
  role: "",
  provider: "",
  model: "",
  workspace: "",
  lock_workspace: false,
  port: 0,
  system_prompt: "",
  created_at: "",
  updated_at: "",
  endpoint: { base_url: "http://relay.test" },
} as unknown as KlankerInstance;

const team = {
  id: "crew",
  members: ["nora", "ben"],
  lead: "nora",
  limit: 12,
  speakers: [
    { id: "nora", name: "Nora", appearance: { seed: 11, hue: 20, eye: 1 } },
    { id: "ben", name: "Ben", appearance: { seed: 12, hue: 200, eye: 1 } },
  ],
};

function message(id: string, content: string, persona?: string): ChatMessage {
  return { id, role: "klanker", content, persona, timestamp: "2026-01-01T10:00:00Z" };
}

function consoleProps(messages: ChatMessage[]) {
  return {
    instance,
    title: "w · default",
    speakerName: "Klanker",
    messages,
    input: "",
    onInput: () => {},
    onSendMessage: () => {},
    onStop: () => {},
    isLoading: false,
    sendHold: false,
    workspace: "w",
    persona: "default",
    sessionLabel: "new",
    pending: null,
    deciding: false,
    decideError: null,
    onDecide: () => {},
    team,
  };
}

describe("team chat history projection", () => {
  it("carries the speaker persona of assistant messages and quietens team routing lines", () => {
    const rows = eventsToMessages([
      { type: "message", ts: "2026-01-01T10:00:00Z", metadata: { role: "assistant", content: "I can take that.", persona: "nora" } },
      { type: "message", ts: "2026-01-01T10:00:01Z", metadata: { role: "user", content: "[team] Nora spoke to you. Read the chat and answer." } },
    ] as never);
    assert.equal(rows[0].persona, "nora");
    assert.match(rows[1].teamLine || "", /Nora/);
    assert.notEqual(rows[1].role, "user");
    assert.equal(rows[1].content, "");
  });

  it("reads the live speaker from tagged stream frames", () => {
    assert.equal(turnEventPersona({ type: "delta", text: "hi", persona: "ben" }), "ben");
    assert.equal(turnEventPersona({ type: "delta", text: "hi", metadata: { persona: "nora" } } as never), "nora");
    assert.equal(turnEventPersona({ type: "delta", text: "hi" }), "");
  });

  it("splits a live stream when the tagged speaker changes", () => {
    let rows = [{ id: "a1", role: "klanker", content: "", persona: "nora", timestamp: "t" } as ChatMessage];
    const patch = (fn: (rows: ChatMessage[]) => ChatMessage[]) => { rows = fn(rows); };
    let made = 0;
    let flushed = 0;
    const split = createTeamSpeakerSplitter("a1", "nora", patch, () => `live-${++made}`);
    assert.equal(split.accept("nora", () => { flushed += 1; }), "a1");
    split.wrote(3);
    assert.equal(split.accept("ben", () => { flushed += 1; }), "live-1");
    assert.equal(flushed, 1);
    assert.equal(rows.length, 2);
    assert.equal(rows[1].persona, "ben");
    split.wrote(2);
    assert.equal(split.accept("nora", () => { flushed += 1; }), "live-2");
    assert.equal(rows.length, 3);
    assert.equal(split.accept("", () => { flushed += 1; }, "[team] Nora -> Ben"), "");
    assert.equal(rows[rows.length - 1].teamLine, "Nora -> Ben");
    const removed = split.reset();
    assert.equal(removed.has("live-1"), true);
    assert.equal(removed.has("live-2"), true);
    assert.equal(split.id(), "a1");
  });
});

describe("team chat rendering", () => {
  it("shows face and speaker name on every answer and who is in the team above the chat", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(<ChatConsole {...consoleProps([
      message("a1", "first answer", "nora"),
      message("a2", "second answer", "ben"),
    ])} />));
    try {
      await until(() => host.querySelector("[data-testid='team-chat-title']")?.textContent === "Nora, Ben", "the names of the team");
      assert.ok(host.querySelector("[data-team-speaker-face='nora']"), "Nora's answer carries her face");
      assert.ok(host.querySelector("[data-team-speaker-face='ben']"), "Ben's answer carries his face");
      assert.ok(host.textContent?.includes("Nora"));
      assert.ok(host.textContent?.includes("Ben"));
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("shows engine handoff lines as one quiet line without the wire prefix", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(<ChatConsole {...consoleProps([
      { ...message("team-line", ""), teamLine: "Nora -> Ben" },
      message("a1", "answer", "ben"),
    ])} />));
    try {
      await until(() => host.textContent?.includes("Nora -> Ben"), "the quiet team handoff");
      assert.equal(host.textContent?.includes("[team]"), false);
      assert.ok(host.querySelector("[data-team-line]"));
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
