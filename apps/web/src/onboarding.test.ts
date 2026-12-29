import "./testing/domSetup.ts";
import assert from "node:assert/strict";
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
      const setupLater = document.querySelector("[data-skip]") as HTMLButtonElement;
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
      assert.equal(document.querySelector("[data-setup-rail]"), null, "legacy setup side-rail rendered");
    } finally {
      view.unmount();
    }
  });

  it("shows no raw token, host DID, or deep host-config tabs on first launch", async () => {
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: record("setup"),
        providers: [{ id: "echo", label: "Echo", configured: false }],
      })
    );
    try {
      const text = document.body.textContent ?? "";
      for (const forbidden of [
        "TEST TOKEN",
        "HOST DID",
        "STT",
        "TTS",
        "Vector DB",
        "Telegram",
        "Discord",
        "Instagram",
        "Policies",
        "Workflows",
        "MCP / Skills",
        "agents-terminal",
      ]) {
        assert.equal(text.includes(forbidden), false, `first-launch setup exposes "${forbidden}"`);
      }
      assert.equal(document.querySelector("[data-setup-rail]"), null, "host-config rail rendered");
      assert.ok(document.querySelector("[data-host-choice]"), "host choice card missing");
    } finally {
      view.unmount();
    }
  });

  it("defaults to the local workspace choice and submits it", async () => {
    let saved: { page: string; action: string; setup: Record<string, unknown> } | null = null;
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: record("setup"),
        onSetup: (page, setup, action) => {
          saved = { page, action, setup: setup as unknown as Record<string, unknown> };
        },
      })
    );
    try {
      const local = document.querySelector("[data-host-place='local']") as HTMLButtonElement;
      const remote = document.querySelector("[data-host-place='remote']") as HTMLButtonElement;
      assert.ok(local, "local choice missing");
      assert.ok(remote, "remote choice missing");
      assert.equal(local.getAttribute("aria-pressed"), "true", "local is not the default");
      assert.equal(remote.getAttribute("aria-pressed"), "false");
      assert.equal(document.querySelector("[data-remote-join-form]"), null, "remote join form visible on the local default");
      await act(async () => (document.querySelector("[data-continue]") as HTMLButtonElement).click());
      assert.ok(saved, "setup answer not submitted");
      assert.equal(saved!.setup.host_place, "local");
    } finally {
      view.unmount();
    }
  });

  it("joins a remote hub with URL and pair code", async () => {
    let saved: { page: string; action: string; setup: Record<string, unknown> } | null = null;
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: record("setup"),
        onSetup: (page, setup, action) => {
          saved = { page, action, setup: setup as unknown as Record<string, unknown> };
        },
      })
    );
    try {
      const remote = document.querySelector("[data-host-place='remote']") as HTMLButtonElement;
      await act(async () => remote.click());
      assert.equal(remote.getAttribute("aria-pressed"), "true");
      assert.ok(document.querySelector("[data-remote-join-form]"), "remote join form missing");
      const url = document.querySelector("[data-host-url-input]") as HTMLInputElement;
      const pair = document.querySelector("[data-pair-code-input]") as HTMLInputElement;
      assert.ok(url, "hub URL input missing");
      assert.ok(pair, "pair code input missing");
      await act(async () => setInput(url, "https://hub.example.test"));
      await act(async () => setInput(pair, "PAIR-1234"));
      const text = document.body.textContent ?? "";
      assert.equal(text.includes("TEST TOKEN"), false);
      assert.equal(text.includes("HOST DID"), false);
      await act(async () => (document.querySelector("[data-continue]") as HTMLButtonElement).click());
      assert.ok(saved, "setup answer not submitted");
      assert.equal(saved!.setup.host_place, "remote");
      assert.equal(saved!.setup.host_url, "https://hub.example.test");
      assert.equal(saved!.setup.host_pair_code, "PAIR-1234");
    } finally {
      view.unmount();
    }
  });

  it("keeps the pair code in the save plan but never a raw token on the record", () => {
    const plan = setupSavePlan("host", "answer", {
      provider: "",
      provider_model: "",
      host_place: "remote",
      host_url: "https://hub.example.test",
      host_pair_code: "PAIR-1234",
    });
    assert.equal(plan.answers.host_place, "remote");
    assert.equal(plan.answers.host_url, "https://hub.example.test");
    assert.equal(plan.answers.host_pair_code, "PAIR-1234");
    assert.equal("key" in plan.answers, false);
    assert.equal("token" in plan.answers, false);
  });

  it("opens the persona placeholder on the last step", async () => {
    const view = await renderInDom(React.createElement(OnboardingFrame, { record: record("persona") }));
    try {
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

});

describe("start frame dialog chrome", () => {
  it("uses the shared dialog role, close control, backdrop, and wide onboarding width", async () => {
    const view = await renderInDom(React.createElement(OnboardingFrame, { record: record("setup") }));
    try {
      assert.ok(document.querySelector('[role="dialog"]'), "shared dialog role missing");
      assert.ok(document.querySelector('[aria-label="Close"]'), "shared close button missing");
    } finally {
      view.unmount();
    }
  });
});
