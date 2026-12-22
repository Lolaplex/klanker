import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { WorkshopMap } from "./components/workshop/WorkshopMap.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import {
  clampOverlayPosition,
  overlayWidthForViewport,
  PluginOverlayWindow,
} from "./plugins/mounts.tsx";
import type { OverlayEntry, PluginHost } from "./plugins/host.ts";
import type { LoadedPlugin } from "./plugins/types.ts";
import type { HubLink, WorkspaceRow } from "./types/klanker.ts";

const initialViewport = { width: window.innerWidth, height: window.innerHeight };

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true, writable: true });
}

if (typeof HTMLElement.prototype.setPointerCapture !== "function") {
  Object.defineProperty(HTMLElement.prototype, "setPointerCapture", {
    value: () => {},
    configurable: true,
    writable: true,
  });
}

async function renderInDom(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    host,
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function flush(ms = 50): Promise<void> {
  await act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
}

function buttonWithText(text: string): HTMLButtonElement {
  const button = Array.from(document.querySelectorAll("button")).find((el) => el.textContent?.includes(text));
  assert.ok(button, `${text} button missing`);
  return button as HTMLButtonElement;
}

function click(el: Element): void {
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

function pointer(type: string, x: number, y: number): PointerEvent {
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }) as PointerEvent;
  Object.defineProperty(ev, "pointerId", { value: 1 });
  return ev;
}

const workspace: WorkspaceRow = { id: "alpha", label: "Alpha", default_persona: "default" };
const hub: HubLink = {
  hub_id: "hub-shop",
  hub_url: "https://hub.example",
  device_id: "dev-shop",
  label: "Shop machine",
  connected_at: 1,
  connected: true,
};

async function renderWorkshop(callbacks: {
  onNewWorkspace?: () => void;
  onJoinWorkspace?: () => void;
  onInbox?: (ws: string) => void;
} = {}) {
  return renderInDom(
    <ContextMenuProvider>
      <WorkshopMap
        workspaces={[workspace]}
        hubLinks={[hub]}
        personaCounts={{}}
        storageKey="mobile-test"
        onOpen={() => {}}
        onNewChat={() => {}}
        onInbox={callbacks.onInbox ?? (() => {})}
        onShare={() => {}}
        onSettings={() => {}}
        onArchive={() => {}}
        onNewWorkspace={callbacks.onNewWorkspace ?? (() => {})}
        onJoinWorkspace={callbacks.onJoinWorkspace ?? (() => {})}
        onAssignHost={() => {}}
        onClose={() => {}}
      />
    </ContextMenuProvider>
  );
}

const plugin: LoadedPlugin = {
  row: { id: "plug", version: "1.0.0", trust_tier: "L1", enabled: true },
  manifest: { schema: "plugin/v1", id: "plug", version: "1.0.0", trust_tier: "L1", render: "shadow-wc" },
  origin: "workspace",
};
const overlayEntry: OverlayEntry = {
  key: "plug:overlay",
  pluginId: "plug",
  overlayId: "overlay",
  title: "Overlay",
  draggable: true,
};
const overlayHost = {
  mountSurface: () => ({ dispose: () => {} }),
} as unknown as PluginHost;

afterEach(() => {
  window.localStorage.clear();
  setViewport(initialViewport.width, initialViewport.height);
});

