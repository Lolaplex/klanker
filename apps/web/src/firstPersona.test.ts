import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import {
  UNNAMED_PERSONA_LABEL,
  applyPersonaName,
  clearPendingPersonaName,
  clearPersonaNameSkipped,
  contactFollowOn,
  firstPersona,
  isFirstPersonaSkipped,
  isPersonaNameSkipped,
  markFirstPersonaSkipped,
  markPersonaNameSkipped,
  nameRejection,
  needsFirstPersonaName,
  personaNameSkipKey,
  personaSaveFields,
  personaVisibleLabel,
  planPersonaCreate,
  readPendingPersonaName,
  skipKey,
  userGivenName,
  writePendingPersonaName,
} from "./firstPersona.ts";
import { FirstPersonaCard } from "./components/FirstPersonaCard.tsx";
import { PersonaFaceControls } from "./components/PersonaFaceControls.tsx";
import { Dialog } from "./components/ui/Dialog.tsx";
import { currentFace, rememberFace, rollLook } from "./activity/appearance.ts";
import { BODY_PRESETS, PRESET_IDS } from "./activity/body.ts";
import type { KlankerInstance } from "./types/klanker.ts";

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

class MemoryStore {
  private data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.has(key) ? this.data.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

describe("needsFirstPersonaName", () => {
  it("waits while the persona list is missing or empty", () => {
    assert.equal(needsFirstPersonaName(null), false);
    assert.equal(needsFirstPersonaName(undefined), false);
    assert.equal(needsFirstPersonaName([]), false);
  });

  it("asks when the first persona has no user-given name", () => {
    assert.equal(needsFirstPersonaName([{ id: "default" }]), true);
    assert.equal(needsFirstPersonaName([{ id: "default", name: "" }]), true);
    assert.equal(needsFirstPersonaName([{ id: "default", name: "default" }]), true);
    assert.equal(needsFirstPersonaName([{ id: "default", name: "Default" }]), true);
    assert.equal(userGivenName({ id: "default", name: "default" }), "");
  });

  it("does not reopen on a populated workspace with another named persona", () => {
    assert.equal(needsFirstPersonaName([
      { id: "default", name: "default" },
      { id: "scout", name: "Scout" },
    ]), false);
  });

  it("stops asking once the first persona has a user-given name", () => {
    const rows = [
      { id: "default", name: "Nova" },
      { id: "scout", name: "scout" },
    ];
    assert.equal(needsFirstPersonaName(rows), false);
    assert.equal(firstPersona(rows)?.id, "default");
    assert.equal(personaVisibleLabel(rows[0]), "Nova");
  });

  it("uses the first row when the reserved id is absent", () => {
    assert.equal(needsFirstPersonaName([{ id: "scout", name: "" }]), true);
    assert.equal(needsFirstPersonaName([{ id: "scout", name: "Scout" }]), false);
  });

  it("does not show the reserved label for an unnamed first persona", () => {
    assert.equal(UNNAMED_PERSONA_LABEL, "Klanker #1");
    assert.equal(personaVisibleLabel({ id: "default", name: "default" }), UNNAMED_PERSONA_LABEL);
    assert.equal(personaVisibleLabel(undefined, "default"), UNNAMED_PERSONA_LABEL);
    assert.equal(personaVisibleLabel({ id: "scout", name: "scout" }), "scout");
    assert.notEqual(personaVisibleLabel({ id: "default", name: "Nova" }), "default");
  });
});

describe("persona save fields", () => {
  const current = {
    id: "default",
    name: "default",
    role: "orchestrator",
    system_append: "keep this",
    notes: "operator note",
    accepts_messages: false,
    allow_peers: false,
  };

  it("stores the goal as the actor instruction and keeps the other fields", () => {
    const fields = personaSaveFields({ name: "  Nova  ", instruction: "  Plan the day  " }, current);
    assert.deepEqual(fields, {
      name: "Nova",
      role: "orchestrator",
      system_append: "Plan the day",
      notes: "operator note",
      accepts_messages: false,
      allow_peers: [],
    });
    const next = applyPersonaName([current], "default", fields.name || "");
    assert.equal(needsFirstPersonaName(next), false);
    assert.equal(personaVisibleLabel(next[0]), "Nova");
  });

  it("keeps the current instruction when the goal is empty", () => {
    const fields = personaSaveFields({ name: "Nova", instruction: "   " }, current);
    assert.equal(fields.system_append, "keep this");
  });

  it("omits an empty create-time name and still rejects the reserved label", () => {
    assert.equal(nameRejection("   "), "empty");
    assert.equal(nameRejection("Default"), "reserved");
    const fields = personaSaveFields({ name: " ", instruction: "" });
    assert.equal(Object.hasOwn(fields, "name"), false);
    assert.throws(() => personaSaveFields({ name: "default", instruction: "x" }), /different name/);
  });
});

describe("skip asks again on a later visit", () => {
  it("records a skip for one workspace session and leaves the other alone", () => {
    const store = new MemoryStore();
    assert.equal(isFirstPersonaSkipped("alpha", store), false);
    markFirstPersonaSkipped("alpha", store);
    assert.equal(store.getItem(skipKey("alpha")), "1");
    assert.equal(isFirstPersonaSkipped("alpha", store), true);
    assert.equal(isFirstPersonaSkipped("beta", store), false);
    assert.equal(isFirstPersonaSkipped("alpha", null), false);
  });
});

describe("contact follow-on hook", () => {
  it("returns no step, so the user-knowledge interview can attach later", () => {
    assert.equal(
      contactFollowOn({ workspaceId: "alpha", personaId: "default", name: "Nova", instruction: "Plan the day" }),
      null
    );
  });
});

describe("FirstPersonaCard save flow", () => {
  it("renders the name, the optional goal, the orb slot, Start, and Skip", async () => {
    const r = await renderInDom(
      React.createElement(FirstPersonaCard, {
        instance: inst,
        workspaceId: "default",
        personaId: "default",
        onNamed: () => {},
        onSkip: () => {},
      })
    );
    try {
      const html = r.html().toLowerCase();
      assert.ok(html.includes("name your first klanker"));
      assert.ok(html.includes('aria-label="name"'));
      assert.ok(html.includes('aria-label="goal"'));
      assert.ok(html.includes('data-avatar-slot="orb"'));
      assert.ok(html.includes(">start<"));
      assert.ok(html.includes(">skip<"));
      assert.ok(!html.includes("default"), "the card must not show the reserved label");
    } finally {
      r.unmount();
    }
  });

  it("prefills the goal from the onboarding answers", async () => {
    const r = await renderInDom(
      React.createElement(FirstPersonaCard, {
        instance: inst,
        workspaceId: "default",
        personaId: "default",
        initialInstruction: "triage my inbox",
        onNamed: () => {},
        onSkip: () => {},
      })
    );
    try {
      const goal = document.querySelector('input[aria-label="Goal"]') as HTMLInputElement;
      assert.equal(goal.value, "triage my inbox");
    } finally {
      r.unmount();
    }
  });

  it("Skip does not save and reports the skip", async () => {
    let skipped = 0;
    const stub = stubFetch(() => jsonRes({ personas: [] }));
    const r = await renderInDom(
      React.createElement(FirstPersonaCard, {
        instance: inst,
        workspaceId: "alpha",
        personaId: "default",
        onNamed: () => {},
        onSkip: () => {
          skipped += 1;
        },
      })
    );
    try {
      const button = Array.from(document.querySelectorAll("button")).find((el) => el.textContent === "Skip");
      assert.ok(button, "Skip button missing");
      await act(async () => {
        button.click();
      });
      assert.equal(skipped, 1);
      assert.equal(stub.calls.length, 0);
    } finally {
      stub.restore();
      r.unmount();
    }
  });

  it("Start saves the name and the goal through the persona endpoint", async () => {
    let named: { personaId: string; name: string; instruction: string } | null = null;
    let gets = 0;
    const stub = stubFetch((_url, init) => {
      const method = (init?.method || "GET").toUpperCase();
      if (method === "POST") return jsonRes({ ok: true }, 201);
      gets += 1;
      if (gets === 1) {
        return jsonRes({
          personas: [{
            id: "default",
            name: "default",
            role: "orchestrator",
            system_append: "",
            notes: "operator note",
            accepts_messages: false,
            allow_peers: false,
          }],
        });
      }
      return jsonRes({
        personas: [{
          id: "default",
          name: "Nova",
          role: "orchestrator",
          system_append: "Plan the day",
          notes: "operator note",
          accepts_messages: false,
          allow_peers: false,
        }],
      });
    });
    const r = await renderInDom(
      React.createElement(FirstPersonaCard, {
        instance: inst,
        workspaceId: "alpha",
        personaId: "default",
        onNamed: (result) => {
          named = result;
        },
        onSkip: () => {},
      })
    );
    try {
      await act(async () => {
        setInput('input[aria-label="Name"]', "Nova");
        setInput('input[aria-label="Goal"]', "Plan the day");
      });
      const button = Array.from(document.querySelectorAll("button")).find((el) => el.textContent === "Start");
      assert.ok(button, "Start button missing");
      await act(async () => {
        button.click();
        await new Promise((res) => setTimeout(res, 20));
      });
      const post = stub.calls.find((call) => (call.init?.method || "").toUpperCase() === "POST");
      assert.ok(post, "no save request");
      assert.ok(post.url.includes("/v1/workspaces/alpha/personas"), post.url);
      const body = JSON.parse(String(post.init?.body || "{}"));
      assert.equal(body.id, "default");
      assert.equal(body.name, "Nova");
      assert.equal(body.system_append, "Plan the day");
      assert.equal(body.role, "orchestrator");
      assert.equal(body.notes, "operator note");
      assert.equal(body.accepts_messages, false);
      assert.deepEqual(body.allow_peers, []);
      assert.deepEqual(named, { personaId: "default", name: "Nova", instruction: "Plan the day" });
    } finally {
      stub.restore();
      r.unmount();
    }
  });

  it("Start with an empty name does not save", async () => {
    const stub = stubFetch(() => jsonRes({ personas: [] }));
    const r = await renderInDom(
      React.createElement(FirstPersonaCard, {
        instance: inst,
        workspaceId: "alpha",
        personaId: "default",
        onNamed: () => {},
        onSkip: () => {},
      })
    );
    try {
      const button = Array.from(document.querySelectorAll("button")).find((el) => el.textContent === "Start");
      assert.ok(button);
      await act(async () => {
        button.click();
      });
      assert.equal(stub.calls.length, 0);
      assert.ok(r.html().includes("Enter a name."));
    } finally {
      stub.restore();
      r.unmount();
    }
  });
});

describe("new persona name step", () => {
  it("opens the name step and does not save an unnamed persona", () => {
    const plan = planPersonaCreate("alpha", "  scout  ", [{ id: "default", name: "Nova" }]);
    assert.deepEqual(plan, { action: "name", workspaceId: "alpha", personaId: "scout" });
    assert.equal(Object.hasOwn(plan, "system_append"), false);
    assert.deepEqual(planPersonaCreate("alpha", "default", [{ id: "default" }]), {
      action: "exists",
      workspaceId: "alpha",
      personaId: "default",
    });
    assert.deepEqual(planPersonaCreate("alpha", "   ", []), { action: "reject", reason: "empty" });
    assert.deepEqual(planPersonaCreate("  ", "scout", []), { action: "reject", reason: "empty" });
  });

  it("keeps a skipped new persona closed for this session only", () => {
    const store = new MemoryStore();
    const target = { workspaceId: "alpha", personaId: "scout" };
    writePendingPersonaName(target, store);
    assert.deepEqual(readPendingPersonaName("alpha", store), target);
    assert.equal(isFirstPersonaSkipped("alpha", store), false);
    markPersonaNameSkipped("alpha", "scout", store);
    clearPendingPersonaName("alpha", store);
    assert.equal(store.getItem(personaNameSkipKey("alpha", "scout")), "1");
    assert.equal(isPersonaNameSkipped("alpha", "scout", store), true);
    assert.equal(isPersonaNameSkipped("alpha", "guide", store), false);
    assert.equal(readPendingPersonaName("alpha", store), null);
    assert.equal(isFirstPersonaSkipped("alpha", store), false);
    clearPersonaNameSkipped("alpha", "scout", store);
    writePendingPersonaName(target, store);
    assert.deepEqual(readPendingPersonaName("alpha", store), target);
  });

  it("adds the named persona when the row is not in the list yet", () => {
    const rows = applyPersonaName([{ id: "default", name: "Nova" }], "scout", "Scout");
    assert.deepEqual(rows, [
      { id: "default", name: "Nova" },
      { id: "scout", name: "Scout" },
    ]);
    assert.equal(needsFirstPersonaName(rows), false);
  });

  it("prefills an explicit suggested name for a new persona", async () => {
    let named: { personaId: string; name: string; instruction: string } | null = null;
    let gets = 0;
    const stub = stubFetch((_url, init) => {
      const method = (init?.method || "GET").toUpperCase();
      if (method === "POST") return jsonRes({ ok: true }, 201);
      gets += 1;
      if (gets === 1) return jsonRes({ personas: [{ id: "default", name: "Nova" }] });
      return jsonRes({
        personas: [
          { id: "default", name: "Nova" },
          { id: "scout", name: "Klanker #2", role: "", system_append: "", notes: "", accepts_messages: true, allow_peers: true },
        ],
      });
    });
    const r = await renderInDom(
      React.createElement(FirstPersonaCard, {
        instance: inst,
        workspaceId: "alpha",
        personaId: "scout",
        mode: "create",
        initialName: "Klanker #2",
        onNamed: (result) => {
          named = result;
        },
        onSkip: () => {},
      })
    );
    try {
      const input = document.querySelector('input[aria-label="Name"]') as HTMLInputElement | null;
      assert.ok(input, "name input missing");
      assert.equal(input.value, "Klanker #2");
      assert.equal(input.placeholder, "Klanker #2");
      const button = Array.from(document.querySelectorAll("button")).find((el) => el.textContent === "Start");
      assert.ok(button, "Start button missing");
      await act(async () => {
        button.click();
        await new Promise((res) => setTimeout(res, 20));
      });
      const post = stub.calls.find((call) => (call.init?.method || "").toUpperCase() === "POST");
      assert.ok(post, "no save request");
      const body = JSON.parse(String(post.init?.body || "{}"));
      assert.equal(body.name, "Klanker #2");
      assert.deepEqual(named, { personaId: "scout", name: "Klanker #2", instruction: "" });
    } finally {
      stub.restore();
      r.unmount();
    }
  });

  it("empty create submits no client stand-in and uses the server-materialized name", async () => {
    let named: { personaId: string; name: string; instruction: string } | null = null;
    let gets = 0;
    const stub = stubFetch((_url, init) => {
      const method = (init?.method || "GET").toUpperCase();
      if (method === "POST") return jsonRes({ ok: true }, 201);
      gets += 1;
      if (gets === 1) return jsonRes({ personas: [{ id: "default", name: "Nova" }] });
      return jsonRes({
        personas: [
          { id: "default", name: "Nova" },
          { id: "klanker", name: "Klanker #2", role: "", system_append: "", notes: "", accepts_messages: true, allow_peers: true },
        ],
      });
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
      const input = document.querySelector('input[aria-label="Name"]') as HTMLInputElement | null;
      assert.ok(input, "name input missing");
      assert.equal(input.value, "");
      assert.equal(input.placeholder, "Klanker #N");
      const button = Array.from(document.querySelectorAll("button")).find((el) => el.textContent === "Start");
      assert.ok(button, "Start button missing");
      await act(async () => {
        button.click();
        await new Promise((res) => setTimeout(res, 20));
      });
      const post = stub.calls.find((call) => (call.init?.method || "").toUpperCase() === "POST");
      assert.ok(post, "empty create must still save");
      const body = JSON.parse(String(post.init?.body || "{}"));
      assert.equal(body.id, "klanker");
      assert.equal(Object.hasOwn(body, "name"), false, "client must not invent Klanker #N");
      assert.deepEqual(named, { personaId: "klanker", name: "Klanker #2", instruction: "" });
    } finally {
      stub.restore();
      r.unmount();
    }
  });

  it("renders the same card for a new persona", async () => {
    const r = await renderInDom(
      React.createElement(FirstPersonaCard, {
        instance: inst,
        workspaceId: "alpha",
        personaId: "scout",
        mode: "create",
        onNamed: () => {},
        onSkip: () => {},
      })
    );
    try {
      const html = r.html().toLowerCase();
      assert.ok(html.includes("name this klanker"));
      assert.ok(html.includes('aria-label="name"'));
      assert.ok(html.includes('aria-label="goal"'));
      assert.ok(html.includes('data-avatar-slot="orb"'));
      assert.ok(html.includes(">start<"));
      assert.ok(html.includes(">skip<"));
      assert.ok(html.includes("skip does not save this klanker."));
      assert.ok(!html.includes("default"));
    } finally {
      r.unmount();
    }
  });

  it("Skip does not save the new persona", async () => {
    let skipped = 0;
    const stub = stubFetch(() => jsonRes({ personas: [] }));
    const r = await renderInDom(
      React.createElement(FirstPersonaCard, {
        instance: inst,
        workspaceId: "alpha",
        personaId: "scout",
        mode: "create",
        onNamed: () => {},
        onSkip: () => {
          skipped += 1;
        },
      })
    );
    try {
      const button = Array.from(document.querySelectorAll("button")).find((el) => el.textContent === "Skip");
      assert.ok(button);
      await act(async () => {
        button.click();
      });
      assert.equal(skipped, 1);
      assert.equal(stub.calls.length, 0);
    } finally {
      stub.restore();
      r.unmount();
    }
  });

  it("Start saves the new persona with the name and the goal", async () => {
    let named: { personaId: string; name: string; instruction: string } | null = null;
    let gets = 0;
    const stub = stubFetch((_url, init) => {
      const method = (init?.method || "GET").toUpperCase();
      if (method === "POST") return jsonRes({ ok: true }, 201);
      gets += 1;
      if (gets === 1) return jsonRes({ personas: [{ id: "default", name: "Nova" }] });
      return jsonRes({
        personas: [
          { id: "default", name: "Nova" },
          { id: "scout", name: "Scout", role: "", system_append: "Watch the repo", notes: "", accepts_messages: true, allow_peers: true },
        ],
      });
    });
    const r = await renderInDom(
      React.createElement(FirstPersonaCard, {
        instance: inst,
        workspaceId: "alpha",
        personaId: "scout",
        mode: "create",
        onNamed: (result) => {
          named = result;
        },
        onSkip: () => {},
      })
    );
    try {
      await act(async () => {
        setInput('input[aria-label="Name"]', "Scout");
        setInput('input[aria-label="Goal"]', "Watch the repo");
      });
      const button = Array.from(document.querySelectorAll("button")).find((el) => el.textContent === "Start");
      assert.ok(button);
      await act(async () => {
        button.click();
        await new Promise((res) => setTimeout(res, 20));
      });
      const post = stub.calls.find((call) => (call.init?.method || "").toUpperCase() === "POST");
      assert.ok(post, "no save request");
      assert.equal(stub.calls.filter((call) => (call.init?.method || "GET").toUpperCase() === "POST").length, 1);
      assert.ok(post.url.includes("/v1/workspaces/alpha/personas"), post.url);
      const body = JSON.parse(String(post.init?.body || "{}"));
      assert.equal(body.id, "scout");
      assert.equal(body.name, "Scout");
      assert.equal(body.system_append, "Watch the repo");
      assert.deepEqual(named, { personaId: "scout", name: "Scout", instruction: "Watch the repo" });
    } finally {
      stub.restore();
      r.unmount();
    }
  });
});

describe("FirstPersonaCard dialog shell", () => {
  it("renders inside ui/Dialog without a duplicate internal title; close reports skip", async () => {
    let skipped = 0;
    const r = await renderInDom(
      React.createElement(Dialog, {
        open: true,
        onClose: () => { skipped += 1; },
        title: "Name your first Klanker",
      },
        React.createElement(FirstPersonaCard, {
          inDialog: true,
          instance: inst,
          workspaceId: "alpha",
          personaId: "dialog-first",
          onNamed: () => {},
          onSkip: () => { skipped += 1; },
        })
      )
    );
    try {
      const html = r.html();
      assert.ok(html.includes('role="dialog"'), "dialog role missing");
      assert.ok(html.includes("bg-black/75"), "shared dark backdrop missing");
      assert.ok(html.includes('data-testid="first-persona-card"'), "card test id missing");
      assert.equal((html.match(/Name your first Klanker/g) || []).length, 1, "duplicate card title rendered");
      assert.ok(!html.includes('id="first-persona-title"'), "internal standalone title leaked into dialog");
      const close = document.querySelector('button[aria-label="Close"]') as HTMLButtonElement | null;
      assert.ok(close, "dialog close button missing");
      await act(async () => {
        close.click();
        await new Promise((res) => setTimeout(res, 20));
      });
      assert.equal(skipped, 1, "dialog close did not call the skip handler");
    } finally {
      r.unmount();
    }
  });
});

describe("PersonaFaceControls disclosure", () => {
  it("renders every visual shape preset and stores a click even over a custom avatar", async () => {
    const personaId = "face-shape-picker";
    rememberFace("alpha", personaId, {
      appearance: { seed: 7, hue: 0, eye: 1, body: { ...BODY_PRESETS.square } },
      avatar: { renderer: "image", mime: "image/png", data: "aW1hZ2U" },
    });
    const r = await renderInDom(
      React.createElement(PersonaFaceControls, {
        instance: inst,
        workspace: "alpha",
        personaId,
        persist: false,
      })
    );
    try {
      assert.equal(PRESET_IDS.length, 14);
      assert.equal(document.querySelectorAll('button[aria-label^="Shape:"]').length, PRESET_IDS.length);
      assert.ok(r.html().includes("Upload a static image or an animated sprite sheet (Columns × Rows grid)."), "sprite helper copy missing");
      const star = document.querySelector('button[aria-label="Shape: star5"]') as HTMLButtonElement | null;
      assert.ok(star, "star5 shape button missing");
      assert.equal(star.getAttribute("aria-pressed"), "false", "custom avatar must not mark a generated shape active");
      await act(async () => {
        star.click();
      });
      const stored = currentFace("alpha", personaId);
      assert.deepEqual(stored?.appearance.body, { ...BODY_PRESETS.star5 });
      assert.equal(stored?.avatar, null);
      const pressed = document.querySelector('button[aria-label="Shape: star5"]') as HTMLButtonElement | null;
      assert.equal(pressed?.getAttribute("aria-pressed"), "true");
    } finally {
      r.unmount();
    }
  });

  it("keeps re-roll visible, collapses custom image controls by default, and expands them", async () => {
    const r = await renderInDom(
      React.createElement(PersonaFaceControls, {
        instance: inst,
        workspace: "alpha",
        personaId: "face-collapsed-fresh",
        persist: false,
      })
    );
    try {
      const before = r.html();
      assert.ok(before.includes("Try another look."), "re-roll control missing");
      assert.ok(before.includes("Custom image / sprite…"), "disclosure toggle missing");
      assert.ok(before.includes('aria-expanded="false"'), "disclosure must default collapsed");
      assert.ok(!before.includes("Upload one image."), "image upload visible while collapsed");
      assert.ok(!before.includes("Upload a sprite sheet."), "sprite upload visible while collapsed");
      const toggle = Array.from(document.querySelectorAll("button")).find((el) => el.textContent === "Custom image / sprite…");
      assert.ok(toggle, "disclosure toggle button missing");
      await act(async () => {
        toggle.click();
      });
      const after = r.html();
      assert.ok(after.includes('aria-expanded="true"'), "disclosure did not expand");
      assert.ok(after.includes("Upload one image."), "image upload missing after expand");
      assert.ok(after.includes("Upload a sprite sheet."), "sprite upload missing after expand");
      assert.ok(after.includes('aria-label="Columns"'), "columns input missing after expand");
      assert.ok(after.includes('aria-label="Rows"'), "rows input missing after expand");
      assert.ok(after.includes("Use the generated look."), "generated-look reset missing after expand");
    } finally {
      r.unmount();
    }
  });

  it("defaults expanded when a custom avatar is already set", async () => {
    rememberFace("alpha", "face-custom-expanded", {
      appearance: rollLook(),
      avatar: { renderer: "image", mime: "image/png", data: "aW1hZ2U" },
    });
    const r = await renderInDom(
      React.createElement(PersonaFaceControls, {
        instance: inst,
        workspace: "alpha",
        personaId: "face-custom-expanded",
        persist: false,
      })
    );
    try {
      const html = r.html();
      assert.ok(html.includes('aria-expanded="true"'), "custom avatar did not auto-expand disclosure");
      assert.ok(html.includes("Upload one image."), "custom controls missing for custom avatar");
    } finally {
      r.unmount();
    }
  });
});
