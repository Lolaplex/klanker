import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act, createRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AdaptivePopover, shouldUseBottomSheet } from "./components/ui/AdaptivePopover.tsx";
import { BottomSheet } from "./components/ui/BottomSheet.tsx";
import { ContextMenuProvider, useContextMenu } from "./components/ui/ContextMenu.tsx";
import { useLongPress } from "./hooks/useLongPress.ts";
import { copyText, downloadText } from "./chatExport.ts";
import { api } from "./services/api.ts";
import { containsMarkdownMath } from "./markdownMath.ts";
import { loadMarkdownMath } from "./components/MarkdownRenderer.tsx";
import { personaToolInfo } from "./components/ToolTimelineRows.tsx";
import { personaFaceToSvg, updateDocumentFavicon } from "./activity/favicon.ts";
import { PowerComposer } from "./components/PowerComposer.tsx";
import type { KlankerInstance } from "./types/klanker.ts";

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

async function flush(ms = 40) {
  await act(async () => new Promise((res) => setTimeout(res, ms)));
}

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

describe("W30 #234 adaptive bottom sheets", () => {
  it("uses sheets for touch/pen, popovers for explicit mouse, media fallback otherwise", () => {
    assert.equal(shouldUseBottomSheet("touch"), true);
    assert.equal(shouldUseBottomSheet("pen"), true);
    assert.equal(shouldUseBottomSheet("mouse"), false);
    assert.equal(shouldUseBottomSheet(""), false);
  });

  it("BottomSheet renders a 44px-ready drawer with scrim and handle", async () => {
    const r = await renderInDom(
      <BottomSheet open onOpenChange={() => {}} title="Test menu">
        <button type="button" className="min-h-11">row</button>
      </BottomSheet>
    );
    try {
      await flush();
      const html = document.body.innerHTML;
      assert.ok(html.includes("bg-black/70"), "scrim missing");
      assert.ok(html.includes("rounded-t-2xl"), "rounded sheet missing");
      assert.ok(html.includes("var(--vvh,100dvh)") && html.includes("82dvh"), "keyboard-aware sheet height cap missing");
      assert.ok(html.includes("--kb-inset"), "keyboard inset bottom padding missing");
      assert.ok(html.includes("role=\"dialog\""), "drawer dialog missing");
    } finally { r.unmount(); }
  });

  it("AdaptivePopover selects a sheet after a real touch trigger press", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <AdaptivePopover
          open={open}
          onOpenChange={setOpen}
          title="Adaptive test"
          trigger={<button type="button" data-testid="adaptive-trigger">open</button>}
        >
          {({ isSheet }) => <div data-testid={isSheet ? "adaptive-sheet-body" : "adaptive-popover-body"}>body</div>}
        </AdaptivePopover>
      );
    }
    const r = await renderInDom(<Harness />);
    try {
      const trigger = document.querySelector('[data-testid="adaptive-trigger"]') as HTMLButtonElement;
      trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "touch", pointerId: 1, isPrimary: true } as never));
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      await flush(80);
      assert.ok(document.querySelector('[data-testid="adaptive-sheet-body"]'), "touch trigger did not select sheet mode");
    } finally { r.unmount(); }
  });

  it("ContextMenu explicit sheet mode reuses rows with min-h-11 touch targets", async () => {
    function Harness() {
      const { openMenu } = useContextMenu();
      return <button type="button" data-testid="cm-open" onClick={() => openMenu({ clientX: 8, clientY: 8, preventDefault() {}, stopPropagation() {} }, [{ id: "one", label: "One" }], { sheet: true })}>open</button>;
    }
    const r = await renderInDom(<ContextMenuProvider><Harness /></ContextMenuProvider>);
    try {
      const btn = document.querySelector('[data-testid="cm-open"]') as HTMLButtonElement;
      await act(async () => btn.click());
      await flush(60);
      const menu = document.querySelector('[data-testid="context-menu"]');
      assert.ok(menu, "sheet context menu missing");
      assert.equal(menu.getAttribute("data-menu-sheet"), "true");
      assert.ok(menu.innerHTML.includes("min-h-11"), "touch row height missing");
    } finally { r.unmount(); }
  });

  it("useLongPress cancels cleanly on scroll", async () => {
    let fired = 0;
    function Harness() {
      const bind = useLongPress<string>(() => { fired += 1; });
      return <button type="button" data-testid="lp-target" {...bind("row")}>row</button>;
    }
    const r = await renderInDom(<Harness />);
    try {
      const row = document.querySelector('[data-testid="lp-target"]') as HTMLButtonElement;
      row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "touch", pointerId: 1, isPrimary: true, clientX: 4, clientY: 4 } as never));
      await flush(100);
      window.dispatchEvent(new Event("scroll"));
      await flush(500);
      assert.equal(fired, 0, "scroll did not cancel the pending press");
    } finally { r.unmount(); }
  });
});