describe("mobile workshop geometry", () => {
  it("stacks full-width panes below md while scoping the 300px dock to md+", async () => {
    const source = readFileSync("src/components/workshop/WorkshopMap.tsx", "utf-8");
    assert.ok(source.includes("md:w-[300px]"), "desktop dock width is not scoped behind md:");
    assert.equal(/className="w-\[300px\]/.test(source), false, "unscoped fixed 300px dock remains");

    setViewport(360, 640);
    const r = await renderWorkshop();
    try {
      const regions = document.querySelector('[data-testid="workshop-regions"]') as HTMLElement;
      const selfPane = document.querySelector('[data-testid="workshop-self-pane"]') as HTMLElement;
      const dock = document.querySelector('[data-testid="workshop-machine-dock"]') as HTMLElement;
      assert.ok(regions && selfPane && dock, "responsive workshop pane hooks missing");
      assert.ok(regions.className.includes("flex-col"), "mobile panes do not stack vertically");
      assert.ok(regions.className.includes("md:flex-row"), "desktop row geometry missing");
      assert.ok(selfPane.className.includes("w-full"), "self pane is not full-width on mobile");
      assert.ok(dock.className.includes("w-full"), "machine dock is not full-width on mobile");
      assert.ok(dock.className.includes("md:w-[300px]"), "desktop dock width missing");
      assert.ok(selfPane.compareDocumentPosition(dock) & Node.DOCUMENT_POSITION_FOLLOWING, "machine dock does not stack after self region");
      assert.ok(document.body.textContent?.includes("Shop machine"), "machine dock region missing");
    } finally {
      r.unmount();
    }
  });

  it("keeps create/join and plate tap actions reachable at 360px", async () => {
    setViewport(360, 640);
    window.localStorage.setItem("klanker.workshop.map.mobile-test", JSON.stringify({ alpha: { x: 900, y: 40 } }));
    const calls: string[] = [];
    const r = await renderWorkshop({
      onNewWorkspace: () => calls.push("new"),
      onJoinWorkspace: () => calls.push("join"),
      onInbox: (ws) => calls.push(`inbox:${ws}`),
    });
    try {
      for (const [label, expected] of [["New workspace", "new"], ["Join workspace", "join"]] as const) {
        const button = buttonWithText(label);
        assert.ok(button.className.includes("w-[168px]"), `${label} exceeds the narrow mobile column`);
        assert.ok(button.className.includes("min-h-[88px]"), `${label} is not touch-sized`);
        await act(async () => click(button));
        assert.ok(calls.includes(expected), `${label} click did not fire`);
      }

      const plate = document.querySelector('[data-ws-plate="alpha"]') as HTMLElement;
      assert.ok(plate, "workspace plate missing");
      const plateLeft = Number.parseFloat(plate.style.left);
      assert.ok(plateLeft + 168 <= 360, `persisted plate overflows horizontally at x=${plateLeft}`);
      await act(async () => click(plate));
      await flush();

      const menu = document.querySelector('[data-testid="context-menu"]') as HTMLElement;
      assert.ok(menu, "plate tap menu did not open");
      assert.equal(menu.getAttribute("data-menu-sheet"), "true", "360px tap menu must use the bottom-sheet presentation");
      for (const id of ["open", "inbox", "settings"]) {
        assert.ok(menu.querySelector(`[data-menu-item="${id}"]`), `${id} menu action missing`);
      }
      const inbox = menu.querySelector('[data-menu-item="inbox"]') as HTMLButtonElement;
      await act(async () => click(inbox));
      assert.ok(calls.includes("inbox:alpha"), "Inbox tap did not reach its action");
    } finally {
      r.unmount();
    }
  });
});

describe("mobile plugin overlay geometry", () => {
  it("clamps the initial position and dragged coordinates inside a 360px viewport", async () => {
    setViewport(360, 640);
    assert.equal(overlayWidthForViewport(360), 320);
    assert.deepEqual(clampOverlayPosition({ x: 120, y: 120 }, 360, 640), { x: 32, y: 120 });
    assert.deepEqual(clampOverlayPosition({ x: -40, y: -40 }, 360, 640), { x: 8, y: 8 });

    const moves: Array<[number, number]> = [];
    let closes = 0;
    const r = await renderInDom(
      <PluginOverlayWindow
        host={overlayHost}
        plugin={plugin}
        entry={overlayEntry}
        pos={{ x: 120, y: 120 }}
        onMove={(x, y) => moves.push([x, y])}
        onClose={() => { closes += 1; }}
      />
    );
    try {
      const overlay = document.querySelector('[data-plugin-overlay="plug:overlay"]') as HTMLElement;
      assert.ok(overlay, "overlay missing");
      assert.ok(overlay.className.includes("w-80"), "desktop-width overlay class missing");
      assert.ok(overlay.className.includes("h-64"), "desktop-height overlay class missing");
      assert.ok(overlay.className.includes("max-w-[calc(100vw_-_1rem)]"), "viewport-aware overlay width missing");
      const width = overlayWidthForViewport(360);
      const left = Number.parseFloat(overlay.style.left);
      const top = Number.parseFloat(overlay.style.top);
      assert.ok(left + width <= 360, `initial overlay overflows horizontally: ${left}+${width}`);
      assert.ok(top + 256 <= 640, "initial overlay overflows vertically");

      const close = overlay.querySelector('button[aria-label="Close Overlay"]') as HTMLButtonElement;
      assert.ok(close, "close button missing");
      await act(async () => click(close));
      assert.equal(closes, 1, "close button is not clickable");

      const handle = overlay.firstElementChild as HTMLElement;
      await act(async () => {
        handle.dispatchEvent(pointer("pointerdown", 140, 130));
        handle.dispatchEvent(pointer("pointermove", 1000, 1000));
      });
      assert.deepEqual(moves[0], [32, 376], "drag beyond the bottom-right edge was not clamped");
      await act(async () => {
        handle.dispatchEvent(pointer("pointermove", -500, -500));
        handle.dispatchEvent(pointer("pointerup", -500, -500));
      });
      assert.deepEqual(moves[1], [8, 8], "drag beyond the top-left edge was not clamped");
      for (const [x, y] of moves) {
        assert.ok(x + width <= 360, `dragged overlay overflows horizontally at x=${x}`);
        assert.ok(y + 256 <= 640, `dragged overlay overflows vertically at y=${y}`);
      }
    } finally {
      r.unmount();
    }
  });

  it("preserves the floating draggable 320x256 overlay geometry at desktop widths", async () => {
    setViewport(1280, 800);
    const r = await renderInDom(
      <PluginOverlayWindow
        host={overlayHost}
        plugin={plugin}
        entry={overlayEntry}
        pos={{ x: 120, y: 120 }}
        onMove={() => {}}
        onClose={() => {}}
      />
    );
    try {
      const overlay = document.querySelector('[data-plugin-overlay="plug:overlay"]') as HTMLElement;
      assert.ok(overlay.className.includes("h-64 w-80"), "desktop floating overlay dimensions changed");
      assert.ok((overlay.firstElementChild as HTMLElement).className.includes("cursor-move"), "desktop drag handle missing");
      assert.equal(overlay.style.left, "120px", "valid desktop x position was clamped");
      assert.equal(overlay.style.top, "120px", "valid desktop y position was clamped");
    } finally {
      r.unmount();
    }
  });
});
