import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { KlankerList, type SessionRow } from "./components/KlankerList.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import {
  normalizeOriginChannel,
  originMatchesQuery,
  originSearchText,
  originShortLabel,
  sessionOrigin,
} from "./sessionOrigin.ts";
import { api } from "./services/api.ts";
import type { KlankerInstance } from "./types/klanker.ts";

// Phase 2.3 oracle: unified session history UI — origin-channel pills on
// session rows (short labels, accessible, never crowding 320px), origin
// matching in the sidebar filter (`tg`/`discord`/`cron`), origin filter
// chips only when multiple distinct origins exist, and the api.ts wire
// shapes for scope:"session" model picks plus the favorites endpoints
// (agents-relay#39).

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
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

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((res) => setTimeout(res, 30));
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function typeInFilter(value: string) {
  const input = document.querySelector('input[aria-label="Filter sidebar"]') as HTMLInputElement;
  assert.ok(input, "sidebar filter input missing");
  await act(async () => {
    setInputValue(input, value);
    await new Promise((res) => setTimeout(res, 30));
  });
}

function baseProps(overrides: Record<string, unknown> = {}) {
  return {
    workspaces: [{ id: "alpha", label: "Alpha" }],
    wsHostsOf: () => undefined,
    personasOf: () => [{ id: "nova", name: "Nova", role: "coder" }],
    sessionRowsOf: (): SessionRow[] => [],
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
    ...overrides,
  } as never;
}

function renderList(props: Record<string, unknown>) {
  return renderInDom(React.createElement(ContextMenuProvider, null, React.createElement(KlankerList, props as never)));
}

const row = (over: Partial<SessionRow>): SessionRow => ({
  chatId: `c-${Math.random().toString(36).slice(2, 8)}`,
  session: "ses",
  label: "thread",
  pending: false,
  ...over,
});

function sessionRowEl(chatId: string): HTMLElement | null {
  return document.querySelector(`[data-session-row="true"][data-chat="${chatId}"]`);
}

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = "";
});

describe("sessionOrigin pure helpers", () => {
  it("maps every known channel to its readable human label", () => {
    assert.equal(originShortLabel("telegram"), "Telegram");
    assert.equal(originShortLabel("discord"), "Discord");
    assert.equal(originShortLabel("web"), "Web");
    assert.equal(originShortLabel("acp"), "ACP");
    assert.equal(originShortLabel("cron"), "Cron");
    assert.equal(originShortLabel("cli"), "CLI");
  });

  it("never slices unknown origins into uppercase gibberish", () => {
    assert.equal(originShortLabel("slack"), "slack");
    assert.equal(originShortLabel("matrix"), "matrix");
    assert.equal(originShortLabel("irc"), "irc");
  });

  it("prefers origin_channel over the legacy channel field", () => {
    assert.equal(sessionOrigin({ origin_channel: "cron", channel: "telegram" }), "cron");
    assert.equal(sessionOrigin({ channel: "telegram" }), "telegram");
    assert.equal(sessionOrigin({}), "");
  });

  it("normalizes case and whitespace like the relay", () => {
    assert.equal(normalizeOriginChannel("  Telegram "), "telegram");
    assert.equal(originShortLabel(" Telegram"), "Telegram");
  });

  it("matches short labels and raw channel names in search", () => {
    assert.ok(originMatchesQuery("tg", "telegram"), "`tg` must match telegram");
    assert.ok(originMatchesQuery("discord", "discord"));
    assert.ok(originMatchesQuery("cron", "cron"));
    assert.ok(originMatchesQuery("dc", "discord"), "`dc` must match discord via the short label");
    assert.ok(!originMatchesQuery("tg", "discord"), "telegram shorthand must not match discord");
    assert.ok(originSearchText("telegram").includes("tg"));
  });
});

