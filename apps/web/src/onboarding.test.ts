import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { OnboardingFrame } from "./components/OnboardingFrame.tsx";
import { SettingsPanel } from "./components/SettingsPanel.tsx";
import {
  SHELL_SETUP_CHECKS,
  START_STEPS,
  activationPlan,
  chipState,
  continueLocked,
  finishLater,
  parseStartRecord,
  restartRecord,
  resumeStep,
  type SetupCheck,
  type StartRecord,
} from "./onboarding.ts";

const steps = [...START_STEPS];

function record(step: StartRecord["step"], extra: Partial<StartRecord> = {}): StartRecord {
  return { done: false, step, user: "local", steps, ambiguous: false, ...extra };
}

function wire(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function renderInDom(el: React.ReactElement) {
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

describe("start record", () => {
  it("resumes the saved step and stays quiet after the done flag", () => {
    assert.equal(resumeStep(record("setup")), "setup");
    assert.equal(resumeStep(record("persona", { done: true })), null);
    assert.equal(resumeStep(record("intro", { ambiguous: true })), null);
  });

  it("restart clears the done flag and returns to the first step", () => {
    const next = restartRecord(record("persona", { done: true, user: "ada" }));
    assert.equal(next.done, false);
    assert.equal(next.step, "intro");
    assert.equal(next.user, "ada");
    assert.equal(resumeStep(next), "intro");
  });

  it("rejects a record the host did not send", () => {
    assert.throws(() => parseStartRecord({ done: false, step: "intro", user: "local", steps: ["intro"] }), /not valid/);
    assert.throws(() => parseStartRecord({ done: "yes", step: "intro", user: "local", steps }), /not valid/);
    const parsed = parseStartRecord({ ok: true, done: false, step: "questionnaire", user: "ada", steps, ambiguous: false });
    assert.equal(parsed.step, "questionnaire");
    assert.equal(parsed.user, "ada");
  });
});

describe("activation", () => {
  it("plays the intro only on the first step, and a tray open starts nothing", () => {
    const cold = activationPlan("desktop-cold", record("intro"));
    assert.deepEqual(cold, { splash: true, intro: true, frame: true, step: "intro" });
    const resume = activationPlan("desktop-cold", record("setup"));
    assert.equal(resume.splash, true);
    assert.equal(resume.intro, false);
    assert.equal(resume.step, "setup");
    const web = activationPlan("web", record("intro"));
    assert.equal(web.splash, false);
    assert.equal(web.intro, true);
    const tray = activationPlan("tray", record("intro"));
    assert.deepEqual(tray, { splash: false, intro: false, frame: false, step: null });
    const done = activationPlan("web", record("persona", { done: true }));
    assert.equal(done.frame, false);
    assert.equal(done.intro, false);
  });

  it("keeps the static mark on desktop cold start and off the tray path", () => {
    const splash = readFileSync("../desktop/src-tauri/src/splash.rs", "utf8");
    const tray = readFileSync("../desktop/src-tauri/src/tray.rs", "utf8");
    const lib = readFileSync("../desktop/src-tauri/src/lib.rs", "utf8");
    assert.ok(splash.includes("background:#000000"));
    assert.ok(splash.includes("!SPLASH_HTML.contains(\"@keyframes\")"));
    assert.ok(lib.includes("splash::setup_splash"));
    const show = tray.slice(tray.indexOf("pub fn show_main"), tray.indexOf("pub fn show_main") + 500);
    assert.ok(!show.includes("setup_splash"));
    assert.ok(!show.includes("SPLASH_LABEL"));
  });
});

describe("setup rail", () => {
  const waiting: SetupCheck[] = [
    { id: "host", label: "Required check", detail: "Wait", required: true, status: "wait", later: false },
    { id: "apps", label: "Optional item", detail: "Wait", required: false, status: "wait", later: false },
  ];

  it("locks Continue until every required row passes", () => {
    assert.equal(continueLocked(waiting), true);
    assert.equal(continueLocked([{ ...waiting[0], status: "pass" }, waiting[1]]), false);
    assert.equal(continueLocked(SHELL_SETUP_CHECKS), false);
  });

  it("Finish later marks an optional row and leaves a required row", () => {
    const next = finishLater(waiting, "apps");
    assert.equal(next[1].later, true);
    assert.equal(finishLater(waiting, "host")[0].later, false);
  });

  it("marks the current step on the chips", () => {
    assert.equal(chipState("setup", "intro"), "done");
    assert.equal(chipState("setup", "setup"), "current");
    assert.equal(chipState("setup", "persona"), "later");
  });
});

describe("start frame", () => {
  it("hides Back on the first step and skips on click or a key", async () => {
    let keys = 0;
    const keyed = await renderInDom(
      React.createElement(OnboardingFrame, { record: record("intro"), onAdvance: () => void keys++ })
    );
    try {
      assert.equal(document.querySelector("[data-back]"), null);
      assert.equal(document.querySelector("[data-step-chip='intro']")?.getAttribute("data-chip-state"), "current");
      assert.ok(document.querySelector("[data-intro='blocks']"));
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      assert.equal(keys, 1);
    } finally {
      keyed.unmount();
    }
    let clicks = 0;
    const clicked = await renderInDom(
      React.createElement(OnboardingFrame, { record: record("intro"), onAdvance: () => void clicks++ })
    );
    try {
      await act(async () => {
        (document.querySelector("[data-start-frame]") as HTMLElement).click();
      });
      assert.equal(clicks, 1);
    } finally {
      clicked.unmount();
    }
  });

  it("shows one page, Back, and a locked Continue while a required check waits", async () => {
    let action = "";
    const checks: SetupCheck[] = [
      { id: "host", label: "Required check", detail: "Wait for the check.", required: true, status: "wait", later: false },
      { id: "apps", label: "Optional item", detail: "You can finish this item later.", required: false, status: "wait", later: false },
    ];
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: record("setup"),
        checks,
        onAdvance: () => void (action = "advance"),
        onBack: () => void (action = "back"),
      })
    );
    try {
      assert.ok(view.html().includes("This page checks the host."));
      assert.ok(!view.html().includes("Questions about you come on this page."));
      assert.ok(document.querySelector("[data-back]"));
      assert.ok(document.querySelector("[data-setup-rail]"));
      const cont = document.querySelector("[data-continue]") as HTMLButtonElement;
      assert.equal(cont.disabled, true);
      await act(async () => cont.click());
      assert.equal(action, "");
      const later = document.querySelector("[data-finish-later='apps']") as HTMLButtonElement;
      await act(async () => later.click());
      assert.equal(document.querySelector("[data-check='apps']")?.getAttribute("data-later"), "true");
      await act(async () => (document.querySelector("[data-back]") as HTMLButtonElement).click());
      assert.equal(action, "back");
    } finally {
      view.unmount();
    }
  });

  it("continues when every required check passes", async () => {
    let advances = 0;
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: record("questionnaire"),
        onAdvance: () => void advances++,
      })
    );
    try {
      assert.ok(view.html().includes("Questions about you come on this page."));
      const cont = document.querySelector("[data-continue]") as HTMLButtonElement;
      assert.equal(cont.disabled, false);
      await act(async () => cont.click());
      assert.equal(advances, 1);
    } finally {
      view.unmount();
    }
  });

  it("opens the persona placeholder on the last step", async () => {
    const view = await renderInDom(React.createElement(OnboardingFrame, { record: record("persona") }));
    try {
      assert.ok(view.html().includes("The persona page opens on this step."));
      assert.equal(document.querySelector("[data-step-chip='persona']")?.getAttribute("data-chip-state"), "current");
      assert.equal(document.querySelector("[data-step-chip='intro']")?.getAttribute("data-chip-state"), "done");
    } finally {
      view.unmount();
    }
  });
});

