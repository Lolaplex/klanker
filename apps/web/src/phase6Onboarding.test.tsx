import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OnboardingFrame } from "./components/OnboardingFrame.tsx";
import {
  emptyAnswers,
  emptySetup,
  probeRemoteHost,
  setupSavePlan,
  type SetupAnswers,
  type StartRecord,
} from "./onboarding.ts";

function record(step: StartRecord["step"], extra: Partial<StartRecord> = {}): StartRecord {
  return {
    done: false,
    step,
    user: "local",
    steps: ["intro", "questionnaire", "setup", "persona"],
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

function setSelect(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("phase6 onboarding remote host and provider choices", () => {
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

  it("remote host form shows URL/token/DID inputs, tests health, and submits host_url without the token", async () => {
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ version: "0.3.0" }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const saved: { setup: SetupAnswers; action: string }[] = [];
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: record("setup", {
          setup_page: "host",
          setup: { ...emptySetup(), provider: "echo", host_place: "remote" },
        }),
        onSetup: (_page, setup, action) => {
          saved.push({ setup, action });
        },
      }),
    );
    try {
      assert.ok(document.querySelector("[data-remote-host-form]"), "remote form missing");
      assert.ok(view.html().includes("Used only for this test. Never saved here."));
      const url = document.querySelector("#start-host-url") as HTMLInputElement;
      const token = document.querySelector("#start-host-token") as HTMLInputElement;
      const did = document.querySelector("#start-host-did") as HTMLInputElement;
      await act(async () => {
        setInput(url, "https://remote.example:8787");
        setInput(token, "test-only-token");
        setInput(did, "did:key:z6Mkroute");
      });
      await act(async () => (document.querySelector("[data-test-remote-host]") as HTMLButtonElement).click());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      assert.deepEqual(urls, ["https://remote.example:8787/health"]);
      assert.equal(document.querySelector("[data-remote-test-result]")?.getAttribute("data-remote-test-result"), "pass");
      assert.ok(view.html().includes("Latency"));
      assert.equal(document.querySelector("[data-setup-step='host']")?.getAttribute("data-dot-state"), "pass");
      await act(async () => (document.querySelector("[data-continue]") as HTMLButtonElement).click());
      assert.equal(saved[0]?.action, "answer");
      assert.equal(saved[0]?.setup.host_place, "remote");
      assert.equal(saved[0]?.setup.host_url, "https://remote.example:8787");
      assert.equal(saved[0]?.setup.host_did, "did:key:z6Mkroute");
      assert.equal("host_token" in (saved[0]?.setup || {}), false);
    } finally {
      globalThis.fetch = originalFetch;
      view.unmount();
    }
  });

  it("model page exposes STT/TTS/vector choices and save planning keeps them while excluding secrets", async () => {
    const saved: SetupAnswers[] = [];
    const view = await renderInDom(
      React.createElement(OnboardingFrame, {
        record: record("setup"),
        providers: [{ id: "echo", label: "Echo", key_env: "ECHO_API_KEY" }],
        onSetup: (_page, setup) => {
          saved.push(setup);
        },
      }),
    );
    try {
      assert.ok(document.querySelector("[data-media-providers]"), "media provider selects missing");
      await act(async () => (document.querySelector("[data-provider='echo']") as HTMLButtonElement).click());
      await act(async () => {
        setSelect(document.querySelector("[data-stt-provider]") as HTMLSelectElement, "openai");
        setSelect(document.querySelector("[data-tts-provider]") as HTMLSelectElement, "azure");
        setSelect(document.querySelector("[data-vectordb-provider]") as HTMLSelectElement, "local-http");
      });
      assert.ok(document.querySelector("[data-vectordb-config]"), "vector endpoint fields missing");
      await act(async () => {
        setInput(document.querySelector("#start-vectordb-url") as HTMLInputElement, "http://127.0.0.1:8080");
        setInput(document.querySelector("#start-vectordb-model") as HTMLInputElement, "embed-small");
      });
      await act(async () => (document.querySelector("[data-continue]") as HTMLButtonElement).click());
      assert.equal(saved[0]?.stt_provider, "openai");
      assert.equal(saved[0]?.tts_provider, "azure");
      assert.equal(saved[0]?.vectordb_provider, "local-http");
      const plan = setupSavePlan("model", "answer", saved[0] as SetupAnswers, { keyEnv: "ECHO_API_KEY", key: "secret" });
      assert.equal(plan.answers.stt_provider, "openai");
      assert.equal(plan.answers.tts_provider, "azure");
      assert.equal(plan.answers.vectordb_provider, "local-http");
      assert.equal(plan.answers.vectordb_url, "http://127.0.0.1:8080");
      assert.equal("key" in plan.answers, false);
    } finally {
      view.unmount();
    }
  });
});
