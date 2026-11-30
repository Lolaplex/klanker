import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { eventsToMessages, mergeMessages, messageKey } from "./chatSync.ts";
import type { ChatMessage, SessionEvent } from "./types/klanker.ts";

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
