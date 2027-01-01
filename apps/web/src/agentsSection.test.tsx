import "./testing/domSetup.ts";
import { until } from "./testing/until.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { AgentsSection, type AgentRow } from "./components/AgentsSection.tsx";
import { Overview, type OverviewProps } from "./components/Overview.tsx";
import { MobileTabBar } from "./components/MobileTabBar.tsx";
import { ContextMenuProvider } from "./components/ui/ContextMenu.tsx";
import { currentDialog, resolveDialog } from "./services/dialogs.ts";
import type { OverviewCard } from "./services/overviewApi.ts";
import type { KlankerInstance, WorkspaceRow } from "./types/klanker.ts";

async function render(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    host,
    async unmount() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function input(el: Element, value: string) {
  await act(async () => {
    const field = el as HTMLInputElement | HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set;
    setter?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function remoteInst(): KlankerInstance {
  return { id: "remote", kind: "remote", name: "remote", base_url: "https://relay.example" } as unknown as KlankerInstance;
}

const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json" },
});

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (inputValue: unknown, init?: RequestInit) => {
    const url = typeof inputValue === "string" ? inputValue : (inputValue as { url: string }).url;
    calls.push({ url, init });
    return handler(url, init);
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

const workspaces = [
  { id: "alpha", label: "Alpha" },
  { id: "beta", label: "Beta" },
] as WorkspaceRow[];

const qa: AgentRow = {
  id: "qa",
  name: "QA",
  role: "reviewer",
  model: "fast-model",
  accepts_messages: true,
  scope: "workspace",
  capabilities: ["release audit"],
  appearance: { seed: 11, hue: 20, eye: 1 },
};
const writer: AgentRow = {
  id: "writer",
  name: "Writer",
  role: "author",
  model: "deep-model",
  accepts_messages: true,
  scope: "workspace",
  appearance: { seed: 12, hue: 120, eye: 2 },
};

function section(el: React.ReactElement) {
  return render(<ContextMenuProvider>{el}</ContextMenuProvider>);
}

test("agent cards show face, name, role and model, hide built-ins and open a chat", async () => {
  const opened: string[] = [];
  const view = await section(
    <AgentsSection
      workspace="alpha"
      workspaces={workspaces}
      agents={[
        qa,
        writer,
        { id: "builtin-coder", name: "Built-in coder", role: "coder", builtin: true, scope: "workspace" },
        { id: "reviewers", name: "Reviewers", role: "specialist", team: { members: ["qa", "writer"], lead: "qa", limit: 12 }, scope: "workspace" },
      ]}
      onOpenAgent={(ws, persona) => opened.push(`${ws}:${persona}`)}
    />,
  );
  try {
    const card = await until(() => document.querySelector('[data-testid="agent-card-qa"]'), "the QA agent card");
    assert.ok(document.querySelector('[data-testid="agent-face-qa"] [data-avatar-box="true"]'), "agent face missing");
    assert.ok(card.textContent?.includes("QA"));
    assert.ok(card.textContent?.includes("reviewer"));
    assert.ok(card.textContent?.includes("fast-model"));
    assert.ok(card.querySelector('[data-testid="agent-capabilities-qa"]')?.textContent?.includes("release audit"), "agent capabilities missing");
    assert.equal(document.querySelector('[data-testid="agent-card-builtin-coder"]'), null, "built-in rows must stay hidden");
    assert.equal(document.querySelector('[data-testid="agent-card-reviewers"]'), null, "teams are not agent cards");
    assert.ok((document.body.textContent || "").includes("+ Agent"), "the create action is not named agent");
    assert.ok(!(document.body.textContent || "").includes("Specialist"), "visible specialist wording left over");
    await click(card);
    assert.deepEqual(opened, ["alpha:qa"]);
  } finally {
    await view.unmount();
  }
});

test("the agent menu edits, copies to another workspace, pauses and deletes", async () => {
  const edited: string[] = [];
  const { calls, restore } = stubFetch(async (url) => {
    if (url.includes("/v1/specialists") && !url.includes("/v1/specialists/")) return jsonRes({ ok: true, specialist: { id: "qa", name: "QA", role: "specialist" } }, 201);
    if (url.includes("/v1/specialists/")) return jsonRes({ ok: true, specialist: { id: "qa", name: "QA", role: "specialist", accepts_messages: false } });
    return jsonRes({ ok: true });
  });
  const view = await section(
    <AgentsSection
      instance={remoteInst()}
      workspace="alpha"
      workspaces={workspaces}
      agents={[qa]}
      onEditAgent={(id) => edited.push(id)}
    />,
  );
  try {
    await until(() => document.querySelector('[data-testid="agent-menu-qa"]'), "the agent menu button");
    await click(document.querySelector('[data-testid="agent-menu-qa"]')!);
    const menu = await until(() => document.querySelector('[data-testid="context-menu"]'), "the agent context menu");
    for (const id of ["edit-agent", "copy-agent", "copy-agent-scope", "export-agent", "pause-agent", "archive-agent", "delete-agent"]) assert.ok(menu.querySelector(`[data-menu-item="${id}"]`), `${id} missing`);
    await click(menu.querySelector('[data-menu-item="edit-agent"]')!);
    assert.deepEqual(edited, ["qa"]);

    await click(document.querySelector('[data-testid="agent-menu-qa"]')!);
    await click((await until(() => document.querySelector('[data-menu-item="copy-agent"]'), "copy action"))!);
    await click((await until(() => document.querySelector('[data-testid="copy-agent-target-beta"]'), "the beta copy target"))!);
    await until(() => calls.find((call) => call.init?.method === "POST" && call.url.includes("workspace=beta")), "the copy POST");

    await click(document.querySelector('[data-testid="agent-menu-qa"]')!);
    await click((await until(() => document.querySelector('[data-menu-item="pause-agent"]'), "pause action"))!);
    await until(() => calls.find((call) => call.init?.method === "PATCH" && call.url.includes("/v1/specialists/qa")), "the pause PATCH");

    await click(document.querySelector('[data-testid="agent-menu-qa"]')!);
    await click((await until(() => document.querySelector('[data-menu-item="delete-agent"]'), "delete action"))!);
    await until(() => currentDialog() !== null, "the delete confirmation dialog");
    await act(async () => resolveDialog(true));
    await until(() => calls.find((call) => call.init?.method === "DELETE" && call.url.includes("/v1/specialists/qa") && call.url.includes("hard=1")), "the permanent delete call");
  } finally {
    restore();
    await view.unmount();
  }
});

test("agent status shows paused and live work", async () => {
  const view = await section(
    <AgentsSection
      workspace="alpha"
      workspaces={workspaces}
      agents={[qa, { ...writer, accepts_messages: false }]}
      teams={[]}
      jobs={[{ id: "job-1", status: "running", prompt: "review the release", summary: "review the release", specialist_id: "qa", step_summary: "reviewing release" }]}
    />,
  );
  try {
    const qaCard = await until(() => document.querySelector('[data-testid="agent-card-qa"]'), "the QA card");
    assert.equal((qaCard as HTMLElement).dataset.agentActive, "true");
    assert.equal(document.querySelector('[data-testid="agent-status-qa"]')?.getAttribute("data-agent-status"), "working");
    assert.ok(document.querySelector('[data-testid="agent-job-qa"]')?.textContent?.includes("reviewing release"), "live work label missing");
    assert.equal(document.querySelector('[data-testid="agent-status-writer"]')?.getAttribute("data-agent-status"), "paused");
    assert.equal((document.querySelector('[data-testid="agent-card-writer"]') as HTMLElement)?.dataset.agentActive, "false");
  } finally {
    await view.unmount();
  }
});

test("the agent menu copies between workspace and personal scope and exports the agent json", async () => {
  const source = { ...qa, system_append: "Check releases", scope: "workspace" as const };
  const { calls, restore } = stubFetch(async (url) => {
    if (url.includes("/v1/specialists") && !url.includes("/v1/specialists/")) return jsonRes({ ok: true, specialist: { id: "qa", name: "QA", role: "specialist", enabled: true } }, 201);
    return jsonRes({ ok: true });
  });
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const originalClick = window.HTMLAnchorElement.prototype.click;
  let exported: Blob | null = null;
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: (blob: Blob) => { exported = blob; return "blob:agent"; } });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: () => {} });
  window.HTMLAnchorElement.prototype.click = function noopClick() {};
  const view = await section(
    <AgentsSection
      instance={remoteInst()}
      workspace="alpha"
      workspaces={workspaces}
      agents={[source]}
      teams={[]}
    />,
  );
  try {
    await click((await until(() => document.querySelector('[data-testid="agent-menu-qa"]'), "agent menu"))!);
    await click((await until(() => document.querySelector('[data-menu-item="copy-agent-scope"]'), "scope copy action"))!);
    const post = await until(() => calls.find((call) => call.init?.method === "POST" && call.url.includes("scope=personal")), "the personal scope copy POST");
    const body = JSON.parse(String(post.init?.body)) as Record<string, unknown>;
    assert.equal(body.scope, "personal");
    assert.equal(body.id, "qa");
    assert.equal(body.system_prompt, "Check releases");
    assert.equal(body.enabled, true);

    await click((await until(() => document.querySelector('[data-testid="agent-menu-qa"]'), "agent menu again"))!);
    await click((await until(() => document.querySelector('[data-menu-item="export-agent"]'), "export action"))!);
    assert.ok(exported, "export blob missing");
    const exportedBlob = exported as unknown as Blob;
    const json = JSON.parse(await exportedBlob.text()) as Record<string, unknown>;
    assert.equal(json.id, "qa");
    assert.equal(json.name, "QA");
    assert.equal(json.role_prompt, "Check releases");
  } finally {
    restore();
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: originalCreate });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: originalRevoke });
    window.HTMLAnchorElement.prototype.click = originalClick;
    await view.unmount();
  }
});