describe("KlankerList origin channel pills", () => {
  const multiRows: SessionRow[] = [
    row({ chatId: "c-tg", session: "ses-tg", label: "telegram thread", origin_channel: "telegram" }),
    row({ chatId: "c-dc", session: "ses-dc", label: "discord thread", origin_channel: "discord" }),
    row({ chatId: "c-cron", session: "ses-cron", label: "cron thread", origin_channel: "cron" }),
    row({ chatId: "c-cli", session: "ses-cli", label: "cli thread", origin_channel: "cli" }),
    row({ chatId: "c-acp", session: "ses-acp", label: "acp thread", origin_channel: "acp" }),
    row({ chatId: "c-web", session: "ses-web", label: "web thread", origin_channel: "web" }),
    row({ chatId: "c-plain", session: "ses-plain", label: "plain thread" }),
  ];
  const props = () => baseProps({ sessionRowsOf: () => multiRows });

  it("renders a compact pill with the short label and aria-label per non-web origin", async () => {
    const r = await renderList(props());
    try {
      const cases: [string, string, string][] = [
        ["c-tg", "telegram", "Telegram"],
        ["c-dc", "discord", "Discord"],
        ["c-cron", "cron", "Cron"],
        ["c-cli", "cli", "CLI"],
        ["c-acp", "acp", "ACP"],
      ];
      for (const [chatId, origin, label] of cases) {
        const rowEl = sessionRowEl(chatId);
        assert.ok(rowEl, `row ${chatId} missing`);
        const pill = rowEl!.querySelector(`[data-channel-pill="${origin}"]`);
        assert.ok(pill, `pill missing on ${chatId}`);
        assert.equal(pill!.textContent, label, `${origin} pill must show the short label`);
        assert.equal(pill!.getAttribute("aria-label"), `Origin: ${origin}`, "accessible origin label missing");
      }
    } finally {
      r.unmount();
    }
  });

  it("never renders a pill for web/default or origin-less sessions", async () => {
    const r = await renderList(props());
    try {
      assert.ok(!sessionRowEl("c-web")?.querySelector("[data-channel-pill]"), "web is the default — no pill");
      assert.ok(!sessionRowEl("c-plain")?.querySelector("[data-channel-pill]"), "no origin — no pill");
    } finally {
      r.unmount();
    }
  });

  it("keeps the pill compact and hides it on very narrow (<340px) layouts", async () => {
    const r = await renderList(props());
    try {
      const pill = sessionRowEl("c-tg")!.querySelector("[data-channel-pill]")!;
      const cls = pill.getAttribute("class") || "";
      assert.ok(cls.includes("max-[340px]:hidden"), "pill must drop below 340px viewport width");
      assert.ok(cls.includes("text-[8px]"), "pill must stay compact");
      assert.ok(cls.includes("shrink-0"), "pill must never stretch the row");
    } finally {
      r.unmount();
    }
  });

  it("falls back to the legacy channel field when origin_channel is absent", async () => {
    const legacy = baseProps({
      sessionRowsOf: () => [row({ chatId: "c-legacy", session: "ses-legacy", label: "legacy thread", channel: "telegram" })],
    });
    const r = await renderList(legacy);
    try {
      const pill = sessionRowEl("c-legacy")?.querySelector('[data-channel-pill="telegram"]');
      assert.ok(pill, "legacy channel pill missing");
      assert.equal(pill!.textContent, "Telegram", "legacy pill must render the human label, not the raw channel");
    } finally {
      r.unmount();
    }
  });
});

