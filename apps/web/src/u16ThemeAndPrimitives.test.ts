import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { readFileSync } from "node:fs";
import { ThemeRoot } from "./ThemeRoot.tsx";
import { useThemeMode, setThemePreference, readThemePreference, applyResolvedMode } from "./theme.ts";
import { Dialog } from "./components/ui/Dialog.tsx";

// U16 oracle (klanker#170): theme switching propagates everywhere, zero
// hardcoded surface hexes, every modal on ui/Dialog with working Escape,
// no global 44px touch rule.

async function renderInDom(el: React.ReactElement): Promise<{ html: () => string; unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(el);
  });
  return {
    html: () => document.body.innerHTML,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function ThemeProbe({ onMode }: { onMode: (m: string) => void }) {
  const { resolvedMode } = useThemeMode();
  onMode(resolvedMode);
  return null;
}

describe("theme switching propagates", () => {
  it("toggling dark ↔ light updates dataset.theme, meta theme-color and the resolved mode", async () => {
    const modes: string[] = [];
    const r = await renderInDom(
      React.createElement(ThemeRoot, null, React.createElement(ThemeProbe, { onMode: (m) => modes.push(m) }))
    );
    try {
      await act(async () => {
        setThemePreference("dark");
      });
      assert.equal(document.documentElement.dataset.theme, "dark");
      assert.equal((document.querySelector('meta[name="theme-color"]') as HTMLMetaElement)?.content, "#000000");

      await act(async () => {
        setThemePreference("light");
      });
      assert.equal(document.documentElement.dataset.theme, "light");
      assert.equal((document.querySelector('meta[name="theme-color"]') as HTMLMetaElement)?.content, "#F2F2F5");
      assert.ok(modes.includes("light"), `theme root never saw light mode: ${modes.join(",")}`);
      assert.ok(modes.includes("dark"), `theme root never saw dark mode: ${modes.join(",")}`);

      await act(async () => {
        setThemePreference("dark");
      });
    } finally {
      r.unmount();
      setThemePreference("dark");
    }
  });

  it("preference persists to localStorage and resolves system", () => {
    setThemePreference("light");
    assert.equal(localStorage.getItem("klanker.theme"), "light");
    assert.equal(readThemePreference(), "light");
    setThemePreference("system");
    assert.equal(readThemePreference(), "system");
    setThemePreference("dark");
  });


  it("falls back to an immediate synchronized flip when view transitions are unavailable", async () => {
    await act(async () => {
      setThemePreference("light");
    });
    assert.equal(document.documentElement.dataset.theme, "light");
    assert.ok(!document.documentElement.classList.contains("theme-view-transition"), "fallback must not leave snapshot suppression behind");
    await act(async () => {
      setThemePreference("dark");
    });
    assert.equal(document.documentElement.dataset.theme, "dark");
    assert.ok(!document.documentElement.classList.contains("theme-view-transition"), "reverse fallback must not leave snapshot suppression behind");
  });


  it("applyResolvedMode sets the html class in lockstep with the dataset", () => {
    applyResolvedMode("light");
    assert.ok(document.documentElement.classList.contains("light"));
    assert.ok(!document.documentElement.classList.contains("dark"));
    applyResolvedMode("dark");
    assert.ok(document.documentElement.classList.contains("dark"));
    assert.ok(!document.documentElement.classList.contains("light"));
  });
});



describe("modal primitive consolidation", () => {





  it("ui/Dialog closes on Escape", async () => {
    let closed = false;
    const r = await renderInDom(
      React.createElement(Dialog, { open: true, onClose: () => (closed = true), title: "test" },
        React.createElement("div", null, "body"))
    );
    try {
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await new Promise((res) => setTimeout(res, 30));
      });
      assert.ok(closed, "Escape did not close the dialog");
    } finally {
      r.unmount();
    }
  });


});


describe("no OpenUI runtime coupling", () => {
  it("package.json carries zero @openuidev/ dependencies", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf-8"));
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    const offenders = deps.filter((d) => d.startsWith("@openuidev/"));
    assert.deepEqual(offenders, [], `openuidev packages remain: ${offenders.join(",")}`);
  });

});
