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
  SETUP_RAIL,
  START_STEPS,
  activationPlan,
  chipState,
  continueLocked,
  emptyAnswers,
  emptySetup,
  finishLater,
  nameReady,
  parseSetupGroups,
  parseStartRecord,
  providerReady,
  questionChipState,
  railRowState,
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
    pages: ["name", "vocation", "interests", "goal"],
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

describe("start record", () => {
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
    assert.equal(next.answers.name, "");
    assert.equal(next.answers.did, "");
    assert.equal(resumeStep(next), "intro");
  });

  it("rejects a record the host did not send", () => {
    assert.throws(() => parseStartRecord({ done: false, step: "intro", user: "local", steps: ["intro"] }), /not valid/);
    assert.throws(() => parseStartRecord({ done: "yes", step: "intro", user: "local", steps }), /not valid/);
    const parsed = parseStartRecord({ ok: true, done: false, step: "questionnaire", user: "ada", steps, ambiguous: false });
    assert.equal(parsed.step, "questionnaire");
    assert.equal(parsed.user, "ada");
    assert.equal(parsed.page, "name");
    assert.equal(parsed.answers.name, "");
    const resumed = parseStartRecord({
      ok: true,
      done: false,
      step: "questionnaire",
      user: "ada",
      steps,
      page: "interests",
      answered: ["name", "vocation"],
      answers: { ...emptyAnswers(), name: "Ada", did: "did:key:z6Mkada", vocation_text: "maps" },
      ambiguous: false,
    });
    assert.equal(resumed.page, "interests");
    assert.equal(resumed.answers.name, "Ada");
    assert.deepEqual(resumed.answered, ["name", "vocation"]);
    assert.throws(() => parseStartRecord({ done: false, step: "questionnaire", user: "ada", steps, page: "pilot" }), /not valid/);
  });

  it("keeps Continue off until the name has text, and marks question chips", () => {
    assert.equal(nameReady(""), false);
    assert.equal(nameReady("  "), false);
    assert.equal(nameReady(" Ada "), true);
    assert.equal(questionChipState("interests", "name"), "done");
    assert.equal(questionChipState("interests", "interests"), "current");
    assert.equal(questionChipState("interests", "goal"), "later");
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
    const tray = readFileSync("../desktop/src-tauri/src/tray.rs", "utf8");
    const lib = readFileSync("../desktop/src-tauri/src/lib.rs", "utf8");
    assert.ok(splash.includes("background:rgb(0,0,0)"));
    const htmlStart = splash.indexOf('r##"') + 4;
    const htmlEnd = splash.indexOf('"##;', htmlStart);
    assert.ok(!splash.slice(htmlStart, htmlEnd).includes("#"), "SPLASH_HTML must never contain '#' — url 2.5.8 truncates data: URLs there");
    assert.ok(splash.includes("!SPLASH_HTML.contains(\"@keyframes\")"));
    assert.ok(lib.includes("splash::setup_splash"));
    const show = tray.slice(tray.indexOf("pub fn show_main"), tray.indexOf("pub fn show_main") + 500);
    assert.ok(!show.includes("setup_splash"));
    assert.ok(!show.includes("SPLASH_LABEL"));
  });
});

