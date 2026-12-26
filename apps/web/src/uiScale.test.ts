import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import {
  UI_SCALE_STORAGE_KEY,
  applyUiScale,
  bootstrapUiScale,
  readUiScale,
  setUiScale,
} from "./uiScale.ts";

beforeEach(() => {
  localStorage.clear();
  document.documentElement.style.fontSize = "";
  delete document.documentElement.dataset.uiScale;
});

describe("uiScale", () => {
  it("readUiScale defaults to normal with nothing persisted", () => {
    assert.equal(readUiScale(), "normal");
  });

  it("readUiScale ignores garbage values", () => {
    localStorage.setItem(UI_SCALE_STORAGE_KEY, "huge");
    assert.equal(readUiScale(), "normal");
  });

  it("readUiScale reads a persisted valid scale", () => {
    localStorage.setItem(UI_SCALE_STORAGE_KEY, "large");
    assert.equal(readUiScale(), "large");
  });

  it("setUiScale compact persists and sets fontSize 90%", () => {
    setUiScale("compact");
    assert.equal(localStorage.getItem(UI_SCALE_STORAGE_KEY), "compact");
    assert.equal(document.documentElement.style.fontSize, "90%");
    assert.equal(document.documentElement.dataset.uiScale, "compact");
  });

  it("setUiScale normal clears fontSize", () => {
    setUiScale("large");
    assert.equal(document.documentElement.style.fontSize, "112%");
    setUiScale("normal");
    assert.equal(document.documentElement.style.fontSize, "");
    assert.equal(document.documentElement.dataset.uiScale, "normal");
  });

  it("setUiScale large sets fontSize 112%", () => {
    setUiScale("large");
    assert.equal(document.documentElement.style.fontSize, "112%");
  });

  it("setUiScale xlarge sets fontSize 125%", () => {
    setUiScale("xlarge");
    assert.equal(document.documentElement.style.fontSize, "125%");
  });

  it("setUiScale dispatches the change event", () => {
    let fired = 0;
    const onChange = () => {
      fired += 1;
    };
    window.addEventListener("klanker:ui-scale-changed", onChange);
    setUiScale("large");
    window.removeEventListener("klanker:ui-scale-changed", onChange);
    assert.equal(fired, 1);
  });

  it("bootstrapUiScale applies the persisted scale and returns it", () => {
    localStorage.setItem(UI_SCALE_STORAGE_KEY, "xlarge");
    const scale = bootstrapUiScale();
    assert.equal(scale, "xlarge");
    assert.equal(document.documentElement.style.fontSize, "125%");
    assert.equal(document.documentElement.dataset.uiScale, "xlarge");
  });

  it("bootstrapUiScale defaults to normal without persistence", () => {
    const scale = bootstrapUiScale();
    assert.equal(scale, "normal");
    assert.equal(document.documentElement.style.fontSize, "");
  });

  it("applyUiScale falls back to 100% font sizing for normal", () => {
    applyUiScale("normal");
    assert.equal(document.documentElement.style.fontSize, "");
    assert.equal(document.documentElement.dataset.uiScale, "normal");
  });
});
