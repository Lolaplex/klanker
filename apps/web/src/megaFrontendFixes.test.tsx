import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { PowerComposer, chooseRecorderMimeType } from "./components/PowerComposer.tsx";
import { KlankerList, type SessionRow } from "./components/KlankerList.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { isFilterableOrigin, isInternalOrigin, originShortLabel } from "./sessionOrigin.ts";
import { runResumableTurn, type TurnEvent } from "./turnStream.ts";
import { api } from "./services/api.ts";
import { useChatSync } from "./hooks/useChatSync.ts";
import { useSidebarTree } from "./hooks/useSidebarTree.ts";
import type { ChatBucket, TurnBusy } from "./chatBuckets.ts";
import type { ChatMessage, KlankerInstance } from "./types/klanker.ts";

async function renderInDom(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    root,
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function flush(ms = 30) {
  await act(async () => new Promise((res) => setTimeout(res, ms)));
}

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://relay.test" },
} as unknown as KlankerInstance;

function composerProps(overrides: Record<string, unknown> = {}): any {
  return {
    instance: inst,
    input: "",
    onInput: () => {},
    onSubmit: () => {},
    onKeyDown: () => {},
    onPaste: () => {},
    onPickFiles: () => {},
    onDrop: () => {},
    onSteer: async () => {},
    files: [],
    setFiles: () => {},
    textareaRef: createRef<HTMLTextAreaElement>(),
    fileRef: createRef<HTMLInputElement>(),
    isLoading: false,
    sendHold: false,
    displaySpeaker: "Nova",
    session: "ses_1",
    workspace: "testing",
    persona: "default",
    ...overrides,
  };
}

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("composer draft isolation", () => {
  it("typing stays local and syncs the parent once on blur", async () => {
    const calls: string[] = [];
    const r = await renderInDom(<PowerComposer {...composerProps({ onInput: (v: string) => calls.push(v) })} />);
    try {
      const ta = document.querySelector("textarea") as HTMLTextAreaElement;
      assert.ok(ta);
      await act(async () => {
        ta.focus();
        setTextareaValue(ta, "h");
        setTextareaValue(ta, "hello");
      });
      assert.equal(ta.value, "hello");
      assert.deepEqual(calls, [], "per-keystroke input must never reach the root");
      await act(async () => {
        ta.blur();
        ta.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      });
      assert.deepEqual(calls, ["hello"]);
    } finally {
      r.unmount();
    }
    assert.deepEqual(calls, ["hello"], "unmount must not duplicate an already-synced draft");
  });
});

describe("honest iOS STT", () => {
  it("negotiates MIME types in iOS-first order", () => {
    const supported = new Set(["audio/aac", "audio/webm;codecs=opus"]);
    assert.equal(chooseRecorderMimeType((mime) => supported.has(mime)), "audio/aac");
    assert.equal(chooseRecorderMimeType((mime) => mime === "audio/mp4;codecs=mp4a.40.2"), "audio/mp4;codecs=mp4a.40.2");
    assert.equal(chooseRecorderMimeType(() => false), "");
  });

  it("sttConfigured=false never requests the microphone and shows the mobile-visible German reason", async () => {
    let mediaCalls = 0;
    Object.defineProperty(window.navigator, "mediaDevices", {
      value: { getUserMedia: () => { mediaCalls += 1; return Promise.resolve({ getTracks: () => [] }); } },
      configurable: true,
    });
    const r = await renderInDom(<PowerComposer {...composerProps({ sttConfigured: false })} />);
    try {
      const mic = document.querySelector('button[aria-label="Voice input"]') as HTMLButtonElement;
      assert.equal(mic.getAttribute("aria-disabled"), "true");
      await act(async () => mic.click());
      await flush();
      assert.equal(mediaCalls, 0, "getUserMedia must not run when relay STT is known-unconfigured");
      const html = document.body.innerHTML;
      assert.ok(html.includes("Spracheingabe ist auf diesem Host nicht konfiguriert"), "German STT explanation missing");
      assert.ok(!html.includes('className="hidden min-w-0'), "voice status must not be mobile-hidden");
    } finally {
      r.unmount();
    }
  });

  it("passes the negotiated MIME to MediaRecorder and stops mic tracks on unmount", async () => {
    const stops: number[] = [];
    const track = { stop: () => stops.push(1) };
    const stream = { getTracks: () => [track] } as unknown as MediaStream;
    const recorders: { options?: MediaRecorderOptions; state: string; stop: () => void }[] = [];
    class MockRecorder {
      static isTypeSupported(mime: string) { return mime === "audio/mp4"; }
      state = "inactive";
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onerror: (() => void) | null = null;
      onstop: (() => void) | null = null;
      mimeType = "audio/mp4";
      constructor(_stream: MediaStream, public options?: MediaRecorderOptions) {
        recorders.push(this);
      }
      start() { this.state = "recording"; }
      stop() { this.state = "inactive"; }
    }
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    Object.defineProperty(window.navigator, "mediaDevices", {
      value: { getUserMedia: async () => stream },
      configurable: true,
    });
    Object.defineProperty(globalThis, "MediaRecorder", { value: MockRecorder, configurable: true });
    const r = await renderInDom(<PowerComposer {...composerProps({ sttConfigured: true })} />);
    const mic = document.querySelector('button[aria-label="Voice input"]') as HTMLButtonElement;
    await act(async () => mic.click());
    await flush();
    assert.equal(recorders.length, 1);
    assert.equal(recorders[0].options?.mimeType, "audio/mp4");
    r.unmount();
    assert.equal(stops.length, 1, "unmount must stop the microphone track");
  });
});