describe("setup rail", () => {
  const waiting: SetupCheck[] = [
    { id: "model", label: "Model", detail: "Choose a provider.", required: true, status: "wait", later: false },
    { id: "host", label: "Host", detail: "You can choose this later.", required: false, status: "wait", later: false },
  ];

  it("locks Continue until the provider row passes", () => {
    assert.equal(continueLocked(waiting), true);
    assert.equal(continueLocked(SHELL_SETUP_CHECKS), true);
    assert.equal(continueLocked([{ ...waiting[0], status: "pass" }, waiting[1]]), false);
    assert.equal(providerReady(""), false);
    assert.equal(providerReady("  "), false);
    assert.equal(providerReady(" echo "), true);
  });

  it("Finish later marks the host row and leaves the model row", () => {
    const next = finishLater(waiting, "host");
    assert.equal(next[1].later, true);
    assert.equal(finishLater(waiting, "model")[0].later, false);
  });

  it("marks the current step on the chips and on the setup rail", () => {
    assert.equal(chipState("setup", "intro"), "done");
    assert.equal(chipState("setup", "setup"), "current");
    assert.equal(chipState("setup", "persona"), "later");
    assert.equal(setupChipState("host", "model"), "done");
    assert.equal(setupChipState("model", "host"), "later");
    assert.equal(setupChipState("host", "agents"), "later");
  });

  it("groups the rail into services, agents, and channels with dot states", () => {
    const titles = SETUP_RAIL.map((group) => group.title);
    assert.deepEqual(titles, ["Services", "Agents", "Channels"]);
    const llm = SETUP_RAIL[0].rows[0];
    assert.equal(llm.page, "model");
    assert.equal(llm.required, true);
    const stt = SETUP_RAIL[0].rows.find((row) => row.id === "stt")!;
    assert.equal(stt.page, undefined);
    // A placeholder row is always "not set up"; a real untouched row too.
    assert.equal(railRowState(stt, "model", [], {}), "unset");
    assert.equal(railRowState(llm, "agents", ["model"], {}), "wait");
    assert.equal(railRowState(llm, "agents", ["model"], { model: "pass" }), "pass");
    assert.equal(railRowState(llm, "agents", ["model"], { model: "fail" }), "fail");
    const agents = SETUP_RAIL[1].rows[0];
    assert.equal(agents.page, "agents");
    assert.equal(railRowState(agents, "model", [], {}), "unset");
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

  it("shows the model page, locks Continue, and keeps the key off the record", async () => {
    let saved: { page: string; action: string; provider: string; model: string; key?: string } | null = null;
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: record("setup"),
        providers: [
          { id: "echo", label: "Echo", key_env: "LLM_API_KEY" },
          { id: "other", label: "Other" },
        ],
        onBack: () => void (saved = { page: "back", action: "back", provider: "", model: "" }),
        onSetup: (page, setup, action, secret) => {
          saved = { page, action, provider: setup.provider, model: setup.provider_model, key: secret?.key };
        },
      })
    );
    try {
      assert.ok(view.html().includes("Choose how this host uses a language model."));
      assert.ok(!view.html().includes("What is your name?"));
      assert.equal(document.querySelector("[data-setup-step='model']")?.getAttribute("data-setup-state"), "current");
      assert.equal(document.querySelector("[data-setup-step='model']")?.getAttribute("data-required"), "true");
      assert.equal(document.querySelector("[data-setup-step='host']")?.getAttribute("data-required"), "false");
      assert.equal(document.querySelector("[data-skip]"), null);
      const cont = document.querySelector("[data-continue]") as HTMLButtonElement;
      assert.equal(cont.disabled, true);
      await act(async () => (document.querySelector("[data-provider='echo']") as HTMLButtonElement).click());
      assert.equal(cont.disabled, false);
      const model = document.querySelector("[data-model-input]") as HTMLInputElement;
      const key = document.querySelector("[data-key-input]") as HTMLInputElement;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        setter?.call(model, "small");
        model.dispatchEvent(new Event("input", { bubbles: true }));
        setter?.call(key, "secret-value");
        key.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => cont.click());
      assert.deepEqual(saved, { page: "model", action: "answer", provider: "echo", model: "small", key: "secret-value" });
      await act(async () => (document.querySelector("[data-back]") as HTMLButtonElement).click());
      assert.equal(saved?.action, "back");
    } finally {
      view.unmount();
    }
  });

  it("asks the user to clear a key when the provider has no key name", async () => {
    let saved = false;
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: record("setup"),
        providers: [{ id: "other", label: "Other" }],
        onSetup: () => void (saved = true),
      })
    );
    try {
      await act(async () => (document.querySelector("[data-provider='other']") as HTMLButtonElement).click());
      const key = document.querySelector("[data-key-input]") as HTMLInputElement;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        setter?.call(key, "secret-value");
        key.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const cont = document.querySelector("[data-continue]") as HTMLButtonElement;
      assert.equal(cont.disabled, true);
      assert.ok(view.html().includes("Clear the key. This provider has no key name."));
      await act(async () => cont.click());
      assert.equal(saved, false);
    } finally {
      view.unmount();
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
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, "  Ada  ");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      assert.equal(cont.disabled, false);
      await act(async () => cont.click());
      assert.deepEqual(submitted, { page: "name", action: "answer", name: "  Ada  " });
    } finally {
      view.unmount();
    }
  });

  it("resumes the open page, toggles choices, and skips without an answer", async () => {
    let submitted: { page: string; action: string; interests: string[]; text: string } | null = null;
    let backs = 0;
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: atPage("interests", { name: "Ada", did: "did:key:z6Mkada" }),
        onBack: () => void backs++,
        onSubmit: (page, answers, action) => {
          submitted = { page, action, interests: [...answers.interests], text: answers.interests_text };
        },
      })
    );
    try {
      assert.ok(view.html().includes("What subjects do you like?"));
      assert.ok(!view.html().includes("What is your name?"));
      assert.equal(document.querySelector("[data-question-page]")?.getAttribute("data-question-page"), "interests");
      assert.ok(document.querySelector("[data-back]"));
      const code = document.querySelector("[data-choice='code']") as HTMLButtonElement;
      const research = document.querySelector("[data-choice='research']") as HTMLButtonElement;
      await act(async () => code.click());
      await act(async () => research.click());
      await act(async () => code.click());
      const note = document.querySelector("[data-free-text]") as HTMLInputElement;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        setter?.call(note, "maps");
        note.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => (document.querySelector("[data-back]") as HTMLButtonElement).click());
      assert.equal(backs, 1);
      await act(async () => (document.querySelector("[data-continue]") as HTMLButtonElement).click());
      assert.deepEqual(submitted, { page: "interests", action: "answer", interests: ["research"], text: "maps" });
    } finally {
      view.unmount();
    }
  });

  it("keeps an unsubmitted answer when the user goes back and forward again", async () => {
    const order: QuestionPage[] = ["name", "vocation", "interests", "goal"];
    const Harness = () => {
      const [rec, setRec] = React.useState<StartRecord>(() =>
        atPage("interests", { name: "Ada", did: "did:key:z6Mkada" })
      );
      return React.createElement(OnboardingFrame, {
        record: rec,
        onBack: () => setRec((cur) => ({ ...cur, page: "vocation" })),
        onSubmit: (page, answers, action) => {
          setRec((cur) => {
            if (action !== "answer") return cur;
            const stored = { ...cur.answers };
            if (page === "vocation") {
              stored.vocation = answers.vocation;
              stored.vocation_text = answers.vocation_text;
            }
            if (page === "interests") {
              stored.interests = answers.interests;
              stored.interests_text = answers.interests_text;
            }
            const next = order[order.indexOf(page) + 1] ?? "goal";
            return { ...cur, answers: stored, page: next, answered: [...cur.answered, page] };
          });
        },
      });
    };
    const view = await renderInDom(React.createElement(Harness));
    try {
      const note = document.querySelector("[data-free-text]") as HTMLInputElement;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        setter?.call(note, "maps");
        note.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => (document.querySelector("[data-back]") as HTMLButtonElement).click());
      assert.equal(document.querySelector("[data-question-page]")?.getAttribute("data-question-page"), "vocation");
      await act(async () => (document.querySelector("[data-continue]") as HTMLButtonElement).click());
      assert.equal(document.querySelector("[data-question-page]")?.getAttribute("data-question-page"), "interests");
      assert.equal((document.querySelector("[data-free-text]") as HTMLInputElement).value, "maps");
    } finally {
      view.unmount();
    }
  });

  it("keeps an unsubmitted host choice when going back and forward again", async () => {
    const order = ["model", "host", "agents"] as const;
    const Harness = () => {
      const [rec, setRec] = React.useState<StartRecord>(() =>
        record("setup", { setup_page: "host", setup: { provider: "echo", provider_model: "", host_place: "" } })
      );
      return React.createElement(OnboardingFrame, {
        record: rec,
        onBack: () => setRec((cur) => ({ ...cur, setup_page: "model" })),
        onSetup: (page, setup, action) => {
          setRec((cur) => {
            if (action !== "answer") return cur;
            const stored = { ...cur.setup };
            if (page === "model") {
              stored.provider = setup.provider;
              stored.provider_model = setup.provider_model;
            }
            if (page === "host") stored.host_place = setup.host_place;
            const next = order[order.indexOf(page as (typeof order)[number]) + 1] ?? "agents";
            return { ...cur, setup: stored, setup_page: next, setup_answered: [...cur.setup_answered, page] };
          });
        },
      });
    };
    const view = await renderInDom(React.createElement(Harness));
    try {
      const toggle = () => document.querySelector('[role="switch"][aria-label="Remote host"]') as HTMLButtonElement;
      assert.equal(toggle().getAttribute("aria-checked"), "false");
      await act(async () => toggle().click());
      await act(async () => (document.querySelector("[data-back]") as HTMLButtonElement).click());
      assert.equal(document.querySelector("[data-setup-page]")?.getAttribute("data-setup-page"), "model");
      await act(async () => (document.querySelector("[data-continue]") as HTMLButtonElement).click());
      assert.equal(document.querySelector("[data-setup-page]")?.getAttribute("data-setup-page"), "host");
      assert.equal(toggle().getAttribute("aria-checked"), "true", "remote choice lost after back/forward");
    } finally {
      view.unmount();
    }
  });

  it("skips the goal page without an answer", async () => {
    let action = "";
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: atPage("goal", { name: "Ada", did: "did:key:z6Mkada" }),
        onSubmit: (_page, _answers, mode) => {
          action = mode;
        },
      })
    );
    try {
      assert.ok(view.html().includes("What do you want your first klanker to do?"));
      assert.equal(document.querySelector("[data-question-chip='name']")?.getAttribute("data-question-state"), "done");
      const cont = document.querySelector("[data-continue]") as HTMLButtonElement;
      assert.equal(cont.disabled, false);
      await act(async () => (document.querySelector("[data-skip]") as HTMLButtonElement).click());
      assert.equal(action, "skip");
    } finally {
      view.unmount();
    }
  });

  it("stores local or remote from the host switch, and skip leaves the place empty", async () => {
    let saved: { action: string; place: string } | null = null;
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: record("setup", { setup_page: "host", setup: { provider: "echo", provider_model: "", host_place: "" } }),
        onSetup: (_page, setup, action) => {
          saved = { action, place: setup.host_place };
        },
      })
    );
    try {
      assert.ok(view.html().includes("Where should this app run?"));
      assert.equal(document.querySelector("[data-setup-step='host']")?.getAttribute("data-setup-state"), "current");
      assert.equal(document.querySelector("[data-setup-page]")?.getAttribute("data-setup-page"), "host");
      const cont = document.querySelector("[data-continue]") as HTMLButtonElement;
      assert.equal(cont.disabled, false);
      await act(async () => cont.click());
      assert.deepEqual(saved, { action: "answer", place: "local" });
      const toggle = document.querySelector('[role="switch"][aria-label="Remote host"]') as HTMLButtonElement;
      await act(async () => toggle.click());
      assert.equal(cont.disabled, true, "remote without a URL must stay locked");
      const hostUrl = document.querySelector("#start-host-url") as HTMLInputElement;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        setter?.call(hostUrl, "https://remote.example");
        hostUrl.dispatchEvent(new Event("input", { bubbles: true }));
      });
      assert.equal(cont.disabled, false);
      await act(async () => cont.click());
      assert.deepEqual(saved, { action: "answer", place: "remote" });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await act(async () => (document.querySelector("[data-skip]") as HTMLButtonElement).click());
      assert.deepEqual(saved, { action: "skip", place: "" });
    } finally {
      view.unmount();
    }
  });

  it("tests the model connection and feeds the rail dot", async () => {
    let probed = "";
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: record("setup"),
        providers: [{ id: "echo", label: "Echo", key_env: "ECHO_API_KEY", url: "https://echo.example/v1" }],
        onTest: async (name) => {
          probed = name;
          return { ok: true, detail: "3 model(s) discovered", models: 3 };
        },
      })
    );
    try {
      // The endpoint of the selected provider is shown, and the rail has
      // the grouped services/agents/channels sections from the mockups.
      assert.ok(view.html().includes("Set up this host"));
      assert.ok(document.querySelector('[data-setup-group="services"]'));
      assert.ok(document.querySelector('[data-setup-group="agents"]'));
      assert.ok(document.querySelector('[data-setup-group="channels"]'));
      assert.equal(document.querySelector("[data-setup-step='stt']")?.getAttribute("data-dot-state"), "unset");
      assert.equal(document.querySelector("[data-setup-step='model']")?.getAttribute("data-dot-state"), "wait");
      await act(async () => (document.querySelector("[data-provider='echo']") as HTMLButtonElement).click());
      assert.ok(view.html().includes("Endpoint https://echo.example/v1"));
      const test = document.querySelector("[data-test-connection]") as HTMLButtonElement;
      await act(async () => test.click());
      assert.equal(probed, "echo");
      assert.ok(view.html().includes("The connection is good. The host found 3 models."));
      assert.equal(document.querySelector("[data-setup-step='model']")?.getAttribute("data-dot-state"), "pass");
      assert.ok(document.querySelector("[data-check-legend]"), "footer legend missing");
    } finally {
      view.unmount();
    }
  });

  it("shows provider credentials and ACP agents on the agents page", async () => {
    let probed = "";
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: record("setup", {
          setup_page: "agents",
          setup_answered: ["model", "host"],
          setup: { provider: "echo", provider_model: "", host_place: "local" },
        }),
        providers: [
          { id: "echo", label: "Echo", key_env: "ECHO_API_KEY", key_configured: true, key_required: true },
          { id: "ollama", label: "Ollama", key_required: false },
        ],
        agents: [
          { id: "devin", label: "Devin CLI", installed: true, authenticated: true },
          { id: "codex", label: "Codex CLI", installed: false },
        ],
        onTest: async (name) => {
          probed = name;
          return { ok: false, detail: "ECHO_API_KEY rejected by the endpoint (HTTP 401)" };
        },
      })
    );
    try {
      assert.ok(view.html().includes("Provider credentials"));
      const echo = document.querySelector("[data-agent-provider='echo']");
      assert.ok(echo?.textContent?.includes("Key saved · Not tested"));
      const ollama = document.querySelector("[data-agent-provider='ollama']");
      assert.ok(ollama?.textContent?.includes("No key needed · Not tested"));
      assert.ok(document.querySelector("[data-acp-agent='devin']")?.textContent?.includes("Signed in"));
      assert.ok(document.querySelector("[data-acp-agent='codex']")?.textContent?.includes("Not installed"));
      // The rail shows the earlier pages as touched and agents as current.
      assert.equal(document.querySelector("[data-setup-step='model']")?.getAttribute("data-dot-state"), "wait");
      assert.equal(document.querySelector("[data-setup-step='agents']")?.getAttribute("data-dot-state"), "wait");
      const test = document.querySelector("[data-agent-test='echo']") as HTMLButtonElement;
      await act(async () => test.click());
      assert.equal(probed, "echo");
      assert.ok(document.querySelector("[data-agent-provider='echo']")?.textContent?.includes("Fail · ECHO_API_KEY rejected"));
      // Finish later skips this optional page.
      const skip = document.querySelector("[data-skip]") as HTMLButtonElement;
      assert.equal(skip.textContent, "Finish later");
    } finally {
      view.unmount();
    }
  });

  it("renders capability-driven setupGroups from the backend without UI changes", async () => {
    const parsed = parseSetupGroups({
      groups: [
        {
          title: "Services",
          rows: [
            { id: "llm", label: "LLM", page: "model", required: true, configured: true, detail: "1 of 2 keyed" },
            { id: "tts", label: "TTS", configured: true, detail: "Groq key saved" },
          ],
        },
        {
          title: "Channels",
          rows: [
            { id: "telegram", label: "Telegram", configured: true, detail: "Bot token saved" },
            { id: "matrix", label: "Matrix", configured: false, detail: "Not set up" },
          ],
        },
      ],
    });
    assert.ok(parsed);
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: record("setup", { setup_page: "model" }),
        setupGroups: parsed,
      })
    );
    try {
      assert.equal(document.querySelector("[data-setup-step='tts']")?.getAttribute("data-dot-state"), "wait");
      assert.equal(document.querySelector("[data-setup-step='telegram']")?.getAttribute("data-dot-state"), "wait");
      assert.equal(document.querySelector("[data-setup-step='matrix']")?.getAttribute("data-dot-state"), "unset");
      assert.equal(document.querySelector("[data-setup-step='telegram']")?.getAttribute("title"), "Bot token saved");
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
      assert.ok(view.html().includes("bg-black/75"), "shared backdrop missing");
    } finally {
      view.unmount();
    }
  });
});
