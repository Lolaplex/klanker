import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { createRef } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { ContextMenuProvider, useContextMenu, type ContextMenuItem } from "./components/ui/ContextMenu.tsx";
import { KlankerList, type SessionRow } from "./components/KlankerList.tsx";
import { Header } from "./components/Header.tsx";
import { PowerComposer } from "./components/PowerComposer.tsx";
import { ChatConsole } from "./components/ChatConsole.tsx";
import { readThemePreference, setThemePreference } from "./theme.ts";
import type { KlankerInstance } from "./types/klanker.ts";

// Wave 9A oracle: Omnus interaction mechanics are transferred while the
// monochrome token system remains Klanker-owned.

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(el);
  });
  return {
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function src(path: string): string {
  return readFileSync(path, "utf-8");
}

function contextClick(target: Element, x = 40, y = 40): MouseEvent {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y });
  target.dispatchEvent(event);
  return event;
}

function key(keyName: string) {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true }));
}

function buttonWithText(root: ParentNode, text: string): HTMLButtonElement {
  const hit = Array.from(root.querySelectorAll("button")).find((b) => (b.textContent || "").includes(text));
  assert.ok(hit, `button containing ${text} missing`);
  return hit as HTMLButtonElement;
}

function assertUniformMenuIcon(menu: ParentNode, itemId: string) {
  const row = menu.querySelector(`[data-menu-item="${itemId}"]`) as HTMLButtonElement;
  assert.ok(row, `menu row ${itemId} missing`);
  const gutter = row.querySelector("span:first-child") as HTMLElement;
  const icon = row.querySelector("svg");
  assert.ok(gutter?.className.includes("h-3.5") && gutter.className.includes("w-3.5"), `menu row ${itemId} icon gutter missing`);
  assert.ok(icon, `menu row ${itemId} icon missing`);
  assert.ok(icon.classList.contains("h-3.5") && icon.classList.contains("w-3.5"), `menu row ${itemId} icon is not uniform 3.5px sizing`);
}

const listProps = {
  workspaces: [{ id: "alpha", label: "Alpha", kind: "local" }],
  wsHostsOf: () => undefined,
  personasOf: () => [{ id: "default", name: "Nova", role: "coder" }],
  sessionRowsOf: (): SessionRow[] => [
    { chatId: "c1", session: "ses_one", label: "fix the shell navigation", pending: false, host: "storm", branch: "feat/ui-w9", repo: "Lolaplex/klanker", wip_unpushed: true },
  ],
  selWs: "alpha",
  selPersona: "default",
  openChatId: "c1",
  width: 260,
  collapsed: false,
  onResize: () => {},
  onToggleCollapse: () => {},
  onExpandWs: () => {},
  onExpandPersona: () => {},
  onSelectChat: () => {},
  onNewChat: () => {},
  onDeleteChat: () => {},
  onRenameChat: () => {},
  onForkChat: () => {},
  onNewWorkspace: () => {},
  onDeleteWorkspace: () => {},
  onWorkspaceSettings: () => {},
  onNewPersona: () => {},
  onDeletePersona: () => {},
} as const;

function renderList(extra: Record<string, unknown> = {}) {
  return renderInDom(
    React.createElement(ContextMenuProvider, null,
      React.createElement(KlankerList, { ...listProps, ...extra } as never))
  );
}

describe("W9A motion grammar", () => {
  it("defines the Omnus easing/enter/press utilities with reduced-motion fallbacks", () => {
    const css = src("src/index.css");
    for (const needle of [
      "--ease-out-expo: cubic-bezier(0.22, 1, 0.36, 1)",
      "--ease-menu: cubic-bezier(0.16, 1, 0.3, 1)",
      "--ease-modal: cubic-bezier(0.34, 1.4, 0.64, 1)",
      ".klanker-menu-enter",
      ".klanker-modal-enter",
      ".klanker-backdrop-enter",
      ".klanker-press",
      "scale(0.92)",
      "scale(0.94) translateY(6px)",
      "@media (prefers-reduced-motion: reduce)",
    ]) assert.ok(css.includes(needle), `motion grammar missing ${needle}`);
    assert.ok(src("src/components/ui/Dialog.tsx").includes("klanker-modal-enter"), "dialog modal animation missing");
    assert.ok(src("src/components/ui/Dialog.tsx").includes("klanker-backdrop-enter"), "dialog backdrop animation missing");
    assert.ok(src("src/components/ui/Popover.tsx").includes("klanker-menu-enter"), "popover menu animation missing");
    assert.ok(src("src/components/ui/Select.tsx").includes("klanker-menu-enter"), "select menu animation missing");
  });
});

