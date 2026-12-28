import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { attachSessionArtifacts, eventsToMessages, mergeMessages, messageKey } from "./chatSync.ts";
import { ChatConsole } from "./components/ChatConsole.tsx";
import type { ChatMessage, KlankerInstance, SessionEvent } from "./types/klanker.ts";

function messageEvent(overrides: Record<string, unknown> = {}): SessionEvent {
  return {
    type: "message",
    ts: "2026-01-01T00:00:00Z",
    event_id: overrides.event_id,
    metadata: {
      role: "user",
      content: overrides.content ?? "ok",
      actor: overrides.actor,
      conversation: overrides.conversation,
      platform: overrides.platform,
    },
  };
}

describe("eventsToMessages", () => {
  it("carries event id, actor, and conversation attribution", () => {
    const events: SessionEvent[] = [
      messageEvent({
        event_id: "evt_1",
        actor: { kind: "user", provider: "telegram", subject: "42", display_name: "Alice" },
        conversation: "telegram:-100:-100:77",
        platform: { platform: "telegram", message_id: "555" },
      }),
    ];
    const messages = eventsToMessages(events);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].eventId, "evt_1");
    assert.equal(messages[0].actor?.id, "42");
    assert.equal(messages[0].actor?.displayName, "Alice");
    assert.equal(messages[0].conversation, "telegram:-100:-100:77");
  });

  it("folds attributed reactions onto the target platform message", () => {
    const events: SessionEvent[] = [
      messageEvent({
        event_id: "evt_msg",
        content: "ship it",
        actor: { subject: "42", display_name: "Alice" },
        conversation: "discord:777:123",
        platform: { platform: "discord", message_id: "999" },
      }),
      {
        type: "chat_reaction",
        metadata: {
          action: "add",
          emoji: { unicode: "👍", name: "👍" },
          actor: { kind: "user", provider: "discord", subject: "43", display_name: "Bob" },
          conversation: "discord:777:123",
          target: { platform_message_id: "999" },
        },
      },
    ];
    const messages = eventsToMessages(events);
    assert.deepEqual(messages[0].reactions, [{ emoji: "👍", actors: ["Bob"] }]);
  });

  it("keeps anonymous aggregate counts separate from attributed actors", () => {
    const events: SessionEvent[] = [
      messageEvent({
        event_id: "evt_msg",
        conversation: "telegram:-100:-100",
        platform: { platform: "telegram", message_id: "555" },
      }),
      {
        type: "chat_reaction",
        metadata: {
          action: "count",
          emoji: { unicode: "🎉" },
          actor: { kind: "anonymous_aggregate" },
          conversation: "telegram:-100:-100",
          target: { platform_message_id: "555" },
          count: 3,
        },
      },
    ];
    const messages = eventsToMessages(events);
    assert.deepEqual(messages[0].reactions, [{ emoji: "🎉", count: 3, actors: [] }]);
  });

  it("folds a dual platform/event-id reaction exactly once", () => {
    const target = { platform_message_id: "999", event_id: "evt_msg" };
    const events: SessionEvent[] = [
      messageEvent({
        event_id: "evt_msg",
        content: "ship it",
        conversation: "discord:777:123",
        platform: { platform: "discord", message_id: "999" },
      }),
      {
        type: "chat_reaction",
        metadata: {
          action: "count",
          emoji: { unicode: "👍" },
          actor: { kind: "anonymous_aggregate" },
          conversation: "discord:777:123",
          target,
          count: 1,
        },
      },
      {
        type: "chat_reaction",
        metadata: {
          action: "add",
          emoji: { unicode: "👍" },
          actor: { subject: "43", display_name: "Bob" },
          conversation: "discord:777:123",
          target,
        },
      },
    ];
    const messages = eventsToMessages(events);
    assert.deepEqual(messages[0].reactions, [{ emoji: "👍", actors: ["Bob"], count: 2 }]);
  });

  it("does not increment a count twice when the same actor re-adds the same emoji", () => {
    const reaction = {
      type: "chat_reaction",
      metadata: {
        action: "add",
        emoji: { unicode: "👍" },
        actor: { subject: "43", display_name: "Bob" },
        conversation: "discord:777:123",
        target: { platform_message_id: "999" },
      },
    } as SessionEvent;
    const events: SessionEvent[] = [
      messageEvent({
        event_id: "evt_msg",
        conversation: "discord:777:123",
        platform: { platform: "discord", message_id: "999" },
      }),
      {
        type: "chat_reaction",
        metadata: {
          action: "count",
          emoji: { unicode: "👍" },
          actor: { kind: "anonymous_aggregate" },
          conversation: "discord:777:123",
          target: { platform_message_id: "999" },
          count: 1,
        },
      },
      reaction,
      reaction,
    ];
    const messages = eventsToMessages(events);
    assert.deepEqual(messages[0].reactions, [{ emoji: "👍", actors: ["Bob"], count: 2 }]);
  });

  it("preserves server_nick and accepts user_id or did as the stable actor id", () => {
    const events: SessionEvent[] = [
      messageEvent({
        event_id: "evt_msg",
        actor: { kind: "user", user_id: "matrix-user", server_nick: "Ops Bob", display_name: "Bob Global" },
        conversation: "matrix:!room:server",
        platform: { platform: "matrix", message_id: "$999" },
      }),
      {
        type: "chat_reaction",
        metadata: {
          action: "add",
          emoji: { unicode: "👀" },
          actor: { kind: "user", did: "did:example:43", server_nick: "Ops Carol" },
          conversation: "matrix:!room:server",
          target: { platform_message_id: "$999" },
        },
      },
    ];
    const messages = eventsToMessages(events);
    assert.equal(messages[0].actor?.id, "matrix-user");
    assert.equal(messages[0].actor?.serverNick, "Ops Bob");
    assert.equal(messages[0].actor?.displayName, "Bob Global");
    assert.deepEqual(messages[0].reactions, [{ emoji: "👀", actors: ["Ops Carol"] }]);
  });
});

