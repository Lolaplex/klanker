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
  QUESTION_PAGES,
  SHELL_SETUP_CHECKS,
  START_STEPS,
  activationPlan,
  chipState,
  continueLocked,
  emptyAnswers,
  emptySetup,
  finishLater,
  nameReady,
  parseStartRecord,
  providerReady,
  questionChipState,
  restartRecord,
  resumeStep,
  setupChipState,
  setupSavePlan,
  toggleChoice,
  type QuestionPage,
  type SetupCheck,
  type StartRecord,
} from "./onboarding.ts";

const steps = [...START_STEPS];

function record(step: StartRecord["step"], extra: Partial<StartRecord> = {}): StartRecord {
  return {
    done: false,
    step,
    user: "local",
    steps,
    page: "name",
    pages: [...QUESTION_PAGES],
    answered: [],
    answers: emptyAnswers(),
    setup_page: "model",
    setup_pages: ["model", "host", "agents"],
    setup_answered: [],
    setup: emptySetup(),
    ambiguous: false,
    ...extra,
  };
}

function atPage(page: QuestionPage, answers: Partial<StartRecord["answers"]> = {}): StartRecord {
  return record("questionnaire", { page, answers: { ...emptyAnswers(), ...answers } });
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

function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("start record", () => {
  it("uses exactly the name and goal question pages", () => {
    assert.deepEqual(QUESTION_PAGES, ["name", "goal"]);
  });

  it("resumes the saved step and stays quiet after the done flag", () => {
    assert.equal(resumeStep(record("setup")), "setup");
    assert.equal(resumeStep(record("persona", { done: true })), null);
    assert.equal(resumeStep(record("intro", { ambiguous: true })), null);
  });

  it("restart clears the done flag and returns to the first step", () => {
    const next = restartRecord(record("persona", { done: true, user: "ada", page: "goal", answers: { ...emptyAnswers(), name: "Ada", did: "did:key:z6Mkada" } }));
    assert.equal(next.done, false);
    assert.equal(next.step, "intro");
    assert.equal(next.user, "ada");
    assert.equal(next.page, "name");
    assert.deepEqual(next.pages, ["name", "goal"]);
    assert.equal(next.answers.name, "");
    assert.equal(next.answers.did, "");
    assert.equal(resumeStep(next), "intro");
  });

  it("parses the streamlined record and normalizes legacy question pages to goal", () => {
    const parsed = parseStartRecord({ ok: true, done: false, step: "questionnaire", user: "ada", steps, ambiguous: false, answers: emptyAnswers() });
    assert.equal(parsed.step, "questionnaire");
    assert.equal(parsed.user, "ada");
    assert.equal(parsed.page, "name");
    assert.deepEqual(parsed.pages, ["name", "goal"]);

    for (const legacy of ["vocation", "interests"]) {
      const resumed = parseStartRecord({
        ok: true,
        done: false,
        step: "questionnaire",
        user: "ada",
        steps,
        page: legacy,
        answered: ["name", legacy],
        answers: { ...emptyAnswers(), name: "Ada", did: "did:key:z6Mkada", goal: "research" },
        ambiguous: false,
      });
      assert.equal(resumed.page, "goal");
      assert.deepEqual(resumed.answered, ["name", "goal"]);
      assert.equal(resumed.answers.goal, "research");
    }

    const bothLegacy = parseStartRecord({
      done: false,
      step: "questionnaire",
      user: "ada",
      steps,
      answered: ["name", "vocation", "interests"],
      answers: { ...emptyAnswers(), vocation: ["build"], interests: "code", goal: "" },
    });
    assert.deepEqual(bothLegacy.answered, ["name", "goal"]);
    assert.deepEqual(bothLegacy.answers.vocation, ["build"]);
    assert.equal(bothLegacy.answers.interests, "code");
    assert.throws(() => parseStartRecord({ done: false, step: "questionnaire", user: "ada", steps, page: "pilot", answers: emptyAnswers() }), /not valid/);
  });

  it("keeps Continue off until the name has text, and marks question chips", () => {
    assert.equal(nameReady(""), false);
    assert.equal(nameReady("  "), false);
    assert.equal(nameReady(" Ada "), true);
    assert.equal(questionChipState("goal", "name"), "done");
    assert.equal(questionChipState("goal", "goal"), "current");
    assert.equal(questionChipState("name", "goal"), "later");
    assert.deepEqual(toggleChoice(["code"], "research"), ["code", "research"]);
    assert.deepEqual(toggleChoice(["code", "research"], "code"), ["research"]);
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
    const splashHtml = readFileSync("public/splash.html", "utf8");
    const tray = readFileSync("../desktop/src-tauri/src/tray.rs", "utf8");
    const lib = readFileSync("../desktop/src-tauri/src/lib.rs", "utf8");
    assert.ok(splashHtml.includes("background:rgb(0,0,0)"));
    assert.ok(!splashHtml.includes("#"), "splash.html must never contain '#' — url 2.5.8 truncates data: URLs there");
    assert.ok(splash.includes("!SPLASH_HTML.contains(\"@keyframes\")"));
    assert.ok(lib.includes("splash::setup_splash"));
    const show = tray.slice(tray.indexOf("pub fn show_main"), tray.indexOf("pub fn show_main") + 500);
    assert.ok(!show.includes("setup_splash"));
    assert.ok(!show.includes("SPLASH_LABEL"));
  });
});

describe("setup planning helpers", () => {
  const waiting: SetupCheck[] = [
    { id: "model", label: "Model", detail: "Choose a provider.", required: true, status: "wait", later: false },
    { id: "host", label: "Host", detail: "You can choose this later.", required: false, status: "wait", later: false },
  ];

  it("keeps the pure setup gate helpers stable", () => {
    assert.equal(continueLocked(waiting), true);
    assert.equal(continueLocked(SHELL_SETUP_CHECKS), true);
    assert.equal(continueLocked([{ ...waiting[0], status: "pass" }, waiting[1]]), false);
    assert.equal(providerReady(""), false);
    assert.equal(providerReady(" echo "), true);
    const next = finishLater(waiting, "host");
    assert.equal(next[1].later, true);
    assert.equal(finishLater(waiting, "model")[0].later, false);
    assert.equal(chipState("setup", "intro"), "done");
    assert.equal(chipState("setup", "setup"), "current");
    assert.equal(chipState("setup", "persona"), "later");
    assert.equal(setupChipState("host", "model"), "done");
    assert.equal(setupChipState("model", "host"), "later");
  });

  it("keeps a provider key off the saved record", () => {
    const plan = setupSavePlan(
      "model",
      "answer",
      { provider: " echo ", provider_model: " small ", host_place: "" },
      { keyEnv: "LLM_API_KEY", key: "secret-value" },
    );
    assert.deepEqual(plan.answers, { provider: " echo ", provider_model: " small ", host_place: "" });
    assert.equal("key" in plan.answers, false);
    assert.deepEqual(plan.modelPick, { provider: "echo", model: "small" });
    assert.deepEqual(plan.secret, { keyEnv: "LLM_API_KEY", key: "secret-value" });
    const skipped = setupSavePlan("host", "skip", { provider: "echo", provider_model: "", host_place: "remote" });
    assert.equal(skipped.answers.host_place, "");
    assert.equal(skipped.modelPick, null);
    assert.equal(skipped.secret, null);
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

  it("requires a name before continue, and hides Back on the first page", async () => {
    let submitted: { page: string; action: string; name: string } | null = null;
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: atPage("name"),
        onSubmit: (page, answers, action) => {
          submitted = { page, action, name: answers.name };
        },
      })
    );
    try {
      assert.ok(view.html().includes("What is your name?"));
      assert.equal(document.querySelector("[data-back]"), null);
      assert.equal(document.querySelector("[data-skip]"), null);
      assert.equal(document.querySelector("[data-question-chip='name']")?.getAttribute("data-question-state"), "current");
      assert.equal(document.querySelector("[data-question-chip='goal']")?.getAttribute("data-question-state"), "later");
      const cont = document.querySelector("[data-continue]") as HTMLButtonElement;
      assert.equal(cont.disabled, true);
      await act(async () => cont.click());
      assert.equal(submitted, null);
      const input = document.querySelector("[data-name-input]") as HTMLInputElement;
      await act(async () => setInput(input, "  Ada  "));
      assert.equal(cont.disabled, false);
      await act(async () => cont.click());
      assert.deepEqual(submitted, { page: "name", action: "answer", name: "  Ada  " });
    } finally {
      view.unmount();
    }
  });

  it("combines goal preset chips and optional free text into draft.goal", async () => {
    let submitted: { page: string; action: string; goal: string } | null = null;
    let backs = 0;
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: atPage("goal", { name: "Ada", did: "did:key:z6Mkada" }),
        onBack: () => void backs++,
        onSubmit: (page, answers, action) => {
          submitted = { page, action, goal: answers.goal };
        },
      })
    );
    try {
      assert.ok(view.html().includes("What should your Klanker help with?"));
      assert.equal(document.querySelector("[data-question-page]")?.getAttribute("data-question-page"), "goal");
      assert.equal(document.querySelector("[data-question-chip='name']")?.getAttribute("data-question-state"), "done");
      assert.equal(document.querySelector("[data-question-chip='goal']")?.getAttribute("data-question-state"), "current");
      assert.ok(document.querySelector("[data-back]"));

      const writing = document.querySelector("[data-choice='Writing & texts']") as HTMLButtonElement;
      const research = document.querySelector("[data-choice='Research & answers']") as HTMLButtonElement;
      assert.equal(writing.getAttribute("aria-pressed"), "false");
      await act(async () => writing.click());
      assert.equal(writing.getAttribute("aria-pressed"), "true");
      await act(async () => research.click());
      await act(async () => writing.click());
      assert.equal(writing.getAttribute("aria-pressed"), "false");
      assert.equal(research.getAttribute("aria-pressed"), "true");

      const freeText = document.querySelector("[data-goal-input]") as HTMLInputElement;
      await act(async () => setInput(freeText, "plan a move"));
      await act(async () => (document.querySelector("[data-back]") as HTMLButtonElement).click());
      assert.equal(backs, 1);
      await act(async () => (document.querySelector("[data-continue]") as HTMLButtonElement).click());
      assert.deepEqual(submitted, { page: "goal", action: "answer", goal: "Research & answers, plan a move" });
    } finally {
      view.unmount();
    }
  });

  it("skips the goal page without an answer", async () => {
    let submitted: { page: string; action: string; goal: string } | null = null;
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: atPage("goal", { name: "Ada", did: "did:key:z6Mkada" }),
        onSubmit: (page, answers, action) => {
          submitted = { page, action, goal: answers.goal };
        },
      })
    );
    try {
      assert.equal(document.querySelector("[data-question-chip='name']")?.getAttribute("data-question-state"), "done");
      const cont = document.querySelector("[data-continue]") as HTMLButtonElement;
      assert.equal(cont.disabled, false);
      await act(async () => (document.querySelector("[data-skip]") as HTMLButtonElement).click());
      assert.deepEqual(submitted, { page: "goal", action: "skip", goal: "" });
    } finally {
      view.unmount();
    }
  });

  it("hands provider setup to Settings through the calm setup card", async () => {
    let openProvider = 0;
    let later = 0;
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: record("setup"),
        providers: [{ id: "echo", label: "Echo", configured: false }],
        onOpenProviderSetup: () => void openProvider++,
        onSkipToPersona: () => void later++,
      })
    );
    try {
      assert.ok(document.querySelector("[data-setup-card]"), "calm setup handoff card missing");
      assert.equal(document.querySelector("[data-setup-rail]"), null, "legacy setup side-rail rendered");
      assert.equal(document.querySelector("[data-provider]"), null, "legacy provider picker rendered");
      assert.equal(document.querySelector("[data-key-input]"), null, "legacy provider key form rendered");
      assert.equal(document.querySelector("[data-remote-host-form]"), null, "legacy host form rendered");
      assert.equal(document.querySelector("[data-acp-agent]"), null, "legacy agents review form rendered");
      assert.equal(document.querySelector("[data-provider-configured]"), null);

      const connect = document.querySelector("[data-continue]") as HTMLButtonElement;
      assert.equal(connect.textContent, "Connect AI provider");
      const setupLater = document.querySelector("[data-skip]") as HTMLButtonElement;
      assert.equal(setupLater.textContent, "Set up later");
      await act(async () => connect.click());
      await act(async () => setupLater.click());
      assert.equal(openProvider, 1);
      assert.equal(later, 1);
    } finally {
      view.unmount();
    }
  });

  it("shows the already-connected badge when any provider is configured", async () => {
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: record("setup"),
        providers: [
          { id: "echo", label: "Echo", configured: false },
          { id: "openai", label: "OpenAI", configured: true },
        ],
      })
    );
    try {
      assert.ok(document.querySelector("[data-provider-configured]"), "configured badge missing");
      assert.ok(view.html().includes("AI provider already connected"));
      assert.equal(document.querySelector("[data-setup-rail]"), null, "legacy setup side-rail rendered");
    } finally {
      view.unmount();
    }
  });

  it("opens the persona placeholder on the last step", async () => {
    const view = await renderInDom(React.createElement(OnboardingFrame, { record: record("persona") }));
    try {
      assert.ok(view.html().includes("The Klanker setup opens on this step."));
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
      const hostTab = [...document.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === "App") as HTMLElement;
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
      assert.ok(view.html().includes("bg-black/75"), "shared backdrop missing");
    } finally {
      view.unmount();
    }
  });
});
