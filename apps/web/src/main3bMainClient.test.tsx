import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { MainClientCustomizeModal } from "./components/MainClientCustomizeModal.tsx";
import { LiveVoiceOverlay } from "./components/LiveVoiceOverlay.tsx";
import { DEFAULT_HERDER_NAME, OnboardingWizard } from "./components/OnboardingWizard.tsx";
import { DEFAULT_MAIN_CLIENT, parseMainClientLook, type MainClientProfile } from "./mainClient.ts";
import { api } from "./services/api.ts";
import type { KlankerInstance } from "./types/klanker.ts";

async function render(el: React.ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return { unmount() { act(() => root.unmount()); host.remove(); } };
}
async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 30));
  });
}
async function input(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const inst = { id: "local", name: "local", url: "http://local", kind: "local" } as unknown as KlankerInstance;

describe("MAIN-3B Main-Klanker personalization", () => {
  it("opens the dedicated sheet, edits identity/look/prompt/model/voice and persists through PATCH /v1/main-client", async () => {
    const original = api.patchMainClient;
    const patches: Record<string, unknown>[] = [];
    let savedName = "";
    (api as unknown as { patchMainClient: typeof original }).patchMainClient = async (_i, patch) => {
      patches.push(patch as Record<string, unknown>);
      return { ...DEFAULT_MAIN_CLIENT, ...patch } as MainClientProfile;
    };
    const r = await render(<MainClientCustomizeModal instance={inst} profile={DEFAULT_MAIN_CLIENT} onSaved={(p) => { savedName = p.name; }} onClose={() => {}} />);
    try {
      assert.ok(document.querySelector('[data-testid="main-client-customize-modal"]'), "customize sheet missing");
      await input(document.querySelector('input[aria-label="Main Klanker name"]') as HTMLInputElement, "Jarvis");
      await input(document.querySelector('textarea[aria-label="Main Klanker system prompt"]') as HTMLTextAreaElement, "Direct, warm, concise.");
      await input(document.querySelector('input[aria-label="Main Klanker default model"]') as HTMLInputElement, "gpt-5-mini");
      await click(document.querySelector('[data-testid="main-icon-sparkles"]') as HTMLElement);
      await click(document.querySelector('[data-testid="main-accent-violet"]') as HTMLElement);
      await click(document.querySelector('[data-testid="main-client-save"]') as HTMLElement);
      assert.equal(patches.length, 1, "PATCH /v1/main-client was not issued exactly once");
      const patch = patches[0];
      assert.equal(patch.name, "Jarvis");
      assert.equal(patch.system_prompt, "Direct, warm, concise.");
      assert.equal(patch.default_model, "gpt-5-mini");
      assert.equal((patch.voice_profile as Record<string, unknown>).voice, "default");
      assert.deepEqual(parseMainClientLook(String(patch.avatar)), { icon: "sparkles", accent: "violet" });
      assert.equal(savedName, "Jarvis", "saved profile did not update shell state");
    } finally {
      (api as unknown as { patchMainClient: typeof original }).patchMainClient = original;
      r.unmount();
    }
  });
});

describe("MAIN-3B onboarding personalization", () => {
  it("defaults to Klanker and patches the user-wide Main-Klanker on launch", async () => {
    const original = api.patchMainClient;
    const patches: Record<string, unknown>[] = [];
    let launchedName = "";
    (api as unknown as { patchMainClient: typeof original }).patchMainClient = async (_i, patch) => {
      patches.push(patch as Record<string, unknown>);
      return { ...DEFAULT_MAIN_CLIENT, ...patch } as MainClientProfile;
    };
    const r = await render(<OnboardingWizard instance={inst} onLaunch={(state) => { launchedName = state.herderName; }} />);
    try {
      const nameInput = document.querySelector('[data-testid="wizard-herder-name"]') as HTMLInputElement;
      assert.ok(nameInput, "Main-Klanker naming input missing");
      assert.equal(DEFAULT_HERDER_NAME, "Klanker");
      assert.equal(nameInput.value, "Klanker", "onboarding default is not Klanker");
      await input(nameInput, "Ava");
      await click(document.querySelector('[data-testid="wizard-next"]') as HTMLElement);
      await click(document.querySelector('[data-testid="wizard-next"]') as HTMLElement);
      await click(document.querySelector('[data-testid="wizard-next"]') as HTMLElement);
      assert.deepEqual(patches, [{ name: "Ava" }], "onboarding did not PATCH /v1/main-client exactly once");
      assert.equal(launchedName, "Ava", "launch did not continue after the Main-Klanker save");
    } finally {
      (api as unknown as { patchMainClient: typeof original }).patchMainClient = original;
      r.unmount();
    }
  });
});


describe("MAIN-3B live voice overlay", () => {
  it("renders voice as a dismissible overlay dialog, not a navigation tab", async () => {
    let closed = 0;
    const r = await render(<LiveVoiceOverlay voiceSupported={true} voiceEnabled={false} sttConfigured={true} onClose={() => { closed += 1; }} />);
    try {
      const overlay = document.querySelector('[data-testid="live-voice-overlay"]');
      assert.ok(overlay, "voice overlay missing");
      assert.equal(overlay.getAttribute("role"), "dialog");
      assert.equal(document.querySelector('[data-testid="primary-rail-voice"]'), null);
      assert.equal(document.querySelector('[data-testid="mobile-tab-voice"]'), null);
      await click(document.querySelector('[data-testid="live-voice-close"]') as HTMLElement);
      assert.equal(closed, 1, "overlay close did not fire");
    } finally { r.unmount(); }
  });
});
