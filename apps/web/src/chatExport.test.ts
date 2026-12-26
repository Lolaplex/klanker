import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDiagnosticBundleJson, chatToJson, chatToMarkdown, exportStem, saveTextWithDialog } from "./chatExport.ts";
import type { ChatMessage } from "./types/klanker.ts";

const msgs: ChatMessage[] = [
  { id: "m1", role: "user", content: "hi **there**", timestamp: "2026-01-02T03:04:05Z", attachments: ["a.png"] },
  { id: "m2", role: "klanker", content: "hello\n\n- item", timestamp: "2026-01-02T03:04:07Z", elapsed_ms: 2100 },
];

const doc = { agent: "klanker-1", speaker: "Klank", session: "ses_abc", messages: msgs };

describe("chatToMarkdown", () => {
  it("emits a header, session line, roles and attachments", () => {
    const md = chatToMarkdown(doc);
    assert.match(md, /^# klanker-1 chat\n/);
    assert.match(md, /- Session: ses_abc/);
    assert.match(md, /## User — /);
    assert.match(md, /## Klank — .*2100ms/);
    assert.match(md, /Attachments: a\.png/);
    assert.match(md, /hi \*\*there\*\*/);
  });
});

describe("chatToJson", () => {
  it("round-trips messages with normalized fields", () => {
    const parsed = JSON.parse(chatToJson(doc));
    assert.equal(parsed.agent, "klanker-1");
    assert.equal(parsed.session, "ses_abc");
    assert.equal(parsed.messages.length, 2);
    assert.deepEqual(parsed.messages[0].attachments, ["a.png"]);
    assert.equal(parsed.messages[1].elapsed_ms, 2100);
    assert.equal(parsed.messages[0].elapsed_ms, null);
  });
});

describe("exportStem", () => {
  it("slugifies and bounds the filename stem", () => {
    const s = exportStem("Ses_ABC Def!");
    assert.match(s, /^ses-abc-def-\d{8}-\d{4}$/);
    assert.ok(exportStem("").startsWith("chat-"));
    assert.ok(exportStem("x".repeat(200)).length <= 60);
  });
});

type Win = Record<string, unknown>;
const win = globalThis as unknown as { window?: Win; document?: unknown; Blob?: unknown; URL?: unknown; navigator?: unknown };

function withWindow<T>(mutations: (w: Win) => void, fn: () => Promise<T>): Promise<T> {
  const hadWindow = "window" in win;
  const prev = win.window as Win | undefined;
  const w: Win = { ...(prev ?? {}) };
  mutations(w);
  win.window = w;
  return (async () => {
    try {
      return await fn();
    } finally {
      if (hadWindow) win.window = prev;
      else delete win.window;
    }
  })();
}

describe("saveTextWithDialog", () => {
  it("returns 'saved' when the Tauri invoke resolves to a path", async () => {
    const outcome = await withWindow(
      (w) => {
        w.__TAURI__ = { core: { invoke: async () => "/tmp/out.md" } };
        delete w.showSaveFilePicker;
      },
      () => saveTextWithDialog("a.md", "hi", "text/markdown")
    );
    assert.equal(outcome, "saved");
  });

  it("returns 'cancelled' when the Tauri invoke resolves to null", async () => {
    const outcome = await withWindow(
      (w) => {
        w.__TAURI__ = { core: { invoke: async () => null } };
        delete w.showSaveFilePicker;
      },
      () => saveTextWithDialog("a.md", "hi", "text/markdown")
    );
    assert.equal(outcome, "cancelled");
  });

  it("writes via showSaveFilePicker and returns 'saved'", async () => {
    let written = "";
    const outcome = await withWindow(
      (w) => {
        delete w.__TAURI__;
        w.showSaveFilePicker = async () => ({
          createWritable: async () => ({
            write: async (data: string) => {
              written = data;
            },
            close: async () => {},
          }),
        });
      },
      () => saveTextWithDialog("a.md", "payload", "text/markdown", { extension: "md", filterName: "Markdown" })
    );
    assert.equal(outcome, "saved");
    assert.equal(written, "payload");
  });

  it("returns 'cancelled' when the picker rejects with AbortError", async () => {
    const outcome = await withWindow(
      (w) => {
        delete w.__TAURI__;
        w.showSaveFilePicker = async () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        };
      },
      () => saveTextWithDialog("a.md", "hi", "text/markdown")
    );
    assert.equal(outcome, "cancelled");
  });

  it("falls back to a DOM download and returns 'downloaded'", async () => {
    const clicks: string[] = [];
    const prevDocument = (globalThis as Record<string, unknown>).document;
    const prevBlob = (globalThis as Record<string, unknown>).Blob;
    const prevURL = (globalThis as Record<string, unknown>).URL;
    const prevSetTimeout = globalThis.setTimeout;
    try {
      (globalThis as Record<string, unknown>).Blob = class {
        parts: unknown[];
        constructor(parts: unknown[]) {
          this.parts = parts;
        }
      };
      (globalThis as Record<string, unknown>).URL = {
        createObjectURL: () => "blob:mock",
        revokeObjectURL: () => {},
      };
      (globalThis as Record<string, unknown>).document = {
        createElement: () => ({
          style: {},
          click() {
            clicks.push((this as { download?: string }).download ?? "");
          },
          remove: () => {},
        }),
        body: { appendChild: () => {} },
      };
      globalThis.setTimeout = (() => 0) as unknown as typeof setTimeout;
      const outcome = await withWindow(
        (w) => {
          delete w.__TAURI__;
          delete w.showSaveFilePicker;
        },
        () => saveTextWithDialog("dl.md", "hi", "text/markdown")
      );
      assert.equal(outcome, "downloaded");
      assert.deepEqual(clicks, ["dl.md"]);
    } finally {
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDocument;
      if (prevBlob === undefined) delete (globalThis as Record<string, unknown>).Blob;
      else (globalThis as Record<string, unknown>).Blob = prevBlob;
      if (prevURL === undefined) delete (globalThis as Record<string, unknown>).URL;
      else (globalThis as Record<string, unknown>).URL = prevURL;
      globalThis.setTimeout = prevSetTimeout;
    }
  });
});

describe("buildDiagnosticBundleJson", () => {
  it("merges client context, parsed relay JSON, and backend diagnostics", () => {
    const raw = buildDiagnosticBundleJson({
      doc,
      workspace: "ws1",
      host: "hub",
      model: "m-x",
      turnMode: "auto",
      relayChatJson: JSON.stringify({ messages: [{ role: "user" }] }),
      backendDiagnostics: { ok: true },
      appInfo: { version: "1.0.0" },
    });
    const parsed = JSON.parse(raw);
    assert.equal(parsed.schema_version, 1);
    assert.equal(parsed.client.workspace, "ws1");
    assert.equal(parsed.client.host, "hub");
    assert.equal(parsed.client.model, "m-x");
    assert.equal(parsed.client.turn_mode, "auto");
    assert.equal(parsed.client.app.version, "1.0.0");
    assert.deepEqual(parsed.chat.messages, [{ role: "user" }]);
    assert.equal(parsed.chat.client_messages.length, 2);
    assert.equal(parsed.chat.client_messages[0].id, "m1");
    assert.deepEqual(parsed.diagnostics, { ok: true });
  });

  it("falls back to chatToJson and null diagnostics when inputs are missing", () => {
    const parsed = JSON.parse(buildDiagnosticBundleJson({ doc, workspace: "" }));
    assert.equal(parsed.client.workspace, null);
    assert.equal(parsed.client.host, null);
    assert.equal(parsed.client.model, null);
    assert.equal(parsed.client.turn_mode, null);
    assert.equal(parsed.client.app, undefined);
    assert.equal(parsed.chat.agent, "klanker-1");
    assert.equal(parsed.chat.session, "ses_abc");
    assert.equal(parsed.diagnostics, null);
  });

  it("keeps unparseable relay JSON strings as raw payload", () => {
    const parsed = JSON.parse(buildDiagnosticBundleJson({ doc, workspace: "ws1", relayChatJson: "{not json" }));
    assert.equal(parsed.chat.relay, "{not json");
    assert.equal(parsed.chat.client_messages.length, 2);
  });
});
