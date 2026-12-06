import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { incompatibleRelayDetail } from "../relayCompat.ts";
import { activityLabel } from "./copy.ts";
import { linkFromStatus } from "./link.ts";
import {
  applyTurnEvent,
  createActivityMachine,
  DEFAULT_TIMING,
  manualScheduler,
  noticeIsReattach,
  targetFromFacts,
  type ActivityFacts,
} from "./machine.ts";
import { blocksManifest, currentFace, faceKey, parseLook, rememberFace, rollLook } from "./appearance.ts";
import { ACTIVITY_STATES, type ActivityState } from "./types.ts";
import { sessionAwaitsUser } from "./wait.ts";

function facts(over: Partial<ActivityFacts> = {}): ActivityFacts {
  return {
    link: "online",
    phase: "quiet",
    openTools: [],
    openApprovals: [],
    sawDelta: false,
    awaitingUser: false,
    reattaching: false,
    ...over,
  };
}

function machine() {
  const clock = manualScheduler(0);
  const m = createActivityMachine(clock);
  m.push({ type: "link", link: "online" });
  return { clock, m };
}

describe("target from facts", () => {
  it("ranks the link above a live turn", () => {
    assert.equal(targetFromFacts(facts({ link: "incompatible", phase: "streaming" })), "incompatible");
    assert.equal(targetFromFacts(facts({ link: "offline", phase: "error" })), "offline");
    assert.equal(targetFromFacts(facts({ link: "connecting", phase: "quiet" })), "connecting");
  });

  it("ranks a turn error above tools, and a user wait above a running tool", () => {
    assert.equal(targetFromFacts(facts({ phase: "error", openTools: ["t"] })), "error");
    assert.equal(targetFromFacts(facts({ awaitingUser: true, phase: "tool", openTools: ["t"] })), "waiting-for-user");
    assert.equal(targetFromFacts(facts({ phase: "tool", openTools: ["t"] })), "tool-running");
    assert.equal(targetFromFacts(facts({ phase: "streaming", sawDelta: true })), "streaming");
    assert.equal(targetFromFacts(facts({ phase: "thinking" })), "thinking");
    assert.equal(targetFromFacts(facts({ phase: "started" })), "thinking");
    assert.equal(targetFromFacts(facts({ phase: "done" })), "done");
    assert.equal(targetFromFacts(facts()), "idle");
  });

  it("treats an unknown link with no turn as connecting", () => {
    assert.equal(targetFromFacts(facts({ link: "unknown" })), "connecting");
    assert.equal(targetFromFacts(facts({ link: "unknown", phase: "streaming", sawDelta: true })), "streaming");
  });

  it("lets a reattach notice beat a stream", () => {
    assert.equal(noticeIsReattach("connection lost — reattaching…"), true);
    assert.equal(noticeIsReattach("searching the repo"), false);
    assert.equal(targetFromFacts(facts({ phase: "streaming", reattaching: true, sawDelta: true })), "connecting");
  });
});

describe("turn frames", () => {
  const seq = { n: 1 };

  it("walks start, thought, delta, tool, trailer, and ignores ping", () => {
    let f = facts();
    f = applyTurnEvent(f, { type: "start" }, seq);
    assert.equal(f.phase, "started");
    f = applyTurnEvent(f, { type: "thought", text: "hmm" }, seq);
    assert.equal(f.phase, "thinking");
    f = applyTurnEvent(f, { type: "ping" }, seq);
    assert.equal(f.phase, "thinking");
    f = applyTurnEvent(f, { type: "delta", text: "Hi" }, seq);
    assert.equal(f.phase, "streaming");
    assert.equal(f.sawDelta, true);
    f = applyTurnEvent(f, { type: "tool_start", id: "a", tool: "grep" }, seq);
    assert.equal(f.phase, "tool");
    assert.deepEqual(f.openTools, ["a"]);
    f = applyTurnEvent(f, { type: "tool_start", id: "a", tool: "grep" }, seq);
    assert.deepEqual(f.openTools, ["a"], "the same tool id does not stack");
    f = applyTurnEvent(f, { type: "tool_end", id: "a", ok: true }, seq);
    assert.equal(f.phase, "streaming");
    assert.deepEqual(f.openTools, []);
    f = applyTurnEvent(f, { type: "trailer" }, seq);
    assert.equal(f.phase, "done");
  });

  it("treats a failed trailer as an error", () => {
    const failed = applyTurnEvent(facts({ phase: "streaming", sawDelta: true }), { type: "trailer", returncode: 1 }, seq);
    assert.equal(failed.phase, "error");
    const noted = applyTurnEvent(facts({ phase: "streaming" }), { type: "trailer", error: "no" }, seq);
    assert.equal(noted.phase, "error");
    const boom = applyTurnEvent(facts({ phase: "thinking" }), { type: "error", text: "turn failed" }, seq);
    assert.equal(boom.phase, "error");
  });

  it("keeps thinking when a tool ends before any text", () => {
    let f = applyTurnEvent(facts(), { type: "tool_start", id: "a" }, seq);
    f = applyTurnEvent(f, { type: "tool_end", id: "a", ok: true }, seq);
    assert.equal(f.phase, "thinking");
  });
});

