import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cleanAgentEcho } from "./agentEcho.ts";

// The user's scout blob: persona.ask result fenced by the parent loop,
// whose reply field itself carried a nested fence + loop trailer.
const innerErr = `{"ok": false, "error": "self-message refused (to='scout' = AGENTS_PERSONA)"}\nself-message refused (to='scout' = AGENTS_PERSONA)`;
const delegateReply = `<untrusted_data source="persona.ask">${innerErr}</untrusted_data escaped>\n---agents-loop-trailer---\n{"session": "ses_dlg_6424d55ddd69", "user_id": "u_f7d6f5dd9e95", "alias": "delegate:dlg_6424d55ddd69"}`;
const SCOUT_BLOB = `<untrusted_data source="persona.ask">${JSON.stringify({ ok: true, thread_id: "thr_7bb5b59cbdb82229", task_id: "tsk_0258292fab34bc4e", delegate: "dlg_6424d55ddd69", reply: delegateReply })}</untrusted_data>`;

describe("cleanAgentEcho", () => {
  it("passes plain markdown through untouched", () => {
    const text = "Here is **bold** and `code`.";
    assert.equal(cleanAgentEcho(text), text);
  });

  it("cuts the loop trailer tail", () => {
    const out = cleanAgentEcho('answer body\n---agents-loop-trailer---\n{"session":"ses_x"}');
    assert.equal(out, "answer body");
  });

  it("unwraps a fenced tool result to its reply field", () => {
    const blob = '<untrusted_data source="persona.ask">{"ok": true, "reply": "the answer"}</untrusted_data>';
    assert.equal(cleanAgentEcho(blob), "the answer");
  });

  it("surfaces the error field of a failed tool result", () => {
    const blob = '<untrusted_data source="persona.ask">{"ok": false, "error": "boom"}</untrusted_data>';
    assert.equal(cleanAgentEcho(blob), "boom");
  });

  it("unwraps nested fences + trailer down to the human line", () => {
    assert.equal(cleanAgentEcho(SCOUT_BLOB), "self-message refused (to='scout' = AGENTS_PERSONA)");
  });

  it("prefers the plain remainder when json error repeats it", () => {
    const blob = '{"ok": false, "error": "E"}\nE and more context';
    assert.equal(cleanAgentEcho(blob), "E and more context");
  });

  it("keeps non-human-field json as compact json", () => {
    const out = cleanAgentEcho('{"a": 1, "b": 2}');
    assert.equal(out, '{"a":1,"b":2}');
  });
});
