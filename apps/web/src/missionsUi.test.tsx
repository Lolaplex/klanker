import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { KlankerInstance } from "./types/klanker.ts";
import { clearSWRCache } from "./services/swrCache.ts";
import { dialogs } from "./services/dialogs.ts";
import { until } from "./testing/until.ts";
import {
  dismissMission,
  mergeMission,
  moveMissionLink,
  normalizeMission,
  patchMission,
  splitMission,
} from "./services/missions.ts";
import { groupMissions, groupLinks, transcriptEvidenceSnippet } from "./components/missions/missionFormat.ts";
import { MissionsOverview } from "./components/missions/MissionsOverview.tsx";
import { MissionDetail } from "./components/missions/MissionDetail.tsx";
import { JobTimeline, jobLanes } from "./components/missions/JobTimeline.tsx";

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://127.0.0.1:8787" },
} as unknown as KlankerInstance;

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stubFetch(handler: (url: string, init?: RequestInit) => Response | null) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as { url: string }).url;
    calls.push({ url, init });
    return handler(url, init) || jsonRes({ ok: true });
  };
  return { calls, restore: () => void ((globalThis as { fetch: unknown }).fetch = orig) };
}

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function settle(ms = 80): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function wireMission(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mission_id: "m1",
    entity: "mission:m1",
    workspace: "alpha",
    meta: {
      title: "alpha mission",
      goal: "ship it",
      status: "active",
      workspace_id: "alpha",
      title_locked: false,
      status_locked: false,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-02T00:00:00Z",
    },
    summary: { decisions: ["use store"], outcomes: [], open_questions: ["why?"], next_action: "wire ui" },
    participants: ["nova"],
    milestones: [
      { id: "ms1", ts: "2026-01-01T01:00:00Z", kind: "decision", text: "chose projection", evidence_ref: "ev-1" },
    ],
    links: [
      { id: "l1", kind: "task", ref: "job-1" },
      { id: "l2", kind: "artifact", ref: "artifact/a" },
      { id: "l3", kind: "evidence", ref: "ev-1" },
    ],
    ...over,
  };
}

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

describe("MISSION-3 service payloads", () => {
  it("sends merge/split/move-link/dismiss/patch bodies verbatim", async () => {
    const stub = stubFetch(() => jsonRes({ ok: true, mission: wireMission(), result: { ok: true } }));
    try {
      await mergeMission(inst, "m1", "m2");
      await splitMission(inst, "m1", ["l1", "l2"], "new title");
      await moveMissionLink(inst, "m1", "l1", "m2");
      await dismissMission(inst, "m1");
      await patchMission(inst, "m1", { title: "x", title_locked: true });

      const body = (i: number) => JSON.parse(String(stub.calls[i].init?.body || "{}")) as Record<string, unknown>;
      assert.ok(stub.calls[0].url.endsWith("/v1/missions/m1/merge"), "merge url");
      assert.equal(stub.calls[0].init?.method, "POST");
      assert.deepEqual(body(0), { target_id: "m2" });

      assert.ok(stub.calls[1].url.endsWith("/v1/missions/m1/split"), "split url");
      assert.deepEqual(body(1), { link_ids: ["l1", "l2"], title: "new title" });

      assert.ok(stub.calls[2].url.endsWith("/v1/missions/m1/move-link"), "move-link url");
      assert.deepEqual(body(2), { link_id: "l1", target_id: "m2" });

      assert.ok(stub.calls[3].url.endsWith("/v1/missions/m1/dismiss"), "dismiss url");
      assert.deepEqual(body(3), {});

      assert.ok(stub.calls[4].url.endsWith("/v1/missions/m1"), "patch url");
      assert.equal(stub.calls[4].init?.method, "PATCH");
      assert.deepEqual(body(4), { title: "x", title_locked: true });
    } finally {
      stub.restore();
    }
  });

  it("normalizes the mission projection shape", () => {
    const mission = normalizeMission(wireMission());
    assert.equal(mission.mission_id, "m1");
    assert.equal(mission.meta.title, "alpha mission");
    assert.equal(mission.summary.next_action, "wire ui");
    assert.equal(mission.links.length, 3);
    assert.equal(mission.milestones[0].evidence_ref, "ev-1");
    assert.deepEqual(mission.participants, ["nova"]);
  });
});

