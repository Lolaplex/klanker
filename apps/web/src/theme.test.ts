import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it, beforeEach, afterEach } from "node:test";
import { readFileSync } from "node:fs";
import { setThemePreference } from "./theme.ts";

type VtDoc = Document & {
  startViewTransition?: (update: () => void) => { finished: Promise<void> };
};

const mediaList = (query: string, reduced: boolean) => ({
  matches: query.includes("reduced-motion") ? reduced : false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
});

function setReducedMotion(reduced: boolean) {
  Object.defineProperty(window, "matchMedia", {
    value: (query: string) => mediaList(query, reduced),
    configurable: true,
    writable: true,
  });
}

const originalMatchMedia = window.matchMedia;
const doc = document as VtDoc;
const originalStartViewTransition = doc.startViewTransition;

beforeEach(() => {
  localStorage.clear();
  document.documentElement.className = "";
  delete document.documentElement.dataset.theme;
  delete doc.startViewTransition;
  setReducedMotion(false);
  setThemePreference("dark");
  document.documentElement.classList.remove("theme-view-transition");
});

afterEach(() => {
  delete doc.startViewTransition;
  Object.defineProperty(window, "matchMedia", { value: originalMatchMedia, configurable: true, writable: true });
  setThemePreference("dark");
  document.documentElement.classList.remove("theme-view-transition");
});

describe("theme view-transition crossfade", () => {
  it("uses startViewTransition and removes capture suppression when finished", async () => {
    let calls = 0;
    let finish: () => void = () => {};
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    doc.startViewTransition = (update) => {
      calls += 1;
      update();
      return { finished };
    };
    setThemePreference("light");
    assert.equal(calls, 1);
    assert.equal(document.documentElement.dataset.theme, "light");
    assert.ok(document.documentElement.classList.contains("theme-view-transition"), "capture suppression missing");
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(!document.documentElement.classList.contains("theme-view-transition"), "capture suppression did not clear");
  });

  it("cleans up capture suppression even when the transition rejects", async () => {
    doc.startViewTransition = (update) => {
      update();
      return { finished: Promise.reject(new Error("aborted")) };
    };
    setThemePreference("light");
    assert.ok(document.documentElement.classList.contains("theme-view-transition"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(!document.documentElement.classList.contains("theme-view-transition"), "rejected transition leaked suppression");
  });

  it("falls back to one immediate synchronized application without startViewTransition", () => {
    setThemePreference("light");
    assert.equal(document.documentElement.dataset.theme, "light");
    assert.equal((document.querySelector('meta[name="theme-color"]') as HTMLMetaElement)?.content, "#ffffff");
    assert.ok(!document.documentElement.classList.contains("theme-view-transition"));
  });

  it("prefers reduced motion over snapshot animation", () => {
    setReducedMotion(true);
    let calls = 0;
    doc.startViewTransition = (update) => {
      calls += 1;
      update();
      return { finished: Promise.resolve() };
    };
    setThemePreference("light");
    assert.equal(calls, 0);
    assert.equal(document.documentElement.dataset.theme, "light");
    assert.ok(!document.documentElement.classList.contains("theme-view-transition"));
  });

  it("declares root-only crossfade snapshots plus capture-time transition suppression", () => {
    const css = readFileSync("src/index.css", "utf-8");
    assert.ok(css.includes("::view-transition-old(root),"));
    assert.ok(css.includes("::view-transition-new(root)"));
    assert.ok(css.includes("animation-duration: 180ms"));
    assert.ok(css.includes("animation-timing-function: cubic-bezier(0.22, 1, 0.36, 1)"));
    assert.ok(css.includes("mix-blend-mode: normal"));
    assert.ok(css.includes("html.theme-view-transition *::before"));
    assert.ok(css.includes("transition: none !important"));
    assert.ok(!css.includes("html.theme-switching"));
  });
});
