import { test, expect, type Page, type Route } from "@playwright/test";

/**
 * Mobile dashboard flows against a stubbed relay (klanker#56). Every /v1/*
 * + /health call is answered by a page.route fixture so the suite runs the
 * real built UI with zero backend — the same contract agents-relay serves.
 */

const json = (body: unknown, status = 200) => ({
  status,
  contentType: "application/json",
  body: JSON.stringify(body),
});

async function stubRelay(page: Page, opts: { pending?: unknown[] } = {}) {
  const pending = opts.pending ?? [];
  const fulfill = async (route: Route, body: unknown, status = 200) =>
    route.fulfill(json(body, status));
  const fulfillSse = async (route: Route, body = "") =>
    route.fulfill({ status: 200, contentType: "text/event-stream", body });
  const workspace = {
    id: "default",
    label: "default",
    default_persona: "default",
    sync_policy: "local",
  };
  const startRecord = {
    done: true,
    step: "persona",
    user: "u_e2e",
    steps: ["intro", "questionnaire", "setup", "persona"],
    page: "name",
    pages: ["name", "vocation", "interests", "goal"],
    answered: ["name", "vocation", "interests", "goal"],
    answers: {
      name: "E2E",
      did: "",
      vocation: [],
      vocation_text: "",
      interests: [],
      interests_text: "",
      goal: "",
    },
    setup_page: "agents",
    setup_pages: ["model", "host", "agents"],
    setup_answered: ["model", "host", "agents"],
    setup: { provider: "", provider_model: "", host_place: "local" },
    ambiguous: false,
  };
  const notificationPrefs = {
    prefs: {
      channels: { in_app: true, web_push: false, desktop: false, telegram: false, discord: false },
      types: {},
      targets: { telegram: "", discord: "" },
      quiet_hours: { enabled: false, start: "22:00", end: "08:00", timezone: "", allow_urgent: true },
    },
  };

  await page.route("**/health", (route) =>
    fulfill(route, { ok: true, version: "9.9.9", host_id: "host_e2e", ready: true })
  );

  // One catch-all is the relay contract fixture. The vite dev server proxies
  // every unhandled /v1/* URL to the real host relay, whose 401s are correctly
  // interpreted by the app as an expired session — the remount-loop this
  // fixture exists to prevent.
  await page.route("**/v1/**", async (route) => {
    const request = route.request();
    const method = request.method();
    const path = new URL(request.url()).pathname;

    if (path.endsWith("/v1/chat/stream")) {
      return fulfillSse(
        route,
        `data: {"type":"start","run":"r1"}\n\n` +
          `data: {"type":"delta","text":"hello "}\n\n` +
          `data: {"type":"delta","text":"from relay"}\n\n` +
          `data: {"type":"trailer","session":"ses_e2e","returncode":0}\n\n`,
      );
    }
    if (path.endsWith("/v1/events") || path.includes("/v1/abi/stream")) {
      return fulfillSse(route, ": connected\n\n");
    }
    if (path.includes("/v1/runs/stream")) {
      return route.fulfill({ status: 404, body: "no such running turn" });
    }
    if (path.endsWith("/v1/abi/call")) {
      let verb = "";
      try {
        verb = String((request.postDataJSON() as { verb?: unknown }).verb || "");
      } catch {
        verb = "";
      }
      const result = verb === "plugin.list" ? { plugins: [] } : {};
      return fulfill(route, { ok: true, result });
    }

    if (path.endsWith("/v1/auth/status")) {
      return fulfill(route, { enabled: false, authenticated: true, user: "e2e" });
    }
    if (path.endsWith("/v1/remotes")) {
      return method === "GET" ? fulfill(route, { remotes: [] }) : fulfill(route, { ok: true });
    }
    if (path.endsWith("/v1/workspaces")) {
      return method === "GET"
        ? fulfill(route, { workspaces: [workspace] })
        : fulfill(route, { workspace });
    }
    if (path.endsWith("/v1/personas")) {
      return fulfill(route, { personas: [{ id: "default", name: "E2E" }] });
    }
    if (/\/v1\/workspaces\/[^/]+\/personas\/[^/]+\/sessions\/[^/]+$/.test(path)) {
      return fulfill(route, { session: { id: "ses_e2e" }, events: [], artifacts: [] });
    }
    if (/\/v1\/workspaces\/[^/]+\/personas\/[^/]+\/sessions$/.test(path)) {
      return fulfill(route, { sessions: [] });
    }
    if (/\/v1\/workspaces\/[^/]+\/notifications/.test(path)) {
      return fulfill(route, { items: [], unread_count: 0, total: 0 });
    }
    if (/\/v1\/workspaces\/[^/]+\/hosts$/.test(path)) {
      return fulfill(route, {
        workspace: "default",
        sync_policy: "local",
        owner: "",
        default_host: "",
        hub_offline: false,
        hosts: [],
      });
    }
    if (/\/v1\/workspaces\/[^/]+\/inbox$/.test(path)) {
      return fulfill(route, { personas: {}, recent: [] });
    }
    if (/\/v1\/workspaces\/[^/]+\/repo-paths$/.test(path)) {
      return fulfill(route, { paths: {} });
    }
    if (/\/v1\/workspaces\/[^/]+$/.test(path)) {
      return fulfill(route, { workspace });
    }

    if (path.includes("/v1/approvals")) {
      if (method !== "GET") return fulfill(route, { ok: true });
      return fulfill(route, { approvals: pending });
    }
    if (path.endsWith("/v1/capabilities")) {
      return fulfill(route, { store: false, voice: false, caldav: false });
    }
    if (path.endsWith("/v1/providers")) {
      return fulfill(route, { providers: [], hidden: [] });
    }
    if (path.endsWith("/v1/providers/agents")) {
      return fulfill(route, { agents: [] });
    }
    if (path.endsWith("/v1/favorites")) {
      return fulfill(route, { favorites: [] });
    }
    if (path.endsWith("/v1/model")) {
      return fulfill(route, { provider: "", model: "", scope: "workspace", options: {}, user: "e2e", ts: 0 });
    }
    if (path.endsWith("/v1/notifications/prefs")) {
      return fulfill(route, notificationPrefs);
    }
    if (path.endsWith("/v1/notifications")) {
      return fulfill(route, { items: [], unread_count: 0, total: 0 });
    }
    if (path.endsWith("/v1/onboarding/setup-items")) {
      return fulfill(route, { groups: [] });
    }
    if (path.endsWith("/v1/onboarding")) {
      return fulfill(route, startRecord);
    }
    if (path.endsWith("/v1/host")) {
      return fulfill(route, { host_id: "host_e2e", host_label: "e2e" });
    }
    if (path.endsWith("/v1/hub/links")) {
      return fulfill(route, { links: [] });
    }
    if (path.endsWith("/v1/hub/devices")) {
      return fulfill(route, { devices: [] });
    }
    if (path.endsWith("/v1/hub/leases")) {
      return fulfill(route, { leases: [] });
    }
    if (path.endsWith("/v1/klanker/user")) {
      return fulfill(route, { user: { id: "u_e2e", display_name: "E2E", sync_policy: "local", sync_hosts: [] } });
    }
    if (path.endsWith("/v1/traces")) {
      return fulfill(route, { sessions: [] });
    }
    if (path.endsWith("/v1/jobs")) {
      return fulfill(route, { jobs: [] });
    }
    if (path.endsWith("/v1/chat/stop")) {
      return fulfill(route, { ok: true });
    }
    return fulfill(route, { ok: true });
  });
}

