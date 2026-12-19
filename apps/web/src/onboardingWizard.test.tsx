import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_HERDER_NAME,
  OnboardingWizard,
  WIZARD_STEPS,
  capabilitySummary,
  defaultCapabilities,
  herderStepReady,
  nextStep,
  prevStep,
  type CapabilityStatus,
} from "./components/OnboardingWizard.tsx";

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function click(el: Element) {
  (el as HTMLButtonElement).click();
}

function q<T extends Element = Element>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = input.tagName === "TEXTAREA"
    ? window.HTMLTextAreaElement.prototype
    : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flush() {
  await act(async () => undefined);
}

describe("wizard pure helpers", () => {
  it("step ordering is herder -> capabilities -> launch", () => {
    assert.deepEqual([...WIZARD_STEPS], ["herder", "capabilities", "launch"]);
    assert.equal(nextStep("herder"), "capabilities");
    assert.equal(nextStep("capabilities"), "launch");
    assert.equal(nextStep("launch"), null);
    assert.equal(prevStep("launch"), "capabilities");
    assert.equal(prevStep("herder"), null);
  });

  it("herder step requires a non-empty name", () => {
    assert.equal(herderStepReady(""), false);
    assert.equal(herderStepReady("   "), false);
    assert.equal(herderStepReady("Herder"), true);
  });

  it("default capabilities cover the #210 contract surface", () => {
    const caps = defaultCapabilities();
    const ids = caps.map((c) => c.id);
    assert.deepEqual(ids, ["llm", "stt", "tts", "memory-ingest", "mcp"]);
    for (const cap of caps) {
      assert.ok(cap.label);
      assert.ok(cap.hint);
      assert.equal(cap.status, "unknown");
    }
    // stt/tts reference the feeler packages per the contract
    assert.ok(caps[1].detail.includes("agents-ears"));
    assert.ok(caps[2].detail.includes("agents-voice"));
    assert.ok(caps[3].detail.includes("detect_import_sources"));
  });

  it("capability summary counts ready", () => {
    const caps = defaultCapabilities().map((c, i) => (i < 2 ? { ...c, status: "ready" as const } : c));
    assert.deepEqual(capabilitySummary(caps), { ready: 2, total: 5 });
  });
});

describe("OnboardingWizard DOM", () => {
  it("herder-first default: step 1 shows pre-filled renameable Herder name", async () => {
    const { unmount } = await renderInDom(<OnboardingWizard />);
    const wizard = q("[data-testid='onboarding-wizard']");
    assert.ok(wizard, "wizard renders");
    assert.equal(wizard?.getAttribute("data-step"), "herder");
    const input = q<HTMLInputElement>("[data-testid='wizard-herder-name']");
    assert.ok(input);
    assert.equal(input.value, DEFAULT_HERDER_NAME);
    assert.ok(q("[data-testid='wizard-persona-goal']"), "persona goal preference present");
    unmount();
  });

  it("step progression: herder -> capabilities -> launch -> onLaunch", async () => {
    let launched: { herderName: string } | null = null;
    const { unmount } = await renderInDom(
      <OnboardingWizard onLaunch={(state) => { launched = state as never; }} />,
    );
    const next = q<HTMLButtonElement>("[data-testid='wizard-next']");
    assert.ok(next);
    assert.equal(next.disabled, false, "pre-filled default name allows advancing immediately");

    click(next);
    await flush();
    assert.equal(q("[data-testid='onboarding-wizard']")?.getAttribute("data-step"), "capabilities");
    assert.ok(q("[data-testid='wizard-capability-list']"));

    click(q("[data-testid='wizard-next']")!);
    await flush();
    assert.equal(q("[data-testid='onboarding-wizard']")?.getAttribute("data-step"), "launch");
    assert.ok(q("[data-testid='wizard-summary']"));

    click(q("[data-testid='wizard-next']")!);
    await flush();
    assert.ok(launched, "onLaunch fired on final step");
    assert.equal((launched as never as { herderName: string }).herderName, DEFAULT_HERDER_NAME);
    unmount();
  });

  it("back navigation works", async () => {
    const { unmount } = await renderInDom(<OnboardingWizard />);
    click(q("[data-testid='wizard-next']")!);
    await flush();
    assert.equal(q("[data-testid='onboarding-wizard']")?.getAttribute("data-step"), "capabilities");
    click(q("[data-testid='wizard-back']")!);
    await flush();
    assert.equal(q("[data-testid='onboarding-wizard']")?.getAttribute("data-step"), "herder");
    unmount();
  });

  it("empty herder name blocks advancing", async () => {
    const { unmount } = await renderInDom(<OnboardingWizard initialHerderName="" />);
    const next = q<HTMLButtonElement>("[data-testid='wizard-next']")!;
    assert.equal(next.disabled, true);
    unmount();
  });

  it("renaming the herder flows into the launch summary", async () => {
    const { unmount } = await renderInDom(<OnboardingWizard />);
    const input = q<HTMLInputElement>("[data-testid='wizard-herder-name']")!;
    await act(async () => setInputValue(input, "Synara"));
    click(q("[data-testid='wizard-next']")!);
    await flush();
    click(q("[data-testid='wizard-next']")!);
    await flush();
    assert.equal(q("[data-testid='wizard-summary-name']")?.textContent, "Synara");
    unmount();
  });

  it("capability status rendering reflects live inventory", async () => {
    const caps: CapabilityStatus[] = defaultCapabilities().map((c) =>
      c.id === "llm" ? { ...c, status: "ready" } : c.id === "stt" ? { ...c, status: "missing" } : c,
    );
    const { unmount } = await renderInDom(<OnboardingWizard capabilities={caps} />);
    click(q("[data-testid='wizard-next']")!);
    await flush();
    assert.equal(q("[data-testid='capability-status-llm']")?.textContent, "ready");
    assert.equal(q("[data-testid='capability-status-stt']")?.textContent, "missing");
    assert.equal(q("[data-testid='capability-status-tts']")?.textContent, "unknown");
    const rows = document.querySelectorAll("[data-capability]");
    assert.equal(rows.length, 5);
    assert.equal(rows[0].getAttribute("data-status"), "ready");
    unmount();
  });

  it("summary shows ready/total count", async () => {
    const caps = defaultCapabilities().map((c) => ({ ...c, status: "ready" as const }));
    const { unmount } = await renderInDom(<OnboardingWizard capabilities={caps} />);
    click(q("[data-testid='wizard-next']")!);
    await flush();
    click(q("[data-testid='wizard-next']")!);
    await flush();
    assert.ok(q("[data-testid='wizard-summary-capabilities']")?.textContent?.includes("5/5"));
    unmount();
  });

  it("persona goal is optional and appears in summary when set", async () => {
    const { unmount } = await renderInDom(<OnboardingWizard />);
    const goal = q<HTMLTextAreaElement>("[data-testid='wizard-persona-goal']")!;
    await act(async () => setInputValue(goal, "Automate my morning reviews"));
    click(q("[data-testid='wizard-next']")!);
    await flush();
    click(q("[data-testid='wizard-next']")!);
    await flush();
    assert.equal(q("[data-testid='wizard-summary-goal']")?.textContent, "Automate my morning reviews");
    unmount();
  });
});