describe("approval stream frames", () => {
  const seq = { n: 1 };

  it("ranks stream-open approvals with the poll-driven user wait", () => {
    assert.equal(targetFromFacts(facts({ openApprovals: ["ap1"], phase: "streaming", sawDelta: true })), "waiting-for-user");
    assert.equal(targetFromFacts(facts({ openApprovals: [], phase: "streaming", sawDelta: true })), "streaming");
  });

  it("dedupes approval_wait, resolves only the matching id, and clears all without an id", () => {
    let f = applyTurnEvent(facts(), { type: "approval_wait", approval_id: "ap1", id: "frame1" }, seq);
    f = applyTurnEvent(f, { type: "approval_wait", approval_id: "ap1", id: "frame2" }, seq);
    f = applyTurnEvent(f, { type: "approval_wait", id: "ap2" }, seq);
    assert.deepEqual(f.openApprovals, ["ap1", "ap2"]);
    f = applyTurnEvent(f, { type: "approval_resolved", approval_id: "missing" }, seq);
    assert.deepEqual(f.openApprovals, ["ap1", "ap2"]);
    f = applyTurnEvent(f, { type: "approval_resolved", approval_id: "ap1" }, seq);
    assert.deepEqual(f.openApprovals, ["ap2"]);
    f = applyTurnEvent(f, { type: "approval_resolved" }, seq);
    assert.deepEqual(f.openApprovals, []);
  });

  it("enters waiting-for-user without dwell and survives a poll that has not caught up", () => {
    const { m } = machine();
    m.push({ type: "turn", event: { type: "start" } });
    m.push({ type: "turn", event: { type: "approval_wait", approval_id: "ap1" } });
    assert.equal(m.snapshot().shown, "waiting-for-user");
    assert.deepEqual(m.snapshot().facts.openApprovals, ["ap1"]);
    m.push({ type: "sync", link: "online", awaiting: false, live: true, notice: null });
    assert.equal(m.snapshot().shown, "waiting-for-user");
    assert.deepEqual(m.snapshot().facts.openApprovals, ["ap1"]);
  });

  it("resolving the last approval clears it at once and resumes the underlying stream phase", () => {
    const { clock, m } = machine();
    m.push({ type: "turn", event: { type: "start" } });
    m.push({ type: "turn", event: { type: "delta", text: "part" } });
    m.push({ type: "turn", event: { type: "approval_wait", approval_id: "ap1" } });
    assert.equal(m.snapshot().shown, "waiting-for-user");
    m.push({ type: "turn", event: { type: "approval_resolved", approval_id: "ap1", status: "approved" } });
    assert.deepEqual(m.snapshot().facts.openApprovals, []);
    assert.equal(m.snapshot().target, "streaming");
    clock.advance(DEFAULT_TIMING.minDwellMs);
    assert.equal(m.snapshot().shown, "streaming");
  });

  it("keeps waiting while another approval is still open", () => {
    const { clock, m } = machine();
    m.push({ type: "turn", event: { type: "start" } });
    m.push({ type: "turn", event: { type: "approval_wait", approval_id: "ap1" } });
    m.push({ type: "turn", event: { type: "approval_wait", approval_id: "ap2" } });
    m.push({ type: "turn", event: { type: "approval_resolved", approval_id: "ap1" } });
    assert.deepEqual(m.snapshot().facts.openApprovals, ["ap2"]);
    assert.equal(m.snapshot().shown, "waiting-for-user");
    m.push({ type: "turn", event: { type: "approval_resolved", approval_id: "ap2" } });
    assert.deepEqual(m.snapshot().facts.openApprovals, []);
    assert.equal(m.snapshot().target, "thinking");
    clock.advance(DEFAULT_TIMING.minDwellMs);
    assert.equal(m.snapshot().shown, "thinking");
  });

  it("clears open approvals on start, error, trailer, and live(false)", () => {
    for (const ev of [
      { type: "start" },
      { type: "error", text: "no" },
      { type: "trailer", returncode: 0 },
    ]) {
      const f = applyTurnEvent(facts({ openApprovals: ["ap1"] }), ev, seq);
      assert.deepEqual(f.openApprovals, [], ev.type);
    }

    const { m } = machine();
    m.push({ type: "turn", event: { type: "approval_wait", approval_id: "ap1" } });
    assert.equal(m.snapshot().shown, "waiting-for-user");
    m.push({ type: "live", live: false });
    assert.deepEqual(m.snapshot().facts.openApprovals, []);
    assert.equal(m.snapshot().shown, "idle");
  });
});