describe("MISSION-3 grouping helpers", () => {
  it("groups active/blocked/done lanes", () => {
    const mk = (id: string, status: string) =>
      normalizeMission(wireMission({ mission_id: id, meta: { ...wireMission().meta as object, status } }));
    const groups = groupMissions([mk("a", "active"), mk("b", "blocked"), mk("c", "done"), mk("d", "waiting"), mk("e", "archived")]);
    assert.deepEqual(groups.active.map((m) => m.mission_id), ["a"]);
    assert.deepEqual(groups.blocked.map((m) => m.mission_id).sort(), ["b", "d"]);
    assert.deepEqual(groups.done.map((m) => m.mission_id).sort(), ["c", "e"]);
  });

  it("separates standing/recurring missions for the ORCH-4 portfolio lane", () => {
    const base = wireMission().meta as Record<string, unknown>;
    const standing = normalizeMission(wireMission({ mission_id: "standing", meta: { ...base, status: "active", trigger_id: "cron-1" } }));
    const active = normalizeMission(wireMission({ mission_id: "active", meta: { ...base, status: "active" } }));
    const groups = groupMissions([standing, active]);
    assert.deepEqual(groups.standing.map((m) => m.mission_id), ["standing"]);
    assert.deepEqual(groups.active.map((m) => m.mission_id), ["active"]);
  });

  it("groups links by kind and keeps chat threads in the evidence lane", () => {
    const grouped = groupLinks([
      ...normalizeMission(wireMission()).links,
      { id: "l-thread", kind: "thread", ref: "ses-1" },
    ]);
    assert.equal(grouped.tasks.length, 1);
    assert.equal(grouped.artifacts.length, 1);
    assert.equal(grouped.evidence.length, 2);
    assert.equal(grouped.other.length, 0);
  });

  it("compacts transcript evidence to a bounded tail snippet", () => {
    const snippet = transcriptEvidenceSnippet(`prefix${"x".repeat(1200)}tail`, 100);
    assert.ok(snippet.length <= 101, "snippet is not bounded");
    assert.ok(snippet.endsWith("tail"), "snippet lost the evidence tail");
  });

  it("groups cockpit jobs into live, recurring and history lanes", () => {
    const lanes = jobLanes([
      { id: "live", status: "running", prompt: "live job", title: "live job" },
      { id: "blocked", status: "blocked", prompt: "blocked job", title: "blocked job" },
      { id: "cron", status: "done", prompt: "digest", title: "digest", trigger_id: "trig-1" },
      { id: "old", status: "done", prompt: "old job", title: "old job" },
    ] as never);
    assert.deepEqual(lanes.live.map((job) => job.id).sort(), ["blocked", "live"]);
    assert.deepEqual(lanes.recurring.map((job) => job.id), ["cron"]);
    assert.deepEqual(lanes.history.map((job) => job.id).sort(), ["cron", "old"]);
  });

  it("expands a job into turn and step detail without leaving the cockpit", async () => {
    const jobs = [{
      id: "job-1",
      status: "running",
      title: "inspect ledger",
      mission_id: "m1",
      specialist_id: "nova",
      step_summary: "collecting rows",
      turns: [{
        id: "turn-1",
        kind: "turn",
        title: "collect evidence",
        text: "reading ledger rows",
        steps: [{ title: "read store", status: "done", result_preview: "12 rows" }],
      }],
      artifacts: [{ name: "ledger.md" }],
    }] as never;
    const r = await renderInDom(<JobTimeline jobs={jobs} />);
    try {
      assert.ok(document.querySelector('[data-testid="mission-job-timeline"]'), "job timeline missing");
      assert.ok(document.querySelector('[data-job-detail="job-1"]'), "live job did not default open");
      assert.ok((document.body.textContent || "").includes("collect evidence"), "turn detail missing");
      assert.ok((document.body.textContent || "").includes("read store"), "step detail missing");
      assert.ok((document.body.textContent || "").includes("ledger.md"), "artifact detail missing");
      await act(async () => {
        (document.querySelector('[data-job-toggle="job-1"]') as HTMLButtonElement).click();
      });
      assert.equal(document.querySelector('[data-job-detail="job-1"]'), null, "job did not collapse in place");
    } finally {
      r.unmount();
    }
  });
});

