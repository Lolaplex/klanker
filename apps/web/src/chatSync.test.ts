import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { eventsToMessages, mergeMessages, messageKey } from "./chatSync.ts";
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