test("refresh reloads the scoped agent roster", async () => {
  const row = { id: "qa", name: "QA", role: "specialist", accepts_messages: true };
  const { calls, restore } = stubFetch(async (url) => {
    if (url.includes("/v1/specialists")) return jsonRes({ ok: true, workspace: [row], personal: [], specialists: [row] });
    if (url.includes("/v1/personas")) return jsonRes({ ok: true, personas: [] });
    if (url.includes("/jobs")) return jsonRes({ ok: true, jobs: [] });
    return jsonRes({ ok: true });
  });
  const ws = { id: "refresh-alpha", label: "Refresh Alpha" } as WorkspaceRow;
  const view = await section(<AgentsSection instance={remoteInst()} workspace="refresh-alpha" workspaces={[ws]} />);
  try {
    await until(() => document.querySelector('[data-testid="agent-card-qa"]'), "the fetched agent card");
    const before = calls.filter((call) => call.url.includes("/v1/specialists")).length;
    await click((await until(() => document.querySelector('[data-testid="refresh-agents-btn"]'), "the refresh action"))!);
    await until(() => calls.filter((call) => call.url.includes("/v1/specialists")).length > before, "the roster refetch");
  } finally {
    restore();
    await view.unmount();
  }
});

test("team cards show member faces, create validates membership, and start posts the task", async () => {
  const opened: string[] = [];
  let postedTeam: Record<string, unknown> | null = null;
  const { calls, restore } = stubFetch(async (url, init) => {
    if (url === "https://relay.example/v1/teams/reviewers/start") return jsonRes({ ok: true, session: "ses-team" });
    if (url === "https://relay.example/v1/workspaces/alpha/personas" && init?.method === "POST") {
      postedTeam = JSON.parse(String(init.body)) as Record<string, unknown>;
      return jsonRes({ ok: true });
    }
    if (url === "https://relay.example/v1/personas?workspace=alpha") return jsonRes({ ok: true, personas: postedTeam ? [postedTeam] : [] });
    return jsonRes({ ok: true });
  });
  const view = await section(
    <AgentsSection
      instance={remoteInst()}
      workspace="alpha"
      workspaces={workspaces}
      agents={[qa, writer]}
      teams={[{ id: "reviewers", name: "Reviewers", role: "specialist", system_append: "Review together", team: { members: ["qa", "writer"], lead: "qa", limit: 12 }, scope: "workspace" }]}
      onOpenTeam={(ws, session, lead) => opened.push(`${ws}:${session}:${lead}`)}
      startPick={{ provider: "p1", model: "m1" }}
    />,
  );
  try {
    const card = await until(() => document.querySelector('[data-testid="team-card-reviewers"]'), "the team card");
    assert.ok(card.textContent?.includes("Reviewers"));
    assert.equal(document.querySelectorAll('[data-testid="team-card-reviewers"] [data-avatar-box="true"]').length, 2, "member faces missing");
    await click(card.querySelector('[data-testid="team-start-reviewers"]')!);
    const task = await until(() => document.querySelector('[data-testid="team-task-input"]'), "the team task field");
    await input(task, "Check the release");
    await click(document.querySelector('[data-testid="team-task-send"]')!);
    await until(() => calls.find((call) => call.url === "https://relay.example/v1/teams/reviewers/start"), "the team start POST");
    const start = calls.find((call) => call.url === "https://relay.example/v1/teams/reviewers/start")!;
    assert.deepEqual(JSON.parse(String(start.init?.body)), { workspace: "alpha", text: "Check the release", provider: "p1", model: "m1" });
    assert.deepEqual(opened, ["alpha:ses-team:qa"]);

    await click(document.querySelector('[data-testid="new-team-btn"]')!);
    await input((await until(() => document.querySelector('[data-testid="team-name-input"]'), "team name input"))!, "Release crew");
    await click(document.querySelector('[data-testid="team-member-qa"]')!);
    await click(document.querySelector('[data-testid="team-member-writer"]')!);
    await input(document.querySelector('[data-testid="team-work-input"]')!, "One reviews, one writes");
    await click(document.querySelector('[data-testid="team-save"]')!);
    const create = await until(() => calls.find((call) => call.init?.method === "POST" && call.url === "https://relay.example/v1/workspaces/alpha/personas"), "the team create POST");
    const body = JSON.parse(String(create.init?.body));
    assert.equal(body.system_append, "One reviews, one writes");
    assert.deepEqual(body.team, { members: ["qa", "writer"], lead: "qa", limit: 12 });
    await until(() => document.querySelector('[data-testid="team-card-release-crew"]'), "the created team card");
  } finally {
    restore();
    await view.unmount();
  }
});