describe("resumable 409 lease handling and active-run lookup", () => {
  async function* failing(err: Error): AsyncGenerator<TurnEvent> {
    throw err;
  }
  async function* gen(events: TurnEvent[]): AsyncGenerator<TurnEvent> {
    for (const ev of events) yield ev;
  }

  it("409 lease_held restores ownership context and attaches active_run_id without surfacing an error", async () => {
    const err = new Error("409: lease_held") as Error & { status?: number; payload?: unknown };
    err.status = 409;
    err.payload = { error: "lease_held", active_run_id: "run-live" };
    const statuses: (string | null)[] = [];
    const seen: string[] = [];
    let resets = 0;
    let leaseCalls = 0;
    const attachedRuns: (string | null | undefined)[] = [];
    const result = await runResumableTurn({
      open: () => failing(err),
      reattach: (runId) => {
        attachedRuns.push(runId);
        return gen([{ type: "delta", text: "server reply" }, { type: "trailer", session: "ses_1" }]);
      },
      onEvent: (ev) => seen.push(ev.text || ev.type),
      onReset: () => { resets += 1; },
      onLeaseConflict: () => { leaseCalls += 1; },
      onStatus: (s) => statuses.push(s),
      idleMs: 1000,
      maxReattach: 2,
      sleep: async () => {},
    });
    assert.equal(result, "done");
    assert.deepEqual(attachedRuns, ["run-live"]);
    assert.equal(leaseCalls, 1);
    assert.equal(resets, 1);
    assert.deepEqual(seen, ["server reply", "trailer"]);
    assert.ok(statuses.includes("Laufende Antwort auf dem Server — verbinde wieder..."));
  });

  it("opening a session with a nested active run attaches /v1/runs/stream and reconciles", async () => {
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];
    const events = [
      { type: "message", ts: new Date(Date.now() - 1000).toISOString(), metadata: { role: "user", content: "phone prompt" } },
      { type: "message", ts: new Date().toISOString(), metadata: { role: "assistant", content: "server reply" } },
    ];
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/v1/runs/active")) {
        return new Response(JSON.stringify({
          ok: true,
          active: true,
          run: { run_id: "run-live", session: "ses_1", workspace: "testing", active: true },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/v1/runs/stream")) {
        return new Response(
          `data: {"type":"attach","run":"run-live"}

` +
          `data: {"type":"delta","text":"server reply"}

` +
          `data: {"type":"trailer","session":"ses_1","returncode":0}

`,
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }
      if (url.includes("/sessions/ses_1")) {
        return new Response(JSON.stringify({ events, artifacts: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true, lines: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    };

    const chat = { id: "c1", session: "ses_1", messages: [] as ChatMessage[] };
    let chatState: Record<string, ChatBucket> = {
      "testing default": { openId: "c1", items: [chat] },
    };
    const setChats: React.Dispatch<React.SetStateAction<Record<string, ChatBucket>>> = (next) => {
      chatState = typeof next === "function" ? next(chatState) : next;
    };
    function Probe() {
      const turnBusyRef = React.useRef<Record<string, TurnBusy>>({});
      const evCache = React.useRef<Map<string, ChatMessage[]>>(new Map());
      useChatSync({
        activeInstance: inst,
        openChat: chat,
        selKey: "testing default",
        selWs: "testing",
        selPersona: "default",
        setChats,
        turnBusyRef,
        evCache,
        setSessionTitles: () => {},
        setStreamStatus: () => {},
      });
      return null;
    }
    const r = await renderInDom(<Probe />);
    try {
      await flush(120);
      const attach = urls.find((url) => url.includes("/v1/runs/stream"));
      assert.ok(attach, `no run attach request: ${urls.join(",")}`);
      assert.ok(attach.includes("run=run-live"), `nested run_id was not normalized into attach query: ${attach}`);
      assert.ok(
        chatState["testing default"].items[0].messages.some((m) => m.role === "klanker" && m.content.includes("server reply")),
        "persisted attached reply never reconciled into the open chat"
      );
    } finally {
      r.unmount();
      globalThis.fetch = originalFetch;
    }
  });

  it("api.getActiveRun queries workspace+session and returns null on older-relay 404", async () => {
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ ok: true, active: true, run: { run_id: "run-1", session: "ses_1", workspace: "testing" } }), { status: 200 });
    };
    try {
      const active = await api.getActiveRun(inst, { workspace: "testing", session: "ses_1" });
      assert.equal(active?.run_id, "run-1");
      assert.equal(active?.run, "run-1");
      assert.ok(urls[0].includes("/v1/runs/active?"));
      assert.ok(urls[0].includes("workspace=testing"));
      assert.ok(urls[0].includes("session=ses_1"));
      globalThis.fetch = async () => new Response("missing", { status: 404 });
      assert.equal(await api.getActiveRun(inst, { workspace: "testing", session: "ses_1" }), null);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("session origin cleanup and sidebar filtering", () => {
  it("uses full readable labels and hides delegate/internal channels from chips", () => {
    assert.equal(originShortLabel("telegram"), "Telegram");
    assert.equal(originShortLabel("discord"), "Discord");
    assert.equal(originShortLabel("cron"), "Cron");
    assert.equal(originShortLabel("slack"), "slack");
    assert.equal(originShortLabel("antigravity"), "Imported");
    assert.equal(isInternalOrigin("delegate"), true);
    assert.equal(isFilterableOrigin("web"), false);
    assert.equal(isFilterableOrigin("local"), false);
    assert.equal(isFilterableOrigin("telegram"), true);
  });

  it("delegate rows are hidden client-side and no cryptic filter chips render", async () => {
    const rows: SessionRow[] = [
      { chatId: "c-del", session: "s-del", label: "delegate thread", pending: false, origin_channel: "delegate" },
      { chatId: "c-tg", session: "s-tg", label: "telegram thread", pending: false, origin_channel: "telegram" },
    ];
    const props: any = {
      workspaces: [{ id: "alpha", label: "Alpha" }],
      wsHostsOf: () => undefined,
      personasOf: () => [{ id: "nova", name: "Nova", role: "coder" }],
      sessionRowsOf: () => rows,
      selWs: "alpha",
      selPersona: "nova",
      openChatId: null,
      width: 260,
      collapsed: false,
      onResize: () => {},
      onToggleCollapse: () => {},
      onExpandWs: () => {},
      onExpandPersona: () => {},
      onSelectChat: () => {},
      onNewChat: () => {},
      onDeleteChat: () => {},
      onNewWorkspace: () => {},
      onDeleteWorkspace: () => {},
      onWorkspaceSettings: () => {},
      onNewPersona: () => {},
      onDeletePersona: () => {},
    };
    const r = await renderInDom(<ContextMenuProvider><KlankerList {...props} /></ContextMenuProvider>);
    try {
      await flush(60);
      const html = document.body.innerHTML;
      assert.ok(!html.includes("delegate thread"), "delegate session row must be hidden");
      assert.ok(html.includes("Telegram"), "readable Telegram chip/pill missing");
      assert.ok(!html.includes(">DELE<") && !html.includes(">ANTI<") && !html.includes(">LOCA<"), "cryptic sliced chip leaked");
      const filters = [...document.querySelectorAll("[data-origin-filter]")].map((el) => el.getAttribute("data-origin-filter"));
      assert.ok(filters.includes("telegram"));
      assert.ok(!filters.includes("web") && !filters.includes("local") && !filters.includes("delegate"));
    } finally {
      r.unmount();
    }
  });

  it("useSidebarTree negative-caches 404 session detail lookups", async () => {
    const source = readFileSync("src/hooks/useSidebarTree.ts", "utf-8");
    assert.ok(source.includes("missingSessionsRef"), "negative cache ref missing");
    assert.ok(source.includes("missingSessionsRef.current.has(ck)"), "404 cache is not consulted before retrying");
    assert.ok(source.includes("missingSessionsRef.current.delete"), "fresh session lists must clear negative-cache entries");

    const missingSession = `ses_missing_${Date.now()}`;
    const originalFetch = globalThis.fetch;
    let detailCalls = 0;
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(`/sessions/${missingSession}`)) {
        detailCalls += 1;
        return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    let tree: ReturnType<typeof useSidebarTree> | null = null;
    function Probe() {
      tree = useSidebarTree({
        activeInstance: inst,
        status: null,
        chats: {},
        setSelWs: () => {},
        setWsNote: () => {},
        evCache: { current: new Map() } as never,
        onResetApprovals: () => {},
      });
      return null;
    }
    const r = await renderInDom(<Probe />);
    try {
      await act(async () => tree?.prefetchSession("testing", "default", missingSession));
      await flush(60);
      await act(async () => tree?.prefetchSession("testing", "default", missingSession));
      await flush(60);
      assert.equal(detailCalls, 1, "a missing_404 session detail lookup was retried instead of negative-cached");
    } finally {
      r.unmount();
      globalThis.fetch = originalFetch;
    }
  });
});