describe("W9A universal context menu", () => {
  function Probe({ items }: { items: ContextMenuItem[] }) {
    const { openMenu } = useContextMenu();
    return React.createElement("button", {
      type: "button",
      "data-testid": "menu-probe",
      onContextMenu: (e: React.MouseEvent) => openMenu(e, items, { sheet: false }),
    }, "probe");
  }

  it("opens above the shell, clamps inside the viewport, keyboard-selects, and dismisses", async () => {
    const oldW = Object.getOwnPropertyDescriptor(window, "innerWidth");
    const oldH = Object.getOwnPropertyDescriptor(window, "innerHeight");
    Object.defineProperty(window, "innerWidth", { value: 400, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 400, configurable: true });
    const picked: string[] = [];
    const items: ContextMenuItem[] = [
      { id: "first", label: "First action", onSelect: () => picked.push("first") },
      { id: "second", label: "Second action", shortcut: "⌘2", onSelect: () => picked.push("second") },
      { id: "sep", separator: true },
      { id: "danger", label: "Danger action", danger: true, onSelect: () => picked.push("danger") },
    ];
    const r = await renderInDom(React.createElement(ContextMenuProvider, null, React.createElement(Probe, { items })));
    try {
      const probe = document.querySelector('[data-testid="menu-probe"]') as HTMLElement;
      let event!: MouseEvent;
      await act(async () => {
        event = contextClick(probe, 395, 395);
      });
      assert.ok(event.defaultPrevented, "browser context menu was not prevented");
      const menu = document.querySelector('[data-testid="context-menu"]') as HTMLElement;
      assert.ok(menu, "context menu did not open");
      assert.ok(menu.className.includes("z-[90]") || (menu.parentElement?.className || "").includes("z-[90]"), "portal z layer missing");
      assert.ok(menu.className.includes("klanker-menu-enter"), "menu enter animation missing");
      assert.ok(menu.className.includes("bg-panel") && menu.className.includes("border-subtle"), "monochrome panel tokens missing");
      assert.ok(menu.className.includes("min-w-[184px]") && menu.className.includes("rounded-lg") && menu.className.includes("p-1") && menu.className.includes("shadow-lg"), "compact polished menu container missing");
      const firstRow = menu.querySelector('[data-menu-item="first"]') as HTMLElement;
      assert.ok(firstRow, "first menu row missing");
      for (const token of ["rounded-md", "px-2.5", "py-1.5", "text-[11px]", "leading-4", "hover:bg-hover", "focus-visible:bg-hover"]) {
        assert.ok(firstRow.className.includes(token), `menu row missing ${token}`);
      }
      const dangerRow = menu.querySelector('[data-menu-item="danger"]') as HTMLElement;
      assert.ok(dangerRow?.className.includes("text-danger") && dangerRow.className.includes("hover:bg-danger/10"), "danger row treatment missing");
      assert.ok(parseFloat(menu.style.left) <= 400 - 184 - 8 + 0.5, `right edge not clamped: ${menu.style.left}`);
      assert.ok(parseFloat(menu.style.top) < 395, `bottom edge not clamped/flipped: ${menu.style.top}`);

      await act(async () => key("ArrowDown"));
      await act(async () => key("Enter"));
      assert.deepEqual(picked, ["second"], "ArrowDown+Enter did not activate the second selectable row");
      assert.ok(!document.querySelector('[data-testid="context-menu"]'), "menu stayed open after selection");

      await act(async () => {
        contextClick(probe, 40, 40);
      });
      await act(async () => key("Escape"));
      assert.ok(!document.querySelector('[data-testid="context-menu"]'), "Escape did not dismiss the menu");

      await act(async () => {
        contextClick(probe, 40, 40);
      });
      await act(async () => {
        document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
      });
      assert.ok(!document.querySelector('[data-testid="context-menu"]'), "outside pointerdown did not dismiss the menu");
    } finally {
      r.unmount();
      if (oldW) Object.defineProperty(window, "innerWidth", oldW);
      if (oldH) Object.defineProperty(window, "innerHeight", oldH);
    }
  });

  it("suppresses the native menu on app chrome but preserves it for editable controls and text selection", async () => {
    const r = await renderInDom(React.createElement(ContextMenuProvider, null,
      React.createElement("div", null,
        React.createElement("div", { "data-testid": "chrome-surface" }, "chrome"),
        React.createElement("input", { "data-testid": "native-input", value: "editable", readOnly: true }),
        React.createElement("textarea", { "data-testid": "native-textarea", value: "editable", readOnly: true }),
        React.createElement("div", { "data-testid": "native-contenteditable", contentEditable: true, suppressContentEditableWarning: true }, "editable"),
        React.createElement("span", { "data-testid": "selected-copy-text" }, "copy me")
      )
    ));
    const selection = window.getSelection();
    try {
      const chrome = document.querySelector('[data-testid="chrome-surface"]') as HTMLElement;
      const chromeEvent = contextClick(chrome);
      assert.equal(chromeEvent.defaultPrevented, true, "app chrome did not suppress the native context menu");

      for (const testId of ["native-input", "native-textarea", "native-contenteditable"]) {
        const editable = document.querySelector(`[data-testid="${testId}"]`) as HTMLElement;
        assert.ok(editable, `${testId} missing`);
        const editableEvent = contextClick(editable);
        assert.equal(editableEvent.defaultPrevented, false, `${testId} lost the native editable context menu`);
      }

      const copyTextEl = document.querySelector('[data-testid="selected-copy-text"]') as HTMLElement;
      const range = document.createRange();
      range.selectNodeContents(copyTextEl);
      selection?.removeAllRanges();
      selection?.addRange(range);
      const selectedEvent = contextClick(chrome);
      assert.equal(selectedEvent.defaultPrevented, false, "selected text lost the native copy context menu");
    } finally {
      selection?.removeAllRanges();
      r.unmount();
    }
  });
});

