import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OnboardingFrame } from "./components/OnboardingFrame.tsx";
import { PersonaEditorModal } from "./components/PersonaEditorModal.tsx";
import { DEFAULT_MAIN_CLIENT } from "./mainClient.ts";
import type { KlankerInstance } from "./types/klanker.ts";
import {
  emptyAnswers,
  emptySetup,
  parseStartRecord,
  probeRemoteHost,
  providerConnected,
  setupSavePlan,
  type StartRecord,
} from "./onboarding.ts";

function record(step: StartRecord["step"], extra: Partial<StartRecord> = {}): StartRecord {
  return {
    done: false,
    step,
    user: "local",
    steps: ["intro", "questionnaire", "setup", "persona"],
    page: "name",
    pages: ["name", "goal"],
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

describe("phase6 onboarding pure helpers", () => {
  it("probeRemoteHost hits /health with latency, version, and a test-only bearer token", async () => {
    const calls: { url: string; auth: string }[] = [];
    const out = await probeRemoteHost("https://remote.example:8787/base/", "token-1", async (input, init) => {
      calls.push({ url: String(input), auth: String((init?.headers as Record<string, string> | undefined)?.Authorization || "") });
      await new Promise((resolve) => setTimeout(resolve, 2));
      return new Response(JSON.stringify({ version: "0.3.0", klanker_version: "0.4.0" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://remote.example:8787/base/health");
    assert.equal(calls[0].auth, "Bearer token-1");
    assert.equal(out.ok, true);
    assert.equal(out.version, "0.3.0");
    assert.equal(out.klanker_version, "0.4.0");
    assert.equal(typeof out.latency_ms, "number");
  });

  it("probeRemoteHost reports unreachable and invalid URLs without throwing", async () => {
    const invalid = await probeRemoteHost("not a url", "", async () => new Response("{}", { status: 200 }));
    assert.equal(invalid.ok, false);
    assert.match(invalid.detail, /not valid/);
    const failed = await probeRemoteHost("https://remote.example", "", async () => {
      throw new Error("connection refused");
    });
    assert.equal(failed.ok, false);
    assert.match(failed.detail, /connection refused/);
  });

  it("parseStartRecord normalizes legacy vocation and interests pages to goal", () => {
    for (const legacy of ["vocation", "interests"]) {
      const parsed = parseStartRecord({
        done: false,
        step: "questionnaire",
        user: "ada",
        steps: ["intro", "questionnaire", "setup", "persona"],
        page: legacy,
        answered: ["name", legacy],
        answers: { ...emptyAnswers(), name: "Ada", goal: "learn Rust" },
      });
      assert.equal(parsed.page, "goal");
      assert.deepEqual(parsed.pages, ["name", "goal"]);
      assert.deepEqual(parsed.answered, ["name", "goal"]);
      assert.equal(parsed.answers.goal, "learn Rust");
    }
  });

  it("setupSavePlan preserves non-secret provider metadata while excluding keys", () => {
    const plan = setupSavePlan(
      "model",
      "answer",
      {
        provider: "echo",
        provider_model: "small",
        host_place: "local",
        stt_provider: "openai",
        tts_provider: "azure",
      },
      { keyEnv: "ECHO_API_KEY", key: "secret" },
    );
    assert.equal(plan.answers.stt_provider, "openai");
    assert.equal(plan.answers.tts_provider, "azure");
    assert.equal("key" in plan.answers, false);
    assert.deepEqual(plan.secret, { keyEnv: "ECHO_API_KEY", key: "secret" });
  });
});

describe("is an AI provider connected", () => {
  // What a brand-new host lists.
  const fresh = [
    { name: "anthropic", kind: "openai_compat", key_required: true, key_configured: false },
    { name: "echo", kind: "echo", key_required: false, key_configured: true },
    { name: "lmstudio", kind: "openai_compat", key_required: false, key_configured: true, models: [] },
    { name: "ollama", kind: "openai_compat", key_required: false, key_configured: true },
    { name: "openrouter", kind: "openai_compat", key_required: true, key_configured: false },
    { name: "scripted.tool", kind: "scripted", key_required: false, key_configured: true },
    { name: "acp.codex", kind: "acp-agent", key_required: false, key_present: false },
  ];
  const codex = { providerName: "acp.codex", installed: true, authenticated: false };

  it("says no on a fresh computer", () => {
    assert.deepEqual(fresh.filter((row) => providerConnected(row, [codex])), []);
  });

  it("says yes for a key, a local model and a signed-in agent", () => {
    const [cloud, , , ollama, , , agent] = fresh;
    assert.ok(providerConnected({ ...cloud, key_present: true }));
    assert.ok(providerConnected({ ...ollama, models: ["qwen3"] }));
    assert.ok(providerConnected(agent, [{ ...codex, authenticated: true }]));
  });
});

describe("phase6 streamlined onboarding handoff", () => {
  it("renders the setup step as a Settings handoff instead of duplicated setup forms", async () => {
    let openProvider = 0;
    let skipToPersona = 0;
    const view = await renderInDom(
      <OnboardingFrame
        record={record("setup")}
        providers={[{ id: "echo", label: "Echo", configured: true }]}
        onOpenProviderSetup={() => void openProvider++}
        onSkipToPersona={() => void skipToPersona++}
      />,
    );
    try {
      assert.ok(document.querySelector("[data-setup-card]"), "calm setup handoff card missing");
      assert.ok(document.querySelector("[data-provider-configured]"), "configured-provider badge missing");
      assert.ok(view.html().includes("AI provider already connected"));
      assert.equal(document.querySelector("[data-setup-rail]"), null, "legacy setup rail rendered");
      assert.equal(document.querySelector("[data-key-input]"), null, "legacy model-key form rendered");
      assert.equal(document.querySelector("[data-remote-host-form]"), null, "legacy host setup form rendered");
      assert.equal(document.querySelector("[data-acp-agent]"), null, "legacy agents setup form rendered");

      const connect = document.querySelector("[data-continue]") as HTMLButtonElement;
      const later = document.querySelector("[data-skip]") as HTMLButtonElement;
      assert.equal(connect.textContent, "Connect AI provider");
      assert.equal(later.textContent, "Set up later");
      await act(async () => connect.click());
      await act(async () => later.click());
      assert.equal(openProvider, 1);
      assert.equal(skipToPersona, 1);
    } finally {
      view.unmount();
    }
  });

  it("uses the welcoming first-launch Klanker design title", async () => {
    const inst = { id: "local", name: "local", url: "http://local", kind: "local" } as unknown as KlankerInstance;
    const view = await renderInDom(
      <PersonaEditorModal
        instance={inst}
        workspace="__user__"
        persona="main_client"
        mainClient={DEFAULT_MAIN_CLIENT}
        firstLaunch
        onSaved={() => {}}
        onClose={() => {}}
      />,
    );
    try {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      assert.ok(view.html().includes("Design your Klanker"), "first-launch title missing");
      assert.ok(document.querySelector('[data-testid="klanker-customizer-modal"]'), "persona editor missing");
    } finally {
      view.unmount();
    }
  });
});
