import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { KlankerList, type SessionRow } from "./components/KlankerList.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import {
  parseKlankerProtocolUri,
  parseLaunchDeepLink,
  parseShareTarget,
} from "./launchDeepLink.ts";
import {
  CONTINUUM_MODE_KEY,
  classifySessionKind,
  groupPersonaSessions,
  loadContinuumMode,
  saveContinuumMode,
} from "./services/continuumMode.ts";

describe("H0-2 manifest share target and protocol handler", () => {
  it("advertises the canonical GET share target and web+klanker handler", () => {
    const manifest = JSON.parse(readFileSync("public/manifest.webmanifest", "utf8"));
    assert.deepEqual(manifest.share_target, {
      action: "/share-target",
      method: "GET",
      params: { title: "title", text: "text", url: "url" },
    });
    assert.deepEqual(manifest.protocol_handlers, [{ protocol: "web+klanker", url: "/?klanker_uri=%s" }]);
  });
});

describe("parseShareTarget", () => {
  it("formats title, text, and URL into one clean composer draft", () => {
    assert.deepEqual(parseShareTarget("?title=Example&text=Read%20this&url=https%3A%2F%2Fexample.com%2Fa"), {
      draft: "Example\n\nRead this\n\nhttps://example.com/a",
      title: "Example",
      url: "https://example.com/a",
    });
  });

  it("accepts a URL-only share without inventing metadata", () => {
    assert.deepEqual(parseShareTarget("?url=https%3A%2F%2Fexample.com%2Fa"), {
      draft: "https://example.com/a",
      url: "https://example.com/a",
    });
  });

  it("returns null for empty shares and still reads legacy installed-PWA params", () => {
    assert.equal(parseShareTarget(""), null);
    assert.equal(parseShareTarget("?title=&text=&url="), null);
    assert.equal(parseShareTarget("?share_title=Legacy&share_text=Body")?.draft, "Legacy\n\nBody");
  });
});

describe("parseKlankerProtocolUri", () => {
  it("parses strict chat links with workspace, persona, and prompt", () => {
    assert.deepEqual(parseKlankerProtocolUri("web+klanker://chat?ws=main&persona=nova&prompt=Hello%20there"), {
      action: "chat",
      workspace: "main",
      persona: "nova",
      prompt: "Hello there",
    });
  });

  it("supports open and mission actions", () => {
    assert.deepEqual(parseKlankerProtocolUri("web+klanker://open?workspace=main"), { action: "open", workspace: "main" });
    assert.deepEqual(parseKlankerProtocolUri("web+klanker://mission?ws=main&prompt=scope"), {
      action: "mission",
      workspace: "main",
      prompt: "scope",
    });
  });

  it("rejects malformed, foreign, XSS, and unknown-action protocol input", () => {
    for (const raw of [
      "not a url",
      "https://example.com/chat?ws=main",
      "javascript:alert(1)",
      "web+klanker://unknown?ws=main",
      "web+klanker://chat/extra?ws=main",
      "web+klanker://user:pass@chat?ws=main",
    ]) {
      assert.equal(parseKlankerProtocolUri(raw), null, raw);
    }
  });

  it("strips markup/control characters instead of carrying them into composer state", () => {
    const link = parseKlankerProtocolUri("web+klanker://chat?ws=main%3Cscript%3E&persona=no%3Cva&prompt=%3Cimg%20src=x%3E%0Abody");
    assert.equal(link?.workspace, "mainscript");
    assert.equal(link?.persona, "nova");
    assert.equal(link?.prompt, "img src=x\nbody");
    assert.ok(!link?.prompt?.includes("<"));
    assert.ok(!link?.prompt?.includes(">"));
  });

  it("feeds klanker_uri protocol launches into the launch deep-link draft path", () => {
    const raw = "web+klanker://chat?ws=main&persona=nova&prompt=Hello%20there";
    const link = parseLaunchDeepLink(`?klanker_uri=${encodeURIComponent(raw)}`);
    assert.equal(link?.ws, "main");
    assert.equal(link?.persona, "nova");
    assert.equal(link?.draft, "Hello there");
    assert.equal(link?.personaExplicit, true);
  });
});