describe("W9A sidebar rail, row menus, rename and focus", () => {
  it("renders the collapsed 52px rail with herder entry, search and workspace switcher", async () => {
    const r = await renderList({ collapsed: true });
    try {
      const aside = document.querySelector("aside") as HTMLElement;
      assert.equal(aside.dataset.collapsed, "true");
      assert.ok(aside.className.includes("md:w-[52px]"), "52px collapsed width missing");
      assert.ok(aside.className.includes("transition") || aside.style.transition.includes("0.34s"), "340ms width transition missing");
      assert.ok(aside.querySelector('[title="Expand sidebar (Ctrl/⌘ B)"]'), "expand icon action missing");
      assert.ok(aside.querySelector('[data-testid="sidebar-search-trigger"]'), "search trigger missing from collapsed rail");
      assert.ok(aside.querySelector('[data-testid="herder-home-entry"]'), "herder entry missing from collapsed rail");
      assert.equal(aside.querySelector('[data-testid="continuum-mode-toggle"]'), null, "continuum toggle must never render");
    } finally {
      r.unmount();
    }
  });

  it("opens the workspace context menu with specialist and lifecycle actions", async () => {
    const r = await renderList();
    try {
      const expanded = document.querySelector("aside") as HTMLElement;
      assert.ok(expanded, "expanded sidebar missing");
      await act(async () => {
        contextClick(buttonWithText(expanded, "Alpha"));
      });
      const menu = document.querySelector('[data-testid="context-menu"]') as HTMLElement;
      assert.ok(menu, "workspace context menu missing");
      for (const label of ["New Specialist", "Workspace settings", "Share / Invite", "Archive workspace"]) {
        assert.ok((menu.textContent || "").includes(label), `workspace menu missing ${label}`);
      }
      for (const itemId of ["new-persona", "workspace-settings", "share-invite", "archive-workspace"]) {
        assertUniformMenuIcon(menu, itemId);
      }
      assert.ok(!(menu.textContent || "").includes("New chat"), "workspace menu still offers legacy new-chat");
      await act(async () => key("Escape"));
    } finally {
      r.unmount();
    }
  });

  it("MAIN-3: narrow-width sidebar auto-collapse is retired with the wide sidebar chrome", () => {
    // The static sidebar no longer exists — secondary navigation is an
    // on-demand drawer at every width, so there is nothing to auto-collapse.
    const app = src("src/App.tsx");
    assert.equal(app.includes("SIDEBAR_AUTO_COLLAPSE_WIDTH"), false, "auto-collapse threshold must stay retired");
    assert.equal(app.includes("allowExpandedOnNarrow"), false, "narrow-expansion override must stay retired");
    assert.equal(app.includes("effectiveSidebarCollapsed"), false, "persisted collapse state must stay retired");
    assert.equal(app.includes('localStorage.getItem("klanker.sidebar.width")'), false, "sidebar width persistence must stay retired");
    assert.ok(src("src/components/KlankerList.tsx").includes('transition: isDragging ? "none" :'), "drag-resize does not disable width transition");
  });
});

