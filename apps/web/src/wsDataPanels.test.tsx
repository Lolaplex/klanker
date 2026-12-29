import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { WsAllowlistPanel, WsUsagePanel } from "./components/WsDataPanels.tsx";
import { WsMemoryTab, WsSkillsRoutinesTab } from "./components/WsManageTabs.tsx";
import { clearSWRCache } from "./services/swrCache.ts";
import type { KlankerInstance } from "./types/klanker.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stubFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    const out = handler(url, init);
    if (out instanceof Response) return out;
    return jsonRes(out ?? { ok: true });
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

async function renderInDom(el: React.ReactElement): Promise<{ html: () => string; unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    html: () => document.body.innerHTML,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const flush = async (ms = 30) => act(async () => new Promise((res) => setTimeout(res, ms)));

async function until<T>(fn: () => T | null | undefined | false, label: string, tries = 30): Promise<T> {
  for (let i = 0; i < tries; i += 1) {
    const out = fn();
    if (out) return out;
    await flush(20);
  }
  throw new Error(`missing: ${label}`);
}

function buttonWithText(text: string): HTMLButtonElement {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.textContent || "").trim() === text);
  assert.ok(button, `${text} button missing`);
  return button;
}

function buttonContainingText(text: string): HTMLButtonElement {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.textContent || "").includes(text));
  assert.ok(button, `${text} button missing`);
  return button;
}

async function setTextareaValue(el: HTMLTextAreaElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

function settingsStub(url: string) {
  if (url.includes("/memory/file")) return { ok: true, path: "notes/a.md", content: "remember this" };
  if (url.includes("/memory")) return { ok: true, files: [{ path: "notes/a.md", bytes: 13 }] };
  if (url.includes("/skills/")) return { ok: true, name: "review", content: "# review\n" };
  if (url.includes("/skills")) return { ok: true, skills: [{ name: "review", files: 1, bytes: 30 }] };
  if (url.includes("/approvals/allowlist")) return { ok: true, patterns: ["git status"], workspace: "alpha" };
  if (url.includes("/store/items")) return { items: [] };
  return { ok: true };
}

async function openMemoryEditor(): Promise<HTMLTextAreaElement> {
  const row = await until(
    () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.textContent || "").trim() === "notes/a.md"),
    "memory row"
  );
  await act(async () => row.click());
  return until(() => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit memory"]'), "memory editor");
}

beforeEach(() => {
  clearSWRCache();
  document.body.innerHTML = "";
});