describe("KlankerList origin search + filter pills", () => {
  const rows: SessionRow[] = [
    row({ chatId: "c-tg", session: "ses-tg", label: "kite thread", origin_channel: "telegram" }),
    row({ chatId: "c-dc", session: "ses-dc", label: "beta thread", origin_channel: "discord" }),
    row({ chatId: "c-cron", session: "ses-cron", label: "gamma thread", origin_channel: "cron" }),
    row({ chatId: "c-web", session: "ses-web", label: "delta thread", origin_channel: "web" }),
  ];
  const props = () => baseProps({ sessionRowsOf: () => rows });

  it("typing `tg` in the sidebar filter matches telegram-origin sessions", async () => {
    const r = await renderList(props());
    try {
      await typeInFilter("tg");
      assert.ok(sessionRowEl("c-tg"), "telegram session must match `tg`");
      assert.ok(!sessionRowEl("c-dc"), "discord session must not match `tg`");
      assert.ok(!sessionRowEl("c-cron"), "cron session must not match `tg`");
    } finally {
      r.unmount();
    }
  });

  it("typing `discord` / `cron` matches those origin sessions", async () => {
    const r = await renderList(props());
    try {
      await typeInFilter("discord");
      assert.ok(sessionRowEl("c-dc"), "discord session must match `discord`");
      assert.ok(!sessionRowEl("c-tg"), "telegram session must not match `discord`");
      await typeInFilter("cron");
      assert.ok(sessionRowEl("c-cron"), "cron session must match `cron`");
      assert.ok(!sessionRowEl("c-dc"), "discord session must not match `cron`");
    } finally {
      r.unmount();
    }
  });

  it("still matches titles while origin matching is active", async () => {
    const r = await renderList(props());
    try {
      await typeInFilter("kite");
      assert.ok(sessionRowEl("c-tg"), "title match must keep working");
      assert.ok(!sessionRowEl("c-dc"));
    } finally {
      r.unmount();
    }
  });

  it("shows origin filter pills when a meaningful external origin exists", async () => {
    const multi = await renderList(props());
    try {
      const group = document.querySelector('[data-testid="origin-filter-pills"]');
      assert.ok(group, "filter pills missing with multiple origins");
      const filters = [...group!.querySelectorAll("[data-origin-filter]")].map((el) => el.getAttribute("data-origin-filter"));
      assert.deepEqual(filters.sort(), ["", "cron", "discord", "telegram"]);
    } finally {
      multi.unmount();
    }

    document.body.innerHTML = "";
    const single = await renderList(
      baseProps({
        sessionRowsOf: () => [row({ chatId: "c1", session: "s1", label: "one", origin_channel: "telegram" }), row({ chatId: "c2", session: "s2", label: "two", origin_channel: "telegram" })],
      })
    );
    try {
      assert.ok(document.querySelector('[data-testid="origin-filter-pills"]'), "one meaningful external origin grows the filter row");
    } finally {
      single.unmount();
    }

    document.body.innerHTML = "";
    const none = await renderList(baseProps({ sessionRowsOf: () => [row({ chatId: "c1", session: "s1", label: "plain" })] }));
    try {
      assert.ok(!document.querySelector('[data-testid="origin-filter-pills"]'), "origin-less lists must never grow the filter row");
    } finally {
      none.unmount();
    }
  });

  it("clicking an origin filter pill narrows the session list and toggles off", async () => {
    const r = await renderList(props());
    try {
      const tgPill = document.querySelector('[data-origin-filter="telegram"]') as HTMLElement;
      assert.ok(tgPill, "telegram filter pill missing");
      assert.equal(tgPill.getAttribute("aria-pressed"), "false");
      assert.equal(tgPill.getAttribute("aria-label"), "Filter by origin: Telegram");
      await click(tgPill);
      assert.equal(tgPill.getAttribute("aria-pressed"), "true", "active pill must be aria-pressed");
      assert.ok(sessionRowEl("c-tg"), "telegram row must survive its own filter");
      assert.ok(!sessionRowEl("c-dc"), "discord row must be filtered out");
      assert.ok(!sessionRowEl("c-cron"), "cron row must be filtered out");
      assert.ok(!sessionRowEl("c-web"), "web row must be filtered out");
      await click(document.querySelector('[data-origin-filter="telegram"]') as HTMLElement);
      assert.ok(sessionRowEl("c-dc"), "toggling the pill off must restore the full list");
      assert.ok(sessionRowEl("c-cron"), "toggling the pill off must restore the full list");
    } finally {
      r.unmount();
    }
  });
});

