import "./testing/domSetup.ts";
import { until } from "./testing/until.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { TeamStartSheet, type TeamOrder } from "./components/TeamStartSheet.tsx";

async function render(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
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

const agents = [
  { id: "alpha", name: "Alpha", accepts_messages: true },
  { id: "beta", name: "Beta", accepts_messages: true },
  { id: "gamma", name: "Gamma", accepts_messages: true },
  { id: "muted", name: "Muted", accepts_messages: false },
];

function sheet(onStart: (order: TeamOrder) => Promise<void>, rows: Parameters<typeof TeamStartSheet>[0]["agents"] = agents) {
  return render(
    <TeamStartSheet
      workspace="main"
      workspaceLabel="Main workspace"
      agents={rows}
      onClose={() => {}}
      onNewAgent={() => {}}
      onStart={onStart}
    />,
  );
}

function pressed(testId: string): boolean {
  return document.querySelector(`[data-testid="${testId}"]`)?.getAttribute("aria-pressed") === "true";
}

test("agent taps keep order and the first selected agent leads", async () => {
  const orders: TeamOrder[] = [];
  const view = await sheet(async (order) => {
    orders.push(order);
  });
  try {
    await input((await until(() => document.querySelector('[data-testid="team-start-text"]'), "the task text"))!, "review the release");
    await click((await until(() => document.querySelector('[data-testid="team-start-agent-beta"]'), "beta tile"))!);
    await click((await until(() => document.querySelector('[data-testid="team-start-agent-alpha"]'), "alpha tile"))!);
    const betaTile = document.querySelector('[data-testid="team-start-agent-beta"]')!;
    const alphaTile = document.querySelector('[data-testid="team-start-agent-alpha"]')!;
    assert.ok(betaTile.textContent?.includes("leads"), "first selected tile does not lead");
    assert.ok(!alphaTile.textContent?.includes("leads"), "second selected tile must not lead");
    await click(document.querySelector('[data-testid="team-start-go"]')!);
    await until(() => orders.length === 1, "the team order");
    assert.deepEqual(orders[0].members, ["beta", "alpha"]);
    assert.equal(orders[0].text, "review the release");
  } finally {
    await view.unmount();
  }
});

test("one selected member blocks the start and explains why", async () => {
  let started = false;
  const view = await sheet(async () => {
    started = true;
  });
  try {
    await input((await until(() => document.querySelector('[data-testid="team-start-text"]'), "the task text"))!, "ship it");
    assert.equal((document.querySelector('[data-testid="team-start-go"]') as HTMLButtonElement).disabled, false, "empty selection should auto-compose");
    await click((await until(() => document.querySelector('[data-testid="team-start-agent-alpha"]'), "alpha tile"))!);
    assert.equal((document.querySelector('[data-testid="team-start-go"]') as HTMLButtonElement).disabled, true, "one member must block Go");
    assert.ok((document.body.textContent || "").includes("A team needs at least two."), "one-member hint missing");
    await click(document.querySelector('[data-testid="team-start-go"]')!);
    assert.equal(started, false);
  } finally {
    await view.unmount();
  }
});

test("saved teams and hand-picked agents are exclusive", async () => {
  const rows = [
    ...agents,
    { id: "reviewers", name: "Reviewers", team: { members: ["alpha", "beta"], lead: "alpha", limit: 12 } },
  ];
  const orders: TeamOrder[] = [];
  const view = await sheet(async (order) => {
    orders.push(order);
  }, rows);
  try {
    const saved = await until(() => document.querySelector('[data-testid="team-start-saved-reviewers"]'), "the saved team");
    await click((await until(() => document.querySelector('[data-testid="team-start-agent-alpha"]'), "alpha tile"))!);
    assert.equal(pressed("team-start-agent-alpha"), true);
    await click(saved);
    assert.equal(pressed("team-start-saved-reviewers"), true);
    assert.equal(pressed("team-start-agent-alpha"), false, "saved team must clear picked agents");

    await click((await until(() => document.querySelector('[data-testid="team-start-agent-gamma"]'), "gamma tile"))!);
    assert.equal(pressed("team-start-agent-gamma"), true);
    assert.equal(pressed("team-start-saved-reviewers"), false, "agent tap must clear the saved team");

    await click(saved);
    await input((await until(() => document.querySelector('[data-testid="team-start-text"]'), "the task text"))!, "check it");
    await click(document.querySelector('[data-testid="team-start-go"]')!);
    await until(() => orders.length === 1, "the saved team order");
    assert.deepEqual(orders[0].members, ["alpha", "beta"]);
    assert.equal(orders[0].teamId, "reviewers");
  } finally {
    await view.unmount();
  }
});

test("a rejected start shows the error and keeps every input", async () => {
  const view = await sheet(async () => {
    throw new Error("relay exploded");
  });
  try {
    await input((await until(() => document.querySelector('[data-testid="team-start-text"]'), "the task text"))!, "investigate flaky tests");
    await click((await until(() => document.querySelector('[data-testid="team-start-agent-alpha"]'), "alpha tile"))!);
    await click((await until(() => document.querySelector('[data-testid="team-start-agent-beta"]'), "beta tile"))!);
    await click((await until(() => document.querySelector('[data-testid="team-start-settings"]'), "settings"))!);
    await input((await until(() => document.querySelector('[data-testid="team-start-how"]'), "the how field"))!, "alpha reviews first");
    await input((await until(() => document.querySelector('[data-testid="team-start-limit"]'), "the limit field"))!, "99");
    await input((await until(() => document.querySelector('[data-testid="team-start-save"]'), "the save field"))!, "Release crew");
    await click(document.querySelector('[data-testid="team-start-go"]')!);
    const alert = await until(() => document.querySelector('[role="alert"]'), "the start error");
    assert.ok(alert.textContent?.includes("relay exploded"));
    assert.equal((document.querySelector('[data-testid="team-start-text"]') as HTMLTextAreaElement).value, "investigate flaky tests");
    assert.equal((document.querySelector('[data-testid="team-start-how"]') as HTMLTextAreaElement).value, "alpha reviews first");
    assert.equal((document.querySelector('[data-testid="team-start-limit"]') as HTMLInputElement).value, "99");
    assert.equal((document.querySelector('[data-testid="team-start-save"]') as HTMLInputElement).value, "Release crew");
    assert.equal(pressed("team-start-agent-alpha"), true);
    assert.equal(pressed("team-start-agent-beta"), true);
    assert.ok(document.querySelector('[data-testid="team-start-go"]'), "sheet closed after rejection");
  } finally {
    await view.unmount();
  }
});
