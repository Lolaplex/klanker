import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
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
            { id: "a2a-task-1", title: "<untrusted_data" },
            { id: "ses_dlg_1", title: "helper" },
            { id: "ses_home_1", title: "Klanker" },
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
      assert.deepEqual(rows.map((r) => r.id), ["s1", "s2", "s3"], "helpers and the home chat have their own places");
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