describe("MISSION-3 overview", () => {
  it("renders lanes, filters by status and drills into detail", async () => {
    const missions = [
      wireMission(),
      wireMission({ mission_id: "m2", meta: { ...wireMission().meta as object, title: "done mission", status: "done" } }),
    ];
    const stub = stubFetch((url) => {
      if (url.endsWith("/v1/missions/m1")) return jsonRes({ ok: true, mission: wireMission() });
      if (url.includes("/v1/missions?") || url.endsWith("/v1/missions")) return jsonRes({ ok: true, missions });
      if (url.includes("/v1/workspaces/alpha/jobs")) return jsonRes({ ok: true, jobs: [
        { id: "job-9", status: "running", prompt: "unlinked work", created_at: "2026-01-01T00:00:00Z" },
      ] });
      return null;
    });
    const rendered = await renderInDom(<MissionsOverview instance={inst} workspace="alpha" />);
    try {
      await until(() => document.querySelector("[data-live-job='job-9']"), "live job row");
      const text = document.body.textContent || "";
      assert.ok(text.includes("alpha mission"), "active mission row missing");
      assert.ok(text.includes("done mission"), "done mission row missing");
      assert.ok(text.includes("Active & Needs You"), "ORCH-4 active/needs-you lane missing");
      assert.ok(text.includes("Standing & Recurring"), "ORCH-4 standing lane missing");
      assert.ok(text.includes("Completed / Archived"), "ORCH-4 completed lane missing");
      assert.ok(document.querySelector("[data-live-job='job-9']"), "live job row missing");

      // status filter keeps only matching rows
      await act(async () => {
        (document.querySelector("[data-status-filter='done']") as HTMLButtonElement).click();
      });
      await settle(20);
      const filtered = document.body.textContent || "";
      assert.ok(!filtered.includes("alpha mission"), "active row should be filtered out");
      assert.ok(filtered.includes("done mission"), "done row should remain");

      // drill into detail
      await act(async () => {
        (document.querySelector("[data-status-filter='all']") as HTMLButtonElement).click();
      });
      await until(() => document.querySelector("[data-mission-row='m1']"), "mission row m1 after clearing filter");
      await act(async () => {
        (document.querySelector("[data-mission-row='m1']") as HTMLButtonElement).click();
      });
      await until(() => (document.body.textContent || "").includes("chose projection"), "detail milestone");
      assert.ok(document.body.textContent?.includes("chose projection"), "detail did not render milestone");
    } finally {
      rendered.unmount();
      stub.restore();
    }
  });

  it("follows the active workspace, opts into all workspaces, and quick-searches", async () => {
    const alpha = wireMission();
    const beta = wireMission({
      mission_id: "m-beta",
      workspace: "beta",
      meta: { ...wireMission().meta as object, title: "beta mission", workspace_id: "beta" },
      summary: { decisions: [], outcomes: [], open_questions: [], next_action: "publish beta artifact" },
    });
    const stub = stubFetch((url) => {
      if (url.includes("/v1/missions?") || url.endsWith("/v1/missions")) return jsonRes({ ok: true, missions: [alpha, beta] });
      if (url.includes("/v1/workspaces/alpha/jobs")) return jsonRes({ ok: true, jobs: [] });
      return null;
    });
    const rendered = await renderInDom(<MissionsOverview instance={inst} workspace="alpha" />);
    try {
      await until(() => document.querySelector("[data-mission-row='m1']"), "alpha row");
      assert.ok(document.querySelector("[data-mission-row='m1']"), "alpha row missing");
      assert.ok(!document.querySelector("[data-mission-row='m-beta']"), "beta visible before cross-workspace opt-in");
      assert.ok(!document.querySelector("[data-testid='mission-workspace-filter']"), "legacy workspace dropdown remains");

      await act(async () => {
        (document.querySelector("[data-testid='mission-all-workspaces']") as HTMLButtonElement).click();
      });
      await until(() => document.querySelector("[data-mission-row='m-beta']"), "beta row in all-workspaces mode");
      assert.ok(document.querySelector("[data-mission-row='m1']"), "all-workspaces mode hid alpha");
      assert.ok(document.querySelector("[data-mission-row='m-beta']"), "all-workspaces mode hid beta");
      const search = document.querySelector("[data-testid='mission-search']") as HTMLInputElement;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        setter?.call(search, "publish beta");
        search.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      await settle(20);
      assert.ok(!document.querySelector("[data-mission-row='m1']"), "quick search did not hide alpha");
      assert.ok(document.querySelector("[data-mission-row='m-beta']"), "quick search hid matching beta");
      assert.ok((document.body.textContent || "").includes("next: publish beta artifact"), "next action line missing");
    } finally {
      rendered.unmount();
      stub.restore();
    }
  });

  it("consumes a shell mission focus directly into the detail view", async () => {
    const stub = stubFetch((url) => {
      if (url.endsWith("/v1/missions/m1")) return jsonRes({ ok: true, mission: wireMission() });
      if (url.includes("/v1/missions?") || url.endsWith("/v1/missions")) return jsonRes({ ok: true, missions: [wireMission()] });
      if (url.includes("/v1/workspaces/alpha/jobs")) return jsonRes({ ok: true, jobs: [] });
      return null;
    });
    let consumed = 0;
    const onConsumed = () => { consumed += 1; };
    const rendered = await renderInDom(
      <MissionsOverview
        instance={inst}
        workspace="alpha"
        focusMissionId="m1"
        onMissionFocusConsumed={onConsumed}
      />
    );
    try {
      await until(() => document.querySelector("[data-milestone='ms1']"), "focused mission detail");
      assert.equal(consumed, 1);
      assert.ok(document.querySelector("[data-milestone='ms1']"), "focused mission detail did not open");
      assert.ok((document.body.textContent || "").includes("chose projection"), "focused milestone missing");
    } finally {
      rendered.unmount();
      stub.restore();
    }
  });

  it("shows a loud error when listing fails", async () => {
    const stub = stubFetch((url) => {
      if (url.includes("/v1/missions")) return jsonRes({ error: "boom" }, 500);
      return null;
    });
    const rendered = await renderInDom(<MissionsOverview instance={inst} workspace="alpha" />);
    try {
      await until(() => document.querySelector("[role='alert']"), "error banner");
      assert.ok(document.querySelector("[role='alert']"), "error banner missing");
      assert.ok((document.body.textContent || "").includes("500"), "error text missing");
    } finally {
      rendered.unmount();
      stub.restore();
    }
  });

  it("renders per-topic chats and active processes and opens topic sessions directly", async () => {
    const topic = wireMission({
      mission_id: "m-topic",
      primary_session: "ses-topic-1",
      links: [
        { id: "l-chat", kind: "thread", ref: "ses-topic-2" },
        { id: "l-task", kind: "task", ref: "job-topic-1" },
      ],
    });
    const stub = stubFetch((url) => {
      if (url.includes("/v1/missions?") || url.endsWith("/v1/missions")) return jsonRes({ ok: true, missions: [topic] });
      if (url.includes("/v1/workspaces/alpha/jobs")) return jsonRes({ ok: true, jobs: [
        { id: "job-topic-1", mission_id: "m-topic", status: "running", prompt: "generate summer voucher", created_at: "2026-01-01T00:00:00Z" },
      ] });
      return null;
    });
    const openedSessions: [string, string | undefined, string | undefined][] = [];
    const openedTopicChats: [string, string | undefined][] = [];
    const rendered = await renderInDom(
      <MissionsOverview
        instance={inst}
        workspace="alpha"
        sessions={[
          { chatId: "ses-topic-1", session: "ses-topic-1", label: "Summer voucher chat", pending: false },
          { chatId: "ses-topic-2", session: "ses-topic-2", label: "Follow-up print", pending: false },
        ]}
        onOpenSession={(sid, mid, title) => openedSessions.push([sid, mid, title])}
        onOpenTopicChat={(mid, ps) => openedTopicChats.push([mid, ps])}
      />
    );
    try {
      await until(() => document.querySelector('[data-topic-job="job-topic-1"]'), "per-topic active job row");
      assert.ok(document.querySelector('[data-testid="topic-chats-m-topic"]'), "topic chats strip missing");
      assert.ok(document.querySelector('[data-testid="topic-processes-m-topic"]'), "topic active processes strip missing");
      assert.ok(document.querySelector('[data-topic-job="job-topic-1"]'), "per-topic active job row missing");
      assert.equal(document.querySelector('[data-live-job="job-topic-1"]'), null, "topic job should not duplicate in top live activity");

      const secondChat = document.querySelector('[data-testid="topic-session-ses-topic-2"]') as HTMLButtonElement;
      assert.ok(secondChat?.textContent?.includes("Follow-up print"), "friendly session label missing");
      await act(async () => { secondChat.click(); });
      assert.deepEqual(openedSessions, [["ses-topic-2", "m-topic", "alpha mission"]]);

      const openBtn = document.querySelector('[data-testid="topic-open-chat-m-topic"]') as HTMLButtonElement;
      await act(async () => { openBtn.click(); });
      assert.deepEqual(openedTopicChats, [["m-topic", "ses-topic-1"]]);
    } finally {
      rendered.unmount();
      stub.restore();
    }
  });
});