describe("settings restart", () => {
  it("offers the start steps again from host settings", async () => {
    const orig = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown) => {
      const url = typeof input === "string" ? input : (input as { url: string }).url;
      if (url.includes("/v1/host")) return wire({ ok: true, host_id: "host-me", host_label: "devbox" });
      return wire({});
    };
    let restarted = 0;
    const view = await renderInDom(
      React.createElement(SettingsPanel, {
        settings: { workspace: "", autostart: false, hub_mode: false },
        onClose: () => {},
        onSave: () => {},
        onRestartStart: () => void restarted++,
      } as never)
    );
    try {
      const hostTab = [...document.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === "Host & Desktop") as HTMLElement;
      await act(async () => hostTab.click());
      const button = [...document.querySelectorAll("button")].find((item) => item.textContent === "Show the start steps again") as HTMLButtonElement;
      assert.ok(button, "restart control missing");
      await act(async () => button.click());
      assert.equal(restarted, 1);
    } finally {
      view.unmount();
      (globalThis as { fetch: unknown }).fetch = orig;
    }
  });

  it("mounts the frame from the host record, not the old launch flag", () => {
    const app = readFileSync("src/App.tsx", "utf8");
    assert.ok(app.includes("<OnboardingFrame"));
    assert.ok(app.includes("readOnboarding"));
    assert.ok(app.includes('changeStart("restart")'));
    assert.ok(!app.includes("shouldPlayLaunch"));
    assert.ok(!app.includes("<LaunchOverlay"));
  });

  it("gates startup probing and auto-open behind readiness, freshness, and dismissal", () => {
    const app = readFileSync("src/App.tsx", "utf8");
    assert.ok(app.includes('const LS_START_DISMISSED = "klanker.start.dismissed"'));
    assert.ok(app.includes("inst.auth === \"ok\""));
    assert.ok(app.includes('herdStatus?.state === "running" || tree.workspacesLoaded'));
    assert.ok(app.includes("!startDismissed && !!startRecord && !startRecord.done && isFreshEmptyHost"));
    assert.ok(app.includes("tree.workspaces.length <= 1"));
    assert.ok(app.includes("totalServerSessions === 0"));
    assert.ok(app.includes('localStorage.setItem(LS_START_DISMISSED, "1")'));
    assert.ok(app.includes("localStorage.removeItem(LS_START_DISMISSED)"));
    assert.ok(app.includes("setStartManualOpen(true)"));
    assert.ok(app.includes("startManualOpen || startAutoOpen"));
    assert.ok(app.includes("startManualOpen && startError"), "background probe errors must not open the frame");
  });
});

describe("start frame dialog chrome", () => {
  it("uses the shared dialog role, close control, backdrop, and wide onboarding width", async () => {
    const view = await renderInDom(React.createElement(OnboardingFrame, { record: record("setup") }));
    try {
      assert.ok(document.querySelector('[role="dialog"]'), "shared dialog role missing");
      assert.ok(document.querySelector('[aria-label="Close"]'), "shared close button missing");
      assert.ok(view.html().includes("max-w-3xl"), "wide onboarding dialog width missing");
      assert.ok(view.html().includes("bg-black/70"), "shared backdrop missing");
    } finally {
      view.unmount();
    }
  });
});