function overviewProps(overrides: Partial<OverviewProps>, cards: OverviewCard[]): OverviewProps {
  return {
    workspaces,
    data: [{ id: "alpha", name: "Alpha", cards }],
    openWorkspace: null,
    onOpenWorkspace: () => {},
    onOpenChat: () => {},
    onNeedsYouAction: async () => {},
    onLaterStart: async () => {},
    onLaterRemove: async () => {},
    onSetGoal: async () => {},
    onNewChat: () => {},
    ...overrides,
  };
}

test("an open workspace mounts the agents section below its cards", async () => {
  const view = await render(<Overview {...overviewProps({ openWorkspace: "alpha" }, [
    { key: "work", kind: "work", title: "Release", at: "2026-12-30T10:00:00Z", session: "ses-work", steps: [], done: 1, total: 2 },
  ])} />);
  try {
    const deck = await until(() => document.querySelector('[data-testid="overview-deck-alpha"]'), "the card deck");
    const agents = await until(() => document.querySelector('[data-testid="agents-section"]'), "the agents section");
    assert.ok(Boolean(deck.compareDocumentPosition(agents) & Node.DOCUMENT_POSITION_FOLLOWING), "agents section is not below the cards");
  } finally {
    await view.unmount();
  }
});

test("team overview cards show the last two lines and the count, read along and stop", async () => {
  const opened: string[] = [];
  const stopped: string[] = [];
  const card = {
    key: "team-review",
    kind: "team",
    title: "Reviewers",
    at: new Date().toISOString(),
    session: "ses-team",
    messages: [
      { name: "first", text: "too old" },
      { name: "QA", text: "looks good" },
      { name: "Writer", text: "shipping it" },
    ],
    count: 7,
    limit: 12,
  } as OverviewCard;
  const view = await render(<Overview {...overviewProps({
    onOpenChat: (ws, session) => opened.push(`${ws}:${session}`),
    onStopTeam: (ws, session) => { stopped.push(`${ws}:${session}`); },
  }, [card])} />);
  try {
    const node = await until(() => document.querySelector('[data-testid="overview-card-team-review"]'), "the team overview card");
    assert.ok(node.textContent?.includes("QA"));
    assert.ok(node.textContent?.includes("looks good"));
    assert.ok(node.textContent?.includes("Writer"));
    assert.ok(node.textContent?.includes("shipping it"));
    assert.ok(!node.textContent?.includes("too old"), "older team lines must stay out");
    assert.ok(node.textContent?.includes("7"), "count missing");
    assert.ok(!node.textContent?.includes("12"), "a check point is no limit to show");
    await click((await until(() => document.querySelector('[data-testid="team-card-read-team-review"]'), "read along"))!);
    await click((await until(() => document.querySelector('[data-testid="team-card-stop-team-review"]'), "stop"))!);
    assert.deepEqual(opened, ["alpha:ses-team"]);
    assert.deepEqual(stopped, ["alpha:ses-team"]);
  } finally {
    await view.unmount();
  }
});