describe("workspace settings data panels", () => {
  it("loads memory, skills and allowlist; memory rows open the editor", async () => {
    const fx = stubFetch(settingsStub);
    const r = await renderInDom(
      <>
        <WsMemoryTab instance={inst} workspace="alpha" />
        <WsSkillsRoutinesTab instance={inst} workspace="alpha" />
        <WsAllowlistPanel instance={inst} workspace="alpha" />
      </>
    );
    try {
      await flush(80);
      const html = r.html();
      assert.ok(html.includes("notes/a.md"), "memory row missing");
      assert.ok(html.includes("review"), "skill row missing");
      assert.ok(html.includes("git status"), "allowlist row missing");
      assert.ok(html.includes("new memory") && html.includes("new skill"), "create affordances missing");
      const editor = await openMemoryEditor();
      assert.ok(editor.value.includes("remember this"), "memory editor did not load content");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("new memory opens today's note when it exists instead of replacing it", async () => {
    const today = `notes/${new Date().toISOString().slice(0, 10)}.md`;
    const fx = stubFetch((url) => url.includes("/memory/file")
      ? { ok: true, path: today, content: "written this morning" }
      : { ok: true, files: [{ path: today, bytes: 20 }] });
    const r = await renderInDom(<WsMemoryTab instance={inst} workspace="memory-today" />);
    try {
      await flush(80);
      const button = [...document.querySelectorAll("button")].find((b) => b.textContent === "new memory")!;
      await act(async () => button.click());
      await flush(80);
      assert.equal((document.querySelector('textarea[aria-label="Edit memory"]') as HTMLTextAreaElement)?.value, "written this morning");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("saving memory sends the edited text", async () => {
    const fx = stubFetch(settingsStub);
    const workspace = "memory-save";
    const r = await renderInDom(<WsMemoryTab instance={inst} workspace={workspace} />);
    try {
      await flush(80);
      const editor = await openMemoryEditor();
      await setTextareaValue(editor, "remember this\nedited memory text");
      await act(async () => buttonWithText("Save").click());
      await flush(80);
      const put = fx.calls.find((c) => c.url.includes("/v1/klanker/memory/file") && c.init?.method === "PUT");
      assert.ok(put, "memory PUT missing");
      assert.deepEqual(JSON.parse(String(put.init?.body || "{}")), {
        workspace,
        path: "notes/a.md",
        content: "remember this\nedited memory text",
      });
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("a failed memory save keeps the typed text", async () => {
    const fx = stubFetch((url, init) => {
      if (url.includes("/memory/file") && init?.method === "PUT") return jsonRes({ error: "disk full" }, 500);
      return settingsStub(url);
    });
    const r = await renderInDom(<WsMemoryTab instance={inst} workspace="memory-fail" />);
    try {
      await flush(80);
      const editor = await openMemoryEditor();
      await setTextareaValue(editor, "typed but unsaved");
      await act(async () => buttonWithText("Save").click());
      await flush(80);
      const stillOpen = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit memory"]');
      assert.equal(stillOpen?.value, "typed but unsaved");
      assert.ok(r.html().includes("disk full"), "inline save error missing");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("skill rows open the editor and saving sends the edited content", async () => {
    const fx = stubFetch(settingsStub);
    const workspace = "skill-save";
    const r = await renderInDom(<WsSkillsRoutinesTab instance={inst} workspace={workspace} />);
    try {
      await flush(80);
      await act(async () => buttonWithText("review").click());
      const editor = await until(() => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit skill"]'), "skill editor");
      assert.equal(editor.value, "# review\n");
      await setTextareaValue(editor, "# review\nupdated skill");
      await act(async () => buttonWithText("Save").click());
      await flush(80);
      const put = fx.calls.find((c) => c.url.includes("/v1/klanker/skills/review") && c.init?.method === "PUT");
      assert.ok(put, "skill PUT missing");
      assert.deepEqual(JSON.parse(String(put.init?.body || "{}")), { workspace, content: "# review\nupdated skill" });
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("workspace records open rendered content inline and return with back", async () => {
    const fx = stubFetch((url) => {
      if (url.includes("/store/items")) return { items: [{ id: "task-1", kinds: ["task"], attrs: { title: "fix bug", status: "open" }, ts: "2026-01-01T00:00:00Z" }] };
      if (url.includes("/store/pane/task-1")) return { entity: "task-1", target: "ical", content: "BEGIN:VTASK\nSUMMARY:fix bug\nEND:VTASK", mime: "text/calendar" };
      return settingsStub(url);
    });
    const r = await renderInDom(<WsMemoryTab instance={inst} workspace="records-inline" />);
    try {
      await flush(100);
      await act(async () => buttonContainingText("fix bug").click());
      await flush(80);
      assert.ok(r.html().includes("SUMMARY:fix bug"), "rendered record content missing");
      await act(async () => buttonWithText("back").click());
      await flush(40);
      assert.ok(buttonContainingText("fix bug"), "record list did not return after back");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("usage makes no request before opening, then asks for seven workspace days", async () => {
    const fx = stubFetch((url) => {
      if (url.includes("/stats")) return { ok: true, stats: { sessions_count: 1, top_tools: [], top_errors: [] } };
      if (url.includes("/doctor")) return { ok: true, checks: [], failed: 0, warned: 0 };
      return { ok: true };
    });
    const workspace = "usage-lazy";
    const r = await renderInDom(<WsUsagePanel instance={inst} workspace={workspace} />);
    try {
      await flush(80);
      assert.ok(!fx.calls.some((c) => c.url.includes("/stats")), "stats requested before opening");
      assert.ok(!fx.calls.some((c) => c.url.includes("/doctor")), "doctor requested before opening");
      await act(async () => buttonWithText("+ usage & diagnostics").click());
      await flush(80);
      const stats = fx.calls.find((c) => c.url.includes("/stats"));
      assert.ok(stats, "stats request missing after opening");
      assert.equal(stats.url.replace("http://127.0.0.1:8787", ""), `/v1/klanker/stats?workspace=${workspace}&days=7`);
      assert.ok(fx.calls.some((c) => c.url.includes("/v1/klanker/doctor")), "doctor request missing after opening");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});
