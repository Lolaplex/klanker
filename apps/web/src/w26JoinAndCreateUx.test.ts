import "./testing/domSetup.ts";
import { until } from "./testing/until.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { slugifyPersonaId, uniquePersonaId } from "./firstPersona.ts";
import { FirstPersonaCard } from "./components/FirstPersonaCard.tsx";
import { JoinWorkspaceModal } from "./components/JoinWorkspaceModal.tsx";
import { NewWorkspaceModal } from "./components/NewWorkspaceModal.tsx";
import { WorkspaceSwitcherFooter } from "./components/WorkspaceSwitcherFooter.tsx";
import type { KlankerInstance, WorkspaceRow } from "./types/klanker.ts";

const inst = {
  id: "local",
  kind: "local",
  name: "shell",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stubFetch(handler: (url: string, init?: RequestInit) => Response) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    return handler(url, init);
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

async function renderInDom(el: React.ReactElement): Promise<{ html: () => string; unmount: () => void }> {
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

function setInput(selector: string, value: string) {
  const input = document.querySelector(selector) as HTMLInputElement;
  assert.ok(input, `missing ${selector}`);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("W26 slugifyPersonaId", () => {
  it("derives lowercase dash ids from display names", () => {
    assert.equal(slugifyPersonaId("Scout Bot"), "scout-bot");
    assert.equal(slugifyPersonaId("  Mein Coder!  "), "mein-coder");
    assert.equal(slugifyPersonaId("a--b__c"), "a-b-c");
    assert.equal(slugifyPersonaId("###"), "klanker");
    assert.equal(slugifyPersonaId(""), "klanker");
    assert.equal(slugifyPersonaId("-leading and trailing-"), "leading-and-trailing");
  });

  it("uniquePersonaId avoids collisions and the reserved default id", () => {
    assert.equal(uniquePersonaId("scout", []), "scout");
    assert.equal(uniquePersonaId("scout", [{ id: "scout" }]), "scout-2");
    assert.equal(uniquePersonaId("scout", [{ id: "scout" }, { id: "scout-2" }]), "scout-3");
    assert.equal(uniquePersonaId("default", []), "default-2");
  });
});

describe("W26 FirstPersonaCard create mode derives the id in the background", () => {
  it("saves a new persona under a slug of its name, never asking for an id", async () => {
    let named: { personaId: string; name: string } | null = null;
    const rows: { id: string; name: string }[] = [{ id: "default", name: "Nova" }, { id: "scout-bot", name: "Taken" }];
    const stub = stubFetch((url, init) => {
      const method = (init?.method || "GET").toUpperCase();
      if ((method === "POST" || method === "PUT") && url.includes("personas")) {
        const body = JSON.parse(String(init?.body || "{}"));
        rows.push({ id: body.id, name: body.name });
        return jsonRes({ ok: true }, 201);
      }
      if (url.includes("personas")) {
        return jsonRes({ personas: rows });
      }
      return jsonRes({ ok: true });
    });
    const r = await renderInDom(
      React.createElement(FirstPersonaCard, {
        instance: inst,
        workspaceId: "alpha",
        personaId: "",
        mode: "create",
        onNamed: (result) => {
          named = result;
        },
        onSkip: () => {},
      })
    );
    try {
      const html = r.html().toLowerCase();
      assert.ok(!html.includes("enter an id"), "id prompt copy present");
      assert.ok(!document.querySelector('input[aria-label="Klanker id"]'), "id input rendered");
      await act(async () => {
        setInput('input[aria-label="Name"]', "Scout Bot");
      });
      const button = Array.from(document.querySelectorAll("button")).find((el) => el.textContent === "Start");
      assert.ok(button, "Start button missing");
      await act(async () => {
        button.click();
        await new Promise((res) => setTimeout(res, 20));
      });
      const post = stub.calls.find((call) => {
        const method = (call.init?.method || "").toUpperCase();
        return (method === "POST" || method === "PUT") && call.url.includes("/v1/workspaces/alpha/personas");
      });
      assert.ok(post, "no save request");
      const body = JSON.parse(String(post.init?.body || "{}"));
      assert.equal(body.id, "scout-bot-2", "collision with the existing scout-bot must suffix");
      assert.equal(body.name, "Scout Bot");
      assert.deepEqual(named?.personaId, "scout-bot-2");
    } finally {
      stub.restore();
      r.unmount();
    }
  });
});

describe("W26 JoinWorkspaceModal", () => {
  it("redeems a pasted ws invite link through hub connect", async () => {
    let joined: string | null = null;
    const stub = stubFetch((url) => {
      if (url.includes("/v1/hub/connect")) {
        return jsonRes({ ok: true, hub_id: "hub-1", device_id: "dev-1", ws: "shared-ws", connected: true });
      }
      return jsonRes({ ok: true });
    });
    const r = await renderInDom(
      React.createElement(JoinWorkspaceModal, {
        open: true,
        onClose: () => {},
        onJoined: (ws) => {
          joined = ws;
        },
      })
    );
    try {
      await act(async () => {
        setInput('input[aria-label="Invite link"]', "https://klanker.example.com/#ws=shared-ws&pair=abcd1234efgh");
      });
      const button = Array.from(document.querySelectorAll("button")).find((el) => el.textContent === "Join workspace");
      assert.ok(button, "join button missing");
      await act(async () => {
        button.click();
        await new Promise((res) => setTimeout(res, 20));
      });
      const post = stub.calls.find((call) => call.url.includes("/v1/hub/connect"));
      assert.ok(post, "no hub connect call");
      const body = JSON.parse(String(post.init?.body || "{}"));
      assert.equal(body.url, "https://klanker.example.com");
      assert.equal(body.code, "abcd1234efgh");
      assert.equal(body.hub_label, undefined, "invite redeem must not overwrite the remote machine name with its URL");
      assert.equal(joined, "shared-ws");
      assert.ok(r.html().includes("guest member"), "success copy missing");
    } finally {
      stub.restore();
      r.unmount();
    }
  });

  it("refuses input that is neither a link nor code@host", async () => {
    const stub = stubFetch(() => jsonRes({ ok: true }));
    const r = await renderInDom(React.createElement(JoinWorkspaceModal, { open: true, onClose: () => {} }));
    try {
      await act(async () => {
        setInput('input[aria-label="Invite link"]', "not a link");
      });
      const button = Array.from(document.querySelectorAll("button")).find((el) => el.textContent === "Join workspace");
      await act(async () => {
        button?.click();
        await new Promise((res) => setTimeout(res, 20));
      });
      assert.equal(stub.calls.filter((c) => c.url.includes("/v1/hub/connect")).length, 0, "redeem fired for garbage input");
      assert.ok(r.html().includes("paste the full invite link"), "guidance copy missing");
    } finally {
      stub.restore();
      r.unmount();
    }
  });

  it("parses the typed code@host form too", async () => {
    const stub = stubFetch((url) => {
      if (url.includes("/v1/hub/connect")) return jsonRes({ ok: true, ws: "shared-ws" });
      return jsonRes({ ok: true });
    });
    const r = await renderInDom(React.createElement(JoinWorkspaceModal, { open: true, onClose: () => {} }));
    try {
      await act(async () => {
        setInput('input[aria-label="Invite link"]', "ABCD-1234@klanker.example.com");
      });
      const button = Array.from(document.querySelectorAll("button")).find((el) => el.textContent === "Join workspace");
      await act(async () => {
        button?.click();
        await new Promise((res) => setTimeout(res, 20));
      });
      const post = stub.calls.find((call) => call.url.includes("/v1/hub/connect"));
      assert.ok(post, "no hub connect call for code@host");
      const body = JSON.parse(String(post.init?.body || "{}"));
      assert.equal(body.url, "https://klanker.example.com");
      assert.equal(body.code, "ABCD-1234");
    } finally {
      stub.restore();
      r.unmount();
    }
  });
});

describe("W26 NewWorkspaceModal", () => {
  it("creates a workspace from a plain name — no id input anywhere", async () => {
    let created: string | null = null;
    const stub = stubFetch((url, init) => {
      if (url.includes("/v1/workspaces") && (init?.method || "GET").toUpperCase() !== "GET") {
        return jsonRes({ workspace: { id: "ws_abc123" } }, 201);
      }
      return jsonRes({ ok: true });
    });
    const r = await renderInDom(
      React.createElement(NewWorkspaceModal, {
        instance: inst,
        open: true,
        onClose: () => {},
        onCreated: (wsId) => {
          created = wsId;
        },
      })
    );
    try {
      assert.ok(!document.querySelector('input[aria-label*="id" i]'), "id input rendered");
      await act(async () => {
        setInput('input[aria-label="Workspace name"]', "Client Work");
      });
      const button = Array.from(document.querySelectorAll("button")).find((el) => el.textContent === "Create workspace");
      assert.ok(button, "create button missing");
      await act(async () => {
        button.click();
        await new Promise((res) => setTimeout(res, 20));
      });
      const post = stub.calls.find((call) => call.url.includes("/v1/workspaces") && (call.init?.method || "GET").toUpperCase() !== "GET");
      assert.ok(post, "no create call");
      const body = JSON.parse(String(post.init?.body || "{}"));
      assert.equal(body.label, "Client Work");
      assert.equal(created, "ws_abc123");
    } finally {
      stub.restore();
      r.unmount();
    }
  });
});

describe("W26 sidebar join entry", () => {
  it("WorkspaceSwitcherFooter renders Join shared workspace when wired", async () => {
    const ws = { id: "alpha", label: "alpha" } as unknown as WorkspaceRow;
    const ws2 = { id: "beta", label: "beta" } as unknown as WorkspaceRow;
    let joinClicks = 0;
    const r = await renderInDom(
      React.createElement(WorkspaceSwitcherFooter, {
        workspaces: [ws, ws2],
        activeWs: ws,
        badgeOf: () => ({ kind: "local", count: 0, tooltip: "" }),
        iconMode: false,
        onSwitchWorkspace: () => {},
        onNewWorkspace: () => {},
        onJoinWorkspace: () => {
          joinClicks += 1;
        },
        onWorkspaceSettings: () => {},
      })
    );
    try {
      const trigger = Array.from(document.querySelectorAll("button")).find((el) => el.textContent?.includes("alpha"));
      assert.ok(trigger, "switcher trigger missing");
      await act(async () => {
        trigger.click();
        await new Promise((res) => setTimeout(res, 20));
      });
      const joinEntry = await until(() => Array.from(document.querySelectorAll("button")).find((el) => el.textContent?.includes("Join shared workspace")), "the join entry in the workspace menu");
      await act(async () => {
        joinEntry.click();
      });
      assert.equal(joinClicks, 1);
    } finally {
      r.unmount();
    }
  });
});

describe("W26 shell wiring", () => {
  it("App never prompts for internal ids and mounts both modals", () => {
    const src = readFileSync("src/App.tsx", "utf-8");
    assert.ok(!src.includes("Enter an id for the new Klanker"), "persona id prompt remains");
    assert.ok(!src.includes('dialogs.prompt("New workspace name")'), "workspace mini prompt remains");
    assert.ok(src.includes("JoinWorkspaceModal"), "join modal not mounted");
    assert.ok(src.includes("NewWorkspaceModal"), "create modal not mounted");
    assert.ok(src.includes("onJoinWorkspace"), "join entry not wired into the sidebar");
  });

  it("ConnectDeviceModal tells guests the connect form accepts ws invites", () => {
    const src = readFileSync("src/components/ConnectDeviceModal.tsx", "utf-8");
    assert.ok(src.includes("Joining a shared workspace instead?"), "guest invite hint missing");
  });
});