test("specialists leave the mobile navigation", async () => {
  const view = await render(<MobileTabBar active="overview" onSelect={() => {}} />);
  try {
    assert.ok(document.querySelector('[data-testid="mobile-tab-overview"]'));
    assert.ok(document.querySelector('[data-testid="mobile-tab-chats"]'));
    assert.ok(document.querySelector('[data-testid="mobile-tab-plugins"]'));
    assert.equal(document.querySelector('[data-testid="mobile-tab-specialists"]'), null);
  } finally {
    await view.unmount();
  }
});

test("a team overview card says 1 message for one and counts in plural above", async () => {
  const teamCard = (key: string, count: number) => ({
    key,
    kind: "team",
    title: "Reviewers",
    at: new Date().toISOString(),
    session: `ses-${key}`,
    messages: [],
    count,
    limit: 12,
  }) as OverviewCard;
  const one = await render(<Overview {...overviewProps({}, [teamCard("team-one", 1)])} />);
  try {
    const node = await until(() => document.querySelector('[data-testid="overview-card-team-one"]'), "the single-message team card");
    assert.ok(node.textContent?.includes("1 message"), "singular missing");
    assert.ok(!node.textContent?.includes("1 messages"), "plural leaked into singular");
  } finally {
    await one.unmount();
  }
  const three = await render(<Overview {...overviewProps({}, [teamCard("team-three", 3)])} />);
  try {
    const node = await until(() => document.querySelector('[data-testid="overview-card-team-three"]'), "the plural team card");
    assert.ok(node.textContent?.includes("3 messages"), "plural missing");
  } finally {
    await three.unmount();
  }
});