test.beforeEach(async ({ page }) => {
  await stubRelay(page);
});

test("app shell renders + chat send/receive streams reply", async ({ page }) => {
  await page.goto("/");
  const input = page.getByPlaceholder("Message E2E...");
  await expect(input).toBeVisible({ timeout: 15_000 });
  const ribbon = page.getByTestId("plugin-ribbon");
  await expect(ribbon).toHaveClass(/hidden md:flex fixed/, { timeout: 10_000 });
  await expect(ribbon).toBeHidden();
  await input.tap();
  await input.fill("ping");
  await expect(input).toHaveValue("ping");
  const sendBtn = page.getByRole("button", { name: "Send message" });
  await expect(sendBtn).toBeEnabled();
  await sendBtn.tap();
  await expect(page.getByText("hello from relay")).toBeVisible({ timeout: 10_000 });
});

test("sidebar opens over chat on mobile", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByPlaceholder(/Message .+\.\.\./)).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Open navigation" }).tap();
  // KlankerList renders workspaces + personas in the drawer
  await expect(page.getByText("default").first()).toBeVisible({ timeout: 5_000 });
});

test("settings panel opens and cancels", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByPlaceholder(/Message .+\.\.\./)).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "More actions" }).tap();
  await expect(page.getByTestId("mobile-plugin-section")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("mobile-plugin-builtin.workshop:workshop")).toBeVisible();
  await expect(page.getByTestId("mobile-plugin-builtin.probe:probe")).toBeVisible();
  await page.getByTestId("mobile-action-settings").tap();
  await page.getByRole("tab", { name: "Host & Desktop" }).tap();
  await expect(page.getByRole("button", { name: "Save" })).toBeVisible({ timeout: 5_000 });
  await page.getByRole("button", { name: "Cancel" }).tap();
  await expect(page.getByRole("button", { name: "Save" })).toBeHidden();
});

test("pending approval renders Allow/Deny and resolves", async ({ page }) => {
  await stubRelay(page, {
    pending: [{ id: "ap1", summary: "run `rm -rf /tmp/x`", tool: "terminal" }],
  });
  await page.goto("/");
  await expect(page.getByText("Approval", { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("run `rm -rf /tmp/x`")).toBeVisible();
  const posted = page.waitForRequest("**/v1/approvals/ap1");
  await page.getByRole("button", { name: "Allow once" }).tap();
  await posted;
});
