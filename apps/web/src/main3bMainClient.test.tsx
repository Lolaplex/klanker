import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PersonaEditorModal } from "./components/PersonaEditorModal.tsx";
import { LiveVoiceOverlay } from "./components/LiveVoiceOverlay.tsx";
import { DEFAULT_HERDER_NAME, OnboardingWizard } from "./components/OnboardingWizard.tsx";
import { DEFAULT_MAIN_CLIENT, parseMainClientFace, type MainClientProfile } from "./mainClient.ts";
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

describe("MAIN-3C Klanker personalization", () => {
  it("opens the existing authentic Klanker customizer, edits identity/look/prompt/model/voice and persists through PATCH /v1/main-client", async () => {
    const original = api.patchMainClient;
    const patches: Record<string, unknown>[] = [];
    let savedName = "";
    (api as unknown as { patchMainClient: typeof original }).patchMainClient = async (_i, patch) => {
      patches.push(patch as Record<string, unknown>);
      return { ...DEFAULT_MAIN_CLIENT, ...patch } as MainClientProfile;
    };
    const r = await render(
      <PersonaEditorModal
        instance={inst}
        workspace="__user__"
        persona="main_client"
        mainClient={DEFAULT_MAIN_CLIENT}
        onMainClientSaved={(p) => { savedName = p.name; }}
        onSaved={() => {}}
        onClose={() => {}}
      />
    );
    try {
      await act(async () => { await new Promise((res) => setTimeout(res, 30)); });
      const modal = document.querySelector('[data-testid="klanker-customizer-modal"]') as HTMLElement;
      assert.ok(modal, "customize sheet missing");
      assert.equal(document.querySelector('[data-testid="main-client-customize-modal"]'), null, "generic customize sheet resurrected");
      assert.ok(document.querySelector('[data-testid="klanker-face-preview"] [data-avatar-box="true"]'), "authentic generated Klanker face preview missing");
      assert.ok(document.querySelector('[aria-label="Klanker shape"]'), "authentic shape picker missing");
      assert.equal(document.querySelector('[data-testid^="main-icon-"]'), null, "generic icon picker remains");
      assert.equal(document.querySelector('[data-testid^="main-accent-"]'), null, "generic accent pills remain");
      assert.ok(!document.body.textContent?.includes("Main Klanker"), "Main-Klanker jargon rendered");

      await input(document.querySelector('input[aria-label="Klanker name"]') as HTMLInputElement, "Jarvis");
      await input(document.querySelector('textarea[aria-label="Klanker system prompt"]') as HTMLTextAreaElement, "Direct, warm, concise.");
      await input(document.querySelector('input[aria-label="Klanker default model"]') as HTMLInputElement, "gpt-5-mini");
      await click(document.querySelector('button[aria-label="Shape: hexagon"]') as HTMLElement);
      await click(document.querySelector('[data-testid="klanker-save"]') as HTMLElement);
      assert.equal(patches.length, 1, "PATCH /v1/main-client was not issued exactly once");
      const patch = patches[0];
      assert.equal(patch.name, "Jarvis");
      assert.equal(patch.system_prompt, "Direct, warm, concise.");
      assert.equal(patch.default_model, "gpt-5-mini");
      assert.equal((patch.voice_profile as Record<string, unknown>).voice, "default");
      const face = parseMainClientFace(String(patch.avatar));
      assert.equal(face.appearance.body?.n, 6, "authentic hexagon Klanker look was not serialized");
      assert.equal(face.avatar, null);
      assert.equal(savedName, "Jarvis", "saved profile did not update shell state");
    } finally {
      (api as unknown as { patchMainClient: typeof original }).patchMainClient = original;
      r.unmount();
    }
  });
});

describe("MAIN-3B onboarding personalization", () => {
  it("defaults to Klanker and patches the user-wide Klanker on launch", async () => {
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
      assert.ok(nameInput, "Klanker naming input missing");
      assert.equal(DEFAULT_HERDER_NAME, "Klanker");
      assert.equal(nameInput.value, "Klanker", "onboarding default is not Klanker");
      await input(nameInput, "Ava");
      await click(document.querySelector('[data-testid="wizard-next"]') as HTMLElement);
      await click(document.querySelector('[data-testid="wizard-next"]') as HTMLElement);
      await click(document.querySelector('[data-testid="wizard-next"]') as HTMLElement);
      assert.deepEqual(patches, [{ name: "Ava" }], "onboarding did not PATCH /v1/main-client exactly once");
      assert.equal(launchedName, "Ava", "launch did not continue after the Klanker save");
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