describe("W9A header declutter", () => {
  it("keeps theme control in Settings while the Header shell stays decluttered", async () => {
    const r = await renderInDom(React.createElement(Header, {
      activeInstance: inst,
      selWs: "alpha",
      onOpenSettings: () => {},
      onOpenWorkspace: () => {},
      onOpenNav: () => {},
      onOpenPalette: () => {},
      onToggleWorkbench: () => {},
    }));
    try {
      assert.equal(document.querySelector('button[aria-label="Toggle dark / white theme"]'), null, "header theme toggle duplicate remains");
      assert.equal(document.querySelector('[aria-label="Theme mode"]'), null, "three-way pill rendered in Header");
      assert.equal(document.querySelector('button[aria-label="Expand sidebar"]'), null, "header expand-sidebar duplicate remains");
    } finally {
      r.unmount();
    }
    const headerSrc = src("src/components/Header.tsx");
    const settingsSrc = src("src/components/SettingsPanel.tsx");
    assert.ok(!headerSrc.includes("ThemeSwitcher compact"), "Header still owns the compact three-way pill");
    assert.ok(!headerSrc.includes("useThemeMode"), "Header still owns theme state");
    assert.ok(settingsSrc.includes("<ThemeSwitcher />"), "Settings three-way ThemeSwitcher missing");
    assert.ok(src("src/App.tsx").includes('label: "Toggle dark / white theme"'), "palette theme command missing");
  });

  it("renders uniform icons on every Klanker identity menu action", async () => {
    const r = await renderInDom(React.createElement(ContextMenuProvider, null,
      React.createElement(Header, {
        activeInstance: inst,
        selWs: "alpha",
        onOpenSettings: () => {},
        onOpenPalette: () => {},
        onToggleWorkbench: () => {},
        onCustomizeMainClient: () => {},
        onToggleSidebar: () => {},
      })
    ));
    try {
      const identity = document.querySelector('[data-testid="sidebar-collapse-toggle"]') as HTMLElement;
      assert.ok(identity, "desktop Klanker identity missing");
      await act(async () => {
        contextClick(identity);
      });
      const menu = document.querySelector('[data-testid="context-menu"]') as HTMLElement;
      assert.ok(menu, "identity context menu missing");
      for (const label of ["Customize Klanker", "Collapse sidebar"]) {
        assert.ok((menu.textContent || "").includes(label), `identity menu missing ${label}`);
      }
      assertUniformMenuIcon(menu, "customize-klanker");
      assertUniformMenuIcon(menu, "toggle-sidebar");
      await act(async () => key("Escape"));
    } finally {
      r.unmount();
    }
  });
});