describe("dwell, tool debounce, and decay", () => {
  it("shows a live turn at once, and holds thinking before streaming", () => {
    const { clock, m } = machine();
    m.push({ type: "live", live: true });
    assert.equal(m.snapshot().shown, "thinking");
    m.push({ type: "turn", event: { type: "delta", text: "a" } });
    assert.equal(m.snapshot().target, "streaming");
    assert.equal(m.snapshot().shown, "thinking");
    clock.advance(DEFAULT_TIMING.minDwellMs - 1);
    assert.equal(m.snapshot().shown, "thinking");
    clock.advance(1);
    assert.equal(m.snapshot().shown, "streaming");
  });

  it("does not show a tool call that ends before the hold", () => {
    const { clock, m } = machine();
    m.push({ type: "turn", event: { type: "start" } });
    assert.equal(m.snapshot().shown, "thinking");
    m.push({ type: "turn", event: { type: "tool_start", id: "fast", tool: "grep" } });
    clock.advance(DEFAULT_TIMING.toolHoldMs - 1);
    m.push({ type: "turn", event: { type: "tool_end", id: "fast", ok: true } });
    clock.advance(DEFAULT_TIMING.minDwellMs + 50);
    assert.notEqual(m.snapshot().shown, "tool-running");
    assert.equal(m.snapshot().shown, "thinking");
  });

  it("shows a tool call after the hold and the thinking dwell", () => {
    const { clock, m } = machine();
    m.push({ type: "turn", event: { type: "start" } });
    m.push({ type: "turn", event: { type: "tool_start", id: "slow", tool: "grep" } });
    clock.advance(DEFAULT_TIMING.minDwellMs - 1);
    assert.equal(m.snapshot().shown, "thinking");
    clock.advance(1);
    assert.equal(m.snapshot().shown, "tool-running");
  });

  it("decays done and error back to idle", () => {
    const done = machine();
    done.m.push({ type: "turn", event: { type: "trailer" } });
    assert.equal(done.m.snapshot().shown, "done");
    done.clock.advance(DEFAULT_TIMING.doneDecayMs - 1);
    assert.equal(done.m.snapshot().shown, "done");
    done.clock.advance(1);
    assert.equal(done.m.snapshot().shown, "idle");

    const bad = machine();
    bad.m.push({ type: "turn", event: { type: "error", text: "no" } });
    assert.equal(bad.m.snapshot().shown, "error");
    bad.clock.advance(DEFAULT_TIMING.errorDecayMs - 1);
    assert.equal(bad.m.snapshot().shown, "error");
    bad.clock.advance(1);
    assert.equal(bad.m.snapshot().shown, "idle");
  });

  it("lets a new turn replace done without waiting", () => {
    const { m } = machine();
    m.push({ type: "turn", event: { type: "trailer" } });
    assert.equal(m.snapshot().shown, "done");
    m.push({ type: "turn", event: { type: "start" } });
    assert.equal(m.snapshot().shown, "thinking");
  });

  it("returns to idle at once when the shell stops the turn", () => {
    const { m } = machine();
    m.push({ type: "live", live: true });
    assert.equal(m.snapshot().shown, "thinking");
    m.push({ type: "live", live: false });
    assert.equal(m.snapshot().shown, "idle");
  });

  it("starts the next turn from done, and does not clear an error while the turn stays live", () => {
    const { m } = machine();
    m.push({ type: "live", live: true });
    m.push({ type: "turn", event: { type: "error", text: "no" } });
    assert.equal(m.snapshot().shown, "error");
    m.push({ type: "sync", link: "online", awaiting: false, live: true, notice: null });
    assert.equal(m.snapshot().shown, "error");
    m.push({ type: "live", live: false });
    m.push({ type: "live", live: true });
    assert.equal(m.snapshot().shown, "thinking");
  });

  it("keeps done when the shell clears the live flag after the trailer", () => {
    const { m } = machine();
    m.push({ type: "turn", event: { type: "trailer" } });
    m.push({ type: "live", live: false });
    assert.equal(m.snapshot().shown, "done");
  });
});