describe("continuum session model", () => {
  it("classifies explicit missions, side threads, ephemeral rows, and continuum candidates", () => {
    assert.equal(classifySessionKind({ kind: "mission" }), "mission");
    assert.equal(classifySessionKind({ kind: "continuum" }), "continuum");
    assert.equal(classifySessionKind({ parent_session: "ses_main" }), "mission");
    assert.equal(classifySessionKind({ ephemeral: true }), "mission");
    assert.equal(classifySessionKind({ id: "legacy" } as never), "continuum");
  });

  it("uses the oldest durable legacy thread as primary and refiles the rest as missions", () => {
    const newer = { id: "newer", created_at: "2024-03-01T10:00:00Z" };
    const older = { id: "older", created_at: "2024-01-01T10:00:00Z" };
    const scoped = { id: "scoped", kind: "mission", created_at: "2024-04-01T10:00:00Z" };
    const grouped = groupPersonaSessions([newer, older, scoped], true);
    assert.equal(grouped.continuum, older);
    assert.deepEqual(grouped.missions, [newer, scoped]);
  });

  it("prefers an explicit continuum over older unmarked rows", () => {
    const older = { id: "older", created_at: "2024-01-01T10:00:00Z" };
    const explicit = { id: "primary", kind: "continuum", created_at: "2024-03-01T10:00:00Z" };
    const grouped = groupPersonaSessions([older, explicit], true);
    assert.equal(grouped.continuum, explicit);
    assert.deepEqual(grouped.missions, [older]);
  });

  it("keeps the flat lane when Continuum Mode is disabled", () => {
    const rows = [{ id: "one" }, { id: "two", kind: "mission" }];
    assert.deepEqual(groupPersonaSessions(rows, false), { continuum: null, missions: rows });
  });

  it("persists continuumMode safely through injectable storage", () => {
    const backing = new Map<string, string>();
    const storage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => { backing.set(key, value); },
    };
    assert.equal(loadContinuumMode(storage), false);
    saveContinuumMode(true, storage);
    assert.equal(backing.get(CONTINUUM_MODE_KEY), "1");
    assert.equal(loadContinuumMode(storage), true);
    saveContinuumMode(false, storage);
    assert.equal(loadContinuumMode(storage), false);
  });
});


async function renderLane(rows: SessionRow[]) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const props = {
    workspaces: [{ id: "alpha", label: "Alpha" }],
    wsHostsOf: () => undefined,
    personasOf: () => [{ id: "nova", name: "Nova" }],
    sessionRowsOf: () => rows,
    selWs: "alpha",
    selPersona: "nova",
    openChatId: null,
    width: 260,
    collapsed: false,
    onResize: () => {},
    onToggleCollapse: () => {},
    onExpandWs: () => {},
    onExpandPersona: () => {},
    onSelectChat: () => {},
    onNewChat: () => {},
    onDeleteChat: () => {},
    onNewWorkspace: () => {},
    onDeleteWorkspace: () => {},
    onWorkspaceSettings: () => {},
    onNewPersona: () => {},
    onDeletePersona: () => {},
  };
  await act(async () => {
    root.render(React.createElement(ContextMenuProvider, null, React.createElement(KlankerList, props as never)));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return {
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const laneRows = (): SessionRow[] => [
  { chatId: "c-new", session: "ses_new", label: "Newer thread", pending: false, created_at: "2024-03-01T10:00:00Z" },
  { chatId: "c-main", session: "ses_main", label: "Main thread", pending: false, created_at: "2024-01-01T10:00:00Z" },
  { chatId: "c-scoped", session: "ses_scoped", label: "Scoped fix", pending: false, kind: "mission", created_at: "2024-04-01T10:00:00Z" },
];

describe("continuum sidebar lane", () => {
  it("keeps the legacy flat lane by default", async () => {
    localStorage.removeItem(CONTINUUM_MODE_KEY);
    const r = await renderLane(laneRows());
    try {
      assert.equal(document.querySelector('[data-testid="continuum-primary"]'), null);
      assert.equal(document.querySelectorAll('[data-session-row="true"]').length, 3);
    } finally {
      r.unmount();
      localStorage.removeItem(CONTINUUM_MODE_KEY);
    }
  });

  it("renders one oldest durable primary plus a compact scoped missions group when enabled", async () => {
    localStorage.setItem(CONTINUUM_MODE_KEY, "1");
    await import("./components/ContinuumSessionLane.tsx");
    const r = await renderLane(laneRows());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    try {
      const primary = document.querySelector('[data-testid="continuum-primary"]');
      assert.ok(primary, "primary continuum row missing");
      assert.ok(primary.textContent?.includes("Main thread"));
      const group = document.querySelector('[data-testid="missions-group"]');
      assert.ok(group, "missions group missing");
      assert.ok(group.textContent?.includes("Missions (2)"));
      assert.ok(group.textContent?.includes("Newer thread"));
      assert.ok(group.textContent?.includes("Scoped fix"));
      assert.equal(document.querySelectorAll('[data-session-row="true"]').length, 3, "rows duplicated across flat/grouped lanes");
    } finally {
      r.unmount();
      localStorage.removeItem(CONTINUUM_MODE_KEY);
    }
  });

  it("toggle button persists the preference and swaps into the grouped lane", async () => {
    localStorage.removeItem(CONTINUUM_MODE_KEY);
    const r = await renderLane(laneRows());
    try {
      const toggle = document.querySelector('[data-testid="continuum-mode-toggle"]') as HTMLButtonElement;
      assert.ok(toggle, "sidebar continuum toggle missing");
      assert.equal(toggle.getAttribute("aria-pressed"), "false");
      await act(async () => {
        toggle.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      assert.equal(localStorage.getItem(CONTINUUM_MODE_KEY), "1");
      assert.equal(toggle.getAttribute("aria-pressed"), "true");
      assert.ok(document.querySelector('[data-testid="continuum-primary"]'), "grouped lane did not mount after toggle");
    } finally {
      r.unmount();
      localStorage.removeItem(CONTINUUM_MODE_KEY);
    }
  });
});