describe("W9A composer drag depth and mention insertion", () => {
  async function renderComposer(input = "") {
    const values: string[] = [];
    const textareaRef = createRef<HTMLTextAreaElement>();
    const fileRef = createRef<HTMLInputElement>();
    const r = await renderInDom(React.createElement(PowerComposer, {
      instance: inst,
      input,
      onInput: (v: string) => values.push(v),
      onSubmit: () => {},
      onKeyDown: () => {},
      onPaste: () => {},
      onPickFiles: () => {},
      onDrop: () => {},
      onSteer: async () => {},
      files: [],
      setFiles: () => {},
      textareaRef,
      fileRef,
      isLoading: false,
      sendHold: false,
      displaySpeaker: "Nova",
      session: "ses_1",
      workspace: "alpha",
      persona: "default",
    } as never));
    return { r, values, textareaRef };
  }

  function fileDrag(type: string): MouseEvent {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: [] } });
    return event;
  }

  it("uses a nested drag-depth counter so child-element crossing never flickers off", async () => {
    const { r } = await renderComposer();
    try {
      const form = document.querySelector("form") as HTMLFormElement;
      const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
      assert.ok(form && textarea, "composer form or textarea missing");
      await act(async () => {
        form.dispatchEvent(fileDrag("dragenter"));
      });
      assert.ok(form.className.includes("border-accent"), "drop highlight missing after first enter");
      await act(async () => {
        textarea.dispatchEvent(fileDrag("dragenter"));
      });
      await act(async () => {
        textarea.dispatchEvent(fileDrag("dragleave"));
      });
      assert.ok(form.className.includes("border-accent"), "nested child leave flickered the highlight off");
      await act(async () => {
        form.dispatchEvent(fileDrag("dragleave"));
      });
      assert.ok(!form.className.includes("border-accent"), "highlight did not clear at depth zero");
      await act(async () => {
        form.dispatchEvent(fileDrag("dragenter"));
        form.dispatchEvent(fileDrag("drop"));
      });
      assert.ok(!form.className.includes("border-accent"), "drop did not reset drag depth");
    } finally {
      r.unmount();
    }
  });

  it("consumes klanker:insert-mention by appending @path and focusing the composer", async () => {
    const { r, values, textareaRef } = await renderComposer("existing draft");
    try {
      await act(async () => {
        window.dispatchEvent(new CustomEvent("klanker:insert-mention", { detail: { path: "src/App.tsx" } }));
        await new Promise((res) => setTimeout(res, 10));
      });
      assert.equal(values.at(-1), "existing draft @src/App.tsx ");
      assert.equal(document.activeElement, textareaRef.current, "composer did not regain focus");
    } finally {
      r.unmount();
    }
  });
});

describe("W9A chat and workbench context-sensitive rows", () => {
  it("right-clicking a chat message exposes copy, fork, regenerate and read-aloud actions", async () => {
    const sent: string[] = [];
    const originalFetch = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async () => new Response(JSON.stringify({ events: [] }), { status: 200 });
    const r = await renderInDom(React.createElement(ContextMenuProvider, null,
      React.createElement(ChatConsole, {
        instance: inst,
        speakerName: "Nova",
        messages: [{ id: "m1", role: "klanker", content: "hello **world**", timestamp: new Date().toISOString() }],
        input: "",
        onInput: () => {},
        onSendMessage: (msg: string) => sent.push(msg),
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
      } as never)));
    try {
      const content = document.querySelector(".klanker-md") as HTMLElement;
      assert.ok(content, "assistant markdown row missing");
      await act(async () => {
        contextClick(content);
      });
      const menu = document.querySelector('[data-testid="context-menu"]') as HTMLElement;
      for (const label of ["Copy Markdown", "Fork from here", "Regenerate", "Read aloud"]) {
        assert.ok((menu.textContent || "").includes(label), `message menu missing ${label}`);
      }
      await act(async () => {
        (document.querySelector('[data-menu-item="regenerate"]') as HTMLButtonElement).click();
      });
      assert.deepEqual(sent, ["/retry"], "message regenerate action did not reuse the retry path");
    } finally {
      r.unmount();
      (globalThis as { fetch: unknown }).fetch = originalFetch;
    }
  });

  it("workbench Files and Changes rows expose detail/copy/mention context actions", () => {
    const tabs = src("src/components/workbench/tabs.tsx");
    assert.ok((tabs.match(/onContextMenu=/g) || []).length >= 3, "workbench rows do not wire context menus");
    for (const needle of [
      '"Open in Detail"',
      '"Copy path"',
      '"Mention @path in Composer"',
      '"klanker:insert-mention"',
      "useContextMenu",
    ]) assert.ok(tabs.includes(needle), `workbench context wiring missing ${needle}`);
    assert.ok(src("src/components/PowerComposer.tsx").includes('window.addEventListener("klanker:insert-mention"'), "composer mention listener missing");
  });
});