describe("link and labels", () => {
  it("uses the incompatible-relay check", () => {
    assert.equal(linkFromStatus({ is_running: true, port: 1, state: "running" }, { version: "0.1.0", workspacesStatus: 200 }), "incompatible");
    assert.match(incompatibleRelayDetail("0.1.0", 200) || "", /incompatible relay/);
    assert.equal(linkFromStatus({ is_running: true, port: 1, state: "running" }), "online");
    assert.equal(linkFromStatus({ is_running: false, port: 1, state: "starting" }), "connecting");
    assert.equal(linkFromStatus({ is_running: false, port: 1, state: "lost" }), "offline");
    assert.equal(linkFromStatus(null), "unknown");
    assert.equal(linkFromStatus({ is_running: false, port: 1, state: "incompatible" }), "incompatible");
  });

  it("gives every state one short sentence", () => {
    for (const state of ACTIVITY_STATES) {
      const label = activityLabel(state as ActivityState);
      if (state === "incompatible") {
        assert.match(label, /^The relay .+[.]$/);
        assert.equal(label.toLowerCase().includes("klanker"), false);
      } else {
        assert.match(label, /^Klanker .+[.]$/);
        assert.equal(label.toLowerCase().includes("klanker"), true);
      }
      assert.ok(label.length < 48, label);
    }
  });
});

describe("persona variation and the manifest seam", () => {
  it("keeps a chosen look when the name changes, and changes it on a re-roll", () => {
    let n = 0;
    const rng = () => {
      n += 1;
      return (n * 0.17) % 1;
    };
    const first = rollLook(rng);
    const again = parseLook(JSON.parse(JSON.stringify(first)));
    assert.deepEqual(again, first);
    rememberFace("alpha", "default", { appearance: first, avatar: null });
    const kept = currentFace("alpha", "default");
    rememberFace("alpha", "renamed-only", { appearance: first, avatar: null });
    assert.deepEqual(currentFace("alpha", "default")?.appearance, kept?.appearance);
    const next = rollLook(rng);
    assert.notEqual(next.hue, first.hue);
    assert.notEqual(next.seed, first.seed);
    rememberFace("alpha", "default", { appearance: next, avatar: null });
    assert.equal(currentFace("alpha", "default")?.appearance.hue, next.hue);
    const betaLook = { ...first, seed: first.seed + 11, hue: (first.hue + 90) % 360 };
    rememberFace("beta", "default", { appearance: betaLook, avatar: null });
    assert.equal(currentFace("alpha", "default")?.appearance.hue, next.hue);
    assert.equal(currentFace("beta", "default")?.appearance.hue, betaLook.hue);
    assert.equal(faceKey("alpha", "default"), "alpha:default");
    assert.notEqual(faceKey("alpha", "default"), faceKey("beta", "default"));
  });

  it("names the blocks manifest", () => {
    const manifest = blocksManifest({ seed: 4, hue: 20, eye: 1 });
    assert.equal(manifest.type, "persona-animation/v1");
    assert.equal(manifest.renderer, "blocks");
    assert.equal(manifest.blocks?.seed, 4);
  });
});

describe("waiting for the user", () => {
  const row = { id: "1", tool: "run", summary: "Run a command", workspace: "alpha", session: "ses-1" };

  it("matches the session named on the approval", () => {
    assert.equal(sessionAwaitsUser([row], "alpha", "ses-1", false), true);
    assert.equal(sessionAwaitsUser([row], "alpha", "ses-2", true), false);
    assert.equal(sessionAwaitsUser([row], "beta", "ses-1", true), false);
  });

  it("uses a session-less row only for the open chat", () => {
    const bare = { id: "2", tool: "run", summary: "Run a command" };
    assert.equal(sessionAwaitsUser([bare], "alpha", "ses-1", true), true);
    assert.equal(sessionAwaitsUser([bare], "alpha", "ses-1", false), false);
    assert.equal(sessionAwaitsUser([], "alpha", "ses-1", true), false);
  });
});
