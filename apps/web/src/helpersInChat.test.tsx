import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { HelpersInChat } from "./components/HelpersInChat.tsx";
import { until } from "./testing/until.ts";
import type { MissionJob } from "./services/missionControl.ts";
import type { KlankerInstance } from "./types/klanker.ts";

const instance = (id: string) => ({
  id,
  kind: "local",
  name: "test",
  slug: id,
  role: "",
  provider: "",
  model: "",
  workspace: "",
  lock_workspace: false,
  port: 0,
  system_prompt: "",
  created_at: "",
  updated_at: "",
  endpoint: { base_url: "http://relay.test" },
}) as unknown as KlankerInstance;

function job(id: string, status: string, extra: Partial<MissionJob> = {}): MissionJob {
  const now = Math.floor(Date.now() / 1000);
  return {
    id,
    status,
    prompt: "",
    summary: "",
    title: `Job ${id}`,
    specialist_id: "nora",
    started_at: now - 75,
    updated_at: now - 5,
    turns: [{ kind: "order", session: "ses_main", model: "openai/gpt-5" }],
    ...extra,
  };
}

async function renderHelpers(ui: React.ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(ui));
  return { host, root };
}

async function inputText(input: HTMLInputElement, text: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, text);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

async function click(node: Element) {
  await act(async () => {
    node.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

describe("helpers inside their chat", () => {
  it("shows active helper rows and opens one in place with write, stop and back", async () => {
    const posts: { url: string; body: unknown }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const path = String(url);
      if (path.includes("/jobs/j1/message")) {
        posts.push({ url: path, body: init?.body ? JSON.parse(String(init.body)) : null });
        return new Response(JSON.stringify({ ok: true, job_id: "j1", queued: true }), { status: 200 });
      }
      if (path.includes("/jobs")) {
        return new Response(JSON.stringify({ ok: true, jobs: [job("j1", "running")] }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const mounted = await renderHelpers(
      <HelpersInChat instance={instance("helpers-live")} workspace="w" session="ses_main" messages={[]} />,
    );
    try {
      await until(() => mounted.host.querySelector("[data-helper-row='j1']"), "the active helper row");
      const row = mounted.host.querySelector("[data-helper-row='j1']") as HTMLElement;
      assert.ok(row.textContent?.includes("Job j1"));
      assert.ok(row.textContent?.includes("GPT"));
      assert.ok(row.querySelector("[data-helper-working]"), "running work carries the ring");
      await click(row.querySelector("button") || row);
      await until(() => mounted.host.querySelector("[data-helper-detail='j1']"), "the in-place helper detail");
      assert.ok(mounted.host.textContent?.includes("Back to chat"));
      assert.ok(mounted.host.querySelector("[data-helper-detail] [data-job-row]"), "the helper timeline opens in place");
      assert.ok(mounted.host.querySelector("[data-helper-stop='j1']"), "a running helper can be stopped");
      const input = mounted.host.querySelector("input[aria-label='Write to this helper']") as HTMLInputElement;
      assert.ok(input, "the helper write field is present");
      await inputText(input, "use the shorter version");
      await click(mounted.host.querySelector("[data-helper-send='j1']") as Element);
      await until(() => posts.length === 1, "the helper message post");
      assert.ok(posts[0].url.includes("/v1/workspaces/w/jobs/j1/message"));
      assert.deepEqual(posts[0].body, { text: "use the shorter version" });
      await click(mounted.host.querySelector("[data-helper-back]") as Element);
      await until(() => !mounted.host.querySelector("[data-helper-detail]"), "back to the chat rows");
    } finally {
      await act(async () => mounted.root.unmount());
      mounted.host.remove();
      globalThis.fetch = realFetch;
    }
  });

  it("says in the row what a helper asks and shows a failed stop as an error", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || "GET") !== "GET") return new Response(JSON.stringify({ ok: false, error: "no such job" }), { status: 500 });
      return new Response(JSON.stringify({
        ok: true,
        jobs: [
          job("asks", "running", { turns: [{ kind: "order", session: "ses_main" }, { kind: "ask", to: "ben", text: "Which colour?" }] }),
          job("works", "running", { step_summary: "Comparing three offers" }),
        ],
      }), { status: 200 });
    }) as typeof fetch;
    const mounted = await renderHelpers(
      <HelpersInChat instance={instance("helpers-status")} workspace="w" session="ses_main" messages={[]} />,
    );
    try {
      await until(() => mounted.host.querySelector("[data-helper-row='asks']"), "the asking helper");
      assert.ok(mounted.host.querySelector("[data-helper-row='asks']")?.textContent?.includes("Which colour?"));
      assert.ok(mounted.host.querySelector("[data-helper-row='works']")?.textContent?.includes("Comparing three offers"));
      await click(mounted.host.querySelector("[data-helper-row='works'] button") as Element);
      await until(() => mounted.host.querySelector("[data-helper-stop='works']"), "the stop button");
      await click(mounted.host.querySelector("[data-helper-stop='works']") as Element);
      await until(() => mounted.host.querySelector("[role='alert']"), "the error of the stop");
    } finally {
      await act(async () => mounted.root.unmount());
      mounted.host.remove();
      globalThis.fetch = realFetch;
    }
  });

  it("folds finished helpers into one count line and keeps cancelled work out of the active rows", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      ok: true,
      jobs: [
        job("done-a", "done"),
        job("done-b", "done"),
        job("gone", "cancelled"),
        job("foreign", "running", { turns: [{ kind: "order", session: "ses_other" }] }),
      ],
    }), { status: 200 })) as typeof fetch;
    const mounted = await renderHelpers(
      <HelpersInChat instance={instance("helpers-done")} workspace="w" session="ses_main" messages={[]} />,
    );
    try {
      await until(() => (mounted.host.textContent || "").includes("2 helpers done"), "the folded finished helpers");
      assert.equal(mounted.host.querySelector("[data-helper-row='done-a']"), null);
      assert.equal(mounted.host.querySelector("[data-helper-row='gone']"), null);
      assert.equal(mounted.host.querySelector("[data-helper-row='foreign']"), null);
    } finally {
      await act(async () => mounted.root.unmount());
      mounted.host.remove();
      globalThis.fetch = realFetch;
    }
  });
});