describe("mergeMessages", () => {
  it("keeps a refused prompt and its bubble until the chat moves on", () => {
    const row = (id: string, role: "user" | "klanker", content: string, minute: number, more = {}) =>
      ({ id, role, content, timestamp: `2026-12-27T10:0${minute}:00Z`, ...more }) as ChatMessage;
    const server = [row("s1", "user", "hello", 0), row("s2", "klanker", "hi", 1)];
    const local = [...server, row("u", "user", "next", 2), row("e", "klanker", "offline", 2, { error: true, ownerOffline: true })];
    assert.deepEqual(mergeMessages(local, server).map((m) => m.id), ["s1", "s2", "u", "e"]);
    const later = [...server, row("s3", "user", "from the phone", 3)];
    assert.deepEqual(mergeMessages(local, later).map((m) => m.id), ["s1", "s2", "s3"]);
  });

  it("does not collapse identical text from two attributed humans", () => {
    const alice: ChatMessage = {
      id: "evt_a",
      role: "user",
      content: "ok",
      timestamp: "2026-01-01T00:00:01Z",
      eventId: "evt_a",
      actor: { id: "42", displayName: "Alice" },
    };
    const bob: ChatMessage = {
      id: "evt_b",
      role: "user",
      content: "ok",
      timestamp: "2026-01-01T00:00:02Z",
      eventId: "evt_b",
      actor: { id: "43", displayName: "Bob" },
    };
    assert.notEqual(messageKey(alice), messageKey(bob));
    assert.equal(mergeMessages([], [alice, bob]).length, 2);
  });

  it("preserves client-side per-message metrics when the server sync replaces a streaming message", () => {
    const local: ChatMessage[] = [
      {
        id: "local-assistant",
        role: "klanker",
        content: "streamed answer",
        timestamp: "2026-01-01T00:00:05Z",
        elapsed_ms: 4321,
        thinking: "deep thoughts",
        tokens_in: 1200,
        tokens_out: 340,
        cost_usd: 0.0042,
      },
    ];
    // Server carries a fresh eventId the local streaming bubble never saw.
    const server: ChatMessage[] = [
      {
        id: "evt_9",
        role: "klanker",
        content: "streamed answer",
        timestamp: "2026-01-01T00:00:06Z",
        eventId: "evt_9",
      },
    ];
    const merged = mergeMessages(local, server);
    assert.equal(merged.length, 1, "server row must replace the streaming bubble, not duplicate it");
    const row = merged[0];
    assert.equal(row.eventId, "evt_9");
    assert.equal(row.elapsed_ms, 4321, "latency lost in sync");
    assert.equal(row.thinking, "deep thoughts", "thinking lost in sync");
    assert.equal(row.tokens_in, 1200, "input tokens lost in sync");
    assert.equal(row.tokens_out, 340, "output tokens lost in sync");
    assert.equal(row.cost_usd, 0.0042, "cost lost in sync");
  });

  it("never overwrites server-provided metrics", () => {
    const local: ChatMessage[] = [
      { id: "l1", role: "klanker", content: "answer", timestamp: "2026-01-01T00:00:05Z", elapsed_ms: 100, tokens_in: 50 },
    ];
    const server: ChatMessage[] = [
      { id: "s1", role: "klanker", content: "answer", timestamp: "2026-01-01T00:00:07Z", eventId: "s1", elapsed_ms: 9999 },
    ];
    const merged = mergeMessages(local, server);
    const row = merged.find((m) => m.eventId === "s1");
    assert.equal(row?.elapsed_ms, 9999, "server-provided metrics must win over the donor");
    assert.equal(row?.tokens_in, 50, "missing keys still fill from the donor");
  });

  it("consumes fallback donors once in order so duplicate replies do not cross-contaminate", () => {
    const local: ChatMessage[] = [
      { id: "l1", role: "klanker", content: "same", timestamp: "2026-01-01T00:00:05Z", elapsed_ms: 100 },
      { id: "l2", role: "klanker", content: "same", timestamp: "2026-01-01T00:00:06Z", elapsed_ms: 200 },
    ];
    const server: ChatMessage[] = [
      { id: "s1", role: "klanker", content: "same", timestamp: "2026-01-01T00:00:07Z", eventId: "s1" },
      { id: "s2", role: "klanker", content: "same", timestamp: "2026-01-01T00:00:08Z", eventId: "s2" },
    ];
    const merged = mergeMessages(local, server);
    const s1 = merged.find((m) => m.eventId === "s1");
    const s2 = merged.find((m) => m.eventId === "s2");
    assert.equal(s1?.elapsed_ms, 100, "first donor must land on the first server row");
    assert.equal(s2?.elapsed_ms, 200, "second donor must land on the second server row — never reused");
  });
});

