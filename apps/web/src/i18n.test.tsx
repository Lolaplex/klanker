import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  activeLang,
  ensureLanguageLoaded,
  formatTranslation,
  localeTag,
  readLanguagePreference,
  resolveLanguage,
  setLanguagePreference,
  t,
} from "./i18n";
import { LanguageSwitcher } from "./components/ui/LanguageSwitcher";

function installFakeStorage() {
  const store = new Map<string, string>();
  const fake = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
  };
  Object.defineProperty(globalThis, "localStorage", { value: fake, configurable: true, writable: true });
  return store;
}

describe("i18n language picker (DE/EN + System Auto)", () => {
  beforeEach(() => {
    installFakeStorage();
    setLanguagePreference("auto");
  });

  afterEach(() => {
    setLanguagePreference("auto");
  });

  it("defaults to auto and resolves to English when system locale is not German", () => {
    assert.equal(readLanguagePreference(), "auto");
    assert.equal(resolveLanguage("en"), "en");
    assert.equal(resolveLanguage("de"), "de");
    assert.equal(localeTag("en"), "en-US");
    assert.equal(localeTag("de"), "de-DE");
  });

  it("persists explicit de/en choice and switches translations live", async () => {
    await ensureLanguageLoaded("de");
    setLanguagePreference("de");
    assert.equal(readLanguagePreference(), "de");
    assert.equal(activeLang(), "de");
    assert.equal(t("settingsTitle"), "EINSTELLUNGEN");
    assert.equal(t("updateCheckBtn"), "Nach Updates suchen");
    assert.equal(formatTranslation("de", "composerPlaceholder", { speaker: "Klanker" }), "Nachricht an Klanker...");

    setLanguagePreference("en");
    assert.equal(activeLang(), "en");
    assert.equal(t("settingsTitle"), "SETTINGS");
    assert.equal(t("updateCheckBtn"), "Check for updates");
    assert.equal(formatTranslation("en", "composerPlaceholder", { speaker: "Klanker" }), "Message Klanker...");
  });

  it("renders Dumbo-style System (Auto), English, and Deutsch radio options", async () => {
    await ensureLanguageLoaded("de");
    setLanguagePreference("de");
    const html = renderToStaticMarkup(React.createElement(LanguageSwitcher));
    assert.ok(html.includes('data-testid="language-switcher"'));
    assert.ok(html.includes('data-testid="language-option-auto"'));
    assert.ok(html.includes('data-testid="language-option-en"'));
    assert.ok(html.includes('data-testid="language-option-de"'));
    assert.ok(html.includes("System (Auto)"));
    assert.ok(html.includes("English"));
    assert.ok(html.includes("Deutsch"));
    assert.ok(html.includes('aria-label="Sprache"'));
  });
});
