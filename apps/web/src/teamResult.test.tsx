import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ChatCard } from "./components/ChatCards.tsx";
import { newestTurnRouteNotes } from "./components/OverviewNotes.tsx";
import { lookOf } from "./activity/appearance.ts";
import { t } from "./i18n.ts";
import { teamEnd, teamOf } from "./teamOf.ts";
import { until } from "./testing/until.ts";
import type { ChatMessage } from "./types/klanker.ts";

const team = { members: ["nora", "joerg"], lead: "nora", speakers: [{ id: "nora", name: "Nora" }, { id: "joerg", name: "Jörg Müller" }] };
let n = 0;
const say = (persona: string, content: string, more: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id: `m${(n += 1)}`, role: persona === "me" ? "user" : "klanker", persona, content, timestamp: "2026-01-01T00:00:00Z", ...more });

describe("the end of a team", () => {
  it("is the word of the lead that names nobody", () => {
    const talk = [say("me", "do it"), say("nora", "@Jörg look"), say("joerg", "fine")];
    assert.equal(teamEnd(talk, team), undefined);
    const closed = [...talk, say("nora", "180 words, mail a@joergensen.test")];
    assert.deepEqual(teamEnd(closed, team), { id: closed[3].id, count: 3 });
    for (const text of ["@Jörg Müller again", "and @joerg?", "@jörg, look"]) {
      assert.equal(teamEnd([...talk, say("nora", text)], team), undefined, text);
    }
    assert.equal(teamEnd(closed, undefined), undefined);
    assert.equal(teamEnd([...closed, say("me", "go on")], team), undefined);
  });

  it("comes with the last word, whoever is named in it", () => {
    const talk = [say("me", "do it"), say("nora", "", { teamLine: t("The lead sums up") }), say("nora", "Done. Thanks @Jörg")];
    assert.equal(teamEnd(talk, team)?.count, 1);
  });
});

describe("team of a chat", () => {
  it("is a saved one or the members kept in the chat", () => {
    const saved = { members: ["a", "b"], lead: "b" };
    assert.equal(teamOf("crew", [{ id: "crew", team: saved }]), saved);
    assert.deepEqual(teamOf('{"members":["a","b"],"lead":"b"}', []), { ...saved, limit: undefined });
    for (const broken of [undefined, "", "gone", "{", '{"members":[]}']) assert.equal(teamOf(broken, []), undefined);
  });

  it("agents without a look differ in shape and keep theirs", () => {
    const shapes = new Set(["nora", "ben", "mia", "rex", "ada"].map((id) => JSON.stringify(lookOf(id).body)));
    assert.ok(shapes.size > 2);
    assert.deepEqual(lookOf("nora"), lookOf("nora"));
  });
});

describe("a finished chat in the main chat", () => {
  const card = { session_id: "ses_1", title: "Start page", status: "done" as const, text: "180 words", workspace: "w1", members: ["nora", "joerg"] };

  it("shows who did it and opens it", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const opened: unknown[] = [];
    await act(async () => root.render(<ChatCard message={say("k", "", { resultCard: card })} workspace="home" onOpen={(...args) => opened.push(args)} />));
    const box = await until(() => host.querySelector('[data-testid="result-card"]'), "the card");
    assert.equal(box.querySelectorAll("[data-avatar-box]").length, 2);
    await act(async () => box.querySelector("button")!.click());
    assert.deepEqual(opened, [["ses_1", "", "Start page", "w1"]]);
    await act(async () => root.unmount());
  });

  it("turns its note into finished", () => {
    const route = { action: "create" as const, mission_id: "", mission_title: "Start page", session_id: "ses_1", workspace: "w1" };
    const turn = [say("me", "go"), say("k", "", { routeCard: route })];
    assert.equal(newestTurnRouteNotes(turn, [], "home")[0].ended, undefined);
    assert.equal(newestTurnRouteNotes([...turn, say("k", "", { resultCard: card })], [], "home")[0].ended, "done");
  });
});