describe("W30 #135 export and copy helpers", () => {
  it("copyText uses async clipboard and reports success", async () => {
    const writes: string[] = [];
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText: async (text: string) => { writes.push(text); } },
      configurable: true,
    });
    assert.equal(await copyText("hello transcript"), true);
    assert.deepEqual(writes, ["hello transcript"]);
  });

  it("downloadText appends the anchor to document.body before clicking", async () => {
    const proto = window.HTMLAnchorElement.prototype;
    const originalClick = proto.click;
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    let attachedAtClick = false;
    let removed = false;
    proto.click = function click(this: HTMLAnchorElement) {
      attachedAtClick = document.body.contains(this);
    };
    URL.createObjectURL = (() => "blob:test") as typeof URL.createObjectURL;
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;
    const originalRemove = proto.remove;
    proto.remove = function remove(this: HTMLAnchorElement) {
      removed = true;
      originalRemove.call(this);
    };
    try {
      downloadText("chat.md", "body", "text/markdown");
      assert.equal(attachedAtClick, true, "anchor was not body-attached at click time");
      assert.equal(removed, true, "anchor was not removed after click");
    } finally {
      proto.click = originalClick;
      proto.remove = originalRemove;
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });

  it("api.exportSession hits the relay route and returns null on older-relay 404", async () => {
    const calls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response("missing", { status: 404 });
    };
    try {
      const out = await api.exportSession(inst, "testing", "ses_1", "md");
      assert.equal(out, null);
      assert.ok(calls[0]?.includes("/v1/workspaces/testing/sessions/ses_1/export?format=md"), calls[0]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("W30 #67 persona mentions and inline cards", () => {
  it("offers addressable personas for @ mentions while excluding self and closed personas", async () => {
    const originalListPersonas = api.listPersonas;
    const originalListMemory = api.listMemory;
    const originalListSkills = api.listSkills;
    const originalFetch = globalThis.fetch;
    api.listPersonas = (async () => [
      { id: "nova", name: "Nova", accepts_messages: true },
      { id: "self", name: "Self", accepts_messages: true },
      { id: "closed", name: "Closed", accepts_messages: false },
    ]) as typeof api.listPersonas;
    api.listMemory = (async () => []) as typeof api.listMemory;
    api.listSkills = (async () => []) as typeof api.listSkills;
    globalThis.fetch = async () => new Response(JSON.stringify({ files: [] }), { status: 200 });
    const textareaRef = createRef<HTMLTextAreaElement>();
    const fileRef = createRef<HTMLInputElement>();
    const r = await renderInDom(
      <PowerComposer
        instance={inst}
        input="@nov"
        onInput={() => {}}
        onSubmit={() => {}}
        onKeyDown={() => {}}
        onPaste={() => {}}
        onPickFiles={() => {}}
        onDrop={() => {}}
        onSteer={async () => {}}
        files={[]}
        setFiles={() => {}}
        textareaRef={textareaRef}
        fileRef={fileRef}
        isLoading={false}
        sendHold={false}
        displaySpeaker="Self"
        session="ses_1"
        workspace="testing"
        persona="self"
      />
    );
    try {
      await flush(260);
      const popup = document.querySelector('[data-testid="composer-popup"]');
      assert.ok(popup, "mention popup missing");
      assert.ok(popup.textContent?.includes("Nova"), "persona suggestion missing");
      assert.ok(!popup.textContent?.includes("Closed"), "closed persona must be filtered");
      assert.ok(!popup.textContent?.includes("Self"), "self persona must be filtered");
    } finally {
      r.unmount();
      api.listPersonas = originalListPersonas;
      api.listMemory = originalListMemory;
      api.listSkills = originalListSkills;
      globalThis.fetch = originalFetch;
    }
  });

  it("projects persona.ask and persona.handoff tool rows into compact card data", () => {
    const ask = personaToolInfo({
      id: "t1",
      kind: "tool",
      title: "persona.ask",
      status: "ok",
      args: JSON.stringify({ from_persona: "alpha", to_persona: "nova", question: "review?" }),
      result: JSON.stringify({ reply: "looks good" }),
    });
    assert.equal(ask?.kind, "ask");
    assert.equal(ask?.from, "alpha");
    assert.equal(ask?.to, "nova");
    assert.equal(ask?.summary, "looks good");
    const handoff = personaToolInfo({ id: "t2", kind: "tool", title: "persona.handoff", status: "error", args: "{}", result: "", error: "failed" });
    assert.equal(handoff?.kind, "handoff");
    assert.equal(handoff?.status, "error");
  });
});

describe("W30 #194 persona favicon", () => {
  const face = { appearance: { seed: 7, hue: 0, eye: 1 }, avatar: null };

  it("renders a 32px SVG data URL with an activity badge for busy states", () => {
    const href = personaFaceToSvg(face, "tool-running");
    assert.ok(href.startsWith("data:image/svg+xml;charset=utf-8,"));
    const svg = decodeURIComponent(href.split(",")[1]);
    assert.ok(svg.includes('width="32"'), "32px width missing");
    assert.ok(svg.includes("<path"), "face body missing");
    assert.ok(svg.includes('cx="25"'), "activity badge missing");
    assert.ok(!/#[0-9a-f]{3,8}/i.test(svg), "raw hex color leaked into favicon SVG");
  });

  it("updates or creates the document icon link", () => {
    document.head.innerHTML = "";
    updateDocumentFavicon("data:image/svg+xml;charset=utf-8,one");
    const link = document.querySelector('link[rel="icon"]');
    assert.ok(link, "icon link missing");
    assert.equal(link.getAttribute("href"), "data:image/svg+xml;charset=utf-8,one");
    updateDocumentFavicon("/klanker.svg");
    assert.equal(document.querySelectorAll('link[rel="icon"]').length, 1, "duplicate icon links created");
    assert.equal(link.getAttribute("href"), "/klanker.svg");
  });
});

describe("W30 #181 lazy markdown math", () => {
  it("detects real math delimiters without treating currency as math", () => {
    assert.equal(containsMarkdownMath("energy $E=mc^2$"), true);
    assert.equal(containsMarkdownMath("display $$x^2$$"), true);
    assert.equal(containsMarkdownMath("inline \\(x^2\\)"), true);
    assert.equal(containsMarkdownMath("costs $5 and $10"), false);
    assert.equal(containsMarkdownMath("plain markdown"), false);
  });

  it("loads math plugins only through the lazy math loader", async () => {
    const plugins = await loadMarkdownMath();
    assert.equal(plugins.remarkPlugins.length, 1);
    assert.equal(plugins.rehypePlugins.length, 1);
  });
});