describe("MISSION-3 detail", () => {
  function detailStub(extra?: (url: string, init?: RequestInit) => Response | null) {
    return stubFetch((url, init) => {
      const custom = extra?.(url, init);
      if (custom) return custom;
      if (url.endsWith("/v1/missions/m1")) return jsonRes({ ok: true, mission: wireMission() });
      if (url.endsWith("/v1/missions") || url.includes("/v1/missions?")) {
        return jsonRes({ ok: true, missions: [wireMission(), wireMission({ mission_id: "m2" })] });
      }
      if (url.includes("/v1/workspaces/alpha/jobs")) {
        return jsonRes({ ok: true, jobs: [
          { id: "job-1", status: "running", prompt: "implement alpha task", summary: "half way", created_at: "2026-01-01T00:00:00Z" },
        ] });
      }
      if (url.includes("/sessions/ev-1/export")) {
        return new Response("# session\n\nuser: investigate\nassistant: exact evidence answer", {
          status: 200,
          headers: { "Content-Type": "text/markdown" },
        });
      }
      return null;
    });
  }

  it("renders executive brief and collapsible evidence drilldown", async () => {
    const stub = detailStub();
    const rendered = await renderInDom(<MissionDetail instance={inst} workspace="alpha" missionId="m1" onBack={() => {}} />);
    try {
      await until(() => document.querySelector('[data-job-detail="job-1"]'), "expanded cockpit job");
      const text = document.body.textContent || "";
      assert.ok(text.includes("alpha mission"), "title missing");
      assert.ok(text.includes("ship it"), "goal missing");
      assert.ok(text.includes("use store"), "decision missing");
      assert.ok(text.includes("why?"), "open question missing");
      assert.ok(text.includes("wire ui"), "next action missing");
      assert.ok(text.includes("nova"), "participant missing");
      assert.ok(document.querySelector('[data-testid="mission-job-timeline"]'), "ORCH-4 mission job timeline missing");
      assert.ok(document.querySelector('[data-job-row="job-1"]'), "linked job did not render in the cockpit");
      assert.ok(document.querySelector('[data-job-detail="job-1"]'), "live cockpit job is not expanded");

      // evidence collapsed by default — no raw transcript in the detail render
      assert.ok(!document.querySelector("[data-evidence-panel='ms1']"), "evidence should be collapsed");
      assert.ok(!text.includes("exact evidence answer"), "raw transcript leaked into default detail render");
      await act(async () => {
        (document.querySelector("[data-evidence-toggle='ms1']") as HTMLButtonElement).click();
      });
      const panel = await until(() => document.querySelector("[data-evidence-panel='ms1']"), "evidence panel expand");
      assert.ok(panel, "evidence panel did not expand");
      assert.ok((panel.textContent || "").includes("ev-1"), "evidence ref missing");
      await until(() => (panel.textContent || "").includes("exact evidence answer"), "linked trace snippet");
      assert.ok((panel.textContent || "").includes("exact evidence answer"), "linked trace snippet missing");
    } finally {
      rendered.unmount();
      stub.restore();
    }
  });

  it("sends lock PATCH bodies from the ··· menu", async () => {
    const patchBodies: Record<string, unknown>[] = [];
    const stub = detailStub((url, init) => {
      if (url.endsWith("/v1/missions/m1") && init?.method === "PATCH") {
        patchBodies.push(JSON.parse(String(init.body || "{}")) as Record<string, unknown>);
        return jsonRes({ ok: true, mission: wireMission(), updated: true });
      }
      return null;
    });
    const rendered = await renderInDom(<MissionDetail instance={inst} workspace="alpha" missionId="m1" onBack={() => {}} />);
    try {
      await until(() => document.querySelector("[data-testid='mission-actions-menu']"), "actions menu");
      await act(async () => {
        (document.querySelector("[data-testid='mission-actions-menu']") as HTMLButtonElement).click();
      });
      await until(() => document.querySelector("[data-testid='mission-menu-lock-title']"), "lock title menu item");
      await act(async () => {
        (document.querySelector("[data-testid='mission-menu-lock-title']") as HTMLButtonElement).click();
      });
      await until(() => patchBodies[0], "lock title patch body");
      assert.deepEqual(patchBodies[0], { title_locked: true }, "lock title patch body wrong");

      await act(async () => {
        (document.querySelector("[data-testid='mission-actions-menu']") as HTMLButtonElement).click();
      });
      await until(() => document.querySelector("[data-testid='mission-menu-lock-status']"), "lock status menu item");
      await act(async () => {
        (document.querySelector("[data-testid='mission-menu-lock-status']") as HTMLButtonElement).click();
      });
      await until(() => patchBodies[1], "lock status patch body");
      assert.deepEqual(patchBodies[1], { status_locked: true }, "lock status patch body wrong");
    } finally {
      rendered.unmount();
      stub.restore();
    }
  });

  it("inline rename PATCHes the title and locks it against the auto-distiller", async () => {
    const patchBodies: Record<string, unknown>[] = [];
    const stub = detailStub((url, init) => {
      if (url.endsWith("/v1/missions/m1") && init?.method === "PATCH") {
        patchBodies.push(JSON.parse(String(init.body || "{}")) as Record<string, unknown>);
        return jsonRes({ ok: true, mission: wireMission(), updated: true });
      }
      return null;
    });
    const rendered = await renderInDom(<MissionDetail instance={inst} workspace="alpha" missionId="m1" onBack={() => {}} />);
    try {
      await until(() => document.querySelector("[data-testid='mission-title']"), "mission title");
      await act(async () => {
        (document.querySelector("[data-testid='mission-title']") as HTMLButtonElement).click();
      });
      const input = await until(
        () => document.querySelector("[data-testid='mission-title-input']") as HTMLInputElement | null,
        "title input"
      );
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, "renamed mission");
        input.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      await act(async () => {
        input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      await until(() => patchBodies[0], "rename patch body");
      assert.deepEqual(patchBodies[0], { title: "renamed mission", title_locked: true }, "rename did not lock the title");
    } finally {
      rendered.unmount();
      stub.restore();
    }
  });

  it("close/reopen and archive actions PATCH explicit lifecycle status", async () => {
    const patchBodies: Record<string, unknown>[] = [];
    const stub = detailStub((url, init) => {
      if (url.endsWith("/v1/missions/m1") && init?.method === "PATCH") {
        patchBodies.push(JSON.parse(String(init.body || "{}")) as Record<string, unknown>);
        return jsonRes({ ok: true, mission: wireMission(), updated: true });
      }
      return null;
    });
    const rendered = await renderInDom(<MissionDetail instance={inst} workspace="alpha" missionId="m1" onBack={() => {}} />);
    try {
      await until(() => document.querySelector("[data-testid='mission-actions-menu']"), "actions menu");
      const clickMenuItem = async (testid: string) => {
        const before = patchBodies.length;
        await act(async () => {
          (document.querySelector("[data-testid='mission-actions-menu']") as HTMLButtonElement).click();
        });
        await until(() => document.querySelector(`[data-testid='${testid}']`), `menu item ${testid}`);
        await act(async () => {
          (document.querySelector(`[data-testid='${testid}']`) as HTMLButtonElement).click();
        });
        await until(() => patchBodies.length > before, `patch posted for ${testid}`);
      };
      await clickMenuItem("mission-menu-close-reopen");
      await clickMenuItem("mission-menu-archive");
      assert.deepEqual(patchBodies[0], { status: "done" }, "close patch body wrong");
      assert.deepEqual(patchBodies[1], { status: "archived" }, "archive patch body wrong");
    } finally {
      rendered.unmount();
      stub.restore();
    }
  });

  it("merge flow posts target_id; split flow posts link_ids+title; move posts link_id+target_id", async () => {
    const posts: { url: string; body: Record<string, unknown> }[] = [];
    const stub = detailStub((url, init) => {
      if (init?.method === "POST" && url.includes("/v1/missions/m1/")) {
        posts.push({ url, body: JSON.parse(String(init.body || "{}")) as Record<string, unknown> });
        return jsonRes({ ok: true, result: { ok: true, mission_id: "m-new" } });
      }
      return null;
    });
    const origConfirm = dialogs.confirm;
    dialogs.confirm = async () => true;
    const rendered = await renderInDom(<MissionDetail instance={inst} workspace="alpha" missionId="m1" onBack={() => {}} />);
    try {
      await until(() => document.querySelector("[data-testid='mission-actions-menu']"), "actions menu");

      // merge
      await act(async () => {
        (document.querySelector("[data-testid='mission-actions-menu']") as HTMLButtonElement).click();
      });
      await until(() => document.querySelector("[data-testid='mission-menu-merge']"), "merge menu item");
      await act(async () => {
        (document.querySelector("[data-testid='mission-menu-merge']") as HTMLButtonElement).click();
      });
      const mergeSelect = await until(
        () => document.querySelector("[data-testid='mission-merge-form'] select") as HTMLSelectElement | null,
        "merge select"
      );
      assert.ok(mergeSelect, "merge select missing");
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")?.set;
        setter?.call(mergeSelect, "m2");
        mergeSelect.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
      await act(async () => {
        (document.querySelector("[data-testid='mission-merge-confirm']") as HTMLButtonElement).click();
      });
      await until(() => posts.some((p) => p.url.endsWith("/merge")), "merge post");
      assert.ok(posts.some((p) => p.url.endsWith("/merge") && p.body.target_id === "m2"), "merge body wrong");

      // split: enable select mode, tick one link, title, confirm
      await act(async () => {
        (document.querySelector("[data-testid='mission-split-enable']") as HTMLButtonElement).click();
      });
      const checkbox = await until(
        () => document.querySelector("[data-link='l1'] input[type='checkbox']") as HTMLInputElement | null,
        "split checkbox"
      );
      assert.ok(checkbox, "split checkbox missing");
      await act(async () => checkbox.click());
      const titleInput = await until(
        () => document.querySelector("[data-testid='mission-split-title']") as HTMLInputElement | null,
        "split title input"
      );
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        setter?.call(titleInput, "extracted");
        titleInput.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      await act(async () => {
        (document.querySelector("[data-testid='mission-split-confirm']") as HTMLButtonElement).click();
      });
      await until(() => posts.some((p) => p.url.endsWith("/split")), "split post");
      assert.ok(
        posts.some((p) => p.url.endsWith("/split") && Array.isArray(p.body.link_ids) && (p.body.link_ids as string[]).includes("l1") && p.body.title === "extracted"),
        "split body wrong"
      );

      // move link
      await act(async () => {
        (document.querySelector("[data-link='l2'] button[aria-label='Move link l2']") as HTMLButtonElement).click();
      });
      const moveSelect = await until(
        () => document.querySelector("[data-testid='mission-move-form'] select") as HTMLSelectElement | null,
        "move select"
      );
      assert.ok(moveSelect, "move select missing");
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")?.set;
        setter?.call(moveSelect, "m2");
        moveSelect.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
      await act(async () => {
        (document.querySelector("[data-testid='mission-move-confirm']") as HTMLButtonElement).click();
      });
      await until(() => posts.some((p) => p.url.endsWith("/move-link")), "move-link post");
      assert.ok(
        posts.some((p) => p.url.endsWith("/move-link") && p.body.link_id === "l2" && p.body.target_id === "m2"),
        "move-link body wrong"
      );
    } finally {
      dialogs.confirm = origConfirm;
      rendered.unmount();
      stub.restore();
    }
  });

  it("task rows expose inspect+cancel and artifact rows open through the relay artifact route", async () => {
    const posts: string[] = [];
    const stub = detailStub((url, init) => {
      if (init?.method === "POST" && url.includes("/jobs/job-1/cancel")) {
        posts.push(url);
        return jsonRes({ ok: true, job: { id: "job-1", status: "cancelled" } });
      }
      if (url.includes("/artifacts/")) return new Response("artifact bytes", { status: 200 });
      return null;
    });
    const opened: string[] = [];
    const origOpen = window.open;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const origWindowSetTimeout = window.setTimeout;
    window.open = ((url?: string | URL) => {
      opened.push(String(url || ""));
      return null;
    }) as typeof window.open;
    URL.createObjectURL = (() => "blob:mission-artifact") as typeof URL.createObjectURL;
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;
    window.setTimeout = (() => 0) as unknown as typeof window.setTimeout;
    let inspected = 0;
    const rendered = await renderInDom(
      <MissionDetail instance={inst} workspace="alpha" missionId="m1" onBack={() => {}} onOpenJobs={() => { inspected += 1; }} />
    );
    try {
      await until(() => (document.body.textContent || "").includes("implement alpha task"), "linked job prompt");
      assert.ok((document.body.textContent || "").includes("implement alpha task"), "linked job prompt missing");
      assert.ok(document.querySelector("[data-job-status='running']"), "linked job status missing");

      await act(async () => {
        (document.querySelector("[data-inspect-job='job-1']") as HTMLButtonElement).click();
      });
      await until(() => inspected === 1, "inspect escape hatch");
      assert.equal(inspected, 1, "inspect escape hatch missing");

      await act(async () => {
        (document.querySelector("[data-cancel-job='job-1']") as HTMLButtonElement).click();
      });
      await until(() => posts.some((url) => url.includes("/jobs/job-1/cancel")), "cancel post");
      assert.ok(posts.some((url) => url.includes("/jobs/job-1/cancel")), "cancel post missing");

      await act(async () => {
        (document.querySelector("[data-open-artifact='l2']") as HTMLButtonElement).click();
      });
      await until(() => opened.length > 0, "artifact open");
      assert.deepEqual(opened, ["blob:mission-artifact"], "artifact did not open through authenticated blob lane");
    } finally {
      window.open = origOpen;
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      window.setTimeout = origWindowSetTimeout;
      rendered.unmount();
      stub.restore();
    }
  });

  it("dismiss requires confirm and posts empty body", async () => {
    const posts: { url: string; body: Record<string, unknown> }[] = [];
    const stub = detailStub((url, init) => {
      if (init?.method === "POST" && url.endsWith("/v1/missions/m1/dismiss")) {
        posts.push({ url, body: JSON.parse(String(init.body || "{}")) as Record<string, unknown> });
        return jsonRes({ ok: true, result: { ok: true } });
      }
      return null;
    });
    const origConfirm = dialogs.confirm;
    let asked = false;
    dialogs.confirm = async () => {
      asked = true;
      return true;
    };
    const rendered = await renderInDom(<MissionDetail instance={inst} workspace="alpha" missionId="m1" onBack={() => {}} />);
    try {
      await until(() => document.querySelector("[data-testid='mission-actions-menu']"), "actions menu");
      await act(async () => {
        (document.querySelector("[data-testid='mission-actions-menu']") as HTMLButtonElement).click();
      });
      await until(() => document.querySelector("[data-testid='mission-menu-dismiss']"), "dismiss menu item");
      await act(async () => {
        (document.querySelector("[data-testid='mission-menu-dismiss']") as HTMLButtonElement).click();
      });
      await until(() => posts.some((p) => p.url.endsWith("/dismiss")), "dismiss post");
      assert.equal(asked, true, "dismiss did not confirm");
      assert.ok(posts.some((p) => p.url.endsWith("/dismiss")), "dismiss post missing");
    } finally {
      dialogs.confirm = origConfirm;
      rendered.unmount();
      stub.restore();
    }
  });

  it("shows loud mutation errors", async () => {
    const stub = detailStub((url, init) => {
      if (url.endsWith("/v1/missions/m1") && init?.method === "PATCH") {
        return jsonRes({ error: "title_locked: automatic overwrite refused" }, 409);
      }
      return null;
    });
    const rendered = await renderInDom(<MissionDetail instance={inst} workspace="alpha" missionId="m1" onBack={() => {}} />);
    try {
      await until(() => document.querySelector("[data-testid='mission-actions-menu']"), "actions menu");
      await act(async () => {
        (document.querySelector("[data-testid='mission-actions-menu']") as HTMLButtonElement).click();
      });
      await until(() => document.querySelector("[data-testid='mission-menu-lock-title']"), "lock title menu item");
      await act(async () => {
        (document.querySelector("[data-testid='mission-menu-lock-title']") as HTMLButtonElement).click();
      });
      await until(() => document.querySelector("[role='alert']"), "error banner");
      const alert = document.querySelector("[role='alert']");
      assert.ok(alert, "error banner missing");
      assert.ok((alert.textContent || "").includes("409"), "error detail missing");
    } finally {
      rendered.unmount();
      stub.restore();
    }
  });
});
