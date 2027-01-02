import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { WorkspaceSettings, type WorkspaceSection } from "./components/workspace/WorkspaceSettings.tsx";
import { clearSWRCache } from "./services/swrCache.ts";
import type { KlankerInstance, WorkspaceRow } from "./types/klanker.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const ws = (over: Record<string, unknown> = {}): WorkspaceRow =>
  ({
    id: "alpha",
    label: "alpha",
    sync_policy: "local",
    sync_hosts: [],
    default_host: "",
    repos: [{ slug: "org/app", url: "git@example:org/app.git", checkout_mode: "worktree" }],
    execution: { failover: "none" },
    folders: [],
    ...over,
  }) as unknown as WorkspaceRow;

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stubFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    const out = handler(url, init);
    return out instanceof Response ? out : jsonRes(out ?? { ok: true });
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

function settingsFetch(patchStatus = 200, hostsPayload?: Record<string, unknown>) {
  return stubFetch((url, init) => {
    const method = (init?.method || "GET").toUpperCase();
    if (url.includes("/v1/workspaces/alpha") && method === "PATCH") {
      const patch = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      if (patchStatus !== 200) return jsonRes({ error: "save failed" }, patchStatus);
      return jsonRes({ workspace: { id: "alpha", label: patch.label || "alpha", sync_policy: patch.sync_policy || "local" } });
    }
    if (url.includes("/v1/workspaces/alpha/hosts")) {
      return hostsPayload || {
        workspace: "alpha",
        sync_policy: "synced",
        owner: "dev-me",
        default_host: "dev-me",
        hub_offline: false,
        self_device_id: "dev-me",
        hosts: [
          { device_id: "dev-me", label: "devbox", role: "owner", self: true, online: true, via: "local", last_seen: 0, status: "online", leases: [] },
        ],
      };
    }
    if (url.includes("/v1/workspaces/alpha/repo-paths")) {
      if (method === "PUT") return { ok: true };
      return { paths: { "org/app": "/tmp/org-app" } };
    }
    if (url.includes("/v1/hub/devices")) return { devices: [] };
    if (url.includes("/v1/host")) return { ok: true, host_id: "dev-me", host_label: "devbox", docker_ready: true };
    if (url.includes("/v1/klanker/recall")) return { recall: { enabled: false } };
    return { ok: true };
  });
}