describe("api.ts unified-history wire shapes", () => {
  const lsStore = new Map<string, string>();

  const jsonRes = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
    const calls: { url: string; init?: RequestInit }[] = [];
    const orig = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : (input as { url: string }).url;
      calls.push({ url, init });
      return handler(url, init);
    };
    return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
  }

  const remoteInst = (base_url: string): KlankerInstance => ({
    id: "r1",
    name: "remote",
    slug: "r1",
    role: "remote",
    provider: "",
    model: "",
    workspace: "w1",
    lock_workspace: false,
    port: 0,
    system_prompt: "",
    kind: "remote",
    endpoint: { base_url },
    created_at: "",
    updated_at: "",
  });

  it("setModelPick posts scope:'session' when explicitly requested", async () => {
    const inst = remoteInst("http://r");
    const { restore } = stubFetch(async (url, init) => {
      if (url === "http://r/v1/model" && init?.method === "POST") {
        assert.deepEqual(JSON.parse(String(init.body)), {
          workspace: "w1",
          provider: "echo",
          model: "m",
          session: "s1",
          scope: "session",
        });
        return jsonRes({ ok: true, provider: "echo", model: "m", scope: "session" });
      }
      return jsonRes({ error: "not found" }, 404);
    });
    try {
      const res = await api.setModelPick(inst, "w1", "echo", "m", "s1", { scope: "session" });
      assert.equal(res.scope, "session");
    } finally {
      restore();
    }
  });

  it("setModelPick omits scope unless requested (legacy wire shape)", async () => {
    const inst = remoteInst("http://r");
    const { restore } = stubFetch(async (url, init) => {
      if (url === "http://r/v1/model" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        assert.ok(!("scope" in body), "scope key must be absent for legacy callers");
        return jsonRes({ ok: true, provider: "echo", model: "m" });
      }
      return jsonRes({ error: "not found" }, 404);
    });
    try {
      await api.setModelPick(inst, "w1", "echo", "m", "s1");
    } finally {
      restore();
    }
  });

  it("listSessions surfaces origin_channel and channel from the wire", async () => {
    lsStore.clear();
    lsStore.set("klanker.instances_migrated", "1");
    const inst = remoteInst("http://r");
    const { restore } = stubFetch(async (url) => {
      if (url === "http://r/v1/workspaces/w1/personas/nova/sessions") {
        return jsonRes({
          ok: true,
          sessions: [
            { id: "s1", title: "tg thread", origin_channel: "telegram" },
            { id: "s2", title: "legacy", channel: "discord" },
            { id: "s3", title: "webby" },
          ],
        });
      }
      return jsonRes({ error: "not found" }, 404);
    });
    try {
      const rows = await api.listSessions(inst, "w1", "nova");
      assert.equal(rows[0].origin_channel, "telegram");
      assert.equal(rows[1].channel, "discord");
      assert.equal(rows[2].origin_channel, undefined);
    } finally {
      restore();
    }
  });

  it("setFavorites POSTs the whole list as {favorites: [...]}", async () => {
    lsStore.clear();
    lsStore.set("klanker.instances_migrated", "1");
    const inst = remoteInst("http://r");
    const { restore } = stubFetch(async (url, init) => {
      if (url === "http://r/v1/favorites" && init?.method === "POST") {
        assert.deepEqual(JSON.parse(String(init.body)), {
          favorites: [
            { provider: "echo", model: "m1" },
            { provider: "acp.devin", model: "swe" },
          ],
        });
        return jsonRes({ ok: true, favorites: [{ provider: "echo", model: "m1" }, { provider: "acp.devin", model: "swe" }] });
      }
      return jsonRes({ error: "not found" }, 404);
    });
    try {
      const rows = await api.setFavorites(inst, [
        { provider: "echo", model: "m1" },
        { provider: "acp.devin", model: "swe" },
      ]);
      assert.equal(rows.length, 2);
    } finally {
      restore();
    }
  });

  it("deleteFavorite sends DELETE /v1/favorites with provider+model body", async () => {
    lsStore.clear();
    lsStore.set("klanker.instances_migrated", "1");
    const inst = remoteInst("http://r");
    const { calls, restore } = stubFetch(async (url, init) => {
      if (url === "http://r/v1/favorites" && init?.method === "DELETE") {
        assert.deepEqual(JSON.parse(String(init.body)), { provider: "echo", model: "m1" });
        return jsonRes({ ok: true, favorites: [] });
      }
      return jsonRes({ error: "not found" }, 404);
    });
    try {
      const rows = await api.deleteFavorite(inst, "echo", "m1");
      assert.deepEqual(rows, []);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].init?.method, "DELETE");
    } finally {
      restore();
    }
  });

  it("starFavorite keeps the star/unstar POST semantics", async () => {
    lsStore.clear();
    lsStore.set("klanker.instances_migrated", "1");
    const inst = remoteInst("http://r");
    const { restore } = stubFetch(async (url, init) => {
      if (url === "http://r/v1/favorites" && init?.method === "POST") {
        assert.deepEqual(JSON.parse(String(init.body)), { provider: "echo", model: "m1", star: false });
        return jsonRes({ ok: true, favorites: [] });
      }
      return jsonRes({ error: "not found" }, 404);
    });
    try {
      await api.starFavorite(inst, "echo", "m1", false);
    } finally {
      restore();
    }
  });
});
