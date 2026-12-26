import "../testing/domSetup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  OrchestratorCommandOrgan,
  type TopicMissionRow,
} from "./OrchestratorCommandOrgan.tsx";
import type { ChatMessage } from "../types/klanker";

const lsStore = new Map<string, string>();
if (!globalThis.localStorage) {
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (k: string) => lsStore.get(k) ?? null,
      setItem: (k: string, v: string) => void lsStore.set(k, String(v)),
      removeItem: (k: string) => void lsStore.delete(k),
      clear: () => lsStore.clear(),
    },
    configurable: true,
  });
}

const noop = () => {};

function renderEl(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

function routedMessage(id: string, action: "create" | "attach", title: string): ChatMessage {
  return {
    id,
    role: "klanker",
    content: "",
    timestamp: "2026-12-26T00:00:00Z",
    routeCard: {
      action,
      mission_id: `m-${id}`,
      mission_title: title,
      session_id: `s-${id}`,
    },
  };
}

test("renders recent routed dispatches with Created topic, Attached topic and Open chat", () => {
  const messages: ChatMessage[] = [
    routedMessage("1", "create", "Build the organ"),
    routedMessage("2", "attach", "Fix sync bug"),
  ];
  const html = renderEl(
    React.createElement(OrchestratorCommandOrgan, {
      messages,
      topicMissions: [],
      onOpenTopicMission: noop,
    }),
  );
  assert.match(html, /orchestrator-recent-dispatches/);
  assert.match(html, /Recent dispatches/);
  assert.match(html, /Created topic/);
  assert.match(html, /Attached topic/);
  assert.match(html, /Open chat/);
  assert.match(html, /Build the organ/);
  assert.match(html, /Fix sync bug/);
});

test("renders Latest response truncated preview when no routeCard exists", () => {
  const longText = "a".repeat(300);
  const messages: ChatMessage[] = [
    { id: "u1", role: "user", content: "hello", timestamp: "2026-12-26T00:00:00Z" },
    { id: "k1", role: "klanker", content: longText, timestamp: "2026-12-26T00:00:01Z" },
  ];
  const html = renderEl(
    React.createElement(OrchestratorCommandOrgan, {
      messages,
      topicMissions: [],
      onOpenTopicMission: noop,
    }),
  );
  assert.match(html, /orchestrator-latest-reply/);
  assert.match(html, /Latest response/);
  assert.match(html, /…/);
  assert.doesNotMatch(html, new RegExp("a".repeat(250)));
});

test("renders active topics with running badge, workspace label and View all topics", () => {
  const topics: TopicMissionRow[] = Array.from({ length: 8 }, (_, i) => ({
    mission_id: `m${i}`,
    title: `Topic ${i}`,
    status: i === 0 ? "running" : "open",
    active: i < 7,
    running_jobs: i === 0 ? 3 : 0,
  }));
  const html = renderEl(
    React.createElement(OrchestratorCommandOrgan, {
      messages: [],
      topicMissions: topics,
      workspaceLabel: "studio",
      onOpenTopicMission: noop,
      onOpenAllTopics: noop,
    }),
  );
  assert.match(html, /orchestrator-active-topics/);
  assert.match(html, /Active topics/);
  assert.match(html, /3 running/);
  assert.match(html, /studio/);
  assert.match(html, /View all topics/);
  assert.match(html, /Topic 0/);
  // sliced to 6 rows — Topic 6/7 must not appear
  assert.doesNotMatch(html, /Topic 7</);
});

test("renders empty hint when topicMissions is empty", () => {
  const html = renderEl(
    React.createElement(OrchestratorCommandOrgan, {
      messages: [],
      topicMissions: [],
      onOpenTopicMission: noop,
    }),
  );
  assert.match(html, /New instructions automatically create or attach to a topic\./);
  assert.doesNotMatch(html, /View all topics/);
});
