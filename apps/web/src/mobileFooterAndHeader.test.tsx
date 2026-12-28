import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { MobileTabBar } from "./components/MobileTabBar.tsx";
import type { PrimaryView } from "./components/PrimaryRail.ts";

async function renderInDom(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    html: () => host.innerHTML + document.body.innerHTML,
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

describe("mobile footer and header regression", () => {
  it("keeps the mobile tab bar free of fixed-height clipping and lifts the tab row above the iOS home indicator", async () => {
    const r = await renderInDom(
      React.createElement(MobileTabBar, { active: "chat" as PrimaryView, onSelect: () => {} })
    );
    try {
      const nav = document.querySelector('[data-testid="mobile-tabbar"]') as HTMLElement;
      assert.ok(nav, "mobile tab bar missing");
      assert.equal(/\bh-14\b/.test(nav.className), false, `nav must not carry fixed h-14: ${nav.className}`);
      assert.equal(nav.className.includes("overflow-hidden"), true, "nav must keep overflow-hidden to prevent horizontal scroll while growing vertically for safe-area padding");
      const paddingBottom = nav.style.paddingBottom || "";
      assert.ok(paddingBottom.includes("safe-area-inset-bottom"), `nav must pad for the iOS home indicator: ${paddingBottom}`);
      const row = nav.querySelector(":scope > div") as HTMLElement;
      assert.ok(row, "inner tab row wrapper missing");
      assert.ok(/\bh-14\b/.test(row.className), `inner row must own the fixed 56px height: ${row.className}`);
      assert.ok(row.className.includes("items-stretch"), "inner row must stretch the tab buttons");
      assert.ok(row.querySelector("button"), "tab buttons must live inside the inner h-14 row");
    } finally {
      r.unmount();
    }
  });
});