async function renderSettings(section: WorkspaceSection = "general", row = ws()) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  const el = (nextSection: WorkspaceSection) =>
    React.createElement(WorkspaceSettings, {
      instance: inst,
      workspace: row,
      section: nextSection,
      onSaved: () => {},
    });
  await act(async () => {
    root.render(el(section));
  });
  return {
    html: () => document.body.innerHTML,
    async rerender(nextSection: WorkspaceSection) {
      await act(async () => {
        root.render(el(nextSection));
      });
    },
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const flush = async (ms = 40) => act(async () => new Promise((res) => setTimeout(res, ms)));

function labelInput(): HTMLInputElement {
  const input = document.querySelector('input[placeholder="alpha"]') as HTMLInputElement | null;
  assert.ok(input, "label input missing");
  return input;
}

async function typeLabel(value: string) {
  const input = labelInput();
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function button(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((el) => (el.textContent || "").trim() === text) as HTMLButtonElement | undefined;
  assert.ok(found, `${text} button missing`);
  return found;
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

const bodyText = () => document.body.textContent || "";

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

describe("WorkspaceSettings execution targets", () => {
  it("canonicalizes an aliased workspace default host without inventing an edit", async () => {
    const fx = settingsFetch(200, {
      workspace: "alpha",
      sync_policy: "synced",
      owner: "dev-mac-current",
      default_host: "dev-mac-old",
      hub_offline: false,
      self_device_id: "dev-mac-current",
      hosts: [
        {
          device_id: "dev-mac-current",
          host_id: "host-mac",
          aliases: ["dev-mac-old", "host-mac"],
          label: "mac",
          role: "owner",
          self: true,
          online: true,
          via: "local",
          last_seen: 0,
          status: "online",
          leases: [],
        },
      ],
    });
    const r = await renderSettings(
      "sharing",
      ws({ sync_policy: "synced", sync_hosts: ["dev-mac-current"], default_host: "dev-mac-old" })
    );
    try {
      await flush(80);
      const trigger = document.querySelector('[aria-label="default host"]') as HTMLElement | null;
      assert.ok(trigger, "default host select missing");
      assert.match(trigger.textContent || "", /mac/, "aliased default host did not resolve to its canonical machine row");
      assert.ok(!(trigger.textContent || "").includes("select…"), "default host select fell back to the placeholder");
      assert.ok(!bodyText().includes("Unsaved changes"), "canonicalizing server state must not count as a user edit");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});

describe("WorkspaceSettings save bar", () => {
  it("stays hidden at start and after hosts, relayed policy, default host and repo paths arrive", async () => {
    const fx = settingsFetch();
    const r = await renderSettings("sharing");
    try {
      assert.ok(!bodyText().includes("Unsaved changes"), "save bar rendered before any edit");
      assert.equal(document.querySelector('[role="dialog"]'), null, "settings still render as a dialog");
      assert.equal(document.querySelector('[role="tab"]'), null, "settings still render tabs");
      await flush(80);
      assert.equal((document.querySelector('[aria-label="repo 1 checkout path"]') as HTMLInputElement | null)?.value, "/tmp/org-app", "server checkout path did not arrive");
      assert.ok(!bodyText().includes("Unsaved changes"), "server-seeded values count as user edits");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("edit shows the bar and Discard restores the last saved label", async () => {
    const fx = settingsFetch();
    const r = await renderSettings();
    try {
      await typeLabel("alpha edited");
      assert.ok(bodyText().includes("Unsaved changes"), "save bar missing after label edit");
      await click(button("Discard"));
      assert.equal(labelInput().value, "alpha", "discard did not restore the saved label");
      assert.ok(!bodyText().includes("Unsaved changes"), "save bar still rendered after discard");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("Save PATCHes once, keeps the panel mounted and shows Saved", async () => {
    const fx = settingsFetch();
    const r = await renderSettings();
    try {
      await typeLabel("alpha edited");
      await click(button("Save"));
      await flush(80);
      const patches = fx.calls.filter((call) => call.url.includes("/v1/workspaces/alpha") && (call.init?.method || "").toUpperCase() === "PATCH");
      assert.equal(patches.length, 1, "PATCH count wrong");
      assert.equal(JSON.parse(String(patches[0]?.init?.body || "{}")).label, "alpha edited");
      assert.equal(document.querySelector('[role="status"]')?.textContent, "Saved", "Saved status missing");
      assert.ok(document.querySelector('input[placeholder="alpha"]'), "settings unmounted after save");
      assert.ok(!bodyText().includes("Unsaved changes"), "save bar still rendered after successful save");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("failed save reports an alert and keeps the typed text", async () => {
    const fx = settingsFetch(400);
    const r = await renderSettings();
    try {
      await typeLabel("alpha edited");
      await click(button("Save"));
      await flush(80);
      assert.ok(document.querySelector('[role="alert"]'), "save failure alert missing");
      assert.equal(labelInput().value, "alpha edited", "failed save lost the typed label");
      assert.ok(bodyText().includes("Unsaved changes"), "save bar disappeared after failed save");
    } finally {
      r.unmount();
      fx.restore();
    }
  });

  it("switching general → memory → general keeps an unsaved label", async () => {
    const fx = settingsFetch();
    const r = await renderSettings();
    try {
      await typeLabel("alpha edited");
      await r.rerender("memory");
      assert.ok(!bodyText().includes("Unsaved changes"), "save bar rendered outside general/sharing");
      await r.rerender("general");
      assert.equal(labelInput().value, "alpha edited", "section switch lost the unsaved label");
      assert.ok(bodyText().includes("Unsaved changes"), "save bar missing after returning to general");
    } finally {
      r.unmount();
      fx.restore();
    }
  });
});
