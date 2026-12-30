import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { humanToolDisplay, personaToolInfo } from "./components/ToolTimelineRows.tsx";
import { isSessionUnread, markSessionRead } from "./readState.ts";
import { deTimelineTranslations } from "./i18n-de-timeline.ts";
import { deTopicsTranslations } from "./i18n-de-topics.ts";

const de = (key: string) => deTopicsTranslations[key] ?? deTimelineTranslations[key] ?? key;

describe("tool names", () => {
  it("names suite tools and keeps the target visible", () => {
    assert.deepEqual(humanToolDisplay("specialist.spawn", { slug: "qa" }, de), { label: "Agent erstellen", detail: "qa" });
    assert.equal(humanToolDisplay("persona.send", { to: "qa", body: "hi" }, de).label, "Agent schreiben");
  });
  it("names the asked specialist from a wrapped call", () => {
    const args = { name: "persona.ask", arguments: { to: "qa", prompt: "ok?" } };
    const info = personaToolInfo({ id: "1", kind: "tool", title: "persona.ask", status: "ok", args: JSON.stringify(args), result: JSON.stringify({ reply: "ja" }) } as never);
    assert.deepEqual([info?.from, info?.to, info?.summary], ["", "qa", "ja"]);
    assert.equal(humanToolDisplay("mission.create", { name: "mission.create", arguments: { title: "Shop" } }, de).detail, "Shop");
  });
  it("makes unknown tools readable and leaves plain words alone", () => {
    assert.equal(humanToolDisplay("mcp.gitea.open_pull-request", {}, de).label, "Gitea: open pull request");
    assert.equal(humanToolDisplay("Bash", {}, de).label, "Bash");
  });
});

describe("topic news", () => {
  it("is over once the topic was opened, until something new arrives", () => {
    const later = (ms: number) => new Date(Date.now() + ms).toISOString();
    assert.equal(isSessionUnread("ws", "s", later(50)), true);
    markSessionRead("ws", "s", Date.now() + 100);
    assert.equal(isSessionUnread("ws", "s", later(50)), false);
    assert.equal(isSessionUnread("ws", "s", later(5000)), true);
    assert.equal(isSessionUnread("ws", "s", later(5000), "ws::s"), false, "the open topic never counts");
  });
});