describe("reaction count rendering", () => {
  it("renders a derived count for a multi-actor attributed reaction", async () => {
    const inst = {
      id: "local",
      kind: "local",
      name: "klanker",
      workspace: "",
      endpoint: { base_url: "http://127.0.0.1:8787" },
    } as unknown as KlankerInstance;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const message: ChatMessage = {
      id: "m1",
      role: "user",
      content: "ship it",
      timestamp: "2026-01-01T00:00:00Z",
      reactions: [{ emoji: "👍", actors: ["Alice", "Bob"] }],
    };
    await act(async () => {
      root.render(React.createElement(ChatConsole, {
        instance: inst,
        speakerName: "Nova",
        messages: [message],
        input: "",
        onInput: () => {},
        onSendMessage: () => {},
        onStop: () => {},
        isLoading: false,
        sendHold: false,
        sessionLabel: "ses_1",
        workspace: "alpha",
        persona: "default",
        pending: null,
        deciding: false,
        decideError: null,
        onDecide: () => {},
      }));
    });
    try {
      const reactions = host.querySelector('[data-testid="message-reactions"]');
      assert.ok(reactions, "reaction row missing");
      assert.match(reactions.textContent || "", /👍\s*2/);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("files of a message after a reload", () => {
  const event = (content: string, role = "user") => ({
    type: "message", ts: "2026-12-28T10:00:00Z", event_id: `evt-${role}`,
    metadata: { role, content, workspace: "w1" },
  });
  const id = "art_0123456789abcdef";

  it("shows the file instead of its path, on Windows too", () => {
    for (const dir of ["/srv/w/.relay-inbox/", "C:\\w\\.relay-inbox\\"]) {
      const [m] = eventsToMessages([event(`Look\n[attach] ${dir}${id}_Plan.pdf\n[attach] ${dir}file_ab12.png`)] as never);
      assert.equal(m.content, "Look");
      assert.deepEqual(m.artifacts?.map((r) => [r.id, r.name, r.url]), [[id, "Plan.pdf", `/v1/workspaces/w1/artifacts/${id}`]]);
      assert.deepEqual(m.attachments, ["file_ab12.png"]);
    }
  });

  it("completes the message of the person and never the answer", () => {
    const restored = eventsToMessages([event(`Look\n[attach] /x/${id}_Plan.pdf`), event("ok", "assistant")] as never);
    const row = { id, name: "Plan März.pdf", size: 7, module: "upload", url: `/v1/workspaces/w1/artifacts/${id}` };
    const other = { ...row, id: "art_ffffffffffffffff" };
    const [mine, answer] = attachSessionArtifacts(restored, [row, other]);
    assert.equal(mine.artifacts?.[0].name, "Plan März.pdf");
    assert.equal(answer.artifacts, undefined);
  });

  it("leaves a typed line alone", () => {
    const text = "[attach] is a word\nand more";
    assert.equal(eventsToMessages([event(text)] as never)[0].content, text);
  });
});
